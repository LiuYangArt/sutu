import type { Rect } from '@/utils/strokeBuffer';
import {
  buildExportChunkRects,
  computeReadbackBytesPerRow,
  copyMappedRowsToImageDataChunked,
  normalizeExportChunkSize,
} from './exportReadback';
import { GpuLayerStore, type TileCoord, type TileRect } from './GpuLayerStore';
import { recordLastGpuLayerReadbackTileCount } from '@/stores/desktopWorkspaceMetrics';
import {
  getDeviceReadbackStagingPool,
  type GpuReadbackStagingPool,
} from './gpuReadbackStagingPool';
import type { GpuRenderableLayer } from '../types';

const DEFAULT_READBACK_CHUNK_TILES = 4;

type FlattenedTileSourceKind =
  | 'transparent'
  | 'layer'
  | 'below-cache'
  | 'above-cache'
  | 'composed-cache'
  | 'work-a'
  | 'work-b'
  | 'active-preview';

interface FlattenedTileSourceRef {
  texture: GPUTexture;
  view: GPUTextureView;
  source: FlattenedTileSourceKind;
}

export interface ReadbackTarget {
  layerId: string;
  tiles: TileCoord[];
  targetCtx: CanvasRenderingContext2D;
  requireResident?: (coord: TileCoord) => boolean;
  chunkTileCount?: number;
  shouldAbort?: () => boolean;
  maxPutImageDataMsPerSlice?: number;
  onTileWritten?: (coord: TileCoord) => void;
}

export interface ReadbackLayerExportParams {
  region?: { x: number; y: number; width: number; height: number };
  layerId: string;
  chunkSize?: number;
  targetCtx?: CanvasRenderingContext2D;
}

export interface ReadbackFlattenedExportParams {
  region?: ReadbackLayerExportParams['region'];
  checkpoint?: () => void;
  layers: GpuRenderableLayer[];
  chunkSize?: number;
  targetCtx?: CanvasRenderingContext2D;
}

export interface GpuCanvasRendererReadbackContext {
  device: GPUDevice;
  width: number;
  height: number;
  tileSize: number;
  layerStore: GpuLayerStore;
  stagingPool?: GpuReadbackStagingPool;
  transparentLayerTexture: GPUTexture;
  transparentLayerView: GPUTextureView;
  getTilesForRect: (rect: Rect) => TileCoord[];
  createTempTileTexture: () => GPUTexture;
  ensureEvictedTilesResident?: (layerId: string, coords?: readonly TileCoord[]) => number;
  resolveLayerTileRef: (layerId: string, coord: TileCoord) => FlattenedTileSourceRef;
  blendLayerIntoCurrent: (args: {
    encoder: GPUCommandEncoder;
    current: FlattenedTileSourceRef;
    layer: GpuRenderableLayer;
    source: FlattenedTileSourceRef;
    tileRect: TileRect;
  }) => FlattenedTileSourceRef;
  resetLayerBlendUniforms?: (requiredSlots?: number) => void;
  flushLayerBlendUniforms?: () => void;
}

interface QueuedTileReadback {
  coord: TileCoord;
  rect: TileRect;
  bytesPerRow: number;
  buffer: GPUBuffer;
}

