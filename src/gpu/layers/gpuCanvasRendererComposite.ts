import type { GpuRenderableLayer, StrokeCompositeMode } from '../types';
import type { TileDrawRegion } from './dirtyTileClip';
import { computeClampedDisplayViewport } from './displayViewport';
import { GpuLayerStore, type TileCoord, type TileHandle, type TileRect } from './GpuLayerStore';
import {
  packLayerBlendUniform,
  packTileCompositeUniform,
  writeLayerBlendUniform,
  writeTileCompositeUniform,
  type TileCompositeUniformWriteArgs,
} from './gpuCanvasRendererUniforms';
import type { GpuBindGroupCache } from './gpuBindGroupCache';
import type { GpuUniformBatchBuffer } from './gpuUniformBatchBuffer';
import type { LruTileTextureCache } from './gpuTileCompositeCache';

export type TilingPreviewLayout = 'tileXY' | 'panoramaX';

type TilingPreviewCellOffset = Readonly<{ x: number; y: number }>;

const TILING_PREVIEW_CELL_OFFSETS: ReadonlyArray<TilingPreviewCellOffset> = Object.freeze([
  { x: 0, y: 0 },
  { x: -1, y: -1 },
  { x: 0, y: -1 },
  { x: 1, y: -1 },
  { x: -1, y: 0 },
  { x: 1, y: 0 },
  { x: -1, y: 1 },
  { x: 0, y: 1 },
  { x: 1, y: 1 },
]);

const PANORAMA_PREVIEW_CELL_OFFSETS: ReadonlyArray<TilingPreviewCellOffset> = Object.freeze([
  { x: -0.75, y: -1 },
  { x: -1.75, y: -1 },
  { x: 0.25, y: -1 },
]);

export function resolveTilingPreviewCellOffsets(
  layout: TilingPreviewLayout | undefined
): ReadonlyArray<TilingPreviewCellOffset> {
  return layout === 'panoramaX' ? PANORAMA_PREVIEW_CELL_OFFSETS : TILING_PREVIEW_CELL_OFFSETS;
}

export type TileSourceKind =
  | 'transparent'
  | 'layer'
  | 'below-cache'
  | 'above-cache'
  | 'composed-cache'
  | 'work-a'
  | 'work-b'
  | 'active-preview';

export interface TileSourceRef {
  texture: GPUTexture;
  view: GPUTextureView;
  source: TileSourceKind;
}

export interface GpuCanvasRendererCompositeContext {
  device: GPUDevice;
  width: number;
  height: number;
  presentationWidth: number;
  presentationHeight: number;
  tileSize: number;
  layerStore: GpuLayerStore;
  uniformBuffer: GPUBuffer;
  uniformData: ArrayBuffer;
  uniformStride: number;
  uniformStructBytes: number;
  tileCompositeUniformBatch?: GpuUniformBatchBuffer;
  defaultDitherStrength: number;
  bindGroupLayout: GPUBindGroupLayout;
  commitPipeline: GPURenderPipeline;
  transparentLayerTexture: GPUTexture;
  transparentLayerView: GPUTextureView;
  transparentScratchView: GPUTextureView;
  whiteMaskView: GPUTextureView;
  workTileTextureA: GPUTexture;
  workTileViewA: GPUTextureView;
  workTileTextureB: GPUTexture;
  workTileViewB: GPUTextureView;
  layerBlendBindGroupLayout: GPUBindGroupLayout;
  layerBlendPipeline: GPURenderPipeline;
  layerBlendUniformBuffer: GPUBuffer;
  layerBlendUniformBytes: number;
  layerBlendUniformBatch?: GpuUniformBatchBuffer;
  nextLayerBlendUniformOffset: () => number;
  bindGroupCache?: GpuBindGroupCache;
  normalizeBlendMode: (
    blendMode: GpuRenderableLayer['blendMode']
  ) => GpuRenderableLayer['blendMode'];
  encodeBlendMode: (blendMode: GpuRenderableLayer['blendMode']) => number;
  createTileRenderTexture: (label: string) => GPUTexture;
  belowCacheTiles: LruTileTextureCache | Map<string, { texture: GPUTexture; view: GPUTextureView }>;
  aboveCacheTiles?: LruTileTextureCache;
  getTileKey: (coord: TileCoord) => string;
  ensureTileResident?: (layerId: string, coord: TileCoord) => TileHandle | null;
  recordBelowCacheHit: () => void;
  recordBelowCacheMiss: () => void;
  recordAboveCacheHit?: () => void;
  recordAboveCacheMiss?: () => void;
}

