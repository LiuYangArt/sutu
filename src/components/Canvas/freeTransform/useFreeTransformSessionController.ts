import { useCallback, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { useHistoryStore, createHistoryEntryId } from '@/stores/history';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import type { ToastVariant } from '@/stores/toast';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  peekFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useSelectionStore, type SelectionPoint, type SelectionSnapshot } from '@/stores/selection';
import { traceMaskToPaths } from '@/utils/selectionAlgorithms';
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
import { transformSelectionMaskWarp } from '../warpRasterizer';
import { buildWarpMesh, type WarpMesh } from '../warpMesh';
import {
  cloneImageData,
  computeAlphaBounds,
  createLocalFloatingSelectionOwner,
  hasAnyPixelDifference,
  maskBounds,
  splitImageBySelectionMask,
  transformSelectionMaskProjective,
  unionBounds,
} from './freeTransformImageUtils';
import {
  isIdentityQuadForBounds,
  isNoOpTransformSession,
  resolveTransformSelectionMask,
  resolveTransformSelectionProfile,
  shouldUseWarpRender,
} from './freeTransformSessionUtils';
import {
  buildGpuTransformSessionDiagPayload,
  cloneSelectionSnapshot,
} from './freeTransformSessionStateUtils';
import type {
  FreeTransformGpuCommitPayload,
  OpenSessionOptions,
  TransformLayerSource,
} from './types';
import type { EditableTarget } from './freeTransformTargetUtils';
import {
  beginFloatingSelectionTransformHandoff,
  type FloatingSelectionTransformHandoff,
} from '../moveTool/floatingSelectionTransformHandoff';

