import { createMoveSession, createMoveSessionId } from './moveTool/createMoveSession';
import { bindMoveWrite } from './moveTool/moveWrite';
import { inputBlocked, observeInteraction } from '@/document/transactions';
import { useCallback, useEffect, useRef } from 'react';
import type {
  MoveDownEventLike,
  MovePointerEventLike,
  MoveSession,
  PendingMovePointer,
  UseMoveToolParams,
} from './moveTool/useMoveToolTypes';
import { useSelectionStore } from '@/stores/selection';
import { withSelectionMutationGuardBypass } from '@/stores/canvasMutationGuard';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import {
  clearFloatingSelectionSession,
  hasFloatingSelectionSession as hasFloatingSelectionSessionStore,
} from '@/stores/floatingSelectionSession';
import {
  clearCanvasWithOptionalClip,
  copyCanvasContent,
  normalizeClipRect,
  type CanvasRect,
} from './moveToolRect';
import {
  commitFullLayerMove,
  createCanvasWithContext,
  renderSelectionPreview,
} from './moveToolSelectionPreview';
import { applyMovePreviewFrame } from './moveTool/applyMovePreview';
import {
  cancelMoveFloatingSelectionSession,
  finalizeMoveFloatingSelectionSession,
} from './moveTool/finalizeMoveFloatingSelectionSession';
import { moveSessionMachine } from './moveTool/moveSessionMachine';
import { persistSharedSelectionSession } from './moveTool/persistSharedSelectionSession';
import { resolveMoveGpuSelectionMask } from './moveTool/resolveMoveGpuSelectionMask';
import {
  estimateCanvasBytes,
  logMoveSelectionPerfDiag,
  logMoveSelectionPerfPhaseEnd,
} from './moveTool/moveSelectionPerfTracking';
import { refreshSelectionMoveSourceAfterGpuSync } from './moveTool/sessionGpuSyncRefresh';
import {
  pickLayerByPixelFromRenderer,
  prepareSelectionMoveSession,
} from './moveTool/sessionPreparation';