function resolveLayerCompositeTarget(
  ctx: GpuCanvasRendererCompositeContext,
  current: TileSourceRef
): TileSourceRef {
  if (current.source === 'work-a') {
    return {
      texture: ctx.workTileTextureB,
      view: ctx.workTileViewB,
      source: 'work-b',
    };
  }

  return {
    texture: ctx.workTileTextureA,
    view: ctx.workTileViewA,
    source: 'work-a',
  };
}

function resolveTileViewport(
  drawRegion: TileDrawRegion | undefined,
  tileRect: TileRect
): TileDrawRegion {
  return drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
}

function resolvePassLoadOp(loadExistingTarget: boolean | undefined): GPULoadOp {
  return loadExistingTarget ? 'load' : 'clear';
}

export function resolveLayerTileRef(
  ctx: GpuCanvasRendererCompositeContext,
  layerId: string,
  coord: TileCoord
): TileSourceRef {
  const tile = ctx.ensureTileResident
    ? ctx.ensureTileResident(layerId, coord)
    : ctx.layerStore.getTile(layerId, coord);
  if (tile) {
    return {
      texture: tile.texture,
      view: tile.view,
      source: 'layer',
    };
  }

  return {
    texture: ctx.transparentLayerTexture,
    view: ctx.transparentLayerView,
    source: 'transparent',
  };
}

export function blendLayerIntoCurrent(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    encoder: GPUCommandEncoder;
    current: TileSourceRef;
    layer: GpuRenderableLayer;
    source: TileSourceRef;
    tileRect: TileRect;
    targetOverride?: TileSourceRef;
  }
): TileSourceRef {
  const { encoder, current, layer, source, tileRect, targetOverride } = args;
  const opacity = Math.max(0, Math.min(1, layer.opacity / 100));
  if (opacity <= 0 || source.source === 'transparent') {
    return current;
  }

  const target = targetOverride ?? resolveLayerCompositeTarget(ctx, current);

  renderLayerBlendPass(ctx, {
    encoder,
    targetView: target.view,
    baseView: current.view,
    sourceView: source.view,
    tileRect,
    layerOpacity: opacity,
    blendMode: ctx.normalizeBlendMode(layer.blendMode),
  });

  return target;
}

function isLruTileCache(
  cache: GpuCanvasRendererCompositeContext['belowCacheTiles']
): cache is LruTileTextureCache {
  return typeof (cache as LruTileTextureCache).getClean === 'function';
}

export function resolveBelowCompositeTile(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    encoder: GPUCommandEncoder;
    coord: TileCoord;
    tileRect: TileRect;
    belowLayers: GpuRenderableLayer[];
  }
): TileSourceRef {
  const { encoder, coord, tileRect, belowLayers } = args;
  if (belowLayers.length === 0) {
    return {
      texture: ctx.transparentLayerTexture,
      view: ctx.transparentLayerView,
      source: 'transparent',
    };
  }

  if (belowLayers.length === 1) {
    const only = belowLayers[0]!;
    if (only.opacity >= 100 && only.blendMode === 'normal') {
      ctx.recordBelowCacheHit();
      return resolveLayerTileRef(ctx, only.id, coord);
    }
  }

  const key = ctx.getTileKey(coord);
  const cached = isLruTileCache(ctx.belowCacheTiles)
    ? ctx.belowCacheTiles.getClean(key)
    : ctx.belowCacheTiles.get(key);
  if (cached) {
    ctx.recordBelowCacheHit();
    return {
      texture: cached.texture,
      view: cached.view,
      source: 'below-cache',
    };
  }

  ctx.recordBelowCacheMiss();
  let belowTarget: GPUTexture;
  let belowTargetView: GPUTextureView;
  if (isLruTileCache(ctx.belowCacheTiles)) {
    const acquired = ctx.belowCacheTiles.acquireForWrite(
      key,
      () => ctx.createTileRenderTexture(`Below Cache ${key}`),
      true
    );
    belowTarget = acquired.texture;
    belowTargetView = acquired.view;
  } else {
    belowTarget = ctx.createTileRenderTexture(`Below Cache ${key}`);
    belowTargetView = belowTarget.createView();
    ctx.belowCacheTiles.set(key, { texture: belowTarget, view: belowTargetView });
  }

  let current: TileSourceRef = {
    texture: ctx.transparentLayerTexture,
    view: ctx.transparentLayerView,
    source: 'transparent',
  };

  for (const layer of belowLayers) {
    const source = resolveLayerTileRef(ctx, layer.id, coord);
    current = blendLayerIntoCurrent(ctx, {
      encoder,
      current,
      layer,
      source,
      tileRect,
    });
  }

  encoder.copyTextureToTexture({ texture: current.texture }, { texture: belowTarget }, [
    ctx.tileSize,
    ctx.tileSize,
    1,
  ]);
  return {
    texture: belowTarget,
    view: belowTargetView,
    source: 'below-cache',
  };
}

