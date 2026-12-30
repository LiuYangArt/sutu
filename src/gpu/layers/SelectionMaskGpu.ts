import type { Rect } from '@/utils/strokeBuffer';
import type { SelectionGpuR8Upload } from '@/stores/selectionGpuMaskPayload';
import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';

export type { SelectionGpuR8Upload };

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

/**
 * Returns 0..4 disjoint rectangles covering `prev \ next` so only previously
 * non-zero regions that are not overwritten by the new upload are zeroed.
 */
function subtractUploadRect(prev: UploadRect, next: UploadRect | null): UploadRect[] {
  if (!next) return [prev];
  const interLeft = Math.max(prev.left, next.left);
  const interTop = Math.max(prev.top, next.top);
  const interRight = Math.min(prev.right, next.right);
  const interBottom = Math.min(prev.bottom, next.bottom);
  if (interRight <= interLeft || interBottom <= interTop) {
    return [prev];
  }

  const out: UploadRect[] = [];
  if (prev.top < interTop) {
    out.push({ left: prev.left, top: prev.top, right: prev.right, bottom: interTop });
  }
  if (interBottom < prev.bottom) {
    out.push({ left: prev.left, top: interBottom, right: prev.right, bottom: prev.bottom });
  }
  if (prev.left < interLeft) {
    out.push({ left: prev.left, top: interTop, right: interLeft, bottom: interBottom });
  }
  if (interRight < prev.right) {
    out.push({ left: interRight, top: interTop, right: prev.right, bottom: interBottom });
  }
  return out;
}

export interface SelectionMaskUpdateOptions {
  flushQueue?: boolean;
}

export class SelectionMaskGpu {
  private device: GPUDevice;
  private texture: GPUTexture | null = null;
  private view: GPUTextureView | null = null;
  private width: number = 0;
  private height: number = 0;
  private generation: number = 0;
  private lastNonZeroRect: UploadRect | null = null;
  private zeroScratch: Uint8Array = new Uint8Array(0);
  private uploadScratch: Uint8Array = new Uint8Array(0);

  constructor(device: GPUDevice) {
    this.device = device;
  }

  getTextureView(): GPUTextureView | null {
    return this.view;
  }

  hasActiveMask(): boolean {
    return this.view !== null;
  }

  getActiveBounds(): Rect | null {
    return this.lastNonZeroRect ? { ...this.lastNonZeroRect } : null;
  }

  getGeneration(): number {
    return this.generation;
  }

  private ensureZeroScratch(requiredBytes: number): Uint8Array {
    if (this.zeroScratch.byteLength < requiredBytes) {
      this.zeroScratch = new Uint8Array(requiredBytes);
    }
    return this.zeroScratch.subarray(0, requiredBytes);
  }

  private ensureUploadScratch(requiredBytes: number): Uint8Array {
    if (this.uploadScratch.byteLength < requiredBytes) {
      this.uploadScratch = new Uint8Array(requiredBytes);
    }
    return this.uploadScratch.subarray(0, requiredBytes);
  }