export async function readbackTilesToLayer(
  ctx: GpuCanvasRendererReadbackContext,
  params: ReadbackTarget
): Promise<void> {
  const { layerId, tiles, targetCtx, shouldAbort, maxPutImageDataMsPerSlice, onTileWritten } =
    params;
  if (tiles.length === 0) return;

  const chunkSize = Math.max(
    1,
    Math.min(4, Math.floor(params.chunkTileCount ?? DEFAULT_READBACK_CHUNK_TILES))
  );
  const stagingPool = ctx.stagingPool ?? getDeviceReadbackStagingPool(ctx.device);
  const fullTileBufferBytes = computeReadbackBytesPerRow(ctx.tileSize) * ctx.tileSize;
  let putImageDataMsUsed = 0;
  let writtenCount = 0;

  for (let start = 0; start < tiles.length; start += chunkSize) {
    if (shouldAbort?.()) {
      return;
    }
    if (
      maxPutImageDataMsPerSlice !== undefined &&
      writtenCount > 0 &&
      putImageDataMsUsed >= maxPutImageDataMsPerSlice
    ) {
      return;
    }

    const chunkCoords = tiles.slice(start, start + chunkSize);
    const queued: QueuedTileReadback[] = [];
    const skippedCoords: TileCoord[] = [];
    let encoder: GPUCommandEncoder | null = null;

    try {
      for (const coord of chunkCoords) {
        const tile = ctx.layerStore.getTile(layerId, coord);
        if (!tile) {
          if (params.requireResident?.(coord))
            throw new Error('Missing pending tile ' + layerId + ':' + coord.x + ',' + coord.y);
          skippedCoords.push(coord);
          continue;
        }
        const rect = ctx.layerStore.getTileRect(coord);
        if (rect.width <= 0 || rect.height <= 0) {
          skippedCoords.push(coord);
          continue;
        }

        const bytesPerRow = computeReadbackBytesPerRow(rect.width);
        const bufferSize = Math.max(bytesPerRow * rect.height, fullTileBufferBytes);
        const readbackBuffer = stagingPool.acquire(bufferSize, 'Tile Readback');
        encoder ??= ctx.device.createCommandEncoder({ label: 'Batched Tile Readback' });
        encoder.copyTextureToBuffer(
          { texture: tile.texture, origin: { x: 0, y: 0 } },
          { buffer: readbackBuffer, bytesPerRow },
          [rect.width, rect.height]
        );
        queued.push({ coord, rect, bytesPerRow, buffer: readbackBuffer });
      }

      for (const coord of skippedCoords) {
        ctx.layerStore.setTilePinned?.(layerId, coord, false);
        onTileWritten?.(coord);
      }

      if (queued.length === 0 || !encoder) {
        continue;
      }

      ctx.device.queue.submit([encoder.finish()]);
      await Promise.all(queued.map((entry) => entry.buffer.mapAsync(GPUMapMode.READ)));

      for (const entry of queued) {
        if (shouldAbort?.()) {
          return;
        }
        if (
          maxPutImageDataMsPerSlice !== undefined &&
          writtenCount > 0 &&
          putImageDataMsUsed >= maxPutImageDataMsPerSlice
        ) {
          return;
        }

        const t0 = performance.now();
        const { coord, rect, bytesPerRow, buffer } = entry;
        const mapped = new Uint8Array(buffer.getMappedRange(0, bytesPerRow * rect.height));
        const data = new Uint8ClampedArray(rect.width * rect.height * 4);
        const rowBytes = rect.width * 4;

        for (let y = 0; y < rect.height; y += 1) {
          const rowStart = y * bytesPerRow;
          data.set(mapped.subarray(rowStart, rowStart + rowBytes), y * rowBytes);
        }

        targetCtx.putImageData(
          new ImageData(data, rect.width, rect.height),
          rect.originX,
          rect.originY
        );
        putImageDataMsUsed += performance.now() - t0;
        writtenCount += 1;
        ctx.layerStore.setTilePinned?.(layerId, coord, false);
        onTileWritten?.(coord);
      }
    } finally {
      for (const entry of queued) {
        stagingPool.release(entry.buffer);
      }
    }
  }
}

/**
 * Read back a single layer's pixels as a full-canvas RGBA ImageData. Only
 * tiles actually allocated for this layer are mapped from the GPU; unallocated
 * regions stay transparent (the output buffer is zero-filled), which keeps
 * this byte-for-byte identical to walking the full tile grid while avoiding a
 * transparent-texture map for every empty tile.
 */
export async function readbackLayerExport(
  ctx: GpuCanvasRendererReadbackContext,
  params: ReadbackLayerExportParams
): Promise<ImageData> {
  const { layerId, targetCtx, region } = params;
  const { x, y, width, height } = region ?? { x: 0, y: 0, width: ctx.width, height: ctx.height };
  if (
    ![x, y, width, height].every(Number.isSafeInteger) ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    x + width > ctx.width ||
    y + height > ctx.height
  )
    throw Error('INVALID_REGION');
  const out = new Uint8ClampedArray(width * height * 4);
  const requested = region
    ? ctx.getTilesForRect({ left: x, top: y, right: x + width, bottom: y + height })
    : undefined;
  ctx.ensureEvictedTilesResident?.(layerId, requested);
  const coords =
    requested ??
    ctx.layerStore
      .listTiles(layerId)
      .map((tile) => tile.coord)
      .sort((a, b) => a.y - b.y || a.x - b.x);
  let count = 0;
  for (const coord of coords) {
    const tile = ctx.layerStore.getTile(layerId, coord);
    if (!tile) continue;
    const r = ctx.layerStore.getTileRect(coord);
    const left = Math.max(x, r.originX),
      top = Math.max(y, r.originY);
    const w = Math.min(x + width, r.originX + r.width) - left,
      h = Math.min(y + height, r.originY + r.height) - top;
    if (w <= 0 || h <= 0) continue;
    count++;
    await readbackTextureRectToImageData(ctx, {
      texture: tile.texture,
      rect: { originX: left - x, originY: top - y, width: w, height: h },
      source: { x: left - r.originX, y: top - r.originY },
      destWidth: width,
      out,
      destroyTextureAfterReadback: false,
    });
  }
  recordLastGpuLayerReadbackTileCount(layerId, count);
  const image = new ImageData(out, width, height);
  targetCtx?.putImageData(image, x, y);
  return image;
}

