import type { Rect } from '@/utils/strokeBuffer';
import type { SparseScratchCompositeSource } from '@/gpu/types';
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

interface SparseTileCopyChunk {
  texture: GPUTexture;
  tileLocalX: number;
  tileLocalY: number;
  copyOffsetX: number;
  copyOffsetY: number;
  width: number;
  height: number;
  bytesPerRow: number;
  bufferOffset: number;
  byteLength: number;
}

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

function buildSparseTileCopyPlan(
  source: SparseScratchCompositeSource,
  copyRect: { originX: number; originY: number; width: number; height: number }
): { chunks: SparseTileCopyChunk[]; totalBytes: number } {
  const tileSize = source.tileSize;
  const minX = copyRect.originX;
  const minY = copyRect.originY;
  const maxX = copyRect.originX + copyRect.width;
  const maxY = copyRect.originY + copyRect.height;

  const sx0 = Math.floor(minX / tileSize);
  const sy0 = Math.floor(minY / tileSize);
  const sx1 = Math.floor((maxX - 1) / tileSize);
  const sy1 = Math.floor((maxY - 1) / tileSize);

  const chunks: SparseTileCopyChunk[] = [];
  let bufferOffset = 0;

  for (let sy = sy0; sy <= sy1; sy += 1) {
    const tileOriginY = sy * tileSize;
    for (let sx = sx0; sx <= sx1; sx += 1) {
      const tileRef = source.getTileAtTexelCoords(sx, sy);
      if (!tileRef) continue;
      const tileOriginX = sx * tileSize;

      const ix0 = Math.max(minX, tileOriginX);
      const iy0 = Math.max(minY, tileOriginY);
      const ix1 = Math.min(maxX, tileOriginX + tileSize);
      const iy1 = Math.min(maxY, tileOriginY + tileSize);
      const width = ix1 - ix0;
      const height = iy1 - iy0;
      if (width <= 0 || height <= 0) continue;

      const bytesPerRow = alignTo(width * 8, 256);
      const byteLength = bytesPerRow * height;
      chunks.push({
        texture: tileRef.texture,
        tileLocalX: ix0 - tileOriginX,
        tileLocalY: iy0 - tileOriginY,
        copyOffsetX: ix0 - minX,
        copyOffsetY: iy0 - minY,
        width,
        height,
        bytesPerRow,
        bufferOffset,
        byteLength,
      });
      bufferOffset += byteLength;
    }
  }

  return { chunks, totalBytes: bufferOffset };
}

