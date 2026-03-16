import type { Rect } from '@/utils/strokeBuffer';
import { alignTo, computeTextureCopyRectFromLogicalRect } from '@/gpu/utils/textureCopyRect';
import { decodeFloat16 } from './shared';

export interface PreviewReadbackPlan {
  rect: Rect;
  rectWidth: number;
  rectHeight: number;
  copyRect: { originX: number; originY: number; width: number; height: number };
  bytesPerRow: number;
  copyBytes: number;
  copyRatio: number;
}

export type PreviewReadbackSource = 'combined-dirty' | 'batch-union';

export function clampPreviewRect(rect: Rect, width: number, height: number): Rect {
  return {
    left: Math.floor(Math.max(0, rect.left)),
    top: Math.floor(Math.max(0, rect.top)),
    right: Math.ceil(Math.min(width, rect.right)),
    bottom: Math.ceil(Math.min(height, rect.bottom)),
  };
}

export function resolvePreviewReadbackPlan(args: {
  preferredRect: Rect;
  width: number;
  height: number;
  scale: number;
  textureWidth: number;
  textureHeight: number;
  maxBufferSize: number;
}): PreviewReadbackPlan | null {
  const rect = clampPreviewRect(args.preferredRect, args.width, args.height);
  const rectWidth = rect.right - rect.left;
  const rectHeight = rect.bottom - rect.top;
  if (rectWidth <= 0 || rectHeight <= 0) {
    return null;
  }

  const copyRect = computeTextureCopyRectFromLogicalRect(
    rect,
    args.scale,
    args.textureWidth,
    args.textureHeight,
    1
  );
  if (copyRect.width <= 0 || copyRect.height <= 0) {
    return null;
  }

  const bytesPerRow = alignTo(copyRect.width * 8, 256);
  const copyBytes = bytesPerRow * copyRect.height;
  const copyRatio = args.maxBufferSize > 0 ? copyBytes / args.maxBufferSize : 0;
  return {
    rect,
    rectWidth,
    rectHeight,
    copyRect,
    bytesPerRow,
    copyBytes,
    copyRatio,
  };
}

export function buildPreviewReadbackDiagnosticContext(args: {
  source: PreviewReadbackSource;
  plan: PreviewReadbackPlan;
  maxBufferSize: number;
  scale: number;
}): Record<string, unknown> {
  return {
    source: args.source,
    rectWidth: args.plan.rectWidth,
    rectHeight: args.plan.rectHeight,
    copyOriginX: args.plan.copyRect.originX,
    copyOriginY: args.plan.copyRect.originY,
    copyWidth: args.plan.copyRect.width,
    copyHeight: args.plan.copyRect.height,
    bytesPerRow: args.plan.bytesPerRow,
    copyBytes: args.plan.copyBytes,
    maxBufferSize: args.maxBufferSize,
    copyRatio: args.plan.copyRatio,
    renderScale: args.scale,
  };
}

export function isLargePreviewReadback(args: {
  plan: PreviewReadbackPlan;
  copyBytesThreshold: number;
}): boolean {
  return (
    args.plan.copyBytes >= args.copyBytesThreshold ||
    args.plan.copyRatio >= 0.8 ||
    args.plan.rectWidth * args.plan.rectHeight >= 2_000_000
  );
}

export function drawPreviewFromReadback(args: {
  gpuData: Uint16Array;
  bytesPerRow: number;
  rect: Rect;
  rectWidth: number;
  rectHeight: number;
  copyRect: { originX: number; originY: number; width: number; height: number };
  scale: number;
  previewCtx: CanvasRenderingContext2D;
  selectionMask: ImageData | null;
}): void {
  const componentsPerRow = args.bytesPerRow / 2;
  const imageData = args.previewCtx.createImageData(args.rectWidth, args.rectHeight);

  for (let py = 0; py < args.rectHeight; py++) {
    for (let px = 0; px < args.rectWidth; px++) {
      const globalX = args.rect.left + px;
      const globalY = args.rect.top + py;

      let maskBlend = 1.0;
      if (args.selectionMask) {
        if (
          globalX < 0 ||
          globalX >= args.selectionMask.width ||
          globalY < 0 ||
          globalY >= args.selectionMask.height
        ) {
          continue;
        }
        const maskIdx = (globalY * args.selectionMask.width + globalX) * 4 + 3;
        const maskAlpha = args.selectionMask.data[maskIdx] ?? 0;
        if (maskAlpha === 0) continue;
        maskBlend = maskAlpha / 255;
      }

      const texX = Math.floor(globalX * args.scale) - args.copyRect.originX;
      const texY = Math.floor(globalY * args.scale) - args.copyRect.originY;
      if (texX < 0 || texY < 0 || texX >= args.copyRect.width || texY >= args.copyRect.height) {
        continue;
      }

      const srcIdx = texY * componentsPerRow + texX * 4;
      const dstIdx = (py * args.rectWidth + px) * 4;
      const srcR = decodeFloat16(args.gpuData[srcIdx] ?? 0);
      const srcG = decodeFloat16(args.gpuData[srcIdx + 1] ?? 0);
      const srcB = decodeFloat16(args.gpuData[srcIdx + 2] ?? 0);
      const srcA = decodeFloat16(args.gpuData[srcIdx + 3] ?? 0);

      imageData.data[dstIdx] = Math.round(srcR * 255);
      imageData.data[dstIdx + 1] = Math.round(srcG * 255);
      imageData.data[dstIdx + 2] = Math.round(srcB * 255);
      imageData.data[dstIdx + 3] = Math.round(srcA * 255 * maskBlend);
    }
  }

  args.previewCtx.putImageData(imageData, args.rect.left, args.rect.top);
}