export async function readbackFlattenedExport(
  ctx: GpuCanvasRendererReadbackContext,
  params: ReadbackFlattenedExportParams
): Promise<ImageData> {
  const { targetCtx } = params;
  const visibleLayers = params.layers.filter((layer) => layer.visible);
  const chunkSize = normalizeExportChunkSize(params.chunkSize, ctx.tileSize);
  const region = params.region;
  const { x, y, width, height } = region ?? { x: 0, y: 0, width: ctx.width, height: ctx.height };
  if (
    ![x, y, width, height].every(Number.isSafeInteger) ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    x + width > ctx.width ||
    y + height > ctx.height
  )
    throw Error('INVALID_REGION');
  const out = new Uint8ClampedArray(width * height * 4);

  if (visibleLayers.length === 0) {
    const image = new ImageData(out, width, height);
    targetCtx?.putImageData(image, x, y);
    return image;
  }

  const chunks = region ? [region] : buildExportChunkRects(ctx.width, ctx.height, chunkSize);
  for (const chunk of chunks) {
    const tiles = ctx.getTilesForRect({
      left: chunk.x,
      top: chunk.y,
      right: chunk.x + chunk.width,
      bottom: chunk.y + chunk.height,
    });

    for (const coord of tiles) {
      params.checkpoint?.();
      const rect = ctx.layerStore.getTileRect(coord);
      const left = Math.max(x, rect.originX),
        top = Math.max(y, rect.originY);
      const w = Math.min(x + width, rect.originX + rect.width) - left,
        h = Math.min(y + height, rect.originY + rect.height) - top;
      if (w <= 0 || h <= 0) continue;
      if (region)
        for (const layer of visibleLayers) ctx.ensureEvictedTilesResident?.(layer.id, [coord]);
      const sourceTexture = await composeFlattenedTileTexture(ctx, {
        coord,
        tileRect: rect,
        layers: visibleLayers,
      });
      await readbackTextureRectToImageData(ctx, {
        texture: sourceTexture,
        rect: { originX: left - x, originY: top - y, width: w, height: h },
        source: { x: left - rect.originX, y: top - rect.originY },
        destWidth: width,
        out,
        destroyTextureAfterReadback: true,
      });
    }
  }

  const image = new ImageData(out, width, height);
  targetCtx?.putImageData(image, x, y);
  return image;
}

async function composeFlattenedTileTexture(
  ctx: GpuCanvasRendererReadbackContext,
  args: {
    coord: TileCoord;
    tileRect: TileRect;
    layers: GpuRenderableLayer[];
  }
): Promise<GPUTexture> {
  const { coord, tileRect, layers } = args;
  ctx.resetLayerBlendUniforms?.(Math.max(1, layers.length));
  const encoder = ctx.device.createCommandEncoder();

  let current: FlattenedTileSourceRef = {
    texture: ctx.transparentLayerTexture,
    view: ctx.transparentLayerView,
    source: 'transparent',
  };

  for (const layer of layers) {
    const source = ctx.resolveLayerTileRef(layer.id, coord);
    current = ctx.blendLayerIntoCurrent({
      encoder,
      current,
      layer,
      source,
      tileRect,
    });
  }

  const copyTarget = ctx.createTempTileTexture();
  try {
    encoder.copyTextureToTexture({ texture: current.texture }, { texture: copyTarget }, [
      ctx.tileSize,
      ctx.tileSize,
      1,
    ]);
    ctx.flushLayerBlendUniforms?.();
    ctx.device.queue.submit([encoder.finish()]);
    await ctx.device.queue.onSubmittedWorkDone();
    return copyTarget;
  } catch (error) {
    copyTarget.destroy();
    throw error;
  }
}

async function readbackTextureRectToImageData(
  ctx: GpuCanvasRendererReadbackContext,
  args: {
    texture: GPUTexture;
    rect: TileRect;
    source?: { x: number; y: number };
    destWidth?: number;
    out: Uint8ClampedArray;
    destroyTextureAfterReadback: boolean;
  }
): Promise<void> {
  const { texture, rect, out, destroyTextureAfterReadback } = args;
  const bytesPerRow = computeReadbackBytesPerRow(rect.width);
  const bufferSize = bytesPerRow * rect.height;
  let readbackBuffer: GPUBuffer | undefined;
  try {
    readbackBuffer = ctx.device.createBuffer({
      label: 'Export Tile Readback',
      size: bufferSize,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    const encoder = ctx.device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture, origin: args.source ?? { x: 0, y: 0 } },
      { buffer: readbackBuffer, bytesPerRow },
      [rect.width, rect.height]
    );
    ctx.device.queue.submit([encoder.finish()]);
    await readbackBuffer.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(readbackBuffer.getMappedRange());
    await copyMappedRowsToImageDataChunked({
      mapped,
      bytesPerRow,
      width: rect.width,
      height: rect.height,
      dest: out,
      destWidth: args.destWidth ?? ctx.width,
      destX: rect.originX,
      destY: rect.originY,
    });
  } finally {
    if (readbackBuffer?.mapState === 'mapped') {
      readbackBuffer.unmap();
    }
    readbackBuffer?.destroy();
    if (destroyTextureAfterReadback) {
      texture.destroy();
    }
  }
}
