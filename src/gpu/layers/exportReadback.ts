import { alignTo } from '../utils/textureCopyRect';

export interface ExportChunkRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function normalizeExportChunkSize(chunkSize: number | undefined, tileSize: number): number {
  const raw = Math.floor(chunkSize ?? 2048);
  const safe = Number.isFinite(raw) ? raw : 2048;
  return Math.max(tileSize, safe);
}

export function buildExportChunkRects(
  width: number,
  height: number,
  chunkSize: number
): ExportChunkRect[] {
  const rects: ExportChunkRect[] = [];
  if (width <= 0 || height <= 0) return rects;

  for (let y = 0; y < height; y += chunkSize) {
    for (let x = 0; x < width; x += chunkSize) {
      rects.push({
        x,
        y,
        width: Math.min(chunkSize, width - x),
        height: Math.min(chunkSize, height - y),
      });
    }
  }
  return rects;
}

export function computeReadbackBytesPerRow(pixelWidth: number): number {
  return alignTo(pixelWidth * 4, 256);
}

export interface CopyMappedRowsToImageDataArgs {
  mapped: Uint8Array;
  bytesPerRow: number;
  width: number;
  height: number;
  dest: Uint8ClampedArray;
  destWidth: number;
  destX: number;
  destY: number;
}

const READBACK_COPY_ROW_BATCH = 256;
const READBACK_COPY_FRAME_BUDGET_MS = 4;

export function copyMappedRowsToImageData(args: CopyMappedRowsToImageDataArgs): void {
  copyMappedRowsRangeToImageData(args, 0, args.height);
}

export async function copyMappedRowsToImageDataChunked(
  args: CopyMappedRowsToImageDataArgs
): Promise<void> {
  let batchStart = 0;
  let frameStart = performance.now();

  while (batchStart < args.height) {
    const batchEnd = Math.min(batchStart + READBACK_COPY_ROW_BATCH, args.height);
    copyMappedRowsRangeToImageData(args, batchStart, batchEnd);
    batchStart = batchEnd;

    if (
      batchStart < args.height &&
      performance.now() - frameStart >= READBACK_COPY_FRAME_BUDGET_MS
    ) {
      await waitForNextAnimationFrame();
      frameStart = performance.now();
    }
  }
}

function copyMappedRowsRangeToImageData(
  args: CopyMappedRowsToImageDataArgs,
  startY: number,
  endY: number
): void {
  const { mapped, bytesPerRow, width, dest, destWidth, destX, destY } = args;
  const rowSize = width * 4;
  for (let y = startY; y < endY; y += 1) {
    const srcRowStart = y * bytesPerRow;
    const dstRowStart = ((destY + y) * destWidth + destX) * 4;
    dest.set(mapped.subarray(srcRowStart, srcRowStart + rowSize), dstRowStart);
  }
}

function waitForNextAnimationFrame(): Promise<void> {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}
