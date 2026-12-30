import type { Rect } from '@/utils/strokeBuffer';
import type { SelectionGpuR8Upload } from '@/stores/selectionGpuMaskPayload';
import {
  getCompactSelectionMaskFromImageData,
  type CompactSelectionMask,
} from '@/stores/compactSelectionMask';
import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';

export type { SelectionGpuR8Upload };

export const SELECTION_MASK_MODE_NONE = 0 as const;
export const SELECTION_MASK_MODE_BOUNDED = 1 as const;
export const SELECTION_MASK_MODE_EMPTY = 2 as const;

export type SelectionMaskBindingMode =
  | typeof SELECTION_MASK_MODE_NONE
  | typeof SELECTION_MASK_MODE_BOUNDED
  | typeof SELECTION_MASK_MODE_EMPTY;

export interface SelectionMaskBindingInfo {
  view: GPUTextureView | null;
  mode: SelectionMaskBindingMode;
  originX: number;
  originY: number;
  width: number;
  height: number;
  texWidth: number;
  texHeight: number;
  extentPacked: number;
  activeBounds: Rect | null;
}

interface UploadRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function clampRectToDimensions(rect: UploadRect, width: number, height: number): UploadRect | null {
  const left = Math.max(0, Math.min(width, Math.floor(rect.left)));
  const top = Math.max(0, Math.min(height, Math.floor(rect.top)));
  const right = Math.max(left, Math.min(width, Math.ceil(rect.right)));
  const bottom = Math.max(top, Math.min(height, Math.ceil(rect.bottom)));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

function normalizeUploadRect(mask: ImageData, bounds?: Rect | null): UploadRect | null {
  if (!bounds) {
    return { left: 0, top: 0, right: mask.width, bottom: mask.height };
  }
  return clampRectToDimensions(bounds, mask.width, mask.height);
}

function packSelectionExtent(
  logicalWidth: number,
  logicalHeight: number,
  texWidth: number,
  texHeight: number
): number {
  if (logicalWidth === texWidth && logicalHeight === texHeight) {
    return 0;
  }
  const w = Math.max(1, Math.min(0xffff, logicalWidth));
  const h = Math.max(1, Math.min(0xffff, logicalHeight));
  return ((h << 16) | w) >>> 0;
}

function fillDownsampledFromR8(args: {
  dst: Uint8Array;
  dstBytesPerRow: number;
  texW: number;
  texH: number;
  src: Uint8Array;
  srcBytesPerRow: number;
  srcW: number;
  srcH: number;
}): void {
  const { dst, dstBytesPerRow, texW, texH, src, srcBytesPerRow, srcW, srcH } = args;
  for (let ty = 0; ty < texH; ty += 1) {
    const sy = Math.min(srcH - 1, Math.floor(((ty + 0.5) * srcH) / texH));
    const dstRow = ty * dstBytesPerRow;
    const srcRow = sy * srcBytesPerRow;
    for (let tx = 0; tx < texW; tx += 1) {
      const sx = Math.min(srcW - 1, Math.floor(((tx + 0.5) * srcW) / texW));
      dst[dstRow + tx] = src[srcRow + sx] ?? 0;
    }
  }
}

function fillDownsampledFromImageData(args: {
  dst: Uint8Array;
  dstBytesPerRow: number;
  texW: number;
  texH: number;
  mask: ImageData;
  uploadRect: UploadRect;
}): void {
  const { dst, dstBytesPerRow, texW, texH, mask, uploadRect } = args;
  const srcW = uploadRect.right - uploadRect.left;
  const srcH = uploadRect.bottom - uploadRect.top;
  const src = mask.data;
  for (let ty = 0; ty < texH; ty += 1) {
    const sy = uploadRect.top + Math.min(srcH - 1, Math.floor(((ty + 0.5) * srcH) / texH));
    const dstRow = ty * dstBytesPerRow;
    const srcRow = sy * mask.width * 4;
    for (let tx = 0; tx < texW; tx += 1) {
      const sx = uploadRect.left + Math.min(srcW - 1, Math.floor(((tx + 0.5) * srcW) / texW));
      dst[dstRow + tx] = src[srcRow + sx * 4 + 3] ?? 0;
    }
  }
}

export interface SelectionMaskUpdateOptions {
  flushQueue?: boolean;
}

export class SelectionMaskGpu {
  private device: GPUDevice;
  private texture: GPUTexture | null = null;
  private view: GPUTextureView | null = null;
  private texWidth: number = 0;
  private texHeight: number = 0;
  private mode: SelectionMaskBindingMode = SELECTION_MASK_MODE_NONE;
  private activeRect: UploadRect | null = null;
  private extentPacked: number = 0;
  private generation: number = 0;
  private uploadScratch: Uint8Array = new Uint8Array(0);

