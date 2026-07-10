import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  finalizeFloatingSelectionSession as finalizeFloatingSelectionSessionStore,
  hasFloatingSelectionSession as hasFloatingSelectionSessionStore,
  invalidateFloatingSelectionSession as invalidateFloatingSelectionSessionStore,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { LayerRenderer } from '@/utils/layerRenderer';
import {
  clearCanvasWithOptionalClip,
  copyCanvasContent,
  drawCanvasAtOffset,
  expandRect,
  normalizeClipRect,
  roundDelta,
  type CanvasRect,
} from './moveToolRect';
import {
  MOVE_PREVIEW_DIRTY_PAD,
  buildSelectionAnchorBaseCanvas,
  buildSelectionPreviewData,
  commitFullLayerMove,
  composeFloatingCanvas,
  composeFloatingImage,
  computeFullMoveDirtyRect,
  computeSelectionMoveDirtyRect,
  createCanvasFromImageData,
  createCanvasWithContext,
  mergeFloatingSessionToLayer,
  readCanvasImageData,
  renderSelectionPreview,
  type SelectionPreviewData,
} from './moveToolSelectionPreview';
import type {
  PrepareMoveSelectionGpuPreviewParams,
  RenderMoveSelectionGpuPreviewParams,
} from './canvasRuntime/useCanvasGpuMovePreviewPipeline';
import { logMoveSelectionPerfDiag } from './moveSelectionPerfDiag';

interface SaveMoveHistoryOptions {
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
}

interface MovePreviewPayload {
  layerId: string;
  canvas: HTMLCanvasElement;
  dirtyRect?: CanvasRect | null;
}

interface MoveCompositeRenderOptions {
  clipRect?: CanvasRect | null;
  forceCpu?: boolean;
  movePreview?: MovePreviewPayload | null;
}

interface UseMoveToolParams {
  layerRendererRef: RefObject<LayerRenderer | null>;
  currentTool: ToolType;
  layers: Layer[];
  activeLayerId: string | null;
  width: number;
  height: number;
  setActiveLayer: (id: string) => void;
  syncAllPendingGpuLayersToCpu: () => Promise<number>;
  captureBeforeImage: (preferGpuHistory?: boolean) => Promise<void>;
  discardCapturedStrokeHistory: () => void;
  waitForMovePreviewPaint?: () => Promise<void>;
  useGpuSelectionMovePreview?: boolean;
  saveStrokeToHistory: (options?: SaveMoveHistoryOptions) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  compositeAndRender: (options?: MoveCompositeRenderOptions) => void;
  updateThumbnail: (layerId: string) => void;
  getVisibleCanvasRect?: () => CanvasRect | null;
  prepareMoveSelectionGpuPreview?: (
    params: PrepareMoveSelectionGpuPreviewParams
  ) => { sessionId: string; sourceId: string } | null;
  renderMoveSelectionGpuPreview?: (params: RenderMoveSelectionGpuPreviewParams) => boolean;
  clearMoveSelectionGpuPreview?: (sourceIds?: readonly string[], reason?: string) => void;
}

interface MoveDownEventLike {
  ctrlKey: boolean;
  pointerId: number;
}

interface MovePointerEventLike {
  pointerId: number;
  type?: string;
}

type MoveMode = 'full' | 'selection';

interface MoveSession {
  pointerId: number;
  sessionId: string;
  layerId: string;
  mode: MoveMode;
  startX: number;
  startY: number;
  latestX: number;
  latestY: number;
  deltaX: number;
  deltaY: number;
  renderedDeltaX: number;
  renderedDeltaY: number;
  moved: boolean;
  cancelled: boolean;
  sourceCanvas: HTMLCanvasElement;
  layerCtx: CanvasRenderingContext2D;
  previewCanvas: HTMLCanvasElement;
  previewCtx: CanvasRenderingContext2D;
  selectionData: SelectionPreviewData | null;
  anchorOffsetX: number;
  anchorOffsetY: number;
  selectionBefore?: SelectionSnapshot;
  historyPromise: Promise<void>;
  historyError: Error | null;
  previewBackend: 'gpu-translation' | 'cpu-canvas';
  gpuSourceId: string | null;
  gpuReady: boolean;
  usesSharedSelectionSession: boolean;
}