  private clearRectWithZeroBuffer(rect: UploadRect): void {
    const clearWidth = rect.right - rect.left;
    const clearHeight = rect.bottom - rect.top;
    if (clearWidth <= 0 || clearHeight <= 0 || !this.texture) return;
    const bytesPerRow = alignTo(clearWidth, 256);
    const zeroBytes = this.ensureZeroScratch(bytesPerRow * clearHeight);
    this.device.queue.writeTexture(
      { texture: this.texture, origin: { x: rect.left, y: rect.top } },
      zeroBytes as unknown as GPUAllowSharedBufferSource,
      { bytesPerRow, rowsPerImage: clearHeight },
      { width: clearWidth, height: clearHeight }
    );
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

  update(
    mask: ImageData | null,
    bounds?: Rect | null,
    gpuMaskR8?: SelectionGpuR8Upload | null,
    options?: SelectionMaskUpdateOptions
  ): void {
    if (!mask && !gpuMaskR8) {
      if (this.texture !== null || this.lastNonZeroRect !== null) {
        this.generation += 1;
      }
      deferGpuResourceDestroy(this.device, this.texture);
      this.texture = null;
      this.view = null;
      this.width = 0;
      this.height = 0;
      this.lastNonZeroRect = null;
      return;
    }

    const docWidth = mask ? mask.width : gpuMaskR8!.width;
    const docHeight = mask ? mask.height : gpuMaskR8!.height;

    const validGpuR8 =
      gpuMaskR8 && gpuMaskR8.width === docWidth && gpuMaskR8.height === docHeight
        ? gpuMaskR8
        : null;

    const uploadRect = validGpuR8
      ? clampRectToDimensions(validGpuR8.bounds, docWidth, docHeight)
      : mask
        ? normalizeUploadRect(mask, bounds)
        : null;

    const needsRecreate = docWidth !== this.width || docHeight !== this.height || !this.texture;
    if (needsRecreate) {
      deferGpuResourceDestroy(this.device, this.texture);
      this.texture = this.device.createTexture({
        label: 'Selection Mask',
        size: [docWidth, docHeight],
        format: 'r8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.view = this.texture.createView();
      this.width = docWidth;
      this.height = docHeight;
      // Newly created WebGPU textures are guaranteed zero-initialized.
      this.lastNonZeroRect = null;
    }

    let didWrite = false;
    if (this.lastNonZeroRect) {
      const staleRects = subtractUploadRect(this.lastNonZeroRect, uploadRect);
      for (const staleRect of staleRects) {
        this.clearRectWithZeroBuffer(staleRect);
        didWrite = true;
      }
    }

    if (!uploadRect) {
      this.lastNonZeroRect = null;
      if (didWrite || needsRecreate) {
        this.generation += 1;
      }
      if (didWrite && options?.flushQueue !== false) {
        this.flushUploadQueue();
      }
      return;
    }

    const uploadWidth = uploadRect.right - uploadRect.left;
    const uploadHeight = uploadRect.bottom - uploadRect.top;

    if (
      validGpuR8 &&
      validGpuR8.bounds.left === uploadRect.left &&
      validGpuR8.bounds.top === uploadRect.top &&
      validGpuR8.bounds.right === uploadRect.right &&
      validGpuR8.bounds.bottom === uploadRect.bottom &&
      validGpuR8.bytesPerRow >= uploadWidth &&
      validGpuR8.data.byteLength >= validGpuR8.bytesPerRow * uploadHeight
    ) {
      this.device.queue.writeTexture(
        { texture: this.texture!, origin: { x: uploadRect.left, y: uploadRect.top } },
        validGpuR8.data as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow: validGpuR8.bytesPerRow, rowsPerImage: uploadHeight },
        { width: uploadWidth, height: uploadHeight }
      );
      didWrite = true;
    } else if (mask) {
      const bytesPerRow = alignTo(uploadWidth, 256);
      const upload = this.ensureUploadScratch(bytesPerRow * uploadHeight);
      const src = mask.data;
      for (let y = 0; y < uploadHeight; y += 1) {
        const rowOffset = y * bytesPerRow;
        const srcRow = (uploadRect.top + y) * mask.width * 4;
        for (let x = 0; x < uploadWidth; x += 1) {
          upload[rowOffset + x] = src[srcRow + (uploadRect.left + x) * 4 + 3] ?? 0;
        }
      }
      this.device.queue.writeTexture(
        { texture: this.texture!, origin: { x: uploadRect.left, y: uploadRect.top } },
        upload as unknown as GPUAllowSharedBufferSource,
        { bytesPerRow, rowsPerImage: uploadHeight },
        { width: uploadWidth, height: uploadHeight }
      );
      didWrite = true;
    }

    this.lastNonZeroRect = uploadRect;
    this.generation += 1;
    if (didWrite && options?.flushQueue !== false) {
      this.flushUploadQueue();
    }
  }
}
