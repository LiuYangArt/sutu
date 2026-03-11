import { alignTo } from './utils/textureCopyRect';

const PREVIEW_READBACK_MIN_SIZE = 256;
const PREWARM_DUAL_READBACK_BYTES_PER_ROW = 256;
const PREWARM_DUAL_READBACK_MAX_WIDTH = 16;

function createReadbackBuffer(device: GPUDevice, label: string, size: number): GPUBuffer {
  return device.createBuffer({
    label,
    size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
}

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
    const copyWidth = Math.max(1, Math.min(PREWARM_DUAL_READBACK_MAX_WIDTH, textureWidth));
    const copyHeight = Math.max(1, Math.min(1, textureHeight));
    const bytesPerRow = PREWARM_DUAL_READBACK_BYTES_PER_ROW;
    const size = bytesPerRow * copyHeight;

    const buffer = createReadbackBuffer(device, 'Prewarm Dual Readback Buffer', size);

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
  size: number = PREVIEW_READBACK_MIN_SIZE
): { buffer: GPUBuffer; size: number } {
  return {
    size,
    buffer: createReadbackBuffer(device, 'Preview Readback Buffer', size),
  };
}

export function ensureStrokeAccumulatorPreviewReadbackBufferCapacity(args: {
  device: GPUDevice;
  currentBuffer: GPUBuffer | null;
  currentSize: number;
  minBytes: number;
}): { buffer: GPUBuffer; size: number } | null {
  const required = Math.max(PREVIEW_READBACK_MIN_SIZE, alignTo(args.minBytes, 256));
  if (args.currentBuffer && required <= args.currentSize) {
    return null;
  }

  args.currentBuffer?.destroy();
  return createStrokeAccumulatorPreviewReadbackBuffer(args.device, required);
}
