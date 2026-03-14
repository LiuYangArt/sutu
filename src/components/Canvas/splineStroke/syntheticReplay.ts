import type { BrushRenderConfig } from '../useBrushRenderer';
import type { SyntheticStrokePoint } from './types';

export function normalizeSyntheticStrokePoints(
  points: SyntheticStrokePoint[]
): SyntheticStrokePoint[] {
  return points
    .filter(
      (point) =>
        Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.pressure)
    )
    .map((point, index) => ({
      x: point.x,
      y: point.y,
      pressure: Math.max(0, Math.min(1, point.pressure)),
      tiltX: Number.isFinite(point.tiltX) ? point.tiltX : 0,
      tiltY: Number.isFinite(point.tiltY) ? point.tiltY : 0,
      rotation: Number.isFinite(point.rotation) ? point.rotation : 0,
      timestampMs:
        typeof point.timestampMs === 'number' && Number.isFinite(point.timestampMs)
          ? point.timestampMs
          : index,
    }));
}

interface ReplaySyntheticStrokePointsParams {
  points: SyntheticStrokePoint[];
  brushSnapshot: BrushRenderConfig;
  beginBrushStroke: (hardness: number, wetEdge: number) => Promise<void>;
  processPoint: (
    point: SyntheticStrokePoint,
    index: number,
    brushSnapshot: BrushRenderConfig
  ) => void;
  flushPending: () => void;
  markNeedsRender: () => void;
}

export async function replaySyntheticStrokePoints({
  points,
  brushSnapshot,
  beginBrushStroke,
  processPoint,
  flushPending,
  markNeedsRender,
}: ReplaySyntheticStrokePointsParams): Promise<void> {
  const hardness = Number.isFinite(brushSnapshot.hardness) ? brushSnapshot.hardness : 100;
  const wetEdgeValue =
    brushSnapshot.wetEdgeEnabled && Number.isFinite(brushSnapshot.wetEdge)
      ? brushSnapshot.wetEdge
      : 0;

  await beginBrushStroke(hardness, wetEdgeValue);
  for (let index = 0; index < points.length; index += 1) {
    processPoint(points[index]!, index, brushSnapshot);
  }
  flushPending();
  markNeedsRender();
}
