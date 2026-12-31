import {
  getCompactSelectionMaskFromImageData,
  buildSelectionGpuR8FromCompactMask,
} from '@/stores/compactSelectionMask';
import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import type { GpuTransformRenderParams } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { TransformSessionState, TransformBounds } from '@/types/transform';
import { transformSelectionMaskWarp } from '../warpRasterizer';
import type { WarpMesh } from '../warpMesh';
import {
  computeAlphaBounds,
  maskBounds,
  transformSelectionMaskProjective,
  createLocalFloatingSelectionOwner,
} from './freeTransformImageUtils';
import { floatingEditSessionStore } from '../floatingEdit/public';
export function summarizeAlphaSource(imageData: ImageData | null | undefined): {
  width: number;
  height: number;
  alphaPixels: number;
  alphaSum: number;
  maxAlpha: number;
  bounds: TransformBounds | null;
} | null {
  if (!imageData) return null;
  const compact = getCompactSelectionMaskFromImageData(imageData);
  const data = compact?.alpha ?? imageData.data;
  let alphaPixels = 0;
  let alphaSum = 0;
  let maxAlpha = 0;
  if (compact?.isFullCanvasSolid) {
    alphaPixels = imageData.width * imageData.height;
    alphaSum = alphaPixels * 255;
    maxAlpha = 255;
  }
  for (let i = compact ? 0 : 3; i < data.length; i += compact ? 1 : 4) {
    const alpha = data[i] ?? 0;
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
export function prepareTransformSelection(
  current: TransformSessionState,
  geometry: GpuTransformRenderParams | null,
  useWarp: boolean,
  cpuCommitWarpMesh: () => WarpMesh | undefined,
  transformGpuSelectionMask:
    | ((params: {
        selectionMask: ImageData;
        transform: GpuTransformRenderParams;
      }) => ImageData | null)
    | undefined,
  notifyGpuFallback: (reason: string, error?: unknown) => void
): SelectionSnapshot | undefined {
  if (current.selectionBefore?.hasSelection && current.selectionBefore.selectionMask) {
    let transformedMask: ImageData | null = null;
    if (geometry && transformGpuSelectionMask) {
      try {
        transformedMask = transformGpuSelectionMask({
          selectionMask: current.selectionBefore.selectionMask,
          transform: geometry,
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
            precomputedMesh: cpuCommitWarpMesh(),
          })
        : transformSelectionMaskProjective({
            selectionMask: current.selectionBefore.selectionMask,
            sourceBounds: current.sourceBounds,
            quad: current.quad,
          });
    }
    const nextBounds = maskBounds(transformedMask);
    const hasSelection = nextBounds !== null;
    // The transformed mask is the exact truth; the semantic path stays
    // empty and applySnapshot triggers an async display-outline rebuild
    // instead of tracing unbounded contours here on the main thread.
    const compactSelectionMask = getCompactSelectionMaskFromImageData(transformedMask);
    return {
      compactSelectionMask,
      gpuMaskR8: buildSelectionGpuR8FromCompactMask(compactSelectionMask),
      hasSelection,
      selectionMask: hasSelection ? transformedMask : null,
      selectionMaskPending: false,
      selectionPath: [],
      bounds: nextBounds,
      marchingAntsOutline: null,
    };
  }

  return undefined;
}

export function publishTransformSelection(
  singleId: string,
  selectionAfter: SelectionSnapshot | undefined,
  renderer: LayerRenderer
) {
  const bounds = selectionAfter?.bounds;
  const mask = selectionAfter?.selectionMask;
  const image = bounds ? renderer.getLayerImageData(singleId, bounds) : null;
  if (bounds && !image) throw new Error('Missing transformed pixels');
  const owner =
    image && mask && bounds
      ? createLocalFloatingSelectionOwner({
          sourceImage: image,
          localSource: true,
          selectionMask: mask,
          sourceBounds: bounds,
        })
      : null;
  if (selectionAfter) useSelectionStore.getState().applySnapshot(selectionAfter);
  if (owner && bounds && mask)
    floatingEditSessionStore.upsert({
      layerId: singleId,
      sourceBounds: bounds,
      ...owner,
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: mask.width,
      canvasHeight: mask.height,
      revision: useSelectionStore.getState().selectionMaskBuildId,
    });
  else floatingEditSessionStore.clear();
}
