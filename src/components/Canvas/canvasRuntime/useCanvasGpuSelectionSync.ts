import { getCompactSelectionMaskFromImageData } from '@/stores/compactSelectionMask';
import { useEffect, type RefObject } from 'react';
import type { GpuCanvasRenderer } from '@/gpu';
import { useSelectionStore, type SelectionBounds } from '@/stores/selection';
import type { SelectionGpuR8Upload } from '@/stores/selectionGpuMaskPayload';
import type { Rect } from '@/utils/strokeBuffer';

export function selectionBoundsToRect(bounds: SelectionBounds | null | undefined): Rect | null {
  if (!bounds) return null;
  return {
    left: bounds.x,
    top: bounds.y,
    right: bounds.x + bounds.width,
    bottom: bounds.y + bounds.height,
  };
}

export function syncStoreSelectionMaskToGpu(
  gpuRenderer: GpuCanvasRenderer | null | undefined
): void {
  if (!gpuRenderer) return;
  const { hasSelection, selectionMask, bounds, gpuMaskR8 } = useSelectionStore.getState();
  if (!hasSelection || !selectionMask) {
    gpuRenderer.setSelectionMask(null);
    return;
  }
  gpuRenderer.setSelectionMask(selectionMask, selectionBoundsToRect(bounds), gpuMaskR8);
}

const lastSnapshot = new WeakMap<GpuCanvasRenderer, { mask: ImageData; generation: number }>();
export function syncTransformMask(renderer: GpuCanvasRenderer, mask: ImageData | null) {
  const cached = lastSnapshot.get(renderer);
  if (mask && cached?.mask === mask && cached.generation === renderer.getSelectionGeneration?.())
    return;
  syncSelectionMaskSnapshotToGpu(renderer, mask);
  const generation = renderer.getSelectionGeneration?.();
  if (mask && generation !== undefined && getCompactSelectionMaskFromImageData(mask))
    lastSnapshot.set(renderer, { mask, generation });
  else lastSnapshot.delete(renderer);
}

export function syncSelectionMaskSnapshotToGpu(
  gpuRenderer: GpuCanvasRenderer | null | undefined,
  mask: ImageData | null,
  bounds?: Rect | null,
  gpuMaskR8?: SelectionGpuR8Upload | null
): void {
  if (!gpuRenderer) return;
  if (!mask) {
    gpuRenderer.setSelectionMask(null);
    return;
  }
  const storeState = useSelectionStore.getState();
  const matchesStoreMask = storeState.selectionMask === mask;
  const resolvedBounds =
    bounds !== undefined
      ? bounds
      : matchesStoreMask
        ? selectionBoundsToRect(storeState.bounds)
        : null;
  const resolvedGpuR8 =
    gpuMaskR8 !== undefined ? gpuMaskR8 : matchesStoreMask ? storeState.gpuMaskR8 : null;
  if (!resolvedBounds && !resolvedGpuR8) gpuRenderer.setSelectionMask(mask);
  else gpuRenderer.setSelectionMask(mask, resolvedBounds, resolvedGpuR8);
}

interface UseCanvasGpuSelectionSyncParams {
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  gpuDisplayActive: boolean;
  isSuspended?: () => boolean;
}

/**
 * Keeps the renderer's SelectionMaskGpu synchronized with useSelectionStore via
 * imperative Zustand subscription (zero Canvas React re-renders, synchronous
 * upload as soon as mask lands so buffered strokes see the new mask immediately).
 */
export function useCanvasGpuSelectionSync({
  gpuRendererRef,
  gpuDisplayActive,
  isSuspended,
}: UseCanvasGpuSelectionSyncParams): void {
  useEffect(() => {
    const syncIfActive = (): void => {
      if (isSuspended?.()) return;
      syncStoreSelectionMaskToGpu(gpuRendererRef.current);
    };

    syncIfActive();

    return useSelectionStore.subscribe((state, prevState) => {
      const hadEffectiveMask = prevState.hasSelection && prevState.selectionMask !== null;
      const hasEffectiveMask = state.hasSelection && state.selectionMask !== null;
      if (!hadEffectiveMask && !hasEffectiveMask) {
        return;
      }
      if (
        hadEffectiveMask === hasEffectiveMask &&
        state.selectionMask === prevState.selectionMask &&
        state.gpuMaskR8 === prevState.gpuMaskR8 &&
        state.bounds === prevState.bounds
      ) {
        return;
      }
      syncIfActive();
    });
  }, [gpuDisplayActive, gpuRendererRef, isSuspended]);
}
