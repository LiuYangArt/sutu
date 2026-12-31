import { useCallback, type MutableRefObject } from 'react';
import type { FanBrushPoint, FanBrushRenderSettings } from '@/gpu/fanBrush/fanBrushGeometry';
import { renderAccumulatorFanBrush, type GPUStrokeAccumulator } from '@/gpu';
import type { RenderBackend } from '@/gpu';
import { useSelectionStore } from '@/stores/selection';

export function useFanBrushRenderer(args: {
  backend: RenderBackend;
  gpuBufferRef: MutableRefObject<GPUStrokeAccumulator | null>;
  strokeOpacityRef: MutableRefObject<number>;
  strokeCompositeModeRef: MutableRefObject<import('@/gpu').StrokeCompositeMode>;
  lastDabPosRef: MutableRefObject<{ x: number; y: number } | null>;
  lastDabSampleRef: MutableRefObject<{ x: number; y: number; pressure: number } | null>;
}) {
  return useCallback(
    (points: readonly FanBrushPoint[], settings: FanBrushRenderSettings): void => {
      if (args.backend !== 'gpu' || !args.gpuBufferRef.current)
        throw new Error('Fan brush prototype requires WebGPU');
      const selectionState = useSelectionStore.getState();
      if (selectionState.hasSelection && selectionState.selectionMaskPending) return;
      args.strokeOpacityRef.current = 1;
      args.strokeCompositeModeRef.current = 'paint';
      renderAccumulatorFanBrush(args.gpuBufferRef.current, points, settings);
      const last = points[points.length - 1];
      if (last) {
        args.lastDabPosRef.current = { x: last.x, y: last.y };
        args.lastDabSampleRef.current = { x: last.x, y: last.y, pressure: last.pressure };
      }
    },
    [
      args.backend,
      args.gpuBufferRef,
      args.lastDabPosRef,
      args.lastDabSampleRef,
      args.strokeCompositeModeRef,
      args.strokeOpacityRef,
    ]
  );
}