/**
 * Pre-composites a contiguous run of 'normal' above layers (length >= 2) into aboveCacheTiles.
 * Non-normal modes (including 'dissolve') must never be passed into this helper.
 */
export function resolveAboveNormalRunTile(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    encoder: GPUCommandEncoder;
    coord: TileCoord;
    tileRect: TileRect;
    runId: string;
    layers: readonly GpuRenderableLayer[];
  }
): TileSourceRef {
  const { encoder, coord, tileRect, runId, layers } = args;
  const key = `${runId}:${ctx.getTileKey(coord)}`;
  const cached = ctx.aboveCacheTiles?.getClean(key) ?? null;
  if (cached) {
    ctx.recordAboveCacheHit?.();
    return {
      texture: cached.texture,
      view: cached.view,
      source: 'above-cache',
    };
  }

  const resolvedSources = layers.map((layer) => ({
    layer,
    source: resolveLayerTileRef(ctx, layer.id, coord),
  }));
  const nonEmptySources = resolvedSources.filter((item) => item.source.source !== 'transparent');
  if (nonEmptySources.length === 0) {
    ctx.recordAboveCacheHit?.();
    return {
      texture: ctx.transparentLayerTexture,
      view: ctx.transparentLayerView,
      source: 'transparent',
    };
  }

  ctx.recordAboveCacheMiss?.();
  const acquired = ctx.aboveCacheTiles
    ? ctx.aboveCacheTiles.acquireForWrite(
        key,
        () => ctx.createTileRenderTexture(`Above Cache ${key}`),
        true
      )
    : (() => {
        const texture = ctx.createTileRenderTexture(`Above Cache ${key}`);
        return { texture, view: texture.createView(), dirty: false };
      })();

  const targetRef: TileSourceRef = {
    texture: acquired.texture,
    view: acquired.view,
    source: 'above-cache',
  };

  let current: TileSourceRef = {
    texture: ctx.transparentLayerTexture,
    view: ctx.transparentLayerView,
    source: 'transparent',
  };

  for (let i = 0; i < nonEmptySources.length; i += 1) {
    const item = nonEmptySources[i]!;
    const isLast = i === nonEmptySources.length - 1;
    current = blendLayerIntoCurrent(ctx, {
      encoder,
      current,
      layer: item.layer,
      source: item.source,
      tileRect,
      targetOverride: isLast ? targetRef : undefined,
    });
  }

  if (current.texture !== acquired.texture) {
    encoder.copyTextureToTexture({ texture: current.texture }, { texture: acquired.texture }, [
      ctx.tileSize,
      ctx.tileSize,
      1,
    ]);
  }
  return targetRef;
}

export function drawDisplayTileInstances(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    pass: GPURenderPassEncoder;
    tileView: GPUTextureView;
    tileRect: TileRect;
    uniformIndex: number;
    allocateUniformIndex?: () => number;
    tilingPreviewEnabled: boolean;
    tilingPreviewCellOffsets: ReadonlyArray<TilingPreviewCellOffset>;
  }
): number {
  const {
    pass,
    tileView,
    tileRect,
    uniformIndex,
    allocateUniformIndex,
    tilingPreviewEnabled,
    tilingPreviewCellOffsets,
  } = args;
  if (!tilingPreviewEnabled) {
    const slotIndex = allocateUniformIndex ? allocateUniformIndex() : uniformIndex;
    return drawDisplayTile(ctx, {
      pass,
      tileView,
      tileRect,
      uniformIndex: slotIndex,
      canvasWidth: ctx.presentationWidth,
      canvasHeight: ctx.presentationHeight,
    })
      ? 1
      : 0;
  }

  let drawCount = 0;
  for (const offset of tilingPreviewCellOffsets) {
    const drawOffsetX = (offset.x + 1) * ctx.width;
    const drawOffsetY = (offset.y + 1) * ctx.height;
    const slotIndex = allocateUniformIndex ? allocateUniformIndex() : uniformIndex + drawCount;
    const drawn = drawDisplayTile(ctx, {
      pass,
      tileView,
      tileRect,
      uniformIndex: slotIndex,
      canvasWidth: ctx.presentationWidth,
      canvasHeight: ctx.presentationHeight,
      drawOffsetX,
      drawOffsetY,
    });
    if (drawn) {
      drawCount += 1;
    }
  }

  return drawCount;
}

