import type { GpuRenderableLayer, StrokeCompositeMode } from '../types';
import type { TileDrawRegion } from './dirtyTileClip';
import { computeClampedDisplayViewport } from './displayViewport';
import { GpuLayerStore, type TileCoord, type TileRect } from './GpuLayerStore';
import { writeLayerBlendUniform, writeTileCompositeUniform } from './gpuCanvasRendererUniforms';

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
  nextLayerBlendUniformOffset: () => number;
  normalizeBlendMode: (
    blendMode: GpuRenderableLayer['blendMode']
  ) => GpuRenderableLayer['blendMode'];
  encodeBlendMode: (blendMode: GpuRenderableLayer['blendMode']) => number;
  createTileRenderTexture: (label: string) => GPUTexture;
  belowCacheTiles: Map<string, { texture: GPUTexture; view: GPUTextureView }>;
  getTileKey: (coord: TileCoord) => string;
  recordBelowCacheHit: () => void;
  recordBelowCacheMiss: () => void;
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
  const tile = ctx.layerStore.getTile(layerId, coord);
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
  }
): TileSourceRef {
  const { encoder, current, layer, source, tileRect } = args;
  const opacity = Math.max(0, Math.min(1, layer.opacity / 100));
  if (opacity <= 0) {
    return current;
  }

  const target = resolveLayerCompositeTarget(ctx, current);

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

  const key = ctx.getTileKey(coord);
  const cached = ctx.belowCacheTiles.get(key);
  if (cached) {
    ctx.recordBelowCacheHit();
    return {
      texture: cached.texture,
      view: cached.view,
      source: 'below-cache',
    };
  }

  ctx.recordBelowCacheMiss();
  const belowTarget = ctx.createTileRenderTexture(`Below Cache ${key}`);
  const belowTargetView = belowTarget.createView();
  ctx.belowCacheTiles.set(key, { texture: belowTarget, view: belowTargetView });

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

export function drawDisplayTileInstances(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    pass: GPURenderPassEncoder;
    tileView: GPUTextureView;
    tileRect: TileRect;
    uniformIndex: number;
    tilingPreviewEnabled: boolean;
    tilingPreviewCellOffsets: ReadonlyArray<TilingPreviewCellOffset>;
  }
): number {
  const { pass, tileView, tileRect, uniformIndex, tilingPreviewEnabled, tilingPreviewCellOffsets } =
    args;
  if (!tilingPreviewEnabled) {
    return drawDisplayTile(ctx, {
      pass,
      tileView,
      tileRect,
      uniformIndex,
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
    const drawn = drawDisplayTile(ctx, {
      pass,
      tileView,
      tileRect,
      uniformIndex: uniformIndex + drawCount,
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

export function renderCompositePass(
  ctx: GpuCanvasRendererCompositeContext,
  args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    tileView: GPUTextureView;
    scratchView: GPUTextureView;
    selectionView: GPUTextureView;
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

  const uniformOffset = writeTileCompositeUniform({
    device: ctx.device,
    buffer: ctx.uniformBuffer,
    uniformData: ctx.uniformData,
    uniformStride: ctx.uniformStride,
    index: uniformIndex,
    data: {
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
    },
  });

  const bindGroup = ctx.device.createBindGroup({
    layout: ctx.bindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: ctx.uniformBuffer, size: ctx.uniformStructBytes } },
      { binding: 1, resource: tileView },
      { binding: 2, resource: scratchView },
      { binding: 3, resource: selectionView },
    ],
  });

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

  const uniformOffset = writeTileCompositeUniform({
    device: ctx.device,
    buffer: ctx.uniformBuffer,
    uniformData: ctx.uniformData,
    uniformStride: ctx.uniformStride,
    index: uniformIndex,
    data: {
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
    },
  });

  const bindGroup = ctx.device.createBindGroup({
    layout: ctx.bindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: ctx.uniformBuffer, size: ctx.uniformStructBytes } },
      { binding: 1, resource: tileView },
      { binding: 2, resource: ctx.transparentScratchView },
      { binding: 3, resource: ctx.whiteMaskView },
    ],
  });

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
  const uniformOffset = ctx.nextLayerBlendUniformOffset();
  writeLayerBlendUniform({
    device: ctx.device,
    buffer: ctx.layerBlendUniformBuffer,
    offset: uniformOffset,
    tileRect,
    layerOpacity,
    blendMode: ctx.encodeBlendMode(blendMode),
    uniformBytes: ctx.layerBlendUniformBytes,
  });

  const bindGroup = ctx.device.createBindGroup({
    layout: ctx.layerBlendBindGroupLayout,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: ctx.layerBlendUniformBuffer,
          offset: uniformOffset,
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
  pass.setBindGroup(0, bindGroup);
  pass.setViewport(0, 0, tileRect.width, tileRect.height, 0, 1);
  pass.setScissorRect(0, 0, tileRect.width, tileRect.height);
  pass.draw(6, 1, 0, 0);
  pass.end();
}
