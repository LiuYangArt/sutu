export type TilingPreviewLayout = 'tileXY' | 'panoramaX';

export interface TilingPreviewOffset {
  x: number;
  y: number;
}

export const TILING_PREVIEW_OFFSETS: readonly TilingPreviewOffset[] = Object.freeze([
  { x: -1, y: -1 },
  { x: 0, y: -1 },
  { x: 1, y: -1 },
  { x: -1, y: 0 },
  { x: 1, y: 0 },
  { x: -1, y: 1 },
  { x: 0, y: 1 },
  { x: 1, y: 1 },
]);
export const TILING_PREVIEW_GRID_SIZE = 3;
export const PANORAMA_PREVIEW_SIDE_RATIO = 0.25;

export function getTilingPreviewDisplaySize(params: {
  width: number;
  height: number;
  layout: TilingPreviewLayout;
}): { width: number; height: number; sidePreviewWidth: number } {
  const width = Math.max(1, Math.floor(params.width));
  const height = Math.max(1, Math.floor(params.height));
  if (params.layout === 'panoramaX') {
    const sidePreviewWidth = Math.max(1, Math.floor(width * PANORAMA_PREVIEW_SIDE_RATIO));
    return { width: width + sidePreviewWidth * 2, height, sidePreviewWidth };
  }
  return {
    width: width * TILING_PREVIEW_GRID_SIZE,
    height: height * TILING_PREVIEW_GRID_SIZE,
    sidePreviewWidth: 0,
  };
}

export function resizeTilingPreviewCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  layout: TilingPreviewLayout = 'tileXY'
): void {
  const target = getTilingPreviewDisplaySize({ width, height, layout });
  if (canvas.width !== target.width) canvas.width = target.width;
  if (canvas.height !== target.height) canvas.height = target.height;
}

export function drawTilingPreviewFrame(params: {
  ctx: CanvasRenderingContext2D;
  source: CanvasImageSource;
  width: number;
  height: number;
  layout?: TilingPreviewLayout;
}): void {
  const { ctx, source, width, height } = params;
  const layout = params.layout ?? 'tileXY';
  if (width <= 0 || height <= 0) {
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    return;
  }

  if (layout === 'panoramaX') {
    const { sidePreviewWidth } = getTilingPreviewDisplaySize({ width, height, layout });
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.drawImage(
      source,
      width - sidePreviewWidth,
      0,
      sidePreviewWidth,
      height,
      0,
      0,
      sidePreviewWidth,
      height
    );
    ctx.drawImage(source, sidePreviewWidth, 0, width, height);
    ctx.drawImage(
      source,
      0,
      0,
      sidePreviewWidth,
      height,
      sidePreviewWidth + width,
      0,
      sidePreviewWidth,
      height
    );
    return;
  }

  ctx.clearRect(0, 0, width * TILING_PREVIEW_GRID_SIZE, height * TILING_PREVIEW_GRID_SIZE);
  for (const offset of TILING_PREVIEW_OFFSETS) {
    const targetX = (offset.x + 1) * width;
    const targetY = (offset.y + 1) * height;
    ctx.drawImage(source, targetX, targetY, width, height);
  }
}