const MOVE_DRAG_THRESHOLD_PX = 2;
export function useMoveTool({
  layerRendererRef,
  currentTool,
  layers,
  activeLayerId,
  width,
  height,
  setActiveLayer,
  syncAllPendingGpuLayersToCpu,
  captureBeforeImage,
  discardCapturedStrokeHistory,
  waitForMovePreviewPaint = async () => undefined,
  useGpuSelectionMovePreview = false,
  saveStrokeToHistory,
  markLayerDirty,
  compositeAndRender,
  updateThumbnail,
  getVisibleCanvasRect,
  prepareMoveSelectionGpuPreview,
  renderMoveSelectionGpuPreview,
  anchorMoveSelectionGpu,
  discardMoveSelectionGpuCommit,
  clearMoveSelectionGpuPreview,
}: UseMoveToolParams) {
  const moveSessionRef = useRef<MoveSession | null>(null);
  useEffect(() => observeInteraction('move', () => !!moveSessionRef.current), []);
  const pendingMovePointerRef = useRef<PendingMovePointer | null>(null);
  const movePreviewRafRef = useRef<number | null>(null);
  const historyPreparationInFlightRef = useRef(false);

  const clearPreviewRaf = useCallback(() => {
    if (movePreviewRafRef.current !== null) {
      cancelAnimationFrame(movePreviewRafRef.current);
      movePreviewRafRef.current = null;
    }
  }, []);

  const getPreviewClipRect = useCallback((): CanvasRect | null => {
    if (!getVisibleCanvasRect) return null;
    return normalizeClipRect(getVisibleCanvasRect(), width, height);
  }, [getVisibleCanvasRect, height, width]);

  const resetSessionToBase = useCallback(
    (session: MoveSession) => {
      clearCanvasWithOptionalClip({
        ctx: session.previewCtx,
        width,
        height,
        clipRect: null,
      });
      if (session.mode === 'selection') {
        useSelectionStore.getState().cancelMove();
        useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
      }
      if (session.gpuSourceId) {
        clearMoveSelectionGpuPreview?.([session.gpuSourceId], 'session-reset');
        session.gpuSourceId = null;
        session.gpuReady = false;
      }
      compositeAndRender();
    },
    [clearMoveSelectionGpuPreview, compositeAndRender, height, width]
  );
  const restoreCpuMoveBeforeImage = useCallback(
    (layerId: string, beforeImage: ImageData): void => {
      const renderer = layerRendererRef.current;
      if (!renderer) return;
      renderer.setLayerImageData(layerId, beforeImage);
      markLayerDirty(layerId);
      updateThumbnail(layerId);
    },
    [layerRendererRef, markLayerDirty, updateThumbnail]
  );

  useEffect(() => {
    return () => {
      const session = moveSessionRef.current;
      moveSessionRef.current = null;
      clearPreviewRaf();
      if (!session) return;
      session.cancelled = true;
      discardCapturedStrokeHistory();
      resetSessionToBase(session);
    };
  }, [clearPreviewRaf, discardCapturedStrokeHistory, resetSessionToBase]);
  useEffect(() => {
    if (currentTool === 'move' || currentTool === 'transform') return;
    const session = moveSessionRef.current;
    const shouldFinalizeStoreSession = hasFloatingSelectionSessionStore();
    if (session) {
      moveSessionRef.current = null;
      session.cancelled = true;
      clearPreviewRaf();
      discardCapturedStrokeHistory();
      if (shouldFinalizeStoreSession) {
        if (session.mode === 'selection') {
          useSelectionStore.getState().cancelMove();
          useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
        }
        if (session.gpuSourceId) {
          session.gpuSourceId = null;
          session.gpuReady = false;
        }
      } else {
        resetSessionToBase(session);
      }
    }
    if (shouldFinalizeStoreSession) {
      finalizeMoveFloatingSelectionSession({
        reason: 'tool-changed',
        session: null,
        setSession: (nextSession) => {
          moveSessionRef.current = nextSession;
        },
        clearPreviewRaf,
        resetSessionToBase,
        clearMoveSelectionGpuPreview,
        discardMoveSelectionGpuCommit,
        anchorMoveSelectionGpu,
        restoreCpuMoveBeforeImage,
        updateThumbnail,
        compositeAndRender,
      });
    }
  }, [
    anchorMoveSelectionGpu,
    restoreCpuMoveBeforeImage,
    clearMoveSelectionGpuPreview,
    clearPreviewRaf,
    compositeAndRender,
    currentTool,
    discardCapturedStrokeHistory,
    discardMoveSelectionGpuCommit,
    resetSessionToBase,
    updateThumbnail,
  ]);

  const pickLayerByPixel = useCallback(
    async (canvasX: number, canvasY: number): Promise<void> => {
      await syncAllPendingGpuLayersToCpu();
      const renderer = layerRendererRef.current;
      if (!renderer) return;
      pickLayerByPixelFromRenderer({
        canvasX,
        canvasY,
        width,
        height,
        layers,
        renderer,
        setActiveLayer,
      });
    },
    [height, layerRendererRef, layers, setActiveLayer, syncAllPendingGpuLayersToCpu, width]
  );

  const applyMovePreview = useCallback(
    (session: MoveSession, canvasX: number, canvasY: number, previewOnly: boolean): void => {
      applyMovePreviewFrame({
        session,
        canvasX,
        canvasY,
        previewOnly,
        width,
        height,
        getPreviewClipRect,
        clearMoveSelectionGpuPreview,
        renderMoveSelectionGpuPreview,
        discardCapturedStrokeHistory,
        compositeAndRender,
      });
    },
    [
      clearMoveSelectionGpuPreview,
      compositeAndRender,
      discardCapturedStrokeHistory,
      getPreviewClipRect,
      height,
      renderMoveSelectionGpuPreview,
      width,
    ]
  );
  const scheduleMovePreview = useCallback(() => {
    if (movePreviewRafRef.current !== null) return;
    movePreviewRafRef.current = requestAnimationFrame(() => {
      movePreviewRafRef.current = null;
      const session = moveSessionRef.current;
      if (!session || session.cancelled) return;
      applyMovePreview(session, session.latestX, session.latestY, true);
    });
  }, [applyMovePreview]);

  const finalizeMoveSession = useCallback(
    (session: MoveSession, canvasX: number, canvasY: number) => {
      void (async () => {
        if (session.cancelled || !session.write?.current()) return;

        applyMovePreview(session, canvasX, canvasY, false);
        if (session.cancelled) return;

        if (!session.moved) {
          discardCapturedStrokeHistory();
          if (session.mode === 'selection') {
            useSelectionStore.getState().cancelMove();
            useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
            clearFloatingSelectionSession(discardMoveSelectionGpuCommit);
          }
          resetSessionToBase(session);
          session.cancelled = true;
          logMoveSelectionPerfDiag('session-cleanup', {
            sessionId: session.sessionId,
            reason: 'zero-move',
          });
          return;
        }

        const commitStartMs = performance.now();
        const isGpuFloatingMoveSession =
          session.mode === 'selection' &&
          session.selectionData !== null &&
          session.previewBackend === 'gpu-translation';
        if (
          isGpuFloatingMoveSession &&
          session.selectionData &&
          session.gpuSourceId &&
          session.gpuReady
        ) {
          const previewSelectionMask =
            session.selectionBefore?.selectionMask ?? useSelectionStore.getState().selectionMask;
          if (previewSelectionMask) {
            const previewSelection = session.selectionData;
            persistSharedSelectionSession({
              sessionId: session.sessionId,
              layerId: session.layerId,
              selectionMask: previewSelectionMask,
              localMask: session.selectionBefore?.selectionMask,
              baseCanvas: session.sourceCanvas,
              selection: previewSelection,
              sourceId: session.gpuSourceId,
              offsetX: session.deltaX,
              offsetY: session.deltaY,
              width,
              height,
              historyEntryId: session.gpuHistoryEntryId,
              selectionBefore: session.selectionBefore,
              historySnapshotMode: session.historySnapshotMode,
              cpuBeforeImage: session.cpuBeforeImage,
            });
          }
        }
        await session.historyPromise;
        if (!session.write?.current()) return;
        if (session.historyError) throw session.historyError;
        if (session.cancelled) return;

        if (!isGpuFloatingMoveSession) {
          logMoveSelectionPerfDiag('commit-start', {
            sessionId: session.sessionId,
            layerId: session.layerId,
          });
        }

        session.write.publish(() => {
          if (session.mode === 'selection' && session.selectionData) {
            const selectionStore = useSelectionStore.getState();
            const useGpuAnchorSession = session.previewBackend === 'gpu-translation';
            if (useGpuAnchorSession && (!session.gpuReady || !session.gpuHistoryEntryId)) {
              throw new Error('GPU move floating session is missing its history entry');
            }
            if (
              useGpuAnchorSession &&
              session.historySnapshotMode === 'cpu' &&
              !session.cpuBeforeImage
            ) {
              throw new Error('GPU move floating session is missing its CPU history snapshot');
            }
            withSelectionMutationGuardBypass(() => {
              selectionStore.commitMoveByOffset(
                session.deltaX - session.anchorOffsetX,
                session.deltaY - session.anchorOffsetY,
                width,
                height
              );
            });
            useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);

            const selectionAfter = selectionStore.createSnapshot();

            if (!useGpuAnchorSession) {
              renderSelectionPreview({
                ctx: session.layerCtx,
                sourceCanvas: session.sourceCanvas,
                selection: session.selectionData,
                deltaX: session.deltaX,
                deltaY: session.deltaY,
                width,
                height,
                clipRect: null,
              });
            }

            const committedSelectionMask =
              session.selectionBefore?.selectionMask ?? selectionStore.selectionMask;
            if (committedSelectionMask) {
              const persistedGpuSourceId = session.gpuSourceId;
              const persistedSelection = session.selectionData;
              persistSharedSelectionSession({
                sessionId: session.sessionId,
                layerId: session.layerId,
                selectionMask: committedSelectionMask,
                localMask: session.selectionBefore?.selectionMask,
                baseCanvas: session.sourceCanvas,
                selection: persistedSelection,
                sourceId: persistedGpuSourceId,
                offsetX: session.deltaX,
                offsetY: session.deltaY,
                width,
                height,
                historyEntryId: useGpuAnchorSession ? session.gpuHistoryEntryId : null,
                selectionBefore: useGpuAnchorSession ? session.selectionBefore : undefined,
                historySnapshotMode: useGpuAnchorSession ? session.historySnapshotMode : 'gpu',
                cpuBeforeImage: useGpuAnchorSession ? session.cpuBeforeImage : null,
              });

              if (persistedGpuSourceId) {
                session.sharedGpuSourceId = persistedGpuSourceId;
              }
            } else {
              clearFloatingSelectionSession(discardMoveSelectionGpuCommit);
            }

            if (!useGpuAnchorSession) {
              if (session.selectionBefore) {
                saveStrokeToHistory({ selectionBefore: session.selectionBefore, selectionAfter });
              } else {
                saveStrokeToHistory();
              }
            }
          } else {
            clearFloatingSelectionSession(discardMoveSelectionGpuCommit);
            commitFullLayerMove({
              layerCtx: session.layerCtx,
              offsetX: session.deltaX,
              offsetY: session.deltaY,
              width,
              height,
              publish: saveStrokeToHistory,
            });
          }
        });

        if (session.gpuSourceId && session.mode !== 'selection') {
          clearMoveSelectionGpuPreview?.([session.gpuSourceId], 'commit-success');
          session.gpuSourceId = null;
          session.gpuReady = false;
        }
        if (isGpuFloatingMoveSession) {
          session.gpuReady = false;
        }
        if (session.previewBackend !== 'gpu-translation') {
          markLayerDirty(session.layerId);
        }
        if (isGpuFloatingMoveSession) {
          const rendered = renderMoveSelectionGpuPreview?.({
            sessionId: session.sessionId,
            dx: session.deltaX,
            dy: session.deltaY,
          });
          if (!rendered) {
            compositeAndRender();
          }
        } else {
          compositeAndRender();
        }
        updateThumbnail(session.layerId);
        if (isGpuFloatingMoveSession) {
          logMoveSelectionPerfDiag('session-cleanup', {
            sessionId: session.sessionId,
            layerId: session.layerId,
            reason: 'floating-session-updated',
            cpuDurationMs: performance.now() - commitStartMs,
            bytes: 0,
          });
        } else {
          logMoveSelectionPerfDiag('commit-success', {
            sessionId: session.sessionId,
            layerId: session.layerId,
            cpuDurationMs: performance.now() - commitStartMs,
            bytes: width * height * 4,
          });
        }
        if (!isGpuFloatingMoveSession) {
          session.gpuHistoryEntryId = null;
        }
        clearCanvasWithOptionalClip({
          ctx: session.previewCtx,
          width,
          height,
          clipRect: null,
        });
        session.cancelled = true;
      })().catch((error: unknown) => {
        if (!session.write?.current()) return;
        if (session.gpuHistoryEntryId) {
          discardMoveSelectionGpuCommit?.(session.gpuHistoryEntryId);
          session.gpuHistoryEntryId = null;
        }
        session.cancelled = true;
        discardCapturedStrokeHistory();
        useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
        resetSessionToBase(session);
        clearFloatingSelectionSession(discardMoveSelectionGpuCommit);
        const contextualError = new Error(
          `Failed to finalize move session ${session.sessionId} for layer ${session.layerId}`
        );
        Object.defineProperty(contextualError, 'cause', { value: error });
        logMoveSelectionPerfDiag('commit-fail', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          error: contextualError.message,
        });
        console.error(contextualError);
      });
    },
    [
      applyMovePreview,
      clearMoveSelectionGpuPreview,
      compositeAndRender,
      discardCapturedStrokeHistory,
      discardMoveSelectionGpuCommit,
      anchorMoveSelectionGpu,
      height,
      resetSessionToBase,
      saveStrokeToHistory,
      updateThumbnail,
      width,
    ]
  );

  const startMoveSession = useCallback(
    (canvasX: number, canvasY: number, event: MoveDownEventLike): boolean => {
      if (inputBlocked() || moveSessionRef.current || historyPreparationInFlightRef.current)
        return true;

      if (event.ctrlKey) {
        void pickLayerByPixel(canvasX, canvasY);
        return true;
      }

      if (!activeLayerId) return true;
      const layerMeta = layers.find((layer) => layer.id === activeLayerId);
      if (!layerMeta || !layerMeta.visible || layerMeta.locked) {
        return true;
      }

      const renderer = layerRendererRef.current;
      const layer = renderer?.getLayer(activeLayerId);
      if (!renderer || !layer) return true;

      const sessionId = createMoveSessionId();
      logMoveSelectionPerfDiag('pointerdown-enter', {
        sessionId,
        layerId: activeLayerId,
        x: canvasX,
        y: canvasY,
      });

      const gpuSelectionPath =
        useSelectionStore.getState().hasSelection &&
        useGpuSelectionMovePreview &&
        prepareMoveSelectionGpuPreview &&
        renderMoveSelectionGpuPreview &&
        clearMoveSelectionGpuPreview;
      const preview = createCanvasWithContext(
        gpuSelectionPath ? 1 : width,
        gpuSelectionPath ? 1 : height
      );
      if (preview && !gpuSelectionPath) {
        logMoveSelectionPerfDiag('base-build-end', {
          sessionId,
          layerId: activeLayerId,
          phase: 'preview-canvas',
          bytes: estimateCanvasBytes(preview.canvas),
        });
      }
      if (!preview) return true;

      const session = createMoveSession(
        event.pointerId,
        sessionId,
        activeLayerId,
        canvasX,
        canvasY,
        layer,
        preview
      );
      const selectionSession = prepareSelectionMoveSession({
        sessionId,
        layerId: activeLayerId,
        layerCanvas: layer.canvas,
        canvasX,
        canvasY,
        width,
        height,
        gpuAuthoritative: Boolean(gpuSelectionPath),
      });
      if (selectionSession) {
        session.mode = selectionSession.mode;
        session.selectionData = selectionSession.selectionData;
        session.sourceCanvas = selectionSession.sourceCanvas;
        session.anchorOffsetX = selectionSession.anchorOffsetX;
        session.anchorOffsetY = selectionSession.anchorOffsetY;
        session.deltaX = selectionSession.deltaX;
        session.deltaY = selectionSession.deltaY;
        session.renderedDeltaX = Number.NaN;
        session.renderedDeltaY = Number.NaN;
        session.selectionBefore = selectionSession.selectionBefore;
        session.usesSharedSelectionSession = selectionSession.usesSharedSelectionSession;
        session.sharedGpuSourceId = selectionSession.sharedGpuSourceId;
        session.gpuHistoryEntryId = selectionSession.historyEntryId;
        session.historySnapshotMode = selectionSession.historySnapshotMode;
        session.cpuBeforeImage = selectionSession.cpuBeforeImage;
        let activeMachineSession = moveSessionMachine.getProjection();
        if (
          selectionSession.usesSharedSelectionSession &&
          activeMachineSession &&
          activeMachineSession.sessionId !== session.sessionId &&
          activeMachineSession.sourceId === selectionSession.sharedGpuSourceId
        ) {
          activeMachineSession = moveSessionMachine.upsertFloating({
            ...activeMachineSession,
            sessionId: session.sessionId,
          });
        }
        if (activeMachineSession?.sessionId === session.sessionId) {
          moveSessionMachine.beginGesture(session.sessionId);
        }
      }

      session.previewBackend =
        session.mode === 'selection' && gpuSelectionPath ? 'gpu-translation' : 'cpu-canvas';
      logMoveSelectionPerfDiag('session-start', {
        sessionId,
        layerId: activeLayerId,
        backend: session.previewBackend,
      });

      session.write = bindMoveWrite(layerRendererRef, activeLayerId);
      moveSessionRef.current = session;
      historyPreparationInFlightRef.current = true;
      session.historyPromise = (async () => {
        if (session.previewBackend !== 'gpu-translation') {
          const gpuSyncStartedAt = performance.now();
          logMoveSelectionPerfDiag('gpu-sync-start', {
            sessionId,
            layerId: activeLayerId,
          });
          const syncedLayerCount = await syncAllPendingGpuLayersToCpu();
          logMoveSelectionPerfPhaseEnd('gpu-sync-end', gpuSyncStartedAt, {
            sessionId,
            layerId: activeLayerId,
            layerCount: syncedLayerCount,
          });
        }
        if (session.cancelled || !session.write?.valid()) return;
        if (
          session.previewBackend !== 'gpu-translation' &&
          session.mode === 'selection' &&
          session.selectionData &&
          !session.usesSharedSelectionSession
        ) {
          const refreshed = refreshSelectionMoveSourceAfterGpuSync({
            sessionId,
            layerId: activeLayerId,
            layerCanvas: layer.canvas,
            width,
            height,
          });
          session.selectionData = refreshed.selectionData;
          session.sourceCanvas = refreshed.sourceCanvas;
          copyCanvasContent(session.previewCtx, session.sourceCanvas, null);
        }

        if (session.previewBackend === 'gpu-translation' && session.selectionData) {
          const selectionData = session.selectionData;
          const gpuSourceCanvas = selectionData.floatingCanvas;
          logMoveSelectionPerfDiag('source-build-end', {
            sessionId,
            layerId: session.layerId,
            source: 'gpu-local-source',
            bytes: estimateCanvasBytes(gpuSourceCanvas),
          });
          const sourceId = session.sharedGpuSourceId ?? `move-selection-${sessionId}`;
          logMoveSelectionPerfDiag('gpu-prepare-start', {
            sessionId,
            layerId: session.layerId,
          });
          const gpuSelectionMask = resolveMoveGpuSelectionMask({
            sessionId: session.sessionId,
            selectionData: session.selectionData,
            selectionBefore: session.selectionBefore,
            usesSharedSelectionSession: session.usesSharedSelectionSession,
          });
          if (!gpuSelectionMask) {
            throw new Error('GPU move preview requires a captured selection mask');
          }
          const prepared = await prepareMoveSelectionGpuPreview?.({
            stagePlacement: session.write.stage,
            sessionId,
            sourceId,
            layerId: session.layerId,
            sourceCanvas: gpuSourceCanvas,
            selectionMask: gpuSelectionMask,
            initialPlacementSelectionMask: session.selectionBefore?.selectionMask ?? null,
            baseLayerCanvas: layer.canvas,
            sourceBounds: {
              x: session.selectionData.bounds.left,
              y: session.selectionData.bounds.top,
              width: session.selectionData.bounds.right - session.selectionData.bounds.left,
              height: session.selectionData.bounds.bottom - session.selectionData.bounds.top,
            },
            reuseSourceId: session.sharedGpuSourceId,
            initialDx: session.anchorOffsetX,
            initialDy: session.anchorOffsetY,
            historyEntryId: session.gpuHistoryEntryId,
            historySnapshotMode: session.historySnapshotMode,
            cpuBeforeImage: session.cpuBeforeImage,
            reuseSourceHasActiveHistory:
              session.usesSharedSelectionSession && Boolean(session.gpuHistoryEntryId),
          });
          if (!session.write?.current() || session.cancelled) {
            if (prepared) clearMoveSelectionGpuPreview?.([sourceId], 'session-reset');
            return;
          }
          if (!prepared) {
            console.warn(
              '[move-diag] GPU move preview unavailable; falling back to CPU move session',
              {
                sessionId,
                layerId: session.layerId,
              }
            );
            session.previewBackend = 'cpu-canvas';
            session.gpuSourceId = null;
            session.gpuHistoryEntryId = null;
            session.gpuReady = false;
            clearFloatingSelectionSession(discardMoveSelectionGpuCommit);
            const syncedLayerCount = await syncAllPendingGpuLayersToCpu();
            logMoveSelectionPerfDiag('gpu-sync-end', {
              sessionId,
              layerId: activeLayerId,
              layerCount: syncedLayerCount,
              reason: 'gpu-move-history-fallback',
            });
            if (!session.write?.valid() || session.cancelled) return;
            const refreshed = refreshSelectionMoveSourceAfterGpuSync({
              sessionId,
              layerId: activeLayerId,
              layerCanvas: layer.canvas,
              width,
              height,
            });
            session.selectionData = refreshed.selectionData;
            session.sourceCanvas = refreshed.sourceCanvas;
            copyCanvasContent(session.previewCtx, session.sourceCanvas, null);
            await captureBeforeImage(false);
            return;
          }
          session.gpuSourceId = prepared.sourceId;
          session.gpuHistoryEntryId = prepared.historyEntryId;
          session.historySnapshotMode = prepared.historySnapshotMode;
          session.cpuBeforeImage = prepared.cpuBeforeImage;
          session.gpuReady = true;
          session.renderedDeltaX = Number.NaN;
          session.renderedDeltaY = Number.NaN;
          logMoveSelectionPerfDiag('gpu-prepare-success', {
            sessionId,
            layerId: session.layerId,
          });
          if (!session.cancelled) {
            applyMovePreview(session, session.latestX, session.latestY, true);
            logMoveSelectionPerfDiag('gpu-preview-first-submit', {
              sessionId,
              layerId: session.layerId,
            });
            const firstPaintStartedAt = performance.now();
            await waitForMovePreviewPaint();
            if (!session.write?.current() || session.cancelled) return;
            logMoveSelectionPerfPhaseEnd('first-preview-painted', firstPaintStartedAt, {
              sessionId,
              layerId: session.layerId,
            });
          }
          if (session.selectionData && session.gpuSourceId) {
            const previewSelectionMask =
              session.selectionBefore?.selectionMask ?? useSelectionStore.getState().selectionMask;
            if (previewSelectionMask) {
              const previewSelection = session.selectionData;
              persistSharedSelectionSession({
                sessionId: session.sessionId,
                layerId: session.layerId,
                selectionMask: previewSelectionMask,
                localMask: session.selectionBefore?.selectionMask,
                baseCanvas: session.sourceCanvas,
                selection: previewSelection,
                sourceId: session.gpuSourceId,
                offsetX: session.deltaX,
                offsetY: session.deltaY,
                width,
                height,
                historyEntryId: session.gpuHistoryEntryId,
                selectionBefore: session.selectionBefore,
                historySnapshotMode: session.historySnapshotMode,
                cpuBeforeImage: session.cpuBeforeImage,
              });
            }
          }
        }

        if (session.previewBackend !== 'gpu-translation') {
          const historyCaptureStartedAt = performance.now();
          logMoveSelectionPerfDiag('history-capture-start', {
            sessionId,
            layerId: activeLayerId,
          });
          await captureBeforeImage(false);
          logMoveSelectionPerfPhaseEnd('history-capture-end', historyCaptureStartedAt, {
            sessionId,
            layerId: activeLayerId,
          });
        }
        if (session.cancelled) {
          discardCapturedStrokeHistory();
          return;
        }
        logMoveSelectionPerfDiag('history-ready', { sessionId });
      })()
        .catch((error: unknown) => {
          if (!session.write?.current()) return;
          session.historyError = new Error(
            `Failed to prepare move session ${sessionId} for layer ${activeLayerId}`
          );
          Object.defineProperty(session.historyError, 'cause', { value: error });
          if (session.gpuHistoryEntryId) {
            discardMoveSelectionGpuCommit?.(session.gpuHistoryEntryId);
          }
          session.cancelled = true;
          discardCapturedStrokeHistory();
          logMoveSelectionPerfDiag(
            session.previewBackend === 'gpu-translation' ? 'gpu-prepare-fail' : 'session-cancel',
            { sessionId, layerId: activeLayerId, error: session.historyError.message }
          );
          if (moveSessionRef.current === session) {
            moveSessionRef.current = null;
            clearPreviewRaf();
            resetSessionToBase(session);
          }
          console.error(session.historyError);
        })
        .finally(() => {
          historyPreparationInFlightRef.current = false;
        });
      if (session.previewBackend !== 'gpu-translation') {
        copyCanvasContent(session.previewCtx, session.sourceCanvas, null);
      }
      return true;
    },
    [
      activeLayerId,
      applyMovePreview,
      captureBeforeImage,
      clearMoveSelectionGpuPreview,
      clearPreviewRaf,
      discardCapturedStrokeHistory,
      discardMoveSelectionGpuCommit,
      height,
      layerRendererRef,
      layers,
      pickLayerByPixel,
      prepareMoveSelectionGpuPreview,
      renderMoveSelectionGpuPreview,
      resetSessionToBase,
      syncAllPendingGpuLayersToCpu,
      useGpuSelectionMovePreview,
      waitForMovePreviewPaint,
      width,
    ]
  );

  const handleMovePointerDown = useCallback(
    (canvasX: number, canvasY: number, event: MoveDownEventLike): boolean => {
      if (moveSessionRef.current || pendingMovePointerRef.current) return true;
      if (event.ctrlKey) {
        return startMoveSession(canvasX, canvasY, event);
      }
      pendingMovePointerRef.current = {
        pointerId: event.pointerId,
        startX: canvasX,
        startY: canvasY,
      };
      return true;
    },
    [startMoveSession]
  );
  const handleMovePointerMove = useCallback(
    (canvasX: number, canvasY: number, event: MovePointerEventLike): boolean => {
      let session = moveSessionRef.current;
      if (!session) {
        const pending = pendingMovePointerRef.current;
        if (!pending || pending.pointerId !== event.pointerId) return false;
        const distance = Math.hypot(canvasX - pending.startX, canvasY - pending.startY);
        if (distance < MOVE_DRAG_THRESHOLD_PX) return true;
        pendingMovePointerRef.current = null;
        startMoveSession(pending.startX, pending.startY, {
          ctrlKey: false,
          pointerId: pending.pointerId,
        });
        session = moveSessionRef.current;
        if (!session) return true;
      }
      if (session.pointerId !== event.pointerId) return false;

      session.latestX = canvasX;
      session.latestY = canvasY;
      if (session.cancelled) return true;
      if (session.previewBackend === 'gpu-translation' && session.gpuReady) {
        applyMovePreview(session, canvasX, canvasY, true);
      }
      scheduleMovePreview();
      return true;
    },
    [applyMovePreview, scheduleMovePreview, startMoveSession]
  );

  const handleMovePointerUp = useCallback(
    (canvasX: number, canvasY: number, event: MovePointerEventLike): boolean => {
      const session = moveSessionRef.current;
      if (!session) {
        const pending = pendingMovePointerRef.current;
        if (!pending || pending.pointerId !== event.pointerId) return false;
        pendingMovePointerRef.current = null;
        logMoveSelectionPerfDiag('session-cleanup', {
          reason: 'below-drag-threshold',
          pointerId: event.pointerId,
        });
        return true;
      }
      if (session.pointerId !== event.pointerId) return false;

      moveSessionRef.current = null;
      clearPreviewRaf();
      session.latestX = canvasX;
      session.latestY = canvasY;
      if (event.type === 'pointercancel' || event.type === 'lostpointercapture') {
        session.cancelled = true;
        discardCapturedStrokeHistory();
        clearFloatingSelectionSession(discardMoveSelectionGpuCommit);
        resetSessionToBase(session);
        logMoveSelectionPerfDiag('session-cancel', {
          sessionId: session.sessionId,
          reason: event.type,
        });
        return true;
      }
      if (
        session.mode === 'selection' &&
        moveSessionMachine.getProjection()?.sessionId === session.sessionId
      ) {
        moveSessionMachine.endGesture(session.sessionId, {
          dx: session.deltaX,
          dy: session.deltaY,
        });
      }
      finalizeMoveSession(session, canvasX, canvasY);
      return true;
    },
    [clearPreviewRaf, discardCapturedStrokeHistory, finalizeMoveSession, resetSessionToBase]
  );

  const finalizeFloatingSelectionSession = useCallback(
    (reason = 'external'): void => {
      const args = {
        reason,
        session: moveSessionRef.current,
        setSession: (nextSession: MoveSession | null) => {
          moveSessionRef.current = nextSession;
        },
        clearPreviewRaf,
        resetSessionToBase,
        clearMoveSelectionGpuPreview,
        discardMoveSelectionGpuCommit,
        restoreCpuMoveBeforeImage,
        compositeAndRender,
      };
      if (reason === 'cancel') {
        cancelMoveFloatingSelectionSession(args);
        return;
      }
      finalizeMoveFloatingSelectionSession({
        ...args,
        anchorMoveSelectionGpu,
        updateThumbnail,
      });
    },
    [
      anchorMoveSelectionGpu,
      clearPreviewRaf,
      clearMoveSelectionGpuPreview,
      compositeAndRender,
      discardMoveSelectionGpuCommit,
      resetSessionToBase,
      restoreCpuMoveBeforeImage,
      updateThumbnail,
    ]
  );

  const hasFloatingSelectionSession = useCallback((): boolean => {
    return hasFloatingSelectionSessionStore();
  }, []);

  return {
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
    finalizeFloatingSelectionSession,
    hasFloatingSelectionSession,
  };
}