export async function executePreviewReadback(args: {
  device: GPUDevice;
  readbackBuffer: GPUBuffer;
  presentableTexture: GPUTexture;
  plan: PreviewReadbackPlan;
  scale: number;
  previewCtx: CanvasRenderingContext2D;
  selectionMask: ImageData | null;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  nowMs: () => number;
}): Promise<{ mapMs: number }> {
  const encoder = args.device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    {
      texture: args.presentableTexture,
      origin: { x: args.plan.copyRect.originX, y: args.plan.copyRect.originY },
    },
    { buffer: args.readbackBuffer, bytesPerRow: args.plan.bytesPerRow },
    [args.plan.copyRect.width, args.plan.copyRect.height]
  );
  args.submitEncoder(encoder, 'Preview Readback Encoder');

  let mapped = false;
  const mapStart = args.nowMs();
  try {
    await args.readbackBuffer.mapAsync(GPUMapMode.READ, 0, args.plan.copyBytes);
    mapped = true;
    const gpuData = new Uint16Array(args.readbackBuffer.getMappedRange(0, args.plan.copyBytes));
    drawPreviewFromReadback({
      gpuData,
      bytesPerRow: args.plan.bytesPerRow,
      rect: args.plan.rect,
      rectWidth: args.plan.rectWidth,
      rectHeight: args.plan.rectHeight,
      copyRect: args.plan.copyRect,
      scale: args.scale,
      previewCtx: args.previewCtx,
      selectionMask: args.selectionMask,
    });
  } finally {
    if (mapped) {
      try {
        args.readbackBuffer.unmap();
      } catch {
        // Ignore unmap errors
      }
    }
  }

  return { mapMs: args.nowMs() - mapStart };
}

export async function runPreviewReadbackUpdate(args: {
  preferredRect: Rect;
  source: PreviewReadbackSource;
  width: number;
  height: number;
  scale: number;
  textureWidth: number;
  textureHeight: number;
  maxBufferSize: number;
  ensureReadbackBufferCapacity: (minBytes: number) => void;
  getReadbackBuffer: () => GPUBuffer | null;
  device: GPUDevice;
  presentableTexture: GPUTexture;
  previewCtx: CanvasRenderingContext2D;
  selectionMask: ImageData | null;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  nowMs: () => number;
}): Promise<{
  plan: PreviewReadbackPlan;
  mapMs: number;
  diagContext: Record<string, unknown>;
} | null> {
  const plan = resolvePreviewReadbackPlan({
    preferredRect: args.preferredRect,
    width: args.width,
    height: args.height,
    scale: args.scale,
    textureWidth: args.textureWidth,
    textureHeight: args.textureHeight,
    maxBufferSize: args.maxBufferSize,
  });
  if (!plan) {
    return null;
  }

  args.ensureReadbackBufferCapacity(plan.copyBytes);
  const readbackBuffer = args.getReadbackBuffer();
  if (!readbackBuffer) {
    return null;
  }

  const diagContext = buildPreviewReadbackDiagnosticContext({
    source: args.source,
    plan,
    maxBufferSize: args.maxBufferSize,
    scale: args.scale,
  });
  const { mapMs } = await executePreviewReadback({
    device: args.device,
    readbackBuffer,
    presentableTexture: args.presentableTexture,
    plan,
    scale: args.scale,
    previewCtx: args.previewCtx,
    selectionMask: args.selectionMask,
    submitEncoder: args.submitEncoder,
    nowMs: args.nowMs,
  });
  return {
    plan,
    mapMs,
    diagContext,
  };
}