function drawPreviewFromSparseReadback(args: {
  mappedBuffer: ArrayBuffer;
  chunks: readonly SparseTileCopyChunk[];
  rect: Rect;
  rectWidth: number;
  rectHeight: number;
  copyRect: { originX: number; originY: number; width: number; height: number };
  scale: number;
  previewCtx: CanvasRenderingContext2D;
  selectionMask: ImageData | null;
}): void {
  const imageData = args.previewCtx.createImageData(args.rectWidth, args.rectHeight);
  const fullData = new Uint16Array(args.mappedBuffer);

  for (const chunk of args.chunks) {
    const chunkBaseU16 = chunk.bufferOffset / 2;
    const componentsPerRow = chunk.bytesPerRow / 2;
    const texStartX = args.copyRect.originX + chunk.copyOffsetX;
    const texStartY = args.copyRect.originY + chunk.copyOffsetY;
    const texEndX = texStartX + chunk.width;
    const texEndY = texStartY + chunk.height;

    const minGlobalX = Math.max(args.rect.left, Math.floor(texStartX / args.scale));
    const maxGlobalX = Math.min(args.rect.right, Math.ceil(texEndX / args.scale));
    const minGlobalY = Math.max(args.rect.top, Math.floor(texStartY / args.scale));
    const maxGlobalY = Math.min(args.rect.bottom, Math.ceil(texEndY / args.scale));

    for (let globalY = minGlobalY; globalY < maxGlobalY; globalY += 1) {
      const localTexY = Math.floor(globalY * args.scale) - texStartY;
      if (localTexY < 0 || localTexY >= chunk.height) continue;
      const py = globalY - args.rect.top;
      const srcRowBase = chunkBaseU16 + localTexY * componentsPerRow;

      for (let globalX = minGlobalX; globalX < maxGlobalX; globalX += 1) {
        const localTexX = Math.floor(globalX * args.scale) - texStartX;
        if (localTexX < 0 || localTexX >= chunk.width) continue;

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

        const srcIdx = srcRowBase + localTexX * 4;
        const px = globalX - args.rect.left;
        const dstIdx = (py * args.rectWidth + px) * 4;
        const srcR = decodeFloat16(fullData[srcIdx] ?? 0);
        const srcG = decodeFloat16(fullData[srcIdx + 1] ?? 0);
        const srcB = decodeFloat16(fullData[srcIdx + 2] ?? 0);
        const srcA = decodeFloat16(fullData[srcIdx + 3] ?? 0);

        imageData.data[dstIdx] = Math.round(srcR * 255);
        imageData.data[dstIdx + 1] = Math.round(srcG * 255);
        imageData.data[dstIdx + 2] = Math.round(srcB * 255);
        imageData.data[dstIdx + 3] = Math.round(srcA * 255 * maskBlend);
      }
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

export async function executeSparsePreviewReadback(args: {
  device: GPUDevice;
  ensureReadbackBufferCapacity: (minBytes: number) => void;
  getReadbackBuffer: () => GPUBuffer | null;
  sparseSource: SparseScratchCompositeSource;
  plan: PreviewReadbackPlan;
  scale: number;
  previewCtx: CanvasRenderingContext2D;
  selectionMask: ImageData | null;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
  nowMs: () => number;
}): Promise<{ mapMs: number; copyBytes: number }> {
  const { chunks, totalBytes } = buildSparseTileCopyPlan(args.sparseSource, args.plan.copyRect);
  if (chunks.length === 0 || totalBytes <= 0) {
    args.previewCtx.clearRect(
      args.plan.rect.left,
      args.plan.rect.top,
      args.plan.rectWidth,
      args.plan.rectHeight
    );
    return { mapMs: 0, copyBytes: 0 };
  }

  args.ensureReadbackBufferCapacity(totalBytes);
  const readbackBuffer = args.getReadbackBuffer();
  if (!readbackBuffer) {
    return { mapMs: 0, copyBytes: 0 };
  }

  const encoder = args.device.createCommandEncoder({ label: 'Sparse Preview Readback Encoder' });
  for (const chunk of chunks) {
    encoder.copyTextureToBuffer(
      {
        texture: chunk.texture,
        origin: { x: chunk.tileLocalX, y: chunk.tileLocalY },
      },
      {
        buffer: readbackBuffer,
        offset: chunk.bufferOffset,
        bytesPerRow: chunk.bytesPerRow,
      },
      [chunk.width, chunk.height]
    );
  }
  args.submitEncoder(encoder, 'Sparse Preview Readback Encoder');

  let mapped = false;
  const mapStart = args.nowMs();
  try {
    await readbackBuffer.mapAsync(GPUMapMode.READ, 0, totalBytes);
    mapped = true;
    const mappedBuffer = readbackBuffer.getMappedRange(0, totalBytes);
    drawPreviewFromSparseReadback({
      mappedBuffer,
      chunks,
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
        readbackBuffer.unmap();
      } catch {
        // Ignore unmap errors
      }
    }
  }

  return { mapMs: args.nowMs() - mapStart, copyBytes: totalBytes };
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
  presentableTexture?: GPUTexture | null;
  sparseSource?: SparseScratchCompositeSource | null;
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

  if (args.sparseSource) {
    const { mapMs, copyBytes } = await executeSparsePreviewReadback({
      device: args.device,
      ensureReadbackBufferCapacity: args.ensureReadbackBufferCapacity,
      getReadbackBuffer: args.getReadbackBuffer,
      sparseSource: args.sparseSource,
      plan,
      scale: args.scale,
      previewCtx: args.previewCtx,
      selectionMask: args.selectionMask,
      submitEncoder: args.submitEncoder,
      nowMs: args.nowMs,
    });
    const effectivePlan: PreviewReadbackPlan = {
      ...plan,
      copyBytes,
      copyRatio: args.maxBufferSize > 0 ? copyBytes / args.maxBufferSize : 0,
    };
    const diagContext = buildPreviewReadbackDiagnosticContext({
      source: args.source,
      plan: effectivePlan,
      maxBufferSize: args.maxBufferSize,
      scale: args.scale,
    });
    return {
      plan: effectivePlan,
      mapMs,
      diagContext,
    };
  }

  if (!args.presentableTexture) {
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
