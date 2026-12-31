import { transformWriter } from './transformWriter';
import {
  observeInteraction,
  inputBlocked,
  documentTarget,
  sameDocument,
  requireDocumentRecovery,
} from '@/document/transactions';
import { StaleTransformSource } from './transformSourceLease';
import { createTransformSources } from './gpuTransformSessionSource';
import {
  prepareTransformSelection,
  publishTransformSelection,
  summarizeAlphaSource,
} from './transformSelection';
import { useEffect, useCallback, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { useHistoryStore, createHistoryEntryId } from '@/stores/history';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import type { ToastVariant } from '@/stores/toast';
import { floatingEditSessionStore } from '../floatingEdit/public';
import { useSelectionStore } from '@/stores/selection';
import type { GpuTransformRenderParams } from '@/gpu';
import type {
  TransformBounds,
  TransformSelectionProfile,
  TransformSessionState,
} from '@/types/transform';
import type { LayerRenderer } from '@/utils/layerRenderer';
import {
  clampBoundsToCanvas,
  computeQuadCenter,
  createDefaultWarpStateFromQuad,
  createQuadFromBounds,
  createTransformSnapshot,
} from '../transformMath';
import { isGpuTransformDiagEnabled, logGpuTransformDiag } from '../transformGpuDiag';

import { buildWarpMesh, type WarpMesh } from '../warpMesh';
import {
  cloneImageData,
  computeAlphaBounds,
  createLocalFloatingSelectionOwner,
  hasAnyPixelDifference,
  unionBounds,
} from './freeTransformImageUtils';
import {
  isIdentityQuadForBounds,
  isNoOpTransformSession,
  resolveSelectionTransformProfile,
  resolveTransformSelectionMask,
  shouldUseWarpRender,
} from './freeTransformSessionUtils';
import {
  buildGpuTransformSessionDiagPayload,
  cloneSelectionSnapshot,
} from './freeTransformSessionStateUtils';
import type {
  TransformCommitTransaction,
  FreeTransformGpuCommitPayload,
  OpenSessionOptions,
  TransformLayerSource,
} from './types';
import type { EditableTarget } from './freeTransformTargetUtils';
import {
  beginFloatingSelectionTransformHandoff,
  type FloatingSelectionTransformHandoff,
} from '../moveTool/floatingSelectionTransformHandoff';

interface UseFreeTransformSessionControllerParams {
  currentTool: ToolType;
  setTool: (tool: ToolType) => void;
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layers: Layer[];
  width: number;
  height: number;
  gpuDisplayActive: boolean;
  layerRendererRef: RefObject<LayerRenderer | null>;
  sourceMapRef: MutableRefObject<Map<string, TransformLayerSource>>;
  sessionRef: MutableRefObject<TransformSessionState | null>;
  prevToolRef: MutableRefObject<ToolType | null>;
  onBeforeCanvasMutation?: (reason?: string) => void;
  pushToast: (
    message: string,
    options?: { variant?: ToastVariant; durationMs?: number }
  ) => unknown;
  t: (key: string) => string;
  setSession: (session: TransformSessionState | null) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markDocumentDirty: () => void;
  updateThumbnail: (layerId: string) => void;
  applyPreview: (target: TransformSessionState, quality?: 'preview' | 'commit') => boolean;
  scheduleGpuPreview: (target: TransformSessionState) => void;
  applyPreviewCpu: (
    target: TransformSessionState,
    quality?: 'preview' | 'commit',
    options?: { precomputedWarpMesh?: WarpMesh }
  ) => boolean;
  canUseGpuProjectivePath: (target: TransformSessionState, requireCommit: boolean) => boolean;
  cancelScheduledCpuPreview: () => void;
  cancelScheduledGpuPreview: () => void;
  clearSession: () => void;
  notifyGpuFallback: (reason: string, error?: unknown) => void;
  restoreSource: () => void;
  resolveGpuTransformLayerPayload: (
    target: TransformSessionState,
    layerId: string,
    quality: 'preview' | 'commit'
  ) => { transform: GpuTransformRenderParams; baseLayerCanvas: HTMLCanvasElement | null } | null;
  commitGpuTransform?: (params: FreeTransformGpuCommitPayload) => Promise<boolean>;
  transformGpuSelectionMask?: (params: {
    selectionMask: ImageData;
    transform: GpuTransformRenderParams;
  }) => ImageData | null;
  restoreFloatingSelectionSession?: (handoff: FloatingSelectionTransformHandoff) => boolean;
  renderFloatingSelectionSession?: (handoff: FloatingSelectionTransformHandoff) => boolean;
  releaseFloatingSelectionSession?: (handoff: FloatingSelectionTransformHandoff) => boolean;
  preparePendingSource?: (id: string) => Promise<void> | void;
  resolveTargets: (selected?: boolean) => EditableTarget[];
}

export function useFreeTransformSessionController({
  currentTool,
  setTool,
  activeLayerId,
  selectedLayerIds,
  layers,
  width,
  height,
  gpuDisplayActive,
  layerRendererRef,
  sourceMapRef,
  sessionRef,
  prevToolRef,
  onBeforeCanvasMutation,
  pushToast,
  t,
  setSession,
  markLayerDirty,
  compositeAndRender,
  markDocumentDirty,
  updateThumbnail,
  applyPreview,
  scheduleGpuPreview,
  applyPreviewCpu,
  canUseGpuProjectivePath,
  cancelScheduledCpuPreview,
  cancelScheduledGpuPreview,
  clearSession,
  notifyGpuFallback,
  restoreSource,
  resolveGpuTransformLayerPayload,
  commitGpuTransform,
  transformGpuSelectionMask,
  restoreFloatingSelectionSession,
  renderFloatingSelectionSession,
  releaseFloatingSelectionSession,
  preparePendingSource,
  resolveTargets,
}: UseFreeTransformSessionControllerParams) {
  const pushTransform = useHistoryStore((state) => state.pushTransform);
  const finalizePromiseRef = useRef<Promise<boolean> | null>(null);

  useEffect(() => observeInteraction('transform', () => !!sessionRef.current), [sessionRef]);
  const openSession = useCallback(
    (options?: OpenSessionOptions): boolean => {
      logGpuTransformDiag('FreeTransform', 'openSession:start', {
        currentTool,
        activeLayerId,
        selectedLayerCount: selectedLayerIds.length,
        totalLayerCount: layers.length,
        skipSetTool: options?.skipSetTool ?? false,
        gpuDisplayActive,
      });
      if (!gpuDisplayActive) {
        pushToast(t('transform.toast.gpuUnavailable'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'gpu-display-inactive',
        });
        return false;
      }
      if (sessionRef.current) return true;
      if (inputBlocked()) return false;

      const selectionState = useSelectionStore.getState();
      const targets = resolveTargets(
        (!selectionState.hasSelection || !!selectionState.selectionMask) &&
          !selectionState.selectionMaskPending &&
          floatingEditSessionStore.peek()?.ownerTool !== 'move'
      );
      if (targets.length <= 0) {
        pushToast(t('transform.toast.noEditableTarget'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', { reason: 'no-editable-target' });
        return false;
      }

      if (selectionState.selectionMaskPending) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'selection-mask-pending',
        });
        return false;
      }
      const selectionProfile: TransformSelectionProfile = selectionState.hasSelection
        ? resolveSelectionTransformProfile(selectionState)
        : 'hard-rect';
      const transformSelectionMask = resolveTransformSelectionMask(
        selectionState,
        selectionProfile
      );
      const selectionAtEntry = selectionState.createSnapshot();
      const targetLayerId = targets.length === 1 ? targets[0]?.id : null;
      const transformHandoff = targetLayerId
        ? beginFloatingSelectionTransformHandoff(targetLayerId, selectionAtEntry)
        : null;
      if (floatingEditSessionStore.peek()?.ownerTool === 'move' && !transformHandoff) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'floating-selection-handoff-unavailable',
        });
        return false;
      }

      let sourceBounds: TransformBounds | null = null;
      if (transformHandoff) {
        sourceBounds = transformHandoff.currentBounds;
      } else if (selectionState.hasSelection && transformSelectionMask) {
        const maskDrivenBounds = computeAlphaBounds(transformSelectionMask);
        if (maskDrivenBounds) {
          sourceBounds = clampBoundsToCanvas(maskDrivenBounds, width, height);
        } else if (selectionState.bounds) {
          sourceBounds = clampBoundsToCanvas(
            {
              x: selectionState.bounds.x,
              y: selectionState.bounds.y,
              width: selectionState.bounds.width,
              height: selectionState.bounds.height,
            },
            width,
            height
          );
        }
      } else {
        for (const target of targets) {
          sourceBounds = unionBounds(sourceBounds, computeAlphaBounds(target.beforeImage));
        }
      }

      if (!sourceBounds || sourceBounds.width <= 0 || sourceBounds.height <= 0) {
        if (transformHandoff) restoreFloatingSelectionSession?.(transformHandoff);
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', { reason: 'empty-source-bounds' });
        return false;
      }

      sourceMapRef.current = createTransformSources(
        targets,
        sourceBounds,
        transformSelectionMask,
        transformHandoff,
        selectionState.selectionMaskBuildId
      );
      if (isGpuTransformDiagEnabled()) {
        logGpuTransformDiag('FreeTransform', 'openSession:source-map-stats', {
          sourceBounds,
          selection: summarizeAlphaSource(transformSelectionMask),
          targets: Array.from(sourceMapRef.current.entries()).map(([layerId, sourceEntry]) => ({
            layerId,
            before: sourceEntry.readOnly ? null : summarizeAlphaSource(sourceEntry.beforeImage),
            base: summarizeAlphaSource(sourceEntry.baseImage),
            floating: summarizeAlphaSource(sourceEntry.floatingImage),
            hasGpuSourceCanvas: !!sourceEntry.gpuSourceCanvas,
            gpuSourceCanvasSize: sourceEntry.gpuSourceCanvas
              ? {
                  width: sourceEntry.gpuSourceCanvas.width,
                  height: sourceEntry.gpuSourceCanvas.height,
                }
              : null,
            gpuSourceTextureOrigin: sourceEntry.gpuSourceTextureOrigin,
            floatingSessionId: sourceEntry.floatingSessionId,
          })),
        });
      }
      const quad = createQuadFromBounds(sourceBounds);
      const warp = createDefaultWarpStateFromQuad(quad);
      const pivot = computeQuadCenter(quad);
      const snapshot = createTransformSnapshot({
        quad,
        warp,
        warpControlPoints: warp.anchors,
        pivot,
        modeLock: 'auto',
      });
      const entryTool =
        currentTool === 'transform' ? (prevToolRef.current ?? 'brush') : currentTool;
      prevToolRef.current = entryTool;

      const nextSession: TransformSessionState = {
        sessionId: createHistoryEntryId('transform-session'),
        targetLayerIds: targets.map((target) => target.id),
        sourceBounds,
        quad,
        warp,
        warpControlPoints: warp.anchors,
        pivot,
        modeLock: 'auto',
        linkEnabled: true,
        undoStack: [snapshot],
        redoStack: [],
        selectionProfile,
        originalSelection: selectionState.hasSelection ? selectionAtEntry : undefined,
        selectionBefore: selectionState.hasSelection
          ? {
              hasSelection: selectionState.hasSelection,
              selectionMask: transformSelectionMask,
              selectionMaskPending: false,
              selectionPath: selectionState.selectionPath,
              bounds: selectionState.bounds,
              marchingAntsOutline: selectionState.marchingAntsOutline,
            }
          : null,
        entryTool: entryTool ?? 'brush',
      };

      sessionRef.current = nextSession;
      setSession(nextSession);
      logGpuTransformDiag('FreeTransform', 'openSession:created', {
        ...buildGpuTransformSessionDiagPayload(nextSession),
        sourceBounds: nextSession.sourceBounds,
      });
      if (transformHandoff && canUseGpuProjectivePath(nextSession, false)) {
        // Finish the move-to-transform handoff on the next presentation frame.
        // This prevents a pending move frame from overwriting the first transform preview.
        scheduleGpuPreview(nextSession);
      } else {
        applyPreview(nextSession);
        for (const source of sourceMapRef.current.values()) source.lease?.acceptOwnWrite();
      }

      if (!options?.skipSetTool && currentTool !== 'transform') {
        setTool('transform');
      }
      return true;
    },
    [
      activeLayerId,
      applyPreview,
      canUseGpuProjectivePath,
      currentTool,
      gpuDisplayActive,
      height,
      layers.length,
      onBeforeCanvasMutation,
      prevToolRef,
      pushToast,
      restoreFloatingSelectionSession,
      resolveTargets,
      scheduleGpuPreview,
      selectedLayerIds.length,
      sessionRef,
      setSession,
      setTool,
      sourceMapRef,
      t,
      width,
    ]
  );

  const commitSession = useCallback(
    (options?: { restorePreviousTool?: boolean }): Promise<boolean> => {
      if (finalizePromiseRef.current) return finalizePromiseRef.current;
      const operation = (async (): Promise<boolean> => {
        const origin = documentTarget();
        let writer: ReturnType<typeof transformWriter> = null;
        let reachedCommitPoint = false;
        let transaction: TransformCommitTransaction | undefined;
        let cpuWrite = false;
        const commitRenderer = layerRendererRef.current;
        const checkpoint: NonNullable<FreeTransformGpuCommitPayload['checkpoint']> = {};
        try {
          const current = sessionRef.current;
          const renderer = layerRendererRef.current;
          if (!current || !renderer) {
            logGpuTransformDiag('FreeTransform', 'commitSession:fail', {
              reason: 'session-or-renderer-missing',
            });
            return false;
          }
          logGpuTransformDiag('FreeTransform', 'commitSession:request');
          cancelScheduledGpuPreview();
          cancelScheduledCpuPreview();
          const useWarp = shouldUseWarpRender(current);
          const isNoOpCommit = isNoOpTransformSession(current);
          const canUseGpuCommit = canUseGpuProjectivePath(current, true);
          let mesh: ReturnType<typeof buildWarpMesh> | undefined;
          const cpuCommitWarpMesh = () =>
            useWarp
              ? (mesh ??= buildWarpMesh({
                  warp: current.warp,
                  sourceBounds: current.sourceBounds,
                  subdivisionsX: 48,
                  subdivisionsY: 48,
                }))
              : undefined;
          let committedGpuTransform: GpuTransformRenderParams | null = null;
          logGpuTransformDiag('FreeTransform', 'commitSession:start', {
            useWarp,
            isNoOpCommit,
            canUseGpuCommit,
            ...buildGpuTransformSessionDiagPayload(current),
          });

          const handoffEntries = Array.from(sourceMapRef.current.values()).filter(
            (entry) => entry.transformHandoff !== null
          );
          const handoffEntry = handoffEntries[0]?.transformHandoff ?? null;
          if (isNoOpCommit && !handoffEntry) {
            const selectionBefore = current.originalSelection ?? current.selectionBefore;
            const readOnly = [...sourceMapRef.current.values()].every((source) => source.readOnly);
            if (readOnly) {
              clearSession();
              compositeAndRender();
              const previous = (current.entryTool as ToolType | null) ?? prevToolRef.current;
              if ((options?.restorePreviousTool ?? true) && currentTool === 'transform' && previous)
                setTool(previous);
              logGpuTransformDiag('FreeTransform', 'commitSession:success-noop-short-circuit', {
                readOnly: true,
              });
              return true;
            }
            if (selectionBefore) {
              useSelectionStore.getState().applySnapshot(cloneSelectionSnapshot(selectionBefore));
            }
            let wroteSharedSession = false;
            if (
              selectionBefore?.hasSelection &&
              selectionBefore.selectionMask &&
              current.targetLayerIds.length === 1
            ) {
              const layerId = current.targetLayerIds[0];
              const sourceEntry = layerId ? sourceMapRef.current.get(layerId) : null;
              if (layerId && sourceEntry?.gpuSourceCanvas) {
                if (sourceEntry.floatingSessionId) {
                  wroteSharedSession = true;
                } else {
                  const owner = createLocalFloatingSelectionOwner({
                    sourceImage: sourceEntry.beforeImage,
                    selectionMask: selectionBefore.selectionMask,
                    sourceBounds: current.sourceBounds,
                  });
                  const revision = useSelectionStore.getState().selectionMaskBuildId;
                  floatingEditSessionStore.upsert({
                    layerId,
                    sourceBounds: current.sourceBounds,
                    mask: owner.mask,
                    floatingCanvas: owner.floatingCanvas,
                    offsetX: 0,
                    offsetY: 0,
                    ownerTool: 'transform',
                    canvasWidth: sourceEntry.beforeImage.width,
                    canvasHeight: sourceEntry.beforeImage.height,
                    revision,
                  });
                  wroteSharedSession = true;
                }
              }
            }
            if (!wroteSharedSession) {
              floatingEditSessionStore.clear();
            }
            const restorePreviousTool = options?.restorePreviousTool ?? true;
            const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
            const writable = current.targetLayerIds.filter(
              (id) => !sourceMapRef.current.get(id)?.readOnly
            );
            for (const id of writable) {
              const source = sourceMapRef.current.get(id);
              if (source?.cpuOnly) renderer.setLayerImageData(id, source.beforeImage);
            }
            clearSession();
            if (writable.length) markLayerDirty(writable);
            compositeAndRender();
            if (restorePreviousTool && currentTool === 'transform' && entryTool) {
              setTool(entryTool);
            }
            logGpuTransformDiag('FreeTransform', 'commitSession:success-noop-short-circuit', {
              restorePreviousTool,
              restoredTool: restorePreviousTool && currentTool === 'transform' ? entryTool : null,
              ...buildGpuTransformSessionDiagPayload(current),
            });
            return true;
          }

          const prepareSelection = (geometry: GpuTransformRenderParams | null) =>
            prepareTransformSelection(
              current,
              geometry,
              useWarp,
              cpuCommitWarpMesh,
              transformGpuSelectionMask,
              notifyGpuFallback
            );
          const singleId = current.targetLayerIds[0];
          writer = transformWriter(
            origin,
            singleId ?? '',
            () => layerRendererRef.current === renderer && sessionRef.current === current
          );
          if (!writer) return false;
          const entries = new Map(sourceMapRef.current);
          const valid = () =>
            sameDocument(origin) &&
            sessionRef.current === current &&
            layerRendererRef.current === renderer &&
            current.targetLayerIds.every((id) => {
              const source = entries.get(id);
              return (
                !!source &&
                source === sourceMapRef.current.get(id) &&
                (!source.lease || source.lease.current())
              );
            });
          const assertCurrent = () => {
            if (!valid()) throw new StaleTransformSource('Transform target changed');
          };
          assertCurrent();
          for (const [id, source] of entries) {
            if (!source.readOnly) continue;
            const pending = preparePendingSource?.(id);
            if (pending) {
              await pending;
              assertCurrent();
            }
          }
          const payload =
            canUseGpuCommit && commitGpuTransform && singleId
              ? resolveGpuTransformLayerPayload(current, singleId, 'commit')
              : null;
          const selectionStart = performance.now();
          let selectionAfter = prepareSelection(payload?.transform ?? null);
          logGpuTransformDiag('FreeTransform', 'commitSession:mask-ready', {
            durationMs: performance.now() - selectionStart,
          });
          if (
            payload &&
            current.selectionBefore?.selectionMask &&
            typeof window !== 'undefined' &&
            Reflect.get(window, '__compareGpuTransformMask')
          ) {
            const start = performance.now();
            try {
              const { compareTransformMask } =
                await import('@/gpu/layers/gpuSelectionMaskTransform');
              const result = await compareTransformMask(
                current.selectionBefore.selectionMask,
                payload.transform,
                selectionAfter?.selectionMask ?? null
              );
              logGpuTransformDiag('FreeTransform', 'commitSession:gpu-mask-comparison', {
                ...result,
                durationMs: performance.now() - start,
              });
            } catch (error) {
              notifyGpuFallback('gpu-mask-comparison-failed', error);
            }
            assertCurrent();
          }
          const group =
            current.targetLayerIds.length > 1 && payload?.transform.ownedGpuSource
              ? current.targetLayerIds.map((id) => {
                  const item = resolveGpuTransformLayerPayload(current, id, 'commit');
                  if (!item?.transform.ownedGpuSource)
                    throw new Error('Incomplete transform group');
                  return item.transform;
                })
              : undefined;
          if (payload?.transform.ownedGpuSource && singleId) {
            transaction = {
              entryId: createHistoryEntryId('transform'),
              selectionBounds: selectionAfter?.bounds,
              leases: new Map([...entries].map(([id, source]) => [id, source.lease])),
              isCurrent: valid,
              prepareCpu() {
                assertCurrent();
                for (const entry of entries.values()) void entry.beforeImage;
                cpuWrite = true;
              },
            };
          } else cpuWrite = !handoffEntry;
          if (canUseGpuCommit && commitGpuTransform) {
            const layerId = current.targetLayerIds[0];
            if (layerId) {
              const original = handoffEntry?.originalSourceBounds;
              const committed =
                payload &&
                (await commitGpuTransform({
                  checkpoint: handoffEntry ? checkpoint : undefined,
                  transaction,
                  group,
                  layerId,
                  transform: payload.transform,
                  baseLayerCanvas: payload.baseLayerCanvas,
                  historyEntryId: handoffEntry?.historyEntryId,
                  historySnapshotMode: handoffEntry?.historySnapshotMode,
                  additionalAffectedRect: original
                    ? {
                        left: original.x,
                        top: original.y,
                        right: original.x + original.width,
                        bottom: original.y + original.height,
                      }
                    : undefined,
                  borrowedSourceId: handoffEntry?.sourceId,
                  selectionMask: current.selectionBefore?.selectionMask ?? null,
                  finalizeHistoryEntry: !!handoffEntry?.historyEntryId,
                }));
              assertCurrent();
              if (committed && payload) {
                committedGpuTransform = payload.transform;
              }
              if (!committed && handoffEntry) {
                await checkpoint.rollback?.();
                if (
                  renderFloatingSelectionSession &&
                  !renderFloatingSelectionSession(handoffEntry)
                ) {
                  return false;
                }
                if (!restoreFloatingSelectionSession?.(handoffEntry)) return false;
                clearSession();
                return false;
              }
              if (!committed) {
                transaction?.prepareCpu();
                if (payload) selectionAfter = prepareSelection(null);
                notifyGpuFallback('gpu-transform-commit-fallback');
                logGpuTransformDiag('FreeTransform', 'commitSession:gpu-fallback-to-cpu', {
                  layerId,
                  ...buildGpuTransformSessionDiagPayload(current),
                });
                if (
                  !applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh() })
                )
                  throw new StaleTransformSource('CPU transform target unavailable');
              }
            } else {
              logGpuTransformDiag('FreeTransform', 'commitSession:cpu-commit', {
                reason: 'missing-layer-id',
                ...buildGpuTransformSessionDiagPayload(current),
              });
              if (!applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh() }))
                throw new StaleTransformSource('CPU transform target unavailable');
            }
          } else if (handoffEntry) {
            if (renderFloatingSelectionSession && !renderFloatingSelectionSession(handoffEntry)) {
              return false;
            }
            if (!restoreFloatingSelectionSession?.(handoffEntry)) return false;
            clearSession();
            return false;
          } else {
            logGpuTransformDiag('FreeTransform', 'commitSession:cpu-commit', {
              reason: canUseGpuCommit ? 'missing-gpu-commit-callback' : 'gpu-commit-unavailable',
              ...buildGpuTransformSessionDiagPayload(current),
            });
            if (!applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh() }))
              throw new StaleTransformSource('CPU transform target unavailable');
          }

          if (transaction?.result && singleId) {
            const result = transaction.result;
            assertCurrent();
            if (!group) publishTransformSelection(singleId, selectionAfter, renderer);
            else if (selectionAfter) useSelectionStore.getState().applySnapshot(selectionAfter);
            result.publish();
            pushTransform({
              entryId: transaction.entryId,
              snapshotMode: 'gpu',
              layers: current.targetLayerIds.map((layerId, index) => ({
                layerId,
                gpuOnly: true as const,
                historyId: group ? transaction!.entryId + '/' + index : transaction!.entryId,
              })),
              selectionBefore: current.originalSelection ?? current.selectionBefore ?? undefined,
              selectionAfter,
            });
            writer.finish();
            reachedCommitPoint = true;
            result.track();
            markDocumentDirty();
            clearSession();
            // commitTransform already advanced GPU content generations.
            compositeAndRender();
            const previous = current.entryTool as ToolType | null;
            if ((options?.restorePreviousTool ?? true) && currentTool === 'transform' && previous)
              setTool(previous);
            logGpuTransformDiag('FreeTransform', 'commitSession:success', {
              mode: 'gpu',
              tiles: result.tiles.length,
            });
            for (const id of current.targetLayerIds) updateThumbnail(id);
            return true;
          }
          const collectHistoryLayers = (): Array<{
            layerId: string;
            beforeImage: ImageData;
            afterImage?: ImageData;
          }> => {
            const layersSnapshot: Array<{
              layerId: string;
              beforeImage: ImageData;
              afterImage?: ImageData;
            }> = [];
            for (const layerId of current.targetLayerIds) {
              const sourceEntry = sourceMapRef.current.get(layerId);
              const beforeImage = sourceEntry?.beforeImage;
              const afterImage = renderer.getLayerImageData(layerId);
              if (!beforeImage || !afterImage) throw new Error('Incomplete transform history');
              layersSnapshot.push({ layerId, beforeImage, afterImage });
            }
            return layersSnapshot;
          };

          let historyLayers = collectHistoryLayers();
          const expectPixelMutation =
            useWarp || !isIdentityQuadForBounds(current.quad, current.sourceBounds);
          if (committedGpuTransform && expectPixelMutation && current.targetLayerIds.length === 1) {
            const layerId = current.targetLayerIds[0];
            const sourceEntry = layerId ? sourceMapRef.current.get(layerId) : null;
            const committedLayer = layerId
              ? historyLayers.find((entry) => entry.layerId === layerId)?.afterImage
              : null;
            const beforeImage = sourceEntry?.beforeImage;
            if (
              beforeImage &&
              committedLayer &&
              !hasAnyPixelDifference(beforeImage, committedLayer)
            ) {
              notifyGpuFallback('gpu-transform-commit-noop-fallback');
              logGpuTransformDiag('FreeTransform', 'commitSession:gpu-noop-fallback-to-cpu', {
                layerId,
                ...buildGpuTransformSessionDiagPayload(current),
              });
              selectionAfter = prepareSelection(null);
              if (!applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh() }))
                throw new StaleTransformSource('CPU transform target unavailable');
              committedGpuTransform = null;
              historyLayers = collectHistoryLayers();
            }
          }
          if (historyLayers.length <= 0) {
            logGpuTransformDiag('FreeTransform', 'commitSession:fail', {
              reason: 'no-history-layers',
              ...buildGpuTransformSessionDiagPayload(current),
            });
            return false;
          }

          if (selectionAfter) useSelectionStore.getState().applySnapshot(selectionAfter);
          if (
            !handoffEntry &&
            selectionAfter?.hasSelection &&
            selectionAfter.selectionMask &&
            current.targetLayerIds.length === 1
          ) {
            const layerId = current.targetLayerIds[0]!;
            const committedLayer = historyLayers.find(
              (entry) => entry.layerId === layerId
            )?.afterImage;
            if (committedLayer && selectionAfter.bounds) {
              const owner = createLocalFloatingSelectionOwner({
                sourceImage: committedLayer,
                selectionMask: selectionAfter.selectionMask,
                sourceBounds: selectionAfter.bounds,
              });
              floatingEditSessionStore.upsert({
                layerId,
                sourceBounds: selectionAfter.bounds,
                mask: owner.mask,
                floatingCanvas: owner.floatingCanvas,
                offsetX: 0,
                offsetY: 0,
                ownerTool: 'transform',
                canvasWidth: committedLayer.width,
                canvasHeight: committedLayer.height,
                revision: useSelectionStore.getState().selectionMaskBuildId,
              });
            } else {
              floatingEditSessionStore.clear();
            }
          } else if (!handoffEntry) {
            floatingEditSessionStore.clear();
          }

          const historySelectionBefore =
            handoffEntry?.selectionBefore ?? current.originalSelection ?? current.selectionBefore;
          if (handoffEntry?.cpuBeforeImage && historyLayers.length === 1) {
            historyLayers[0] = {
              ...historyLayers[0]!,
              beforeImage: cloneImageData(handoffEntry.cpuBeforeImage),
            };
          }
          pushTransform({
            entryId: handoffEntry?.historyEntryId ?? createHistoryEntryId('transform'),
            snapshotMode: handoffEntry?.historySnapshotMode,
            layers: historyLayers,
            selectionBefore: historySelectionBefore ?? undefined,
            selectionAfter,
          });
          writer.finish();
          reachedCommitPoint = true;
          checkpoint.publish?.();
          checkpoint.release?.();
          markDocumentDirty();

          const restorePreviousTool = options?.restorePreviousTool ?? true;
          const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
          if (handoffEntry) {
            releaseFloatingSelectionSession?.(handoffEntry);
          }
          clearSession();
          if (restorePreviousTool && currentTool === 'transform' && entryTool) {
            setTool(entryTool);
          }
          for (const layerId of current.targetLayerIds) updateThumbnail(layerId);
          logGpuTransformDiag('FreeTransform', 'commitSession:success', {
            restorePreviousTool,
            restoredTool: restorePreviousTool && currentTool === 'transform' ? entryTool : null,
            historyLayerCount: historyLayers.length,
            ...buildGpuTransformSessionDiagPayload(current),
          });
          return true;
        } catch (error) {
          if (!sameDocument(origin)) {
            if (origin.docId === documentTarget().docId) requireDocumentRecovery(documentTarget());
            return false;
          }
          if (error instanceof StaleTransformSource && !reachedCommitPoint) {
            await transaction?.result?.rollback();
            if (cpuWrite && commitRenderer && layerRendererRef.current === commitRenderer) {
              const restored: string[] = [];
              for (const [id, source] of sourceMapRef.current) {
                if (!source.lease?.ownsPixels()) continue;
                commitRenderer.setLayerImageData(id, source.beforeImage);
                restored.push(id);
              }
              if (restored.length) markLayerDirty(restored);
            }
            const previous = sessionRef.current?.entryTool as ToolType | null;
            notifyGpuFallback('stale-transform-source', error);
            clearSession();
            if ((options?.restorePreviousTool ?? true) && currentTool === 'transform' && previous)
              setTool(previous);
            compositeAndRender();
            return false;
          }
          const failedHandoff = Array.from(sourceMapRef.current.values()).find(
            (entry) => entry.transformHandoff !== null
          )?.transformHandoff;
          if (!failedHandoff && !reachedCommitPoint && (transaction?.result || cpuWrite)) {
            const failed = sessionRef.current;
            if (transaction?.result) await transaction.result.rollback();
            else
              for (const [id, source] of sourceMapRef.current)
                if (
                  layerRendererRef.current === commitRenderer &&
                  (!source.lease || source.lease.ownsPixels())
                )
                  commitRenderer?.setLayerImageData(id, source.beforeImage);
            if (failed) {
              floatingEditSessionStore.clear();
              useSelectionStore
                .getState()
                .applySnapshot(failed.originalSelection ?? failed.selectionBefore);
              markLayerDirty(failed.targetLayerIds);
              clearSession();
              compositeAndRender();
            }
          }
          if (failedHandoff && !reachedCommitPoint) {
            await checkpoint.rollback?.();
            if (sessionRef.current?.originalSelection)
              useSelectionStore.getState().applySnapshot(sessionRef.current.originalSelection);
            renderFloatingSelectionSession?.(failedHandoff);
            if (restoreFloatingSelectionSession?.(failedHandoff)) {
              clearSession();
              compositeAndRender();
            }
          }
          notifyGpuFallback('gpu-transform-commit-exception', error);
          logGpuTransformDiag('FreeTransform', 'commitSession:fail', {
            reason: 'exception',
            error: error instanceof Error ? error.message : String(error),
          });
          if (reachedCommitPoint) {
            clearSession();
            return true;
          }
          return false;
        } finally {
          writer?.abort();
        }
      })();
      finalizePromiseRef.current = operation;
      const clearFinalizeGate = () => {
        if (finalizePromiseRef.current === operation) finalizePromiseRef.current = null;
      };
      void operation.then(clearFinalizeGate, clearFinalizeGate);
      return operation;
    },
    [
      applyPreviewCpu,
      canUseGpuProjectivePath,
      cancelScheduledCpuPreview,
      cancelScheduledGpuPreview,
      clearSession,
      commitGpuTransform,
      compositeAndRender,
      currentTool,
      layerRendererRef,
      markDocumentDirty,
      markLayerDirty,
      notifyGpuFallback,
      preparePendingSource,
      prevToolRef,
      pushTransform,
      resolveGpuTransformLayerPayload,
      sessionRef,
      setTool,
      sourceMapRef,
      transformGpuSelectionMask,
      releaseFloatingSelectionSession,
      renderFloatingSelectionSession,
      restoreFloatingSelectionSession,
      updateThumbnail,
    ]
  );

  const cancelSession = useCallback(
    (options?: { restorePreviousTool?: boolean }): boolean => {
      if (finalizePromiseRef.current) return false;
      const current = sessionRef.current;
      if (!current) return false;
      logGpuTransformDiag('FreeTransform', 'cancelSession:start', {
        restorePreviousTool: options?.restorePreviousTool ?? true,
        ...buildGpuTransformSessionDiagPayload(current),
      });
      const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
      const restorePreviousTool = options?.restorePreviousTool ?? true;
      const hasTransformHandoff = Array.from(sourceMapRef.current.values()).some(
        (entry) => entry.transformHandoff !== null
      );
      if (hasTransformHandoff) {
        const handoff = Array.from(sourceMapRef.current.values()).find(
          (entry) => entry.transformHandoff !== null
        )?.transformHandoff;
        if (handoff) {
          if (renderFloatingSelectionSession && !renderFloatingSelectionSession(handoff)) {
            return false;
          }
          if (!restoreFloatingSelectionSession?.(handoff)) return false;
        }
      } else {
        restoreSource();
      }
      clearSession();
      if (hasTransformHandoff) compositeAndRender();
      if (restorePreviousTool && currentTool === 'transform' && entryTool) {
        setTool(entryTool);
      }
      logGpuTransformDiag('FreeTransform', 'cancelSession:success', {
        restoredTool: restorePreviousTool && currentTool === 'transform' ? entryTool : null,
      });
      return true;
    },
    [
      clearSession,
      compositeAndRender,
      currentTool,
      prevToolRef,
      restoreFloatingSelectionSession,
      renderFloatingSelectionSession,
      restoreSource,
      sourceMapRef,
      sessionRef,
      setTool,
    ]
  );

  return {
    cancelSession,
    commitSession,
    openSession,
  };
}
