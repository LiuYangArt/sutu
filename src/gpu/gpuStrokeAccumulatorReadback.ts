import { alignTo } from './utils/textureCopyRect';

export function prewarmStrokeAccumulatorDualReadback(args: {
  device: GPUDevice;
  dualBlendTexture: GPUTexture;
  textureWidth: number;
  textureHeight: number;
}): void {
  const { device, dualBlendTexture, textureWidth, textureHeight } = args;

  try {
    if (textureWidth <= 0 || textureHeight <= 0) {
      return;
    }

    // Only read back a tiny region to warm driver paths without allocating huge buffers.
    const copyWidth = Math.max(1, Math.min(16, textureWidth));
    const copyHeight = Math.max(1, Math.min(1, textureHeight));
    const bytesPerRow = 256; // >= 16px * 8B, and 256-byte aligned
    const size = bytesPerRow * copyHeight;

    const buffer = device.createBuffer({
      label: 'Prewarm Dual Readback Buffer',
      size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });

    const encoder = device.createCommandEncoder({
      label: 'Prewarm Dual Readback Encoder',
    });
    encoder.copyTextureToBuffer(
      { texture: dualBlendTexture, origin: { x: 0, y: 0 } },
      { buffer, bytesPerRow },
      [copyWidth, copyHeight]
    );

    device.queue.submit([encoder.finish()]);

    void (async () => {
      try {
        await buffer.mapAsync(GPUMapMode.READ);
        buffer.unmap();
      } catch (error) {
        console.warn('[GPUStrokeAccumulator] Dual readback prewarm failed:', error);
      } finally {
        buffer.destroy();
      }
    })();
  } catch (error) {
    console.warn('[GPUStrokeAccumulator] Dual readback prewarm failed:', error);
  }
}

export function createStrokeAccumulatorPreviewReadbackBuffer(
  device: GPUDevice,
  size: number = 256
): { buffer: GPUBuffer; size: number } {
  return {
    size,
    buffer: device.createBuffer({
      label: 'Preview Readback Buffer',
      size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    }),
  };
}

export function ensureStrokeAccumulatorPreviewReadbackBufferCapacity(args: {
  device: GPUDevice;
  currentBuffer: GPUBuffer | null;
  currentSize: number;
  minBytes: number;
}): { buffer: GPUBuffer; size: number } | null {
  const required = Math.max(256, alignTo(args.minBytes, 256));
  if (args.currentBuffer && required <= args.currentSize) {
    return null;
  }

  args.currentBuffer?.destroy();
  return createStrokeAccumulatorPreviewReadbackBuffer(args.device, required);
}
