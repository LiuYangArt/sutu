import type { Rect } from '@/utils/strokeBuffer';
import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';

interface UploadRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function normalizeUploadRect(mask: ImageData, bounds?: Rect | null): UploadRect | null {
  if (!bounds) {
    return { left: 0, top: 0, right: mask.width, bottom: mask.height };
  }

  const left = Math.max(0, Math.min(mask.width, Math.floor(bounds.left)));
  const top = Math.max(0, Math.min(mask.height, Math.floor(bounds.top)));
  const right = Math.max(left, Math.min(mask.width, Math.ceil(bounds.right)));
  const bottom = Math.max(top, Math.min(mask.height, Math.ceil(bounds.bottom)));
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

export class SelectionMaskGpu {
  private device: GPUDevice;
  private texture: GPUTexture | null = null;
  private view: GPUTextureView | null = null;
  private width: number = 0;
  private height: number = 0;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  getTextureView(): GPUTextureView | null {
    return this.view;
  }

  update(mask: ImageData | null, bounds?: Rect | null): void {
    if (!mask) {
      deferGpuResourceDestroy(this.device, this.texture);
      this.texture = null;
      this.view = null;
      this.width = 0;
      this.height = 0;
      return;
    }

    const uploadRect = normalizeUploadRect(mask, bounds);
    const partialUpload = bounds !== undefined && bounds !== null;
    if (
      mask.width !== this.width ||
      mask.height !== this.height ||
      !this.texture ||
      partialUpload
    ) {
      deferGpuResourceDestroy(this.device, this.texture);
      this.texture = this.device.createTexture({
        label: 'Selection Mask',
        size: [mask.width, mask.height],
        format: 'r8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.view = this.texture.createView();
      this.width = mask.width;
      this.height = mask.height;
    }

    if (!uploadRect) return;

    const uploadWidth = uploadRect.right - uploadRect.left;
    const uploadHeight = uploadRect.bottom - uploadRect.top;
    const bytesPerRow = alignTo(uploadWidth, 256);
    const upload = new Uint8Array(bytesPerRow * uploadHeight);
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
      upload,
      { bytesPerRow, rowsPerImage: uploadHeight },
      { width: uploadWidth, height: uploadHeight }
    );
  }
}
