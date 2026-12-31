import { isNoOpTransformSession } from './freeTransformSessionUtils';
import { useCallback } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import type { GpuTransformRenderParams, GpuTransformQuality } from '@/gpu';
import type { TransformSessionState } from '@/types/transform';
import type { LayerRenderer } from '@/utils/layerRenderer';
import {
  buildProjectiveGpuTransformParams,
  buildWarpGpuTransformParams,
  createCanvasFromImageData as createGpuCanvasFromImageData,
} from '../transformGpuBridge';
import { logGpuTransformDiag } from '../transformGpuDiag';
import {
  computeWarpRasterDirtyRect,
  renderWarpTransformedImage,
  unionTransformBounds,
} from '../warpRasterizer';
import { buildWarpMesh, type WarpMesh } from '../warpMesh';
import {
  buildProjectiveBaseImage,
  clearRectInImageData,
  cloneImageData,
  renderProjectiveTransformedImage,
  splitImageBySelectionMask,
} from './freeTransformImageUtils';
import { isIdentityQuadForBounds, shouldUseWarpRender } from './freeTransformSessionUtils';
import type { TransformLayerSource } from './types';
import type { TransformHandleKind } from '../transformMath';

const HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX = 0.5;
const HARD_RECT_WARP_SOURCE_EDGE_PADDING_PX = 0.75;

export function resolveFreeTransformGpuSourceId(
  sessionId: string,
  layerId: string,
  borrowedSourceId?: string | null
): string {
  return borrowedSourceId ?? `${sessionId}:${layerId}`;
}

interface UseFreeTransformPreviewControllerParams {
  preparePendingSource?: (id: string) => Promise<void> | void;
  width: number;
  height: number;
  gpuDisplayActive: boolean;
  gpuTransformPipelineV1Enabled: boolean;
  gpuTransformWarpV1Enabled: boolean;
  layerRendererRef: RefObject<LayerRenderer | null>;
  sourceMapRef: MutableRefObject<Map<string, TransformLayerSource>>;
  sessionRef: MutableRefObject<TransformSessionState | null>;
  hoverHandleRef: MutableRefObject<TransformHandleKind>;
  gpuPreviewRafRef: MutableRefObject<number | null>;
  pendingGpuPreviewSessionRef: MutableRefObject<TransformSessionState | null>;
  cpuPreviewRafRef: MutableRefObject<number | null>;
  pendingCpuPreviewSessionRef: MutableRefObject<TransformSessionState | null>;
  gpuTransformSourceIdsRef: MutableRefObject<Set<string>>;
  warpPreviewMaxSubdivisionsRef: MutableRefObject<number | null>;
  setHoverHandle: (handle: TransformHandleKind) => void;
  clearDragState: () => void;
  setSession: (session: TransformSessionState | null) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  renderGpuTransformPreview?: (params: {
    activeLayerId: string | null;
    transforms: GpuTransformRenderParams[];
    selectionMask?: ImageData | null;
  }) => boolean;
  commitGpuTransform?: (params: {
    layerId: string;
    transform: GpuTransformRenderParams;
    baseLayerCanvas: HTMLCanvasElement | null;
  }) => Promise<boolean>;
  clearGpuTransformPreview?: (sourceIds?: readonly string[], reason?: string) => void;
  onGpuTransformFallback?: (reason: string, error?: unknown) => void;
  buildGpuTransformSessionDiagPayload: (target: TransformSessionState) => Record<string, unknown>;
}

