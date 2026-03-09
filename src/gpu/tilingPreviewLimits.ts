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
}

const DEFAULT_GRID_SIZE = 3;

export function evaluateGpuTilingPreviewSupport(
  params: EvaluateGpuTilingPreviewSupportParams
): GpuTilingPreviewSupportResult {
  const gridSize = Math.max(1, Math.floor(params.gridSize ?? DEFAULT_GRID_SIZE));
  const requiredWidth = Math.max(1, Math.floor(params.width) * gridSize);
  const requiredHeight = Math.max(1, Math.floor(params.height) * gridSize);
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
    maxCanvasDimension: limit === null ? null : Math.max(1, Math.floor(limit / gridSize)),
  };
}