  constructor(device: GPUDevice) {
    this.device = device;
  }

  getTextureView(): GPUTextureView | null {
    return this.mode === SELECTION_MASK_MODE_BOUNDED ? this.view : null;
  }

  hasActiveMask(): boolean {
    return this.mode !== SELECTION_MASK_MODE_NONE;
  }

  getActiveBounds(): Rect | null {
    return this.activeRect ? { ...this.activeRect } : null;
  }

  getGeneration(): number {
    return this.generation;
  }

  getMaskBindingInfo(): SelectionMaskBindingInfo {
    const rect = this.activeRect;
    if (this.mode !== SELECTION_MASK_MODE_BOUNDED || !rect || !this.view) {
      return {
        view: null,
        mode: this.mode,
        originX: 0,
        originY: 0,
        width: 0,
        height: 0,
        texWidth: 0,
        texHeight: 0,
        extentPacked: 0,
        activeBounds: null,
      };
    }
    return {
      view: this.view,
      mode: SELECTION_MASK_MODE_BOUNDED,
      originX: rect.left,
      originY: rect.top,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      texWidth: this.texWidth,
      texHeight: this.texHeight,
      extentPacked: this.extentPacked,
      activeBounds: { ...rect },
    };
  }

  private getMaxTextureDimension2D(): number {
    const limit = this.device.limits?.maxTextureDimension2D;
    return typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 ? limit : 8192;
  }

  private ensureUploadScratch(requiredBytes: number): Uint8Array {
    if (this.uploadScratch.byteLength < requiredBytes) {
      this.uploadScratch = new Uint8Array(requiredBytes);
    }
    return this.uploadScratch.subarray(0, requiredBytes);
  }

  private releaseTexture(): void {
    if (this.texture) {
      deferGpuResourceDestroy(this.device, this.texture);
      this.texture = null;
      this.view = null;
      this.texWidth = 0;
      this.texHeight = 0;
    }
  }

