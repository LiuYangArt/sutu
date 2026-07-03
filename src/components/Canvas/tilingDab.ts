export type CanvasWrapMode = 'tileXY' | 'panoramaX';

export interface TilingReplicaPoint {
  x: number;
  y: number;
}

interface ComputeTilingReplicaPositionsParams {
  x: number;
  y: number;
  radius: number;
  width: number;
  height: number;
  enabled: boolean;
  wrapMode?: CanvasWrapMode;
}

function positiveModulo(value: number, modulo: number): number {
  const result = value % modulo;
  return result < 0 ? result + modulo : result;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

export function computeTilingReplicaPositions(
  params: ComputeTilingReplicaPositionsParams
): TilingReplicaPoint[] {
  const { x, y, width, height, enabled } = params;
  const wrapMode = params.wrapMode ?? 'tileXY';
  const radius = Number.isFinite(params.radius) ? Math.max(0, params.radius) : 0;

  if (!enabled || width <= 0 || height <= 0) {
    return [{ x, y }];
  }

  const baseX = positiveModulo(x, width);
  const baseY = wrapMode === 'tileXY' ? positiveModulo(y, height) : y;
  const xOffsets = [0];
  const yOffsets = [0];

  if (baseX - radius < 0) {
    xOffsets.push(width);
  }
  if (baseX + radius >= width) {
    xOffsets.push(-width);
  }
  if (wrapMode === 'tileXY') {
    if (baseY - radius < 0) {
      yOffsets.push(height);
    }
    if (baseY + radius >= height) {
      yOffsets.push(-height);
    }
  }

  const dedup = new Set<string>();
  const results: TilingReplicaPoint[] = [];

  for (const xOffset of xOffsets) {
    for (const yOffset of yOffsets) {
      const wrappedX = normalizeZero(baseX + xOffset);
      const wrappedY = normalizeZero(baseY + yOffset);
      const key = `${wrappedX.toFixed(6)}:${wrappedY.toFixed(6)}`;
      if (dedup.has(key)) {
        continue;
      }
      dedup.add(key);
      results.push({ x: wrappedX, y: wrappedY });
    }
  }

  return results;
}