function writeCompositeUniformSlot(
  ctx: GpuCanvasRendererCompositeContext,
  index: number,
  data: TileCompositeUniformWriteArgs
): { uniformBuffer: GPUBuffer; uniformOffset: number } {
  if (ctx.tileCompositeUniformBatch) {
    const slot = ctx.tileCompositeUniformBatch.writeSlotAt(index);
    packTileCompositeUniform(slot.view, slot.byteOffset, data);
    return {
      uniformBuffer: ctx.tileCompositeUniformBatch.buffer,
      uniformOffset: slot.byteOffset,
    };
  }
  const uniformOffset = writeTileCompositeUniform({
    device: ctx.device,
    buffer: ctx.uniformBuffer,
    uniformData: ctx.uniformData,
    uniformStride: ctx.uniformStride,
    index,
    data,
  });
  return { uniformBuffer: ctx.uniformBuffer, uniformOffset };
}

function acquireTileCompositeBindGroup(
  ctx: GpuCanvasRendererCompositeContext,
  uniformBuffer: GPUBuffer,
  tileView: GPUTextureView,
  scratchView: GPUTextureView,
  selectionView: GPUTextureView
): GPUBindGroup {
  if (ctx.bindGroupCache) {
    return ctx.bindGroupCache.getTileCompositeBindGroup({
      device: ctx.device,
      layout: ctx.bindGroupLayout,
      uniformBuffer,
      uniformStructBytes: ctx.uniformStructBytes,
      tileView,
      scratchView,
      selectionView,
    });
  }
  return ctx.device.createBindGroup({
    layout: ctx.bindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer, size: ctx.uniformStructBytes } },
      { binding: 1, resource: tileView },
      { binding: 2, resource: scratchView },
      { binding: 3, resource: selectionView },
    ],
  });
}

export function renderCompositePass(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    tileView: GPUTextureView;
    scratchView: GPUTextureView;
    selectionView: GPUTextureView;
    selectionOriginX?: number;
    selectionOriginY?: number;
    selectionMode?: number;
    selectionExtentPacked?: number;
    scratchOriginX?: number;
    scratchOriginY?: number;
    tileRect: TileRect;
    drawRegion?: TileDrawRegion;
    strokeOpacity: number;
    compositeMode: StrokeCompositeMode;
    renderScale: number;
    applyDither: boolean;
    ditherStrength: number;
    loadExistingTarget?: boolean;
    uniformIndex: number;
  }
): void {
  const {
    encoder,
    targetView,
    tileView,
    scratchView,
    selectionView,
    selectionOriginX = 0,
    selectionOriginY = 0,
    selectionMode = 0,
    selectionExtentPacked = 0,
    scratchOriginX = 0,
    scratchOriginY = 0,
    tileRect,
    drawRegion,
    strokeOpacity,
    compositeMode,
    renderScale,
    applyDither,
    ditherStrength,
    loadExistingTarget,
    uniformIndex,
  } = args;

  const { uniformBuffer, uniformOffset } = writeCompositeUniformSlot(ctx, uniformIndex, {
    canvasWidth: ctx.width,
    canvasHeight: ctx.height,
    tileOriginX: tileRect.originX,
    tileOriginY: tileRect.originY,
    positionOriginX: tileRect.originX,
    positionOriginY: tileRect.originY,
    strokeOpacity,
    compositeMode,
    applyDither,
    ditherStrength,
    renderScale,
    selectionOriginX,
    selectionOriginY,
    selectionMode,
    selectionExtentPacked,
    scratchOriginX,
    scratchOriginY,
  });

  const bindGroup = acquireTileCompositeBindGroup(
    ctx,
    uniformBuffer,
    tileView,
    scratchView,
    selectionView
  );

  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: resolvePassLoadOp(loadExistingTarget),
        storeOp: 'store',
      },
    ],
  });

  pass.setPipeline(ctx.commitPipeline);
  pass.setBindGroup(0, bindGroup, [uniformOffset]);
  const viewport = resolveTileViewport(drawRegion, tileRect);
  pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
  pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
  pass.draw(6, 1, 0, 0);
  pass.end();
}

