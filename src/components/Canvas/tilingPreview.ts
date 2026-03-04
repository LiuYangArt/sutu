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
const TILING_PREVIEW_GRID_SIZE = 3;

export function resizeTilingPreviewCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number
): void {
  const targetWidth = Math.max(1, Math.floor(width * TILING_PREVIEW_GRID_SIZE));
  const targetHeight = Math.max(1, Math.floor(height * TILING_PREVIEW_GRID_SIZE));
  if (canvas.width !== targetWidth) {
    canvas.width = targetWidth;
  }
  if (canvas.height !== targetHeight) {
    canvas.height = targetHeight;
  }
}

export function drawTilingPreviewFrame(params: {
  ctx: CanvasRenderingContext2D;
  source: CanvasImageSource;
  width: number;
  height: number;
}): void {
  const { ctx, source, width, height } = params;
  if (width <= 0 || height <= 0) {
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    return;
  }

  ctx.clearRect(0, 0, width * TILING_PREVIEW_GRID_SIZE, height * TILING_PREVIEW_GRID_SIZE);
  for (const offset of TILING_PREVIEW_OFFSETS) {
    const targetX = (offset.x + 1) * width;
    const targetY = (offset.y + 1) * height;
    ctx.drawImage(source, targetX, targetY, width, height);
  }
}