let nextMoveSessionId = 1;

function createMoveSessionId(): string {
  const sessionId = `move-${nextMoveSessionId}`;
  nextMoveSessionId += 1;
  return sessionId;
}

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
  clearMoveSelectionGpuPreview,
}: UseMoveToolParams) {
  const moveSessionRef = useRef<MoveSession | null>(null);
  const movePreviewRafRef = useRef<number | null>(null);
  const historyPreparationInFlightRef = useRef(false);

  const persistSharedSelectionSession = useCallback(
    (args: {
      layerId: string;
      selectionMask: ImageData;
      baseCanvas: HTMLCanvasElement;
      selection: SelectionPreviewData;
      offsetX: number;
      offsetY: number;
    }): boolean => {
      const { layerId, selectionMask, baseCanvas, selection, offsetX, offsetY } = args;
      const baseImage = readCanvasImageData(baseCanvas);
      const floatingImage = composeFloatingImage({
        selection,
        offsetX,
        offsetY,
        width,
        height,
      });
      if (!baseImage || !floatingImage) {
        clearFloatingSelectionSession();
        return false;
      }

      upsertFloatingSelectionSession({
        layerId,
        selectionMask,
        baseImage,
        floatingImage,
        offsetX: 0,
        offsetY: 0,
        ownerTool: 'move',
        canvasWidth: width,
        canvasHeight: height,
      });
      return true;
    },
    [height, width]
  );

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
    if (currentTool === 'move') return;
    const session = moveSessionRef.current;
    if (!session) return;
    moveSessionRef.current = null;
    session.cancelled = true;
    clearPreviewRaf();
    discardCapturedStrokeHistory();
    resetSessionToBase(session);
  }, [clearPreviewRaf, currentTool, discardCapturedStrokeHistory, resetSessionToBase]);

  const pickLayerByPixel = useCallback(
    async (canvasX: number, canvasY: number): Promise<void> => {
      await syncAllPendingGpuLayersToCpu();
      const renderer = layerRendererRef.current;
      if (!renderer) return;

      const x = Math.floor(canvasX);
      const y = Math.floor(canvasY);
      if (x < 0 || x >= width || y < 0 || y >= height) return;

      for (let i = layers.length - 1; i >= 0; i -= 1) {
        const layerMeta = layers[i];
        if (!layerMeta || !layerMeta.visible || layerMeta.opacity <= 0) continue;
        const layer = renderer.getLayer(layerMeta.id);
        if (!layer) continue;
        const pixel = layer.ctx.getImageData(x, y, 1, 1).data;
        if ((pixel[3] ?? 0) > 0) {
          setActiveLayer(layerMeta.id);
          return;
        }
      }
    },
    [height, layerRendererRef, layers, setActiveLayer, syncAllPendingGpuLayersToCpu, width]
  );

  const applyMovePreview = useCallback(
    (session: MoveSession, canvasX: number, canvasY: number, previewOnly: boolean): void => {
      const relativeOffsetX = roundDelta(canvasX - session.startX);
      const relativeOffsetY = roundDelta(canvasY - session.startY);
      const nextOffsetX = session.anchorOffsetX + relativeOffsetX;
      const nextOffsetY = session.anchorOffsetY + relativeOffsetY;
      if (session.renderedDeltaX === nextOffsetX && session.renderedDeltaY === nextOffsetY) {
        return;
      }

      const startMs = performance.now();
      const prevOffsetX = session.deltaX;
      const prevOffsetY = session.deltaY;
      session.deltaX = nextOffsetX;
      session.deltaY = nextOffsetY;
      session.renderedDeltaX = nextOffsetX;
      session.renderedDeltaY = nextOffsetY;
      if (relativeOffsetX !== 0 || relativeOffsetY !== 0) {
        session.moved = true;
      }

      if (session.mode === 'selection') {
        useSelectionMovePreviewStore
          .getState()
          .updatePreview(session.sessionId, relativeOffsetX, relativeOffsetY);
      }

      if (session.mode === 'selection' && session.previewBackend === 'gpu-translation') {
        if (!session.gpuReady) return;
        const rendered = renderMoveSelectionGpuPreview?.({
          sessionId: session.sessionId,
          dx: relativeOffsetX,
          dy: relativeOffsetY,
        });
        if (!rendered) {
          session.cancelled = true;
          discardCapturedStrokeHistory();
          useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
          if (session.gpuSourceId) {
            clearMoveSelectionGpuPreview?.([session.gpuSourceId], 'render-failed');
            session.gpuSourceId = null;
          }
          useSelectionStore.getState().cancelMove();
          compositeAndRender();
          console.error(
            new Error(
              `Failed to render GPU move preview ${session.sessionId} for layer ${session.layerId}`
            )
          );
          return;
        }
        logMoveSelectionPerfDiag('preview-frame', {
          sessionId: session.sessionId,
          backend: session.previewBackend,
          cpuDurationMs: performance.now() - startMs,
        });
        return;
      }
      const visibleClip = previewOnly ? getPreviewClipRect() : null;
      const dirtyRect =
        session.mode === 'selection' && session.selectionData
          ? computeSelectionMoveDirtyRect({
              bounds: session.selectionData.bounds,
              prevOffsetX,
              prevOffsetY,
              nextOffsetX,
              nextOffsetY,
              width,
              height,
              clipRect: visibleClip,
            })
          : computeFullMoveDirtyRect({
              prevOffsetX,
              prevOffsetY,
              nextOffsetX,
              nextOffsetY,
              width,
              height,
              clipRect: visibleClip,
            });

      if (session.mode === 'selection' && session.selectionData) {
        renderSelectionPreview({
          ctx: session.previewCtx,
          sourceCanvas: session.sourceCanvas,
          selection: session.selectionData,
          deltaX: nextOffsetX,
          deltaY: nextOffsetY,
          width,
          height,
          clipRect: dirtyRect,
        });
      } else {
        clearCanvasWithOptionalClip({
          ctx: session.previewCtx,
          width,
          height,
          clipRect: dirtyRect,
        });
        drawCanvasAtOffset(
          session.previewCtx,
          session.sourceCanvas,
          nextOffsetX,
          nextOffsetY,
          dirtyRect
        );
      }

      compositeAndRender({
        clipRect: dirtyRect,
        movePreview: {
          layerId: session.layerId,
          canvas: session.previewCanvas,
          dirtyRect,
        },
      });
      logMoveSelectionPerfDiag('preview-frame', {
        sessionId: session.sessionId,
        backend: session.previewBackend,
        cpuDurationMs: performance.now() - startMs,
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
        if (session.cancelled) return;

        applyMovePreview(session, canvasX, canvasY, false);
        if (session.cancelled) return;

        if (!session.moved) {
          discardCapturedStrokeHistory();
          if (session.mode === 'selection') {
            useSelectionStore.getState().cancelMove();
            useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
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
        logMoveSelectionPerfDiag('commit-start', {
          sessionId: session.sessionId,
          layerId: session.layerId,
        });
        await session.historyPromise;
        if (session.historyError) throw session.historyError;

        if (session.mode === 'selection' && session.selectionData) {
          const selectionStore = useSelectionStore.getState();
          selectionStore.commitMoveByOffset(
            session.deltaX - session.anchorOffsetX,
            session.deltaY - session.anchorOffsetY,
            width,
            height
          );
          useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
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
          const committedSelectionMask = useSelectionStore.getState().selectionMask;
          if (committedSelectionMask) {
            persistSharedSelectionSession({
              layerId: session.layerId,
              selectionMask: committedSelectionMask,
              baseCanvas: session.sourceCanvas,
              selection: session.selectionData,
              offsetX: session.deltaX,
              offsetY: session.deltaY,
            });
          } else {
            clearFloatingSelectionSession();
          }

          if (session.selectionBefore) {
            const selectionAfter = useSelectionStore.getState().createSnapshot();
            saveStrokeToHistory({
              selectionBefore: session.selectionBefore,
              selectionAfter,
            });
          } else {
            saveStrokeToHistory();
          }
        } else {
          clearFloatingSelectionSession();
          commitFullLayerMove({
            layerCtx: session.layerCtx,
            offsetX: session.deltaX,
            offsetY: session.deltaY,
            width,
            height,
          });
          saveStrokeToHistory();
        }

        if (session.gpuSourceId) {
          clearMoveSelectionGpuPreview?.([session.gpuSourceId], 'commit-success');
          session.gpuSourceId = null;
          session.gpuReady = false;
        }
        markLayerDirty(session.layerId);
        compositeAndRender();
        updateThumbnail(session.layerId);
        logMoveSelectionPerfDiag('commit-success', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          cpuDurationMs: performance.now() - commitStartMs,
        });
        clearCanvasWithOptionalClip({
          ctx: session.previewCtx,
          width,
          height,
          clipRect: null,
        });
        session.cancelled = true;
      })().catch((error: unknown) => {
        session.cancelled = true;
        discardCapturedStrokeHistory();
        useSelectionMovePreviewStore.getState().clearPreview(session.sessionId);
        resetSessionToBase(session);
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
      height,
      markLayerDirty,
      persistSharedSelectionSession,
      resetSessionToBase,
      saveStrokeToHistory,
      updateThumbnail,
      width,
    ]
  );

  const handleMovePointerDown = useCallback(
    (canvasX: number, canvasY: number, event: MoveDownEventLike): boolean => {
      if (moveSessionRef.current || historyPreparationInFlightRef.current) return true;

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

      const preview = createCanvasWithContext(width, height);
      if (!preview) return true;

      const sessionId = createMoveSessionId();
      const session: MoveSession = {
        pointerId: event.pointerId,
        sessionId,
        layerId: activeLayerId,
        mode: 'full',
        startX: canvasX,
        startY: canvasY,
        latestX: canvasX,
        latestY: canvasY,
        deltaX: 0,
        deltaY: 0,
        renderedDeltaX: Number.NaN,
        renderedDeltaY: Number.NaN,
        moved: false,
        cancelled: false,
        sourceCanvas: layer.canvas,
        layerCtx: layer.ctx,
        previewCanvas: preview.canvas,
        previewCtx: preview.ctx,
        selectionData: null,
        anchorOffsetX: 0,
        anchorOffsetY: 0,
        historyPromise: Promise.resolve(),
        historyError: null,
        previewBackend: 'cpu-canvas',
        gpuSourceId: null,
        gpuReady: false,
        usesSharedSelectionSession: false,
      };

      const selectionStore = useSelectionStore.getState();
      const selectionMask = selectionStore.hasSelection ? selectionStore.selectionMask : null;
      if (selectionMask) {
        const sharedSession = bindFloatingSelectionSession(activeLayerId, selectionMask);
        if (sharedSession) {
          const sharedBaseCanvas = createCanvasFromImageData(sharedSession.baseImage);
          const sharedFloatingCanvas = createCanvasFromImageData(sharedSession.floatingImage);
          if (sharedBaseCanvas && sharedFloatingCanvas) {
            const sharedSelectionData = buildSelectionPreviewData({
              sourceCanvas: sharedFloatingCanvas,
              selectionMask,
              bounds: selectionStore.bounds,
              width,
              height,
            });
            if (sharedSelectionData) {
              const anchorOffsetX = roundDelta(sharedSession.offsetX);
              const anchorOffsetY = roundDelta(sharedSession.offsetY);
              session.mode = 'selection';
              session.selectionData = sharedSelectionData;
              session.sourceCanvas = sharedBaseCanvas;
              session.anchorOffsetX = anchorOffsetX;
              session.anchorOffsetY = anchorOffsetY;
              session.deltaX = anchorOffsetX;
              session.deltaY = anchorOffsetY;
              session.renderedDeltaX = Number.NaN;
              session.renderedDeltaY = Number.NaN;
              session.selectionBefore = selectionStore.createSnapshot();
              session.usesSharedSelectionSession = true;
              selectionStore.beginMove({ x: canvasX, y: canvasY, type: 'freehand' });
              useSelectionMovePreviewStore.getState().beginPreview(sessionId);
            } else {
              invalidateFloatingSelectionSessionStore('move-bind-empty-selection');
            }
          } else {
            invalidateFloatingSelectionSessionStore('move-bind-invalid-images');
          }
        }

        if (session.mode !== 'selection') {
          const selectionData = buildSelectionPreviewData({
            sourceCanvas: layer.canvas,
            selectionMask,
            bounds: selectionStore.bounds,
            width,
            height,
          });
          if (!selectionData) {
            clearFloatingSelectionSession();
            return true;
          }
          const baseCanvas = buildSelectionAnchorBaseCanvas({
            sourceCanvas: layer.canvas,
            selection: selectionData,
            width,
            height,
          });
          if (!baseCanvas) {
            clearFloatingSelectionSession();
            return true;
          }

          session.mode = 'selection';
          session.selectionData = selectionData;
          session.sourceCanvas = baseCanvas;
          session.selectionBefore = selectionStore.createSnapshot();
          selectionStore.beginMove({ x: canvasX, y: canvasY, type: 'freehand' });
          useSelectionMovePreviewStore.getState().beginPreview(sessionId);

          persistSharedSelectionSession({
            layerId: activeLayerId,
            selectionMask,
            baseCanvas,
            selection: selectionData,
            offsetX: 0,
            offsetY: 0,
          });
        }
      } else {
        clearFloatingSelectionSession();
      }

      session.previewBackend =
        session.mode === 'selection' &&
        useGpuSelectionMovePreview &&
        prepareMoveSelectionGpuPreview &&
        renderMoveSelectionGpuPreview &&
        clearMoveSelectionGpuPreview
          ? 'gpu-translation'
          : 'cpu-canvas';
      logMoveSelectionPerfDiag('session-start', {
        sessionId,
        layerId: activeLayerId,
        backend: session.previewBackend,
      });

      historyPreparationInFlightRef.current = true;
      session.historyPromise = (async () => {
        await syncAllPendingGpuLayersToCpu();
        if (session.cancelled) return;
        if (
          session.mode === 'selection' &&
          session.selectionData &&
          !session.usesSharedSelectionSession
        ) {
          const currentSelectionMask = useSelectionStore.getState().selectionMask;
          if (!currentSelectionMask) {
            throw new Error('Selection mask disappeared during move preparation');
          }
          const refreshedSelection = buildSelectionPreviewData({
            sourceCanvas: layer.canvas,
            selectionMask: currentSelectionMask,
            bounds: useSelectionStore.getState().bounds,
            width,
            height,
          });
          if (!refreshedSelection) {
            throw new Error('Failed to rebuild selection preview after GPU-to-CPU sync');
          }
          const refreshedBaseCanvas = buildSelectionAnchorBaseCanvas({
            sourceCanvas: layer.canvas,
            selection: refreshedSelection,
            width,
            height,
          });
          if (!refreshedBaseCanvas) {
            throw new Error('Failed to rebuild selection base after GPU-to-CPU sync');
          }
          session.selectionData = refreshedSelection;
          session.sourceCanvas = refreshedBaseCanvas;
          copyCanvasContent(session.previewCtx, session.sourceCanvas, null);
        }

        if (session.previewBackend === 'gpu-translation' && session.selectionData) {
          const gpuSourceCanvas = composeFloatingCanvas({
            selection: session.selectionData,
            offsetX: 0,
            offsetY: 0,
            width,
            height,
          });
          if (!gpuSourceCanvas) {
            throw new Error('Failed to create GPU move source canvas');
          }
          const sourceId = `move-selection-${sessionId}`;
          logMoveSelectionPerfDiag('gpu-prepare-start', {
            sessionId,
            layerId: session.layerId,
          });
          const prepared = prepareMoveSelectionGpuPreview?.({
            sessionId,
            sourceId,
            layerId: session.layerId,
            sourceCanvas: gpuSourceCanvas,
            baseLayerCanvas: session.sourceCanvas,
            restoreLayerCanvas: layer.canvas,
            sourceBounds: {
              x: session.selectionData.bounds.left,
              y: session.selectionData.bounds.top,
              width: session.selectionData.bounds.right - session.selectionData.bounds.left,
              height: session.selectionData.bounds.bottom - session.selectionData.bounds.top,
            },
            baseDirtyRect: expandRect(
              session.selectionData.bounds,
              MOVE_PREVIEW_DIRTY_PAD,
              width,
              height
            ),
          });
          if (!prepared) {
            throw new Error('GPU move preview preparation failed');
          }
          session.gpuSourceId = prepared.sourceId;
          session.gpuReady = true;
          session.renderedDeltaX = Number.NaN;
          session.renderedDeltaY = Number.NaN;
          logMoveSelectionPerfDiag('gpu-prepare-success', {
            sessionId,
            layerId: session.layerId,
          });
          if (moveSessionRef.current === session) {
            applyMovePreview(session, session.latestX, session.latestY, true);
            await waitForMovePreviewPaint();
          }
          if (session.cancelled) return;
        }

        await captureBeforeImage(false);
        if (session.cancelled) {
          discardCapturedStrokeHistory();
          return;
        }
        logMoveSelectionPerfDiag('history-ready', { sessionId });
      })()
        .catch((error: unknown) => {
          session.historyError = new Error(
            `Failed to prepare move session ${sessionId} for layer ${activeLayerId}`
          );
          Object.defineProperty(session.historyError, 'cause', { value: error });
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
      moveSessionRef.current = session;
      copyCanvasContent(session.previewCtx, session.sourceCanvas, null);
      return true;
    },
    [
      activeLayerId,
      applyMovePreview,
      captureBeforeImage,
      clearMoveSelectionGpuPreview,
      clearPreviewRaf,
      discardCapturedStrokeHistory,
      height,
      layerRendererRef,
      layers,
      pickLayerByPixel,
      persistSharedSelectionSession,
      prepareMoveSelectionGpuPreview,
      renderMoveSelectionGpuPreview,
      resetSessionToBase,
      syncAllPendingGpuLayersToCpu,
      useGpuSelectionMovePreview,
      waitForMovePreviewPaint,
      width,
    ]
  );

  const handleMovePointerMove = useCallback(
    (canvasX: number, canvasY: number, event: MovePointerEventLike): boolean => {
      const session = moveSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return false;

      session.latestX = canvasX;
      session.latestY = canvasY;
      if (session.cancelled) return true;

      scheduleMovePreview();
      return true;
    },
    [scheduleMovePreview]
  );

  const handleMovePointerUp = useCallback(
    (canvasX: number, canvasY: number, event: MovePointerEventLike): boolean => {
      const session = moveSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return false;

      moveSessionRef.current = null;
      clearPreviewRaf();
      session.latestX = canvasX;
      session.latestY = canvasY;
      if (event.type === 'pointercancel' || event.type === 'lostpointercapture') {
        session.cancelled = true;
        discardCapturedStrokeHistory();
        resetSessionToBase(session);
        logMoveSelectionPerfDiag('session-cancel', {
          sessionId: session.sessionId,
          reason: event.type,
        });
        return true;
      }
      finalizeMoveSession(session, canvasX, canvasY);
      return true;
    },
    [clearPreviewRaf, discardCapturedStrokeHistory, finalizeMoveSession, resetSessionToBase]
  );

  const finalizeFloatingSelectionSession = useCallback(
    (reason = 'external'): void => {
      const session = moveSessionRef.current;
      if (session && session.mode === 'selection') {
        moveSessionRef.current = null;
        clearPreviewRaf();
        session.cancelled = true;
        useSelectionStore.getState().cancelMove();
        resetSessionToBase(session);
      }

      const finalized = finalizeFloatingSelectionSessionStore(reason);
      if (!finalized) {
        compositeAndRender();
        return;
      }

      // Transform sessions are already committed to layer pixels at apply-time.
      // Re-merging base+floating here can introduce secondary seams/refill artifacts.
      if (finalized.ownerTool === 'transform') {
        compositeAndRender();
        return;
      }

      const renderer = layerRendererRef.current;
      const layer = renderer?.getLayer(finalized.layerId);
      if (!layer) {
        compositeAndRender();
        return;
      }

      const merged = mergeFloatingSessionToLayer({
        layerCtx: layer.ctx,
        baseImage: finalized.baseImage,
        floatingImage: finalized.floatingImage,
        offsetX: finalized.offsetX,
        offsetY: finalized.offsetY,
      });
      if (!merged) {
        invalidateFloatingSelectionSessionStore('move-finalize-merge-failed');
        compositeAndRender();
        return;
      }

      markLayerDirty(finalized.layerId);
      updateThumbnail(finalized.layerId);
      compositeAndRender();
    },
    [
      clearPreviewRaf,
      compositeAndRender,
      layerRendererRef,
      markLayerDirty,
      resetSessionToBase,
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