  private ensureBoundedTexture(targetW: number, targetH: number): void {
    if (this.texture && this.texWidth === targetW && this.texHeight === targetH) {
      return;
    }
    deferGpuResourceDestroy(this.device, this.texture);
    this.texture = this.device.createTexture({
      label: 'Selection Mask',
      size: [targetW, targetH],
      format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.view = this.texture.createView();
    this.texWidth = targetW;
    this.texHeight = targetH;
  }

  private flushUploadQueue(): void {
    if (
      typeof this.device.createCommandEncoder !== 'function' ||
      typeof this.device.queue.submit !== 'function'
    ) {
      return;
    }
    const encoder = this.device.createCommandEncoder({ label: 'Selection Mask Upload Flush' });
    this.device.queue.submit([encoder.finish()]);
  }

  private resolveCompactUploadRect(
    compact: CompactSelectionMask,
    bounds?: Rect | null
  ): UploadRect | null {
    if (bounds) {
      return clampRectToDimensions(bounds, compact.docWidth, compact.docHeight);
    }
    if (!compact.bounds) return null;
    return clampRectToDimensions(
      {
        left: compact.bounds.x,
        top: compact.bounds.y,
        right: compact.bounds.x + compact.bounds.width,
        bottom: compact.bounds.y + compact.bounds.height,
      },
      compact.docWidth,
      compact.docHeight
    );
  }

  update(
    mask: ImageData | null,
    bounds?: Rect | null,
    gpuMaskR8?: SelectionGpuR8Upload | null,
    options?: SelectionMaskUpdateOptions
  ): void {
    if (!mask && !gpuMaskR8) {
      if (this.mode !== SELECTION_MASK_MODE_NONE || this.texture !== null) {
        this.generation += 1;
      }
      this.releaseTexture();
      this.mode = SELECTION_MASK_MODE_NONE;
      this.activeRect = null;
      this.extentPacked = 0;
      return;
    }

    const compact = getCompactSelectionMaskFromImageData(mask);
    if (compact?.isFullCanvasSolid) {
      if (this.mode !== SELECTION_MASK_MODE_NONE || this.texture !== null) {
        this.generation += 1;
      }
      this.releaseTexture();
      this.mode = SELECTION_MASK_MODE_NONE;
      this.activeRect = null;
      this.extentPacked = 0;
      return;
    }

    const docWidth = compact ? compact.docWidth : mask ? mask.width : gpuMaskR8!.width;
    const docHeight = compact ? compact.docHeight : mask ? mask.height : gpuMaskR8!.height;

    const validGpuR8 =
      gpuMaskR8 && gpuMaskR8.width === docWidth && gpuMaskR8.height === docHeight
        ? gpuMaskR8
        : null;

    const uploadRect = validGpuR8
      ? clampRectToDimensions(validGpuR8.bounds, docWidth, docHeight)
      : compact
        ? this.resolveCompactUploadRect(compact, bounds)
        : mask
          ? normalizeUploadRect(mask, bounds)
          : null;

    if (!uploadRect) {
      this.releaseTexture();
      if (this.mode !== SELECTION_MASK_MODE_EMPTY || this.activeRect !== null) {
        this.generation += 1;
      }
      this.mode = SELECTION_MASK_MODE_EMPTY;
      this.activeRect = null;
      this.extentPacked = 0;
      return;
    }

    const uploadWidth = uploadRect.right - uploadRect.left;
    const uploadHeight = uploadRect.bottom - uploadRect.top;
    const maxDim = this.getMaxTextureDimension2D();
    const targetTexW = Math.max(1, Math.min(uploadWidth, maxDim));
    const targetTexH = Math.max(1, Math.min(uploadHeight, maxDim));
    const isDownsampled = targetTexW !== uploadWidth || targetTexH !== uploadHeight;

    this.ensureBoundedTexture(targetTexW, targetTexH);

    const canUseDirectGpuR8 =
      validGpuR8 !== null &&
      validGpuR8.bounds.left === uploadRect.left &&
      validGpuR8.bounds.top === uploadRect.top &&
      validGpuR8.bounds.right === uploadRect.right &&
      validGpuR8.bounds.bottom === uploadRect.bottom &&
      validGpuR8.bytesPerRow >= uploadWidth &&
      validGpuR8.data.byteLength >= validGpuR8.bytesPerRow * uploadHeight;

    let didWrite = false;
    if (canUseDirectGpuR8 && !isDownsampled) {
      this.device.queue.writeTexture(
        { texture: this.texture!, origin: { x: 0, y: 0 } },
        validGpuR8.data as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: validGpuR8.bytesPerRow, rowsPerImage: uploadHeight },
        { width: uploadWidth, height: uploadHeight }
      );
      didWrite = true;
    } else if (canUseDirectGpuR8 && isDownsampled) {
      const bytesPerRow = alignTo(targetTexW, 256);
      const upload = this.ensureUploadScratch(bytesPerRow * targetTexH);
      fillDownsampledFromR8({
        dst: upload,
        dstBytesPerRow: bytesPerRow,
        texW: targetTexW,
        texH: targetTexH,
        src: validGpuR8.data,
        srcBytesPerRow: validGpuR8.bytesPerRow,
        srcW: uploadWidth,
        srcH: uploadHeight,
      });
      this.device.queue.writeTexture(
        { texture: this.texture!, origin: { x: 0, y: 0 } },
        upload as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow, rowsPerImage: targetTexH },
        { width: targetTexW, height: targetTexH }
      );
      didWrite = true;
    } else if (compact && compact.bounds) {
      const bytesPerRow = alignTo(targetTexW, 256);
      const upload = this.ensureUploadScratch(bytesPerRow * targetTexH);
      const cb = compact.bounds;
      if (!isDownsampled) {
        upload.fill(0);
        const copyLeft = Math.max(uploadRect.left, cb.x);
        const copyTop = Math.max(uploadRect.top, cb.y);
        const copyRight = Math.min(uploadRect.right, cb.x + cb.width);
        const copyBottom = Math.min(uploadRect.bottom, cb.y + cb.height);
        const copyW = copyRight - copyLeft;
        if (copyW > 0 && copyBottom > copyTop) {
          for (let y = copyTop; y < copyBottom; y += 1) {
            const srcStart = (y - cb.y) * cb.width + (copyLeft - cb.x);
            const dstStart = (y - uploadRect.top) * bytesPerRow + (copyLeft - uploadRect.left);
            upload.set(compact.alpha.subarray(srcStart, srcStart + copyW), dstStart);
          }
        }
      } else {
        for (let ty = 0; ty < targetTexH; ty += 1) {
          const sy =
            uploadRect.top +
            Math.min(uploadHeight - 1, Math.floor(((ty + 0.5) * uploadHeight) / targetTexH));
          const dstRow = ty * bytesPerRow;
          const inY = sy >= cb.y && sy < cb.y + cb.height;
          for (let tx = 0; tx < targetTexW; tx += 1) {
            if (!inY) {
              upload[dstRow + tx] = 0;
              continue;
            }
            const sx =
              uploadRect.left +
              Math.min(uploadWidth - 1, Math.floor(((tx + 0.5) * uploadWidth) / targetTexW));
            upload[dstRow + tx] =
              sx >= cb.x && sx < cb.x + cb.width
                ? (compact.alpha[(sy - cb.y) * cb.width + (sx - cb.x)] ?? 0)
                : 0;
          }
        }
      }
      this.device.queue.writeTexture(
        { texture: this.texture!, origin: { x: 0, y: 0 } },
        upload as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow, rowsPerImage: targetTexH },
        { width: targetTexW, height: targetTexH }
      );
      didWrite = true;
    } else if (mask) {
      const bytesPerRow = alignTo(targetTexW, 256);
      const upload = this.ensureUploadScratch(bytesPerRow * targetTexH);
      if (!isDownsampled) {
        const src = mask.data;
        for (let y = 0; y < uploadHeight; y += 1) {
          const rowOffset = y * bytesPerRow;
          const srcRow = (uploadRect.top + y) * mask.width * 4;
          for (let x = 0; x < uploadWidth; x += 1) {
            upload[rowOffset + x] = src[srcRow + (uploadRect.left + x) * 4 + 3] ?? 0;
          }
        }
      } else {
        fillDownsampledFromImageData({
          dst: upload,
          dstBytesPerRow: bytesPerRow,
          texW: targetTexW,
          texH: targetTexH,
          mask,
          uploadRect,
        });
      }
      this.device.queue.writeTexture(
        { texture: this.texture!, origin: { x: 0, y: 0 } },
        upload as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow, rowsPerImage: targetTexH },
        { width: targetTexW, height: targetTexH }
      );
      didWrite = true;
    }

    this.mode = SELECTION_MASK_MODE_BOUNDED;
    this.activeRect = uploadRect;
    this.extentPacked = packSelectionExtent(uploadWidth, uploadHeight, targetTexW, targetTexH);
    this.generation += 1;
    if (didWrite && options?.flushQueue !== false) {
      this.flushUploadQueue();
    }
  }
}
