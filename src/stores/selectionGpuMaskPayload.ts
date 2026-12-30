import type { SelectionBounds } from './selection';

export interface SelectionGpuUploadRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface SelectionGpuR8Upload {
  width: number;
  height: number;
  bounds: SelectionGpuUploadRect;
  bytesPerRow: number;
  data: Uint8Array;
}

export interface SelectionGpuR8TransferPayload {
  width: number;
  height: number;
  bounds: SelectionGpuUploadRect;
  bytesPerRow: number;
  buffer: ArrayBuffer;
}

export function alignSelectionR8BytesPerRow(width: number): number {
  const safeWidth = Math.max(1, Math.floor(width));
  return Math.ceil(safeWidth / 256) * 256;
}

export function selectionBoundsToUploadRect(
  bounds: SelectionBounds | null | undefined,
  width: number,
  height: number
): SelectionGpuUploadRect | null {
  if (!bounds || width <= 0 || height <= 0) return null;
  const left = Math.max(0, Math.min(width, Math.floor(bounds.x)));
  const top = Math.max(0, Math.min(height, Math.floor(bounds.y)));
  const right = Math.max(left, Math.min(width, Math.ceil(bounds.x + bounds.width)));
  const bottom = Math.max(top, Math.min(height, Math.ceil(bounds.y + bounds.height)));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

export function buildSelectionGpuR8FromAlphaPlane(
  alpha: Uint8Array,
  width: number,
  height: number,
  bounds: SelectionBounds | null | undefined
): SelectionGpuR8Upload | null {
  const rect = selectionBoundsToUploadRect(bounds, width, height);
  if (!rect) return null;
  const uploadWidth = rect.right - rect.left;
  const uploadHeight = rect.bottom - rect.top;
  const bytesPerRow = alignSelectionR8BytesPerRow(uploadWidth);
  const data = new Uint8Array(bytesPerRow * uploadHeight);

  for (let y = 0; y < uploadHeight; y += 1) {
    const srcStart = (rect.top + y) * width + rect.left;
    data.set(alpha.subarray(srcStart, srcStart + uploadWidth), y * bytesPerRow);
  }

  return {
    width,
    height,
    bounds: rect,
    bytesPerRow,
    data,
  };
}

export function buildSelectionGpuR8FromImageData(
  mask: ImageData,
  bounds: SelectionBounds | null | undefined
): SelectionGpuR8Upload | null {
  const rect = selectionBoundsToUploadRect(bounds, mask.width, mask.height);
  if (!rect) return null;
  const uploadWidth = rect.right - rect.left;
  const uploadHeight = rect.bottom - rect.top;
  const bytesPerRow = alignSelectionR8BytesPerRow(uploadWidth);
  const data = new Uint8Array(bytesPerRow * uploadHeight);
  const src = mask.data;

  for (let y = 0; y < uploadHeight; y += 1) {
    const dstRow = y * bytesPerRow;
    const srcRow = (rect.top + y) * mask.width * 4;
    for (let x = 0; x < uploadWidth; x += 1) {
      data[dstRow + x] = src[srcRow + (rect.left + x) * 4 + 3] ?? 0;
    }
  }

  return {
    width: mask.width,
    height: mask.height,
    bounds: rect,
    bytesPerRow,
    data,
  };
}

export function packSelectionGpuR8ForTransfer(
  upload: SelectionGpuR8Upload | null
): SelectionGpuR8TransferPayload | null {
  if (!upload) return null;
  const buffer =
    upload.data.byteOffset === 0 && upload.data.byteLength === upload.data.buffer.byteLength
      ? (upload.data.buffer as ArrayBuffer)
      : (upload.data.slice().buffer as ArrayBuffer);
  return {
    width: upload.width,
    height: upload.height,
    bounds: upload.bounds,
    bytesPerRow: upload.bytesPerRow,
    buffer,
  };
}

export function unpackSelectionGpuR8FromTransfer(
  payload: SelectionGpuR8TransferPayload | null | undefined
): SelectionGpuR8Upload | null {
  if (!payload) return null;
  return {
    width: payload.width,
    height: payload.height,
    bounds: payload.bounds,
    bytesPerRow: payload.bytesPerRow,
    data: new Uint8Array(payload.buffer),
  };
}