export function useFreeTransformPreviewController({
  preparePendingSource,
  width,
  height,
  gpuDisplayActive,
  gpuTransformPipelineV1Enabled,
  gpuTransformWarpV1Enabled,
  layerRendererRef,
  sourceMapRef,
  sessionRef,
  hoverHandleRef,
  gpuPreviewRafRef,
  pendingGpuPreviewSessionRef,
  cpuPreviewRafRef,
  pendingCpuPreviewSessionRef,
  gpuTransformSourceIdsRef,
  warpPreviewMaxSubdivisionsRef,
  setHoverHandle,
  clearDragState,
  setSession,
  markLayerDirty,
  compositeAndRender,
  renderGpuTransformPreview,
  commitGpuTransform,
  clearGpuTransformPreview,
  onGpuTransformFallback,
  buildGpuTransformSessionDiagPayload,
}: UseFreeTransformPreviewControllerParams) {
  const setHoverHandleIfChanged = useCallback(
    (nextHandle: TransformHandleKind) => {
      if (hoverHandleRef.current === nextHandle) return;
      hoverHandleRef.current = nextHandle;
      setHoverHandle(nextHandle);
    },
    [hoverHandleRef, setHoverHandle]
  );

  const cancelScheduledGpuPreview = useCallback(() => {
    if (gpuPreviewRafRef.current !== null) {
      logGpuTransformDiag('FreeTransform', 'cancelScheduledGpuPreview', {
        rafId: gpuPreviewRafRef.current,
      });
      window.cancelAnimationFrame(gpuPreviewRafRef.current);
      gpuPreviewRafRef.current = null;
    }
    pendingGpuPreviewSessionRef.current = null;
  }, [gpuPreviewRafRef, pendingGpuPreviewSessionRef]);
  const cancelScheduledCpuPreview = useCallback(() => {
    if (cpuPreviewRafRef.current !== null) {
      logGpuTransformDiag('FreeTransform', 'cancelScheduledCpuPreview', {
        rafId: cpuPreviewRafRef.current,
      });
      window.cancelAnimationFrame(cpuPreviewRafRef.current);
      cpuPreviewRafRef.current = null;
    }
    pendingCpuPreviewSessionRef.current = null;
  }, [cpuPreviewRafRef, pendingCpuPreviewSessionRef]);

  const releaseGpuTransformSources = useCallback(
    (reason: string = 'unspecified') => {
      const sourceIds = Array.from(gpuTransformSourceIdsRef.current);
      if (sourceIds.length > 0) {
        logGpuTransformDiag('FreeTransform', 'releaseGpuTransformSources', {
          reason,
          sourceIdCount: sourceIds.length,
        });
      }
      const borrowed = new Set<string>();
      for (const entry of sourceMapRef.current.values()) {
        if (entry.transformHandoff?.sourceId) borrowed.add(entry.transformHandoff.sourceId);
      }
      const releasable = sourceIds.filter((id) => !borrowed.has(id));
      clearGpuTransformPreview?.(releasable, reason);
      // Borrowed Move IDs must not survive into the following transform's release list.
      gpuTransformSourceIdsRef.current.clear();
    },
    [clearGpuTransformPreview, gpuTransformSourceIdsRef, sourceMapRef]
  );

  const notifyGpuFallback = useCallback(
    (reason: string, error?: unknown) => {
      logGpuTransformDiag('FreeTransform', 'notifyGpuFallback', {
        reason,
        hasError: error !== undefined,
        errorName: error instanceof Error ? error.name : undefined,
        errorMessage: error instanceof Error ? error.message : undefined,
      });
      onGpuTransformFallback?.(reason, error);
    },
    [onGpuTransformFallback]
  );

  const canUseGpuProjectivePath = useCallback(
    (target: TransformSessionState, requireCommit: boolean): boolean => {
      const fail = (reason: string): false => {
        logGpuTransformDiag('FreeTransform', 'canUseGpuProjectivePath:false', {
          reason,
          requireCommit,
          ...buildGpuTransformSessionDiagPayload(target),
          hasRenderGpuTransformPreview: !!renderGpuTransformPreview,
          hasClearGpuTransformPreview: !!clearGpuTransformPreview,
          hasCommitGpuTransform: !!commitGpuTransform,
          gpuDisplayActive,
          gpuTransformPipelineV1Enabled,
          gpuTransformWarpV1Enabled,
        });
        return false;
      };
      if (sourceMapRef.current.get(target.targetLayerIds[0]!)?.cpuOnly) return fail('cpu-fallback');
      if (!gpuTransformPipelineV1Enabled) return fail('pipeline-disabled');
      if (!gpuDisplayActive) return fail('gpu-display-inactive');
      const useWarp = shouldUseWarpRender(target);
      if (useWarp && !gpuTransformWarpV1Enabled) return fail('warp-gpu-disabled');
      if (
        target.targetLayerIds.length !== 1 &&
        !target.targetLayerIds.every((id) => sourceMapRef.current.get(id)?.readOnly)
      )
        return fail('layer-count-not-supported');
      if (!renderGpuTransformPreview || !clearGpuTransformPreview) {
        return fail('preview-api-missing');
      }
      if (requireCommit && !commitGpuTransform) return fail('commit-api-missing');
      logGpuTransformDiag('FreeTransform', 'canUseGpuProjectivePath:true', {
        requireCommit,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      return true;
    },
    [
      buildGpuTransformSessionDiagPayload,
      clearGpuTransformPreview,
      sourceMapRef,
      commitGpuTransform,
      gpuDisplayActive,
      gpuTransformPipelineV1Enabled,
      gpuTransformWarpV1Enabled,
      renderGpuTransformPreview,
    ]
  );

  const resolveGpuTransformLayerPayload = useCallback(
    (
      target: TransformSessionState,
      layerId: string,
      quality: GpuTransformQuality
    ): {
      transform: GpuTransformRenderParams;
      baseLayerCanvas: HTMLCanvasElement | null;
    } | null => {
      const sourceEntry = sourceMapRef.current.get(layerId);
      if (!sourceEntry) {
        logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
          reason: 'source-entry-missing',
          layerId,
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return null;
      }

      const hasSelectionSource =
        !!target.selectionBefore?.hasSelection &&
        (!!sourceEntry.gpuSourceCanvas || !!sourceEntry.readOnly);
      const borrowedMoveSourceId = sourceEntry.transformHandoff?.sourceId ?? null;
      const useWarp = shouldUseWarpRender(target);
      const previewMaxSubdivisions =
        quality === 'preview' && useWarp
          ? (warpPreviewMaxSubdivisionsRef.current ?? undefined)
          : undefined;
      const useSelectionMask =
        !!target.selectionBefore?.hasSelection && (!hasSelectionSource || !!borrowedMoveSourceId);
      const clampSourceSamplingToBounds =
        !hasSelectionSource || target.selectionProfile === 'hard-rect';
      const sourceEdgePaddingPx = clampSourceSamplingToBounds
        ? useWarp
          ? HARD_RECT_WARP_SOURCE_EDGE_PADDING_PX
          : HARD_RECT_PROJECTIVE_SOURCE_EDGE_PADDING_PX
        : 0;

      if (!sourceEntry.gpuSourceCanvas && !sourceEntry.readOnly) {
        sourceEntry.gpuSourceCanvas = createGpuCanvasFromImageData(sourceEntry.beforeImage);
        sourceEntry.gpuSourceTextureOrigin = [0, 0];
      }

      const preserveExistingBase = !!sourceEntry.transformHandoff || !!sourceEntry.readOnly;
      if (!preserveExistingBase) {
        if (!sourceEntry.gpuBaseImage) {
          const selectionMask = target.selectionBefore?.hasSelection
            ? target.selectionBefore.selectionMask
            : null;
          if (selectionMask) {
            if (!sourceEntry.baseImage || !sourceEntry.floatingImage) {
              const split = splitImageBySelectionMask(
                sourceEntry.beforeImage,
                selectionMask,
                target.sourceBounds
              );
              sourceEntry.baseImage = split.baseImage;
              sourceEntry.floatingImage = split.floatingImage;
            }
            sourceEntry.gpuBaseImage = sourceEntry.baseImage;
          } else {
            sourceEntry.gpuBaseImage = buildProjectiveBaseImage(
              sourceEntry.beforeImage,
              target.sourceBounds
            );
          }
        }
        if (!sourceEntry.gpuBaseImage) {
          logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
            reason: 'gpu-base-image-missing',
            layerId,
            quality,
            hasSelectionSource,
            ...buildGpuTransformSessionDiagPayload(target),
          });
          return null;
        }
        if (!sourceEntry.gpuBaseCanvas) {
          sourceEntry.gpuBaseCanvas = createGpuCanvasFromImageData(sourceEntry.gpuBaseImage);
        }
      }

      // Preserve the move source/history identity across the handoff. The active
      // selection mask is uploaded separately before preview and commit rendering.
      const sourceId = resolveFreeTransformGpuSourceId(
        target.sessionId,
        layerId,
        borrowedMoveSourceId
      );
      gpuTransformSourceIdsRef.current.add(sourceId);
      const start = performance.now();
      const transform = useWarp
        ? buildWarpGpuTransformParams({
            layerId,
            sourceId,
            sourceCanvas: sourceEntry.gpuSourceCanvas,
            sourceTextureOrigin: sourceEntry.gpuSourceTextureOrigin,
            sourceBounds: target.sourceBounds,
            warp: target.warp,
            useSelectionMask,
            sourceEdgePaddingPx,
            clampSourceSamplingToBounds,
            quality,
            canvasWidth: width,
            canvasHeight: height,
            previewMaxSubdivisions,
          })
        : buildProjectiveGpuTransformParams({
            layerId,
            sourceId,
            sourceCanvas: sourceEntry.gpuSourceCanvas,
            sourceTextureOrigin: sourceEntry.gpuSourceTextureOrigin,
            sourceBounds: target.sourceBounds,
            quad: target.quad,
            useSelectionMask,
            sourceEdgePaddingPx,
            clampSourceSamplingToBounds,
            quality,
            canvasWidth: width,
            canvasHeight: height,
          });
      logGpuTransformDiag('FreeTransform', 'geometry', { durationMs: performance.now() - start });
      if (!transform) {
        logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:fail', {
          reason: useWarp ? 'build-warp-transform-failed' : 'build-projective-transform-failed',
          layerId,
          quality,
          useWarp,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return null;
      }
      if (sourceEntry.gpuBaseCanvas) {
        transform.baseLayerCanvas = sourceEntry.gpuBaseCanvas;
      }
      if (borrowedMoveSourceId) {
        transform.sampleSelectionMaskAtSource = true;
      }
      transform.preserveExistingBase = preserveExistingBase;
      if (sourceEntry.readOnly) {
        transform.ownedGpuSource = true;
        transform.moveSourceSelectionAndHole = !isNoOpTransformSession(target);
        transform.skipDestinationPaste = !transform.moveSourceSelectionAndHole;
      }
      logGpuTransformDiag('FreeTransform', 'resolveGpuTransformLayerPayload:success', {
        layerId,
        quality,
        sourceId,
        useWarp,
        sourceEdgePaddingPx,
        clampSourceSamplingToBounds,
        dirtyRect: transform.dirtyRect,
      });
      return {
        transform,
        baseLayerCanvas: sourceEntry.gpuBaseCanvas,
      };
    },
    [
      buildGpuTransformSessionDiagPayload,
      gpuTransformSourceIdsRef,
      height,
      sourceMapRef,
      warpPreviewMaxSubdivisionsRef,
      width,
    ]
  );

  const renderGpuProjectivePreview = useCallback(
    (target: TransformSessionState, quality: GpuTransformQuality = 'preview'): boolean => {
      if (!renderGpuTransformPreview) {
        logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:fail', {
          reason: 'render-callback-missing',
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return false;
      }
      logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:start', {
        quality,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      const transforms: GpuTransformRenderParams[] = [];
      for (const layerId of target.targetLayerIds) {
        const payload = resolveGpuTransformLayerPayload(target, layerId, quality);
        if (!payload) {
          notifyGpuFallback('gpu-transform-preview-payload');
          return false;
        }
        transforms.push(payload.transform);
      }
      if (transforms.length <= 0) return false;

      try {
        const rendered = renderGpuTransformPreview({
          activeLayerId: target.targetLayerIds[0] ?? null,
          transforms,
          selectionMask: target.selectionBefore?.selectionMask ?? null,
        });
        if (!rendered) {
          notifyGpuFallback('gpu-transform-preview-render');
          logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:fail', {
            reason: 'render-returned-false',
            quality,
            ...buildGpuTransformSessionDiagPayload(target),
          });
        } else {
          logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:success', {
            quality,
            transformCount: transforms.length,
            ...buildGpuTransformSessionDiagPayload(target),
          });
        }
        return rendered;
      } catch (error) {
        notifyGpuFallback('gpu-transform-preview-exception', error);
        logGpuTransformDiag('FreeTransform', 'renderGpuProjectivePreview:exception', {
          quality,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return false;
      }
    },
    [
      buildGpuTransformSessionDiagPayload,
      notifyGpuFallback,
      renderGpuTransformPreview,
      resolveGpuTransformLayerPayload,
    ]
  );

  const applyPreviewCpu = useCallback(
    (
      target: TransformSessionState,
      quality: 'preview' | 'commit' = 'preview',
      options?: { precomputedWarpMesh?: WarpMesh }
    ) => {
      const renderer = layerRendererRef.current;
      if (!renderer) {
        logGpuTransformDiag('FreeTransform', 'applyPreviewCpu:fail', {
          reason: 'renderer-missing',
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        return false;
      }

      const selectionMask = target.selectionBefore?.hasSelection
        ? target.selectionBefore.selectionMask
        : null;
      const hasSelection = !!selectionMask;
      const isIdentity = isIdentityQuadForBounds(target.quad, target.sourceBounds);
      const useWarp = shouldUseWarpRender(target);
      const subdivisions = quality === 'commit' ? 48 : 24;
      const warpMesh = useWarp
        ? (options?.precomputedWarpMesh ??
          buildWarpMesh({
            warp: target.warp,
            sourceBounds: target.sourceBounds,
            subdivisionsX: subdivisions,
            subdivisionsY: subdivisions,
          }))
        : null;
      const currentWarpDirtyRect = warpMesh
        ? computeWarpRasterDirtyRect({
            sourceBounds: target.sourceBounds,
            mesh: warpMesh,
            canvasWidth: width,
            canvasHeight: height,
          })
        : null;
      logGpuTransformDiag('FreeTransform', 'applyPreviewCpu:start', {
        quality,
        hasSelection,
        isIdentity,
        useWarp,
        subdivisions,
        ...buildGpuTransformSessionDiagPayload(target),
      });

      const entries = target.targetLayerIds.map((id) => sourceMapRef.current.get(id));
      if (entries.some((entry) => entry?.lease && !entry.lease.current())) return false;
      const waiting = target.targetLayerIds.flatMap((id, i) => {
        const preparation = entries[i]?.readOnly ? preparePendingSource?.(id) : undefined;
        return preparation ? [preparation] : [];
      });
      if (waiting.length) {
        if (quality === 'commit') throw new Error('CPU commit source unavailable');
        void Promise.all(waiting)
          .then(() => {
            if (
              sessionRef.current === target &&
              entries.every(
                (source, i) => sourceMapRef.current.get(target.targetLayerIds[i]!) === source
              )
            )
              applyPreviewCpu(target, quality);
          })
          .catch((error) => notifyGpuFallback('gpu-transform-prepare-cpu', error));
        return false;
      }
      const staged = new Map<string, ImageData>();
      for (const layerId of target.targetLayerIds) {
        const sourceEntry = sourceMapRef.current.get(layerId);
        if (!sourceEntry) throw new Error('Transform source missing');
        if (sourceEntry.readOnly) {
          sourceEntry.cpuOnly = true;
        }
        sourceEntry.readOnly = false;
        const reuseWarpPreview = quality === 'preview' && useWarp;
        const dirtyRect = reuseWarpPreview
          ? (unionTransformBounds(currentWarpDirtyRect, sourceEntry.cpuWarpPreviewDirtyRect) ??
            undefined)
          : undefined;
        const reusableOutput = reuseWarpPreview
          ? (sourceEntry.cpuWarpPreviewImage ?? undefined)
          : undefined;
        if (hasSelection && (!sourceEntry.baseImage || !sourceEntry.floatingImage)) {
          const split = splitImageBySelectionMask(
            sourceEntry.beforeImage,
            selectionMask,
            target.sourceBounds
          );
          sourceEntry.baseImage = split.baseImage;
          sourceEntry.floatingImage = split.floatingImage;
        }
        let nextImage: ImageData;
        if (hasSelection && sourceEntry.baseImage && sourceEntry.floatingImage) {
          if (isIdentity && !useWarp) {
            nextImage = cloneImageData(sourceEntry.beforeImage);
          } else if (useWarp) {
            nextImage = renderWarpTransformedImage({
              sourceImage: sourceEntry.floatingImage,
              sourceOrigin: target.sourceBounds,
              sourceBounds: target.sourceBounds,
              warp: target.warp,
              selectionMask: null,
              baseImage: sourceEntry.baseImage,
              selectionProfile: target.selectionProfile,
              subdivisionsX: subdivisions,
              subdivisionsY: subdivisions,
              dirtyRect,
              reusableOutput,
              precomputedMesh: warpMesh ?? undefined,
            });
          } else {
            nextImage = renderProjectiveTransformedImage({
              sourceImage: sourceEntry.floatingImage,
              sourceOrigin: target.sourceBounds,
              sourceBounds: target.sourceBounds,
              quad: target.quad,
              selectionMask: null,
              baseImage: sourceEntry.baseImage,
              selectionProfile: target.selectionProfile,
            });
          }
        } else if (useWarp) {
          const clearedBase = cloneImageData(sourceEntry.beforeImage);
          clearRectInImageData(clearedBase, target.sourceBounds);
          nextImage = renderWarpTransformedImage({
            sourceImage: sourceEntry.beforeImage,
            sourceBounds: target.sourceBounds,
            warp: target.warp,
            selectionMask: null,
            baseImage: clearedBase,
            subdivisionsX: subdivisions,
            subdivisionsY: subdivisions,
            dirtyRect,
            reusableOutput,
            precomputedMesh: warpMesh ?? undefined,
          });
        } else {
          nextImage = renderProjectiveTransformedImage({
            sourceImage: sourceEntry.beforeImage,
            sourceBounds: target.sourceBounds,
            quad: target.quad,
            selectionMask: null,
          });
        }
        if (reuseWarpPreview) {
          sourceEntry.cpuWarpPreviewImage = nextImage;
          sourceEntry.cpuWarpPreviewDirtyRect = currentWarpDirtyRect;
        } else {
          sourceEntry.cpuWarpPreviewImage = null;
          sourceEntry.cpuWarpPreviewDirtyRect = null;
        }
        staged.set(layerId, nextImage);
      }
      const written: string[] = [];
      try {
        for (const [id, pixels] of staged) {
          renderer.setLayerImageData(id, pixels);
          written.push(id);
        }
      } catch (error) {
        for (const id of written)
          renderer.setLayerImageData(id, sourceMapRef.current.get(id)!.beforeImage);
        throw error;
      }
      markLayerDirty(target.targetLayerIds);
      compositeAndRender();
      for (const source of entries) source?.lease?.acceptOwnWrite();
      logGpuTransformDiag('FreeTransform', 'applyPreviewCpu:success', {
        quality,
        useWarp,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      return true;
    },
    [
      buildGpuTransformSessionDiagPayload,
      notifyGpuFallback,
      preparePendingSource,
      sessionRef,
      compositeAndRender,
      height,
      layerRendererRef,
      markLayerDirty,
      sourceMapRef,
      width,
    ]
  );

  const scheduleCpuPreview = useCallback(
    (target: TransformSessionState): void => {
      pendingCpuPreviewSessionRef.current = target;
      logGpuTransformDiag('FreeTransform', 'scheduleCpuPreview:queue', {
        hasPendingRaf: cpuPreviewRafRef.current !== null,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      if (cpuPreviewRafRef.current !== null) return;
      cpuPreviewRafRef.current = window.requestAnimationFrame(() => {
        cpuPreviewRafRef.current = null;
        const pending = pendingCpuPreviewSessionRef.current;
        pendingCpuPreviewSessionRef.current = null;
        if (!pending) {
          logGpuTransformDiag('FreeTransform', 'scheduleCpuPreview:raf-no-pending');
          return;
        }
        logGpuTransformDiag('FreeTransform', 'scheduleCpuPreview:raf-run', {
          ...buildGpuTransformSessionDiagPayload(pending),
        });
        applyPreviewCpu(pending, 'preview');
      });
    },
    [
      applyPreviewCpu,
      buildGpuTransformSessionDiagPayload,
      cpuPreviewRafRef,
      pendingCpuPreviewSessionRef,
    ]
  );
  const applyPreview = useCallback(
    (target: TransformSessionState, quality: 'preview' | 'commit' = 'preview') => {
      const canUseGpuPreview = quality === 'preview' && canUseGpuProjectivePath(target, false);
      logGpuTransformDiag('FreeTransform', 'applyPreview:begin', {
        quality,
        canUseGpuPreview,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      if (canUseGpuPreview) {
        const rendered = renderGpuProjectivePreview(target, quality);
        if (rendered) {
          logGpuTransformDiag('FreeTransform', 'applyPreview:gpu-success', {
            quality,
            ...buildGpuTransformSessionDiagPayload(target),
          });
          return true;
        }
        logGpuTransformDiag('FreeTransform', 'applyPreview:gpu-failed-fallback-cpu', {
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        releaseGpuTransformSources('applyPreview:gpu-failed');
      } else if (quality === 'preview') {
        logGpuTransformDiag('FreeTransform', 'applyPreview:cpu-preview-release-gpu-sources', {
          quality,
          ...buildGpuTransformSessionDiagPayload(target),
        });
        releaseGpuTransformSources('applyPreview:preview-cpu-path');
      }
      if (quality !== 'preview') {
        cancelScheduledCpuPreview();
      }
      return applyPreviewCpu(target, quality);
    },
    [
      applyPreviewCpu,
      buildGpuTransformSessionDiagPayload,
      cancelScheduledCpuPreview,
      canUseGpuProjectivePath,
      releaseGpuTransformSources,
      renderGpuProjectivePreview,
    ]
  );

  const scheduleGpuPreview = useCallback(
    (target: TransformSessionState): void => {
      pendingGpuPreviewSessionRef.current = target;
      logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:queue', {
        hasPendingRaf: gpuPreviewRafRef.current !== null,
        ...buildGpuTransformSessionDiagPayload(target),
      });
      if (gpuPreviewRafRef.current !== null) return;
      gpuPreviewRafRef.current = window.requestAnimationFrame(() => {
        gpuPreviewRafRef.current = null;
        const pending = pendingGpuPreviewSessionRef.current;
        pendingGpuPreviewSessionRef.current = null;
        if (!pending) {
          logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-no-pending');
          return;
        }
        logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-run', {
          ...buildGpuTransformSessionDiagPayload(pending),
        });
        if (canUseGpuProjectivePath(pending, false)) {
          const rendered = renderGpuProjectivePreview(pending, 'preview');
          if (rendered) {
            logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-gpu-success', {
              ...buildGpuTransformSessionDiagPayload(pending),
            });
            return;
          }
          logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-gpu-failed', {
            ...buildGpuTransformSessionDiagPayload(pending),
          });
          releaseGpuTransformSources('scheduleGpuPreview:raf-gpu-failed');
        } else {
          logGpuTransformDiag('FreeTransform', 'scheduleGpuPreview:raf-cpu-fallback', {
            ...buildGpuTransformSessionDiagPayload(pending),
          });
          releaseGpuTransformSources('scheduleGpuPreview:raf-cpu-fallback');
        }
        applyPreviewCpu(pending, 'preview');
      });
    },
    [
      applyPreviewCpu,
      buildGpuTransformSessionDiagPayload,
      canUseGpuProjectivePath,
      gpuPreviewRafRef,
      pendingGpuPreviewSessionRef,
      releaseGpuTransformSources,
      renderGpuProjectivePreview,
    ]
  );

  const restoreSource = useCallback(() => {
    cancelScheduledGpuPreview();
    cancelScheduledCpuPreview();
    releaseGpuTransformSources('restoreSource');
    const renderer = layerRendererRef.current;
    const current = sessionRef.current;
    if (!renderer || !current) return;
    const hasHandoff = Array.from(sourceMapRef.current.values()).some(
      (entry) => entry.transformHandoff !== null
    );
    logGpuTransformDiag('FreeTransform', 'restoreSource:start', {
      ...buildGpuTransformSessionDiagPayload(current),
    });
    for (const layerId of current.targetLayerIds) {
      const sourceEntry = sourceMapRef.current.get(layerId);
      if (hasHandoff && sourceEntry?.transformHandoff) continue;
      if (sourceEntry?.readOnly || (sourceEntry?.lease && !sourceEntry.lease.ownsPixels()))
        continue;
      if (!sourceEntry?.beforeImage) continue;
      renderer.setLayerImageData(layerId, sourceEntry.beforeImage);
    }
    const writable = current.targetLayerIds.filter((id) => !sourceMapRef.current.get(id)?.readOnly);
    if (writable.length) markLayerDirty(writable);
    compositeAndRender();
  }, [
    buildGpuTransformSessionDiagPayload,
    cancelScheduledCpuPreview,
    cancelScheduledGpuPreview,
    compositeAndRender,
    layerRendererRef,
    markLayerDirty,
    releaseGpuTransformSources,
    sessionRef,
    sourceMapRef,
  ]);

  const clearSession = useCallback(() => {
    const current = sessionRef.current;
    if (current) {
      logGpuTransformDiag('FreeTransform', 'clearSession:start', {
        ...buildGpuTransformSessionDiagPayload(current),
      });
    } else {
      logGpuTransformDiag('FreeTransform', 'clearSession:start', { sessionId: null });
    }
    cancelScheduledGpuPreview();
    cancelScheduledCpuPreview();
    releaseGpuTransformSources('clearSession');
    sourceMapRef.current.clear();
    clearDragState();
    setHoverHandleIfChanged('none');
    warpPreviewMaxSubdivisionsRef.current = null;
    setSession(null);
    sessionRef.current = null;
  }, [
    buildGpuTransformSessionDiagPayload,
    cancelScheduledCpuPreview,
    cancelScheduledGpuPreview,
    clearDragState,
    releaseGpuTransformSources,
    sessionRef,
    setHoverHandleIfChanged,
    setSession,
    sourceMapRef,
    warpPreviewMaxSubdivisionsRef,
  ]);

  return {
    applyPreview,
    applyPreviewCpu,
    canUseGpuProjectivePath,
    cancelScheduledCpuPreview,
    cancelScheduledGpuPreview,
    clearSession,
    notifyGpuFallback,
    releaseGpuTransformSources,
    renderGpuProjectivePreview,
    resolveGpuTransformLayerPayload,
    restoreSource,
    scheduleCpuPreview,
    scheduleGpuPreview,
    setHoverHandleIfChanged,
  };
}
