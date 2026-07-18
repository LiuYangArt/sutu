import type { Rect } from '@/utils/strokeBuffer';
import {
  buildExportChunkRects,
  computeReadbackBytesPerRow,
  copyMappedRowsToImageDataChunked,
  normalizeExportChunkSize,
} from './exportReadback';
import { GpuLayerStore, type TileCoord, type TileRect } from './GpuLayerStore';
import type { GpuRenderableLayer } from '../types';

type FlattenedTileSourceKind =
  | 'transparent'
  | 'layer'
  | 'below-cache'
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
}

export interface ReadbackLayerExportParams {
  layerId: string;
  chunkSize?: number;
  targetCtx?: CanvasRenderingContext2D;
}

export interface ReadbackFlattenedExportParams {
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
  transparentLayerTexture: GPUTexture;
  transparentLayerView: GPUTextureView;
  getTilesForRect: (rect: Rect) => TileCoord[];
  createTempTileTexture: () => GPUTexture;
  resolveLayerTileRef: (layerId: string, coord: TileCoord) => FlattenedTileSourceRef;
  blendLayerIntoCurrent: (args: {
    encoder: GPUCommandEncoder;
    current: FlattenedTileSourceRef;
    layer: GpuRenderableLayer;
    source: FlattenedTileSourceRef;
    tileRect: TileRect;
  }) => FlattenedTileSourceRef;
}

export async function readbackTilesToLayer(
  ctx: GpuCanvasRendererReadbackContext,
  params: ReadbackTarget
): Promise<void> {
  const { layerId, tiles, targetCtx } = params;
  if (tiles.length === 0) return;

  await ctx.device.queue.onSubmittedWorkDone();

  for (const coord of tiles) {
    const tile = ctx.layerStore.getTile(layerId, coord);
    if (!tile) continue;

    const rect = ctx.layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;

    const bytesPerRow = computeReadbackBytesPerRow(rect.width);
    const bufferSize = bytesPerRow * rect.height;
    const readbackBuffer = ctx.device.createBuffer({
      label: 'Tile Readback',
      size: bufferSize,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    try {
      const encoder = ctx.device.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: tile.texture, origin: { x: 0, y: 0 } },
        { buffer: readbackBuffer, bytesPerRow },
        [rect.width, rect.height]
      );
      ctx.device.queue.submit([encoder.finish()]);

      await readbackBuffer.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(readbackBuffer.getMappedRange());
      const data = new Uint8ClampedArray(rect.width * rect.height * 4);

      for (let y = 0; y < rect.height; y += 1) {
        const rowStart = y * bytesPerRow;
        const dstStart = y * rect.width * 4;
        data.set(mapped.subarray(rowStart, rowStart + rect.width * 4), dstStart);
      }

      targetCtx.putImageData(
        new ImageData(data, rect.width, rect.height),
        rect.originX,
        rect.originY
      );
    } finally {
      if (readbackBuffer.mapState === 'mapped') {
        readbackBuffer.unmap();
      }
      readbackBuffer.destroy();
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
  const { layerId, targetCtx } = params;
  const out = new Uint8ClampedArray(ctx.width * ctx.height * 4);

  const allocatedTiles = ctx.layerStore
    .listTiles(layerId)
    .map((tile) => tile.coord)
    .sort((a, b) => a.y - b.y || a.x - b.x);

  for (const coord of allocatedTiles) {
    const rect = ctx.layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;
    const tile = ctx.layerStore.getTile(layerId, coord);
    if (!tile) continue;
    await readbackTextureRectToImageData(ctx, {
      texture: tile.texture,
      rect,
      out,
      destroyTextureAfterReadback: false,
    });
  }

  const image = new ImageData(out, ctx.width, ctx.height);
  targetCtx?.putImageData(image, 0, 0);
  return image;
}

export async function readbackFlattenedExport(
  ctx: GpuCanvasRendererReadbackContext,
  params: ReadbackFlattenedExportParams
): Promise<ImageData> {
  const { targetCtx } = params;
  const visibleLayers = params.layers.filter((layer) => layer.visible);
  const chunkSize = normalizeExportChunkSize(params.chunkSize, ctx.tileSize);
  const out = new Uint8ClampedArray(ctx.width * ctx.height * 4);

  if (visibleLayers.length === 0) {
    const image = new ImageData(out, ctx.width, ctx.height);
    targetCtx?.putImageData(image, 0, 0);
    return image;
  }

  const chunks = buildExportChunkRects(ctx.width, ctx.height, chunkSize);
  for (const chunk of chunks) {
    const tiles = ctx.getTilesForRect({
      left: chunk.x,
      top: chunk.y,
      right: chunk.x + chunk.width,
      bottom: chunk.y + chunk.height,
    });

    for (const coord of tiles) {
      const rect = ctx.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const sourceTexture = await composeFlattenedTileTexture(ctx, {
        coord,
        tileRect: rect,
        layers: visibleLayers,
      });
      await readbackTextureRectToImageData(ctx, {
        texture: sourceTexture,
        rect,
        out,
        destroyTextureAfterReadback: true,
      });
    }
  }

  const image = new ImageData(out, ctx.width, ctx.height);
  targetCtx?.putImageData(image, 0, 0);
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
  encoder.copyTextureToTexture({ texture: current.texture }, { texture: copyTarget }, [
    ctx.tileSize,
    ctx.tileSize,
    1,
  ]);
  ctx.device.queue.submit([encoder.finish()]);
  await ctx.device.queue.onSubmittedWorkDone();
  return copyTarget;
}

async function readbackTextureRectToImageData(
  ctx: GpuCanvasRendererReadbackContext,
  args: {
    texture: GPUTexture;
    rect: TileRect;
    out: Uint8ClampedArray;
    destroyTextureAfterReadback: boolean;
  }
): Promise<void> {
  const { texture, rect, out, destroyTextureAfterReadback } = args;
  const bytesPerRow = computeReadbackBytesPerRow(rect.width);
  const bufferSize = bytesPerRow * rect.height;
  const readbackBuffer = ctx.device.createBuffer({
    label: 'Export Tile Readback',
    size: bufferSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  try {
    const encoder = ctx.device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture, origin: { x: 0, y: 0 } },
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
      destWidth: ctx.width,
      destX: rect.originX,
      destY: rect.originY,
    });
  } finally {
    if (readbackBuffer.mapState === 'mapped') {
      readbackBuffer.unmap();
    }
    readbackBuffer.destroy();
    if (destroyTextureAfterReadback) {
      texture.destroy();
    }
  }
}