function drawDisplayTile(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    pass: GPURenderPassEncoder;
    tileView: GPUTextureView;
    tileRect: TileRect;
    uniformIndex: number;
    canvasWidth: number;
    canvasHeight: number;
    drawOffsetX?: number;
    drawOffsetY?: number;
  }
): boolean {
  const {
    pass,
    tileView,
    tileRect,
    uniformIndex,
    canvasWidth,
    canvasHeight,
    drawOffsetX = 0,
    drawOffsetY = 0,
  } = args;
  const displayRect: TileRect = {
    originX: tileRect.originX + drawOffsetX,
    originY: tileRect.originY + drawOffsetY,
    width: tileRect.width,
    height: tileRect.height,
  };
  const viewport = computeClampedDisplayViewport(displayRect, canvasWidth, canvasHeight);
  if (!viewport) {
    return false;
  }

  const { uniformBuffer, uniformOffset } = writeCompositeUniformSlot(ctx, uniformIndex, {
    canvasWidth,
    canvasHeight,
    tileOriginX: displayRect.originX,
    tileOriginY: displayRect.originY,
    positionOriginX: 0,
    positionOriginY: 0,
    strokeOpacity: 0,
    compositeMode: 'paint',
    applyDither: false,
    ditherStrength: ctx.defaultDitherStrength,
    renderScale: 1,
  });

  const bindGroup = acquireTileCompositeBindGroup(
    ctx,
    uniformBuffer,
    tileView,
    ctx.transparentScratchView,
    ctx.whiteMaskView
  );

  pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
  pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
  pass.setBindGroup(0, bindGroup, [uniformOffset]);
  pass.draw(6, 1, 0, 0);
  return true;
}

function renderLayerBlendPass(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    baseView: GPUTextureView;
    sourceView: GPUTextureView;
    tileRect: TileRect;
    layerOpacity: number;
    blendMode: GpuRenderableLayer['blendMode'];
  }
): void {
  const { encoder, targetView, baseView, sourceView, tileRect, layerOpacity, blendMode } = args;
  const encodedBlendMode = ctx.encodeBlendMode(blendMode);
  let uniformBuffer: GPUBuffer;
  let uniformOffset: number;

  if (ctx.layerBlendUniformBatch) {
    const slot = ctx.layerBlendUniformBatch.allocateSlot();
    packLayerBlendUniform(slot.view, slot.byteOffset, {
      tileRect,
      layerOpacity,
      blendMode: encodedBlendMode,
    });
    uniformBuffer = ctx.layerBlendUniformBatch.buffer;
    uniformOffset = slot.byteOffset;
  } else {
    uniformOffset = ctx.nextLayerBlendUniformOffset();
    writeLayerBlendUniform({
      device: ctx.device,
      buffer: ctx.layerBlendUniformBuffer,
      offset: uniformOffset,
      tileRect,
      layerOpacity,
      blendMode: encodedBlendMode,
      uniformBytes: ctx.layerBlendUniformBytes,
    });
    uniformBuffer = ctx.layerBlendUniformBuffer;
  }

  const bindGroup = ctx.bindGroupCache
    ? ctx.bindGroupCache.getLayerBlendBindGroup({
        device: ctx.device,
        layout: ctx.layerBlendBindGroupLayout,
        uniformBuffer,
        uniformBytes: ctx.layerBlendUniformBytes,
        baseView,
        sourceView,
      })
    : ctx.device.createBindGroup({
        layout: ctx.layerBlendBindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: uniformBuffer,
              size: ctx.layerBlendUniformBytes,
            },
          },
          { binding: 1, resource: baseView },
          { binding: 2, resource: sourceView },
        ],
      });

  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(ctx.layerBlendPipeline);
  pass.setBindGroup(0, bindGroup, [uniformOffset]);
  pass.setViewport(0, 0, tileRect.width, tileRect.height, 0, 1);
  pass.setScissorRect(0, 0, tileRect.width, tileRect.height);
  pass.draw(6, 1, 0, 0);
  pass.end();
}
