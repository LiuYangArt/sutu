export interface GpuTilingPreviewSupportResult {
  supported: boolean;
  requiredWidth: number;
  requiredHeight: number;
  maxTextureDimension2D: number | null;
  maxCanvasDimension: number | null;
}

interface EvaluateGpuTilingPreviewSupportParams {
  width: number;
  height: number;
  maxTextureDimension2D: number | null | undefined;
  gridSize?: number;
  mode?: 'tileXY' | 'panoramaX';
  panoramaSideRatio?: number;
}

const DEFAULT_GRID_SIZE = 3;

export function evaluateGpuTilingPreviewSupport(
  params: EvaluateGpuTilingPreviewSupportParams
): GpuTilingPreviewSupportResult {
  const mode = params.mode ?? 'tileXY';
  const gridSize = Math.max(1, Math.floor(params.gridSize ?? DEFAULT_GRID_SIZE));
  const width = Math.max(1, Math.floor(params.width));
  const height = Math.max(1, Math.floor(params.height));
  const panoramaSideRatio = Math.max(0, params.panoramaSideRatio ?? 0.25);
  const requiredWidth =
    mode === 'panoramaX'
      ? width + Math.max(1, Math.floor(width * panoramaSideRatio)) * 2
      : width * gridSize;
  const requiredHeight = mode === 'panoramaX' ? height : height * gridSize;
  const limit =
    typeof params.maxTextureDimension2D === 'number' &&
    Number.isFinite(params.maxTextureDimension2D)
      ? Math.max(1, Math.floor(params.maxTextureDimension2D))
      : null;

  return {
    supported: limit !== null && requiredWidth <= limit && requiredHeight <= limit,
    requiredWidth,
    requiredHeight,
    maxTextureDimension2D: limit,
    maxCanvasDimension:
      limit === null
        ? null
        : Math.max(
            1,
            Math.floor(limit / (mode === 'panoramaX' ? 1 + panoramaSideRatio * 2 : gridSize))
          ),
  };
}