function summarizeAlphaSource(imageData: ImageData | null | undefined): {
  width: number;
  height: number;
  alphaPixels: number;
  alphaSum: number;
  maxAlpha: number;
  bounds: TransformBounds | null;
} | null {
  if (!imageData) return null;
  let alphaPixels = 0;
  let alphaSum = 0;
  let maxAlpha = 0;
  for (let i = 3; i < imageData.data.length; i += 4) {
    const alpha = imageData.data[i] ?? 0;
    if (alpha <= 0) continue;
    alphaPixels += 1;
    alphaSum += alpha;
    maxAlpha = Math.max(maxAlpha, alpha);
  }
  return {
    width: imageData.width,
    height: imageData.height,
    alphaPixels,
    alphaSum,
    maxAlpha,
    bounds: computeAlphaBounds(imageData),
  };
}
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
  resolveTargets: () => EditableTarget[];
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
  resolveTargets,
}: UseFreeTransformSessionControllerParams) {
  const pushTransform = useHistoryStore((state) => state.pushTransform);
  const finalizePromiseRef = useRef<Promise<boolean> | null>(null);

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

      const targets = resolveTargets();
      if (targets.length <= 0) {
        pushToast(t('transform.toast.noEditableTarget'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', { reason: 'no-editable-target' });
        return false;
      }

      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'selection-mask-pending',
        });
        return false;
      }
      const transformSelectionMask = resolveTransformSelectionMask(selectionState);
      const selectionAtEntry = selectionState.createSnapshot();
      const targetLayerId = targets.length === 1 ? targets[0]?.id : null;
      const transformHandoff = targetLayerId
        ? beginFloatingSelectionTransformHandoff(targetLayerId, selectionAtEntry)
        : null;
      if (peekFloatingSelectionSession()?.ownerTool === 'move' && !transformHandoff) {
        pushToast(t('transform.toast.emptyContent'), { variant: 'error' });
        logGpuTransformDiag('FreeTransform', 'openSession:fail', {
          reason: 'floating-selection-handoff-unavailable',
        });
        return false;
      }
      const selectionProfile: TransformSelectionProfile = selectionState.hasSelection
        ? resolveTransformSelectionProfile(selectionState.selectionPath)
        : 'hard-rect';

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

      let reusableFloatingSession: ReturnType<typeof bindFloatingSelectionSession> = null;
      const canReuseSingleLayerSession =
        targets.length === 1 && !!transformSelectionMask && selectionState.hasSelection;
      if (canReuseSingleLayerSession) {
        const targetLayerId = targets[0]?.id;
        if (targetLayerId && transformSelectionMask) {
          const handle = peekFloatingSelectionSession();
          reusableFloatingSession = handle
            ? bindFloatingSelectionSession({
                sessionId: handle.sessionId,
                layerId: targetLayerId,
                revision: selectionState.selectionMaskBuildId,
              })
            : null;
        }
      }

      sourceMapRef.current = new Map(
        targets.map((target) => {
          const selectionMaskForTarget =
            selectionState.hasSelection && transformSelectionMask ? transformSelectionMask : null;
          const handoffForTarget =
            transformHandoff?.layerId === target.id ? transformHandoff : null;
          const selectionSplit =
            selectionMaskForTarget && !handoffForTarget
              ? splitImageBySelectionMask(target.beforeImage, selectionMaskForTarget)
              : null;
          const sourceEntry: TransformLayerSource = {
            beforeImage: target.beforeImage,
            baseImage: selectionSplit?.baseImage ?? null,
            floatingImage: selectionSplit?.floatingImage ?? null,
            gpuSourceCanvas: null,
            gpuSourceTextureOrigin: [0, 0],
            gpuBaseCanvas: null,
            gpuBaseImage: selectionSplit?.baseImage ?? null,
            cpuWarpPreviewImage: null,
            cpuWarpPreviewDirtyRect: null,
            floatingSessionId: null,
            transformHandoff: handoffForTarget,
          };
          if (selectionMaskForTarget) {
            if (handoffForTarget) {
              sourceEntry.gpuSourceCanvas = handoffForTarget.floatingCanvas;
              sourceEntry.gpuSourceTextureOrigin = [
                handoffForTarget.currentBounds.x,
                handoffForTarget.currentBounds.y,
              ];
              sourceEntry.floatingSessionId = handoffForTarget.sessionId;
            } else if (reusableFloatingSession && reusableFloatingSession.layerId === target.id) {
              const sourceX =
                reusableFloatingSession.sourceBounds.x + reusableFloatingSession.offsetX;
              const sourceY =
                reusableFloatingSession.sourceBounds.y + reusableFloatingSession.offsetY;
              sourceEntry.gpuSourceCanvas = reusableFloatingSession.floatingCanvas;
              sourceEntry.gpuSourceTextureOrigin = [sourceX, sourceY];
              sourceEntry.floatingSessionId = reusableFloatingSession.sessionId;
            } else {
              const owner = createLocalFloatingSelectionOwner({
                sourceImage: target.beforeImage,
                selectionMask: selectionMaskForTarget,
                sourceBounds,
              });
              sourceEntry.gpuSourceCanvas = owner.floatingCanvas;
              sourceEntry.gpuSourceTextureOrigin = [sourceBounds.x, sourceBounds.y];
            }
          }
          return [target.id, sourceEntry];
        })
      );

      if (isGpuTransformDiagEnabled()) {
        logGpuTransformDiag('FreeTransform', 'openSession:source-map-stats', {
          sourceBounds,
          selection: summarizeAlphaSource(transformSelectionMask),
          targets: Array.from(sourceMapRef.current.entries()).map(([layerId, sourceEntry]) => ({
            layerId,
            before: summarizeAlphaSource(sourceEntry.beforeImage),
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
        selectionBefore: selectionState.hasSelection
          ? {
              hasSelection: selectionState.hasSelection,
              selectionMask: transformSelectionMask,
              selectionMaskPending: false,
              selectionPath: selectionState.selectionPath,
              bounds: selectionState.bounds,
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
        let reachedCommitPoint = false;
        try {
          const current = sessionRef.current;
          const renderer = layerRendererRef.current;
          if (!current || !renderer) {
            logGpuTransformDiag('FreeTransform', 'commitSession:fail', {
              reason: 'session-or-renderer-missing',
            });
            return false;
          }
          cancelScheduledGpuPreview();
          cancelScheduledCpuPreview();
          const useWarp = shouldUseWarpRender(current);
          const isNoOpCommit = isNoOpTransformSession(current);
          const canUseGpuCommit = canUseGpuProjectivePath(current, true);
          const cpuCommitWarpMesh = useWarp
            ? buildWarpMesh({
                warp: current.warp,
                sourceBounds: current.sourceBounds,
                subdivisionsX: 48,
                subdivisionsY: 48,
              })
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
            const selectionBefore = current.selectionBefore;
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
                  upsertFloatingSelectionSession({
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
              clearFloatingSelectionSession();
            }
            const restorePreviousTool = options?.restorePreviousTool ?? true;
            const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
            clearSession();
            markLayerDirty(current.targetLayerIds);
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

          if (canUseGpuCommit && commitGpuTransform) {
            const layerId = current.targetLayerIds[0];
            if (layerId) {
              const payload = resolveGpuTransformLayerPayload(current, layerId, 'commit');
              const committed =
                payload &&
                (await commitGpuTransform({
                  layerId,
                  transform: payload.transform,
                  baseLayerCanvas: payload.baseLayerCanvas,
                  historyEntryId:
                    sourceMapRef.current.get(layerId)?.transformHandoff?.historyEntryId,
                  historySnapshotMode:
                    sourceMapRef.current.get(layerId)?.transformHandoff?.historySnapshotMode,
                  additionalAffectedRect: sourceMapRef.current.get(layerId)?.transformHandoff
                    ? {
                        left: sourceMapRef.current.get(layerId)!.transformHandoff!
                          .originalSourceBounds.x,
                        top: sourceMapRef.current.get(layerId)!.transformHandoff!
                          .originalSourceBounds.y,
                        right:
                          sourceMapRef.current.get(layerId)!.transformHandoff!.originalSourceBounds
                            .x +
                          sourceMapRef.current.get(layerId)!.transformHandoff!.originalSourceBounds
                            .width,
                        bottom:
                          sourceMapRef.current.get(layerId)!.transformHandoff!.originalSourceBounds
                            .y +
                          sourceMapRef.current.get(layerId)!.transformHandoff!.originalSourceBounds
                            .height,
                      }
                    : undefined,
                  borrowedSourceId: sourceMapRef.current.get(layerId)?.transformHandoff?.sourceId,
                  selectionMask: current.selectionBefore?.selectionMask ?? null,
                  finalizeHistoryEntry:
                    !!sourceMapRef.current.get(layerId)?.transformHandoff?.historyEntryId,
                }));
              if (committed && payload) {
                committedGpuTransform = payload.transform;
              }
              if (!committed && handoffEntry) {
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
                notifyGpuFallback('gpu-transform-commit-fallback');
                logGpuTransformDiag('FreeTransform', 'commitSession:gpu-fallback-to-cpu', {
                  layerId,
                  ...buildGpuTransformSessionDiagPayload(current),
                });
                applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh });
              }
            } else {
              logGpuTransformDiag('FreeTransform', 'commitSession:cpu-commit', {
                reason: 'missing-layer-id',
                ...buildGpuTransformSessionDiagPayload(current),
              });
              applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh });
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
            applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh });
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
              if (!beforeImage || !afterImage) continue;
              layersSnapshot.push({ layerId, beforeImage, afterImage: cloneImageData(afterImage) });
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
              applyPreviewCpu(current, 'commit', { precomputedWarpMesh: cpuCommitWarpMesh });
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

          let selectionAfter: SelectionSnapshot | undefined;
          if (current.selectionBefore?.hasSelection && current.selectionBefore.selectionMask) {
            let transformedMask: ImageData | null = null;
            if (committedGpuTransform && transformGpuSelectionMask) {
              try {
                transformedMask = transformGpuSelectionMask({
                  selectionMask: current.selectionBefore.selectionMask,
                  transform: committedGpuTransform,
                });
              } catch (error) {
                notifyGpuFallback('gpu-transform-selection-mask', error);
              }
            }
            if (!transformedMask) {
              transformedMask = useWarp
                ? transformSelectionMaskWarp({
                    selectionMask: current.selectionBefore.selectionMask,
                    sourceBounds: current.sourceBounds,
                    warp: current.warp,
                    subdivisionsX: 48,
                    subdivisionsY: 48,
                    precomputedMesh: cpuCommitWarpMesh,
                  })
                : transformSelectionMaskProjective({
                    selectionMask: current.selectionBefore.selectionMask,
                    sourceBounds: current.sourceBounds,
                    quad: current.quad,
                  });
            }
            const nextPath = traceMaskToPaths(transformedMask);
            const nextBounds = maskBounds(transformedMask);
            const hasSelection = nextPath.length > 0 && !!nextBounds;
            const snapshot: SelectionSnapshot = {
              hasSelection,
              selectionMask: hasSelection ? transformedMask : null,
              selectionMaskPending: false,
              selectionPath: hasSelection ? (nextPath as SelectionPoint[][]) : [],
              bounds: hasSelection ? nextBounds : null,
            };
            useSelectionStore.getState().applySnapshot(snapshot);
            selectionAfter = snapshot;
          }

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
              upsertFloatingSelectionSession({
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
              clearFloatingSelectionSession();
            }
          } else if (!handoffEntry) {
            clearFloatingSelectionSession();
          }

          const historySelectionBefore = handoffEntry?.selectionBefore ?? current.selectionBefore;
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
          markDocumentDirty();
          reachedCommitPoint = true;

          for (const layerId of current.targetLayerIds) {
            updateThumbnail(layerId);
          }

          const restorePreviousTool = options?.restorePreviousTool ?? true;
          const entryTool = (current.entryTool as ToolType | null) ?? prevToolRef.current;
          if (handoffEntry) {
            releaseFloatingSelectionSession?.(handoffEntry);
          }
          clearSession();
          if (restorePreviousTool && currentTool === 'transform' && entryTool) {
            setTool(entryTool);
          }
          logGpuTransformDiag('FreeTransform', 'commitSession:success', {
            restorePreviousTool,
            restoredTool: restorePreviousTool && currentTool === 'transform' ? entryTool : null,
            historyLayerCount: historyLayers.length,
            ...buildGpuTransformSessionDiagPayload(current),
          });
          return true;
        } catch (error) {
          const failedHandoff = Array.from(sourceMapRef.current.values()).find(
            (entry) => entry.transformHandoff !== null
          )?.transformHandoff;
          if (failedHandoff && !reachedCommitPoint) {
            renderFloatingSelectionSession?.(failedHandoff);
            restoreFloatingSelectionSession?.(failedHandoff);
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
      currentTool,
      prevToolRef,
      restoreFloatingSelectionSession,
      renderFloatingSelectionSession,
      restoreSource,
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
