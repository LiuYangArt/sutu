import { TRANSPARENT_BACKDROP_EPS } from '@/utils/layerBlendMath';
import type {
  GpuCurvesRenderParams,
  GpuGradientRenderParams,
  GpuSelectionFillRenderParams,
} from '../types';
import { CurvesLut } from './CurvesLut';
import { computeTileDrawRegion, type TileDrawRegion } from './dirtyTileClip';
import { GradientRampLut, type GradientRampLutUpdateInput } from './GradientRampLut';
import { GpuLayerStore, type TileCoord, type TileHandle, type TileRect } from './GpuLayerStore';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import type { GpuStrokeHistoryStore } from './GpuStrokeHistoryStore';
import { SelectionMaskGpu } from './SelectionMaskGpu';

const GRADIENT_UNIFORM_BYTES = 80;
const CURVES_UNIFORM_BYTES = 32;
const SELECTION_FILL_UNIFORM_BYTES = 48;

export interface CommitStrokeHistoryCapture {
  entryId: string;
  store: GpuStrokeHistoryStore;
}

export interface CommitGradientParams {
  layerId: string;
  gradient: GpuGradientRenderParams;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

export interface CommitCurvesParams {
  layerId: string;
  curves: GpuCurvesRenderParams;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

export interface CommitSelectionFillParams {
  layerId: string;
  fill: GpuSelectionFillRenderParams;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

export interface RenderGradientCompositePassArgs {
  encoder: GPUCommandEncoder;
  targetView: GPUTextureView;
  tileView: GPUTextureView;
  selectionView: GPUTextureView;
  tileRect: TileRect;
  drawRegion?: TileDrawRegion;
  gradient: GpuGradientRenderParams;
  loadExistingTarget?: boolean;
}

export interface RenderCurvesCompositePassArgs {
  encoder: GPUCommandEncoder;
  targetView: GPUTextureView;
  tileView: GPUTextureView;
  selectionView: GPUTextureView;
  tileRect: TileRect;
  drawRegion?: TileDrawRegion;
  curves: GpuCurvesRenderParams;
  loadExistingTarget?: boolean;
}

export interface RenderSelectionFillCompositePassArgs {
  encoder: GPUCommandEncoder;
  targetView: GPUTextureView;
  tileView: GPUTextureView;
  selectionView: GPUTextureView;
  tileRect: TileRect;
  drawRegion?: TileDrawRegion;
  fillColor: [number, number, number, number];
  loadExistingTarget?: boolean;
}

export interface GpuCanvasRendererColorEffectContext {
  device: GPUDevice;
  width: number;
  height: number;
  tileSize: number;
  defaultDitherStrength: number;
  layerStore: GpuLayerStore;
  selectionMask: SelectionMaskGpu;
  whiteMaskView: GPUTextureView;
  transparentLayerTexture: GPUTexture;
  transparentLayerView: GPUTextureView;
  gradientBindGroupLayout: GPUBindGroupLayout;
  gradientPipeline: GPURenderPipeline;
  gradientUniformBuffer: GPUBuffer;
  gradientRampLut: GradientRampLut;
  curvesBindGroupLayout: GPUBindGroupLayout;
  curvesPipeline: GPURenderPipeline;
  curvesUniformBuffer: GPUBuffer;
  curvesLut: CurvesLut;
  selectionFillBindGroupLayout: GPUBindGroupLayout;
  selectionFillPipeline: GPURenderPipeline;
  selectionFillUniformBuffer: GPUBuffer;
  ensureGradientUniformBufferCapacity: (requiredSlots: number) => void;
  ensureCurvesUniformBufferCapacity: (requiredSlots: number) => void;
  ensureSelectionFillUniformBufferCapacity: (requiredSlots: number) => void;
  writeGradientUniforms: (args: {
    canvasWidth: number;
    canvasHeight: number;
    tileOriginX: number;
    tileOriginY: number;
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    opacity: number;
    ditherEnabled: boolean;
    ditherStrength: number;
    shape: number;
    blendMode: number;
    transparentBackdropEps: number;
    selectionOriginX: number;
    selectionOriginY: number;
    selectionMode: number;
    selectionExtentPacked: number;
  }) => number;
  writeCurvesUniforms: (args: {
    canvasWidth: number;
    canvasHeight: number;
    tileOriginX: number;
    tileOriginY: number;
    selectionOriginX: number;
    selectionOriginY: number;
    selectionMode: number;
    selectionExtentPacked: number;
  }) => number;
  writeSelectionFillUniforms: (args: {
    canvasWidth: number;
    canvasHeight: number;
    tileOriginX: number;
    tileOriginY: number;
    fillColor: [number, number, number, number];
    selectionOriginX: number;
    selectionOriginY: number;
    selectionMode: number;
    selectionExtentPacked: number;
  }) => number;
  encodeBlendMode: (blendMode: GpuGradientRenderParams['blendMode']) => number;
  encodeGradientShape: (shape: GpuGradientRenderParams['shape']) => number;
  getTilesForRect: (rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }) => TileCoord[];
  createTempTileTexture: () => GPUTexture;
  ensureTileResident?: (
    layerId: string,
    coord: TileCoord,
    fallbackCanvas?: HTMLCanvasElement | null
  ) => TileHandle | null;
  isFullTileDraw: (drawRegion: TileDrawRegion, tileRect: TileRect) => boolean;
  bumpLayerContentGeneration: (layerId: string, tiles: TileCoord[]) => void;
  resolveSelectionFillColor: (
    color: GpuSelectionFillRenderParams['color'],
    opacity: number
  ) => [number, number, number, number];
  toGradientLutInput: (gradient: GpuGradientRenderParams) => GradientRampLutUpdateInput;
  resetGradientUniformWriteIndex: () => void;
  resetCurvesUniformWriteIndex: () => void;
  resetSelectionFillUniformWriteIndex: () => void;
}

export function commitGradientEffect(
  ctx: GpuCanvasRendererColorEffectContext,
  params: CommitGradientParams
): TileCoord[] {
  const { layerId, gradient, baseLayerCanvas, historyCapture } = params;
  const gradientDirtyRect = gradient.dirtyRect ?? {
    left: 0,
    top: 0,
    right: ctx.width,
    bottom: ctx.height,
  };
  const tiles = ctx.getTilesForRect(gradientDirtyRect);
  if (tiles.length === 0) return [];

  ctx.ensureGradientUniformBufferCapacity(tiles.length);
  ctx.resetGradientUniformWriteIndex();
  ctx.gradientRampLut.update(ctx.toGradientLutInput(gradient));
  const selectionView = ctx.selectionMask.getTextureView() ?? ctx.whiteMaskView;

  const encoder = ctx.device.createCommandEncoder();
  let activeLayerTmpTexture: GPUTexture | null = null;
  let activeLayerTmpView: GPUTextureView | null = null;
  const committedTiles: TileCoord[] = [];

  for (const coord of tiles) {
    const rect = ctx.layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;
    const drawRegion = computeTileDrawRegion(rect, gradientDirtyRect);
    if (!drawRegion) continue;

    let existingTile = ctx.ensureTileResident
      ? ctx.ensureTileResident(layerId, coord, baseLayerCanvas)
      : ctx.layerStore.getTile(layerId, coord);
    if (!existingTile && baseLayerCanvas) {
      ctx.layerStore.uploadTilesFromCanvas(layerId, baseLayerCanvas, [coord], {
        onlyMissing: true,
      });
      existingTile = ctx.layerStore.getTile(layerId, coord);
    }

    historyCapture?.store.captureBeforeTile(
      historyCapture.entryId,
      encoder,
      layerId,
      coord,
      existingTile?.texture ?? null
    );

    if (existingTile) {
      if (!activeLayerTmpTexture || !activeLayerTmpView) {
        activeLayerTmpTexture = ctx.createTempTileTexture();
        activeLayerTmpView = activeLayerTmpTexture.createView();
      }
      const preserveOutsideDirtyRegion = !ctx.isFullTileDraw(drawRegion, rect);
      if (preserveOutsideDirtyRegion) {
        encoder.copyTextureToTexture(
          { texture: existingTile.texture },
          { texture: activeLayerTmpTexture },
          [ctx.tileSize, ctx.tileSize, 1]
        );
      }

      renderGradientCompositePass(ctx, {
        encoder,
        targetView: activeLayerTmpView,
        tileView: existingTile.view,
        selectionView,
        tileRect: rect,
        drawRegion,
        gradient,
        loadExistingTarget: preserveOutsideDirtyRegion,
      });

      encoder.copyTextureToTexture(
        { texture: activeLayerTmpTexture },
        { texture: existingTile.texture },
        [ctx.tileSize, ctx.tileSize, 1]
      );
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        existingTile.texture
      );
    } else {
      const newTile = ctx.layerStore.getOrCreateTile(layerId, coord);
      renderGradientCompositePass(ctx, {
        encoder,
        targetView: newTile.view,
        tileView: ctx.transparentLayerView,
        selectionView,
        tileRect: rect,
        drawRegion,
        gradient,
      });
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        newTile.texture
      );
    }

    ctx.layerStore.setTilePinned(layerId, coord, true);
    committedTiles.push(coord);
  }

  ctx.device.queue.submit([encoder.finish()]);
  if (activeLayerTmpTexture) {
    deferGpuResourceDestroy(ctx.device, activeLayerTmpTexture);
  }
  if (committedTiles.length > 0) {
    ctx.bumpLayerContentGeneration(layerId, committedTiles);
  }
  return committedTiles;
}

export function commitCurvesEffect(
  ctx: GpuCanvasRendererColorEffectContext,
  params: CommitCurvesParams
): TileCoord[] {
  const { layerId, curves, baseLayerCanvas, historyCapture } = params;
  const curvesDirtyRect = curves.dirtyRect ?? {
    left: 0,
    top: 0,
    right: ctx.width,
    bottom: ctx.height,
  };
  const tiles = ctx.getTilesForRect(curvesDirtyRect);
  if (tiles.length === 0) return [];

  ctx.ensureCurvesUniformBufferCapacity(tiles.length);
  ctx.resetCurvesUniformWriteIndex();
  ctx.curvesLut.update(curves);
  const selectionView = ctx.selectionMask.getTextureView() ?? ctx.whiteMaskView;

  const encoder = ctx.device.createCommandEncoder();
  let activeLayerTmpTexture: GPUTexture | null = null;
  let activeLayerTmpView: GPUTextureView | null = null;
  const committedTiles: TileCoord[] = [];

  for (const coord of tiles) {
    const rect = ctx.layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;
    const drawRegion = computeTileDrawRegion(rect, curvesDirtyRect);
    if (!drawRegion) continue;

    let existingTile = ctx.ensureTileResident
      ? ctx.ensureTileResident(layerId, coord, baseLayerCanvas)
      : ctx.layerStore.getTile(layerId, coord);
    if (!existingTile && baseLayerCanvas) {
      ctx.layerStore.uploadTilesFromCanvas(layerId, baseLayerCanvas, [coord], {
        onlyMissing: true,
      });
      existingTile = ctx.layerStore.getTile(layerId, coord);
    }

    historyCapture?.store.captureBeforeTile(
      historyCapture.entryId,
      encoder,
      layerId,
      coord,
      existingTile?.texture ?? null
    );

    if (existingTile) {
      if (!activeLayerTmpTexture || !activeLayerTmpView) {
        activeLayerTmpTexture = ctx.createTempTileTexture();
        activeLayerTmpView = activeLayerTmpTexture.createView();
      }
      const preserveOutsideDirtyRegion = !ctx.isFullTileDraw(drawRegion, rect);
      if (preserveOutsideDirtyRegion) {
        encoder.copyTextureToTexture(
          { texture: existingTile.texture },
          { texture: activeLayerTmpTexture },
          [ctx.tileSize, ctx.tileSize, 1]
        );
      }

      renderCurvesCompositePass(ctx, {
        encoder,
        targetView: activeLayerTmpView,
        tileView: existingTile.view,
        selectionView,
        tileRect: rect,
        drawRegion,
        curves,
        loadExistingTarget: preserveOutsideDirtyRegion,
      });

      encoder.copyTextureToTexture(
        { texture: activeLayerTmpTexture },
        { texture: existingTile.texture },
        [ctx.tileSize, ctx.tileSize, 1]
      );
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        existingTile.texture
      );
    } else {
      const newTile = ctx.layerStore.getOrCreateTile(layerId, coord);
      renderCurvesCompositePass(ctx, {
        encoder,
        targetView: newTile.view,
        tileView: ctx.transparentLayerView,
        selectionView,
        tileRect: rect,
        drawRegion,
        curves,
      });
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        newTile.texture
      );
    }

    ctx.layerStore.setTilePinned(layerId, coord, true);
    committedTiles.push(coord);
  }

  ctx.device.queue.submit([encoder.finish()]);
  if (activeLayerTmpTexture) {
    deferGpuResourceDestroy(ctx.device, activeLayerTmpTexture);
  }
  if (committedTiles.length > 0) {
    ctx.bumpLayerContentGeneration(layerId, committedTiles);
  }
  return committedTiles;
}

export function commitSelectionFillEffect(
  ctx: GpuCanvasRendererColorEffectContext,
  params: CommitSelectionFillParams
): TileCoord[] {
  const { layerId, fill, baseLayerCanvas, historyCapture } = params;
  const fillDirtyRect = fill.dirtyRect ?? {
    left: 0,
    top: 0,
    right: ctx.width,
    bottom: ctx.height,
  };
  const tiles = ctx.getTilesForRect(fillDirtyRect);
  if (tiles.length === 0) return [];

  ctx.ensureSelectionFillUniformBufferCapacity(tiles.length);
  ctx.resetSelectionFillUniformWriteIndex();
  const selectionView = ctx.selectionMask.getTextureView() ?? ctx.whiteMaskView;
  const fillColor = ctx.resolveSelectionFillColor(fill.color, fill.opacity);

  const encoder = ctx.device.createCommandEncoder();
  let activeLayerTmpTexture: GPUTexture | null = null;
  let activeLayerTmpView: GPUTextureView | null = null;
  const committedTiles: TileCoord[] = [];

  for (const coord of tiles) {
    const rect = ctx.layerStore.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) continue;
    const drawRegion = computeTileDrawRegion(rect, fillDirtyRect);
    if (!drawRegion) continue;

    let existingTile = ctx.ensureTileResident
      ? ctx.ensureTileResident(layerId, coord, baseLayerCanvas)
      : ctx.layerStore.getTile(layerId, coord);
    if (!existingTile && baseLayerCanvas) {
      ctx.layerStore.uploadTilesFromCanvas(layerId, baseLayerCanvas, [coord], {
        onlyMissing: true,
      });
      existingTile = ctx.layerStore.getTile(layerId, coord);
    }

    historyCapture?.store.captureBeforeTile(
      historyCapture.entryId,
      encoder,
      layerId,
      coord,
      existingTile?.texture ?? null
    );

    if (existingTile) {
      if (!activeLayerTmpTexture || !activeLayerTmpView) {
        activeLayerTmpTexture = ctx.createTempTileTexture();
        activeLayerTmpView = activeLayerTmpTexture.createView();
      }
      const preserveOutsideDirtyRegion = !ctx.isFullTileDraw(drawRegion, rect);
      if (preserveOutsideDirtyRegion) {
        encoder.copyTextureToTexture(
          { texture: existingTile.texture },
          { texture: activeLayerTmpTexture },
          [ctx.tileSize, ctx.tileSize, 1]
        );
      }

      renderSelectionFillCompositePass(ctx, {
        encoder,
        targetView: activeLayerTmpView,
        tileView: existingTile.view,
        selectionView,
        tileRect: rect,
        drawRegion,
        fillColor,
        loadExistingTarget: preserveOutsideDirtyRegion,
      });

      encoder.copyTextureToTexture(
        { texture: activeLayerTmpTexture },
        { texture: existingTile.texture },
        [ctx.tileSize, ctx.tileSize, 1]
      );
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        existingTile.texture
      );
    } else {
      const newTile = ctx.layerStore.getOrCreateTile(layerId, coord);
      renderSelectionFillCompositePass(ctx, {
        encoder,
        targetView: newTile.view,
        tileView: ctx.transparentLayerView,
        selectionView,
        tileRect: rect,
        drawRegion,
        fillColor,
      });
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        newTile.texture
      );
    }

    ctx.layerStore.setTilePinned(layerId, coord, true);
    committedTiles.push(coord);
  }

  ctx.device.queue.submit([encoder.finish()]);
  if (activeLayerTmpTexture) {
    deferGpuResourceDestroy(ctx.device, activeLayerTmpTexture);
  }
  if (committedTiles.length > 0) {
    ctx.bumpLayerContentGeneration(layerId, committedTiles);
  }
  return committedTiles;
}

export function renderGradientCompositePass(
  ctx: GpuCanvasRendererColorEffectContext,
  args: RenderGradientCompositePassArgs
): void {
  const { encoder, targetView, tileView, selectionView, tileRect, drawRegion, gradient } = args;
  const sel = ctx.selectionMask.getMaskBindingInfo();
  const uniformOffset = ctx.writeGradientUniforms({
    canvasWidth: ctx.width,
    canvasHeight: ctx.height,
    tileOriginX: tileRect.originX,
    tileOriginY: tileRect.originY,
    startX: gradient.start.x,
    startY: gradient.start.y,
    endX: gradient.end.x,
    endY: gradient.end.y,
    opacity: Math.max(0, Math.min(1, gradient.opacity)),
    ditherEnabled: gradient.dither,
    ditherStrength: ctx.defaultDitherStrength,
    shape: ctx.encodeGradientShape(gradient.shape),
    blendMode: ctx.encodeBlendMode(gradient.blendMode),
    transparentBackdropEps: TRANSPARENT_BACKDROP_EPS,
    selectionOriginX: sel.originX,
    selectionOriginY: sel.originY,
    selectionMode: sel.mode,
    selectionExtentPacked: sel.extentPacked,
  });

  const bindGroup = ctx.device.createBindGroup({
    layout: ctx.gradientBindGroupLayout,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: ctx.gradientUniformBuffer,
          size: GRADIENT_UNIFORM_BYTES,
        },
      },
      { binding: 1, resource: tileView },
      { binding: 2, resource: selectionView },
      { binding: 3, resource: ctx.gradientRampLut.getTextureView() },
      { binding: 4, resource: ctx.gradientRampLut.getSampler() },
    ],
  });

  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: args.loadExistingTarget ? 'load' : 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(ctx.gradientPipeline);
  pass.setBindGroup(0, bindGroup, [uniformOffset]);
  const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
  pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
  pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
  pass.draw(6, 1, 0, 0);
  pass.end();
}

export function renderCurvesCompositePass(
  ctx: GpuCanvasRendererColorEffectContext,
  args: RenderCurvesCompositePassArgs
): void {
  const { encoder, targetView, tileView, selectionView, tileRect, drawRegion } = args;
  const sel = ctx.selectionMask.getMaskBindingInfo();
  const uniformOffset = ctx.writeCurvesUniforms({
    canvasWidth: ctx.width,
    canvasHeight: ctx.height,
    tileOriginX: tileRect.originX,
    tileOriginY: tileRect.originY,
    selectionOriginX: sel.originX,
    selectionOriginY: sel.originY,
    selectionMode: sel.mode,
    selectionExtentPacked: sel.extentPacked,
  });

  const bindGroup = ctx.device.createBindGroup({
    layout: ctx.curvesBindGroupLayout,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: ctx.curvesUniformBuffer,
          size: CURVES_UNIFORM_BYTES,
        },
      },
      { binding: 1, resource: tileView },
      { binding: 2, resource: selectionView },
      { binding: 3, resource: ctx.curvesLut.getTextureView('rgb') },
      { binding: 4, resource: ctx.curvesLut.getTextureView('red') },
      { binding: 5, resource: ctx.curvesLut.getTextureView('green') },
      { binding: 6, resource: ctx.curvesLut.getTextureView('blue') },
    ],
  });

  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: args.loadExistingTarget ? 'load' : 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(ctx.curvesPipeline);
  pass.setBindGroup(0, bindGroup, [uniformOffset]);
  const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
  pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
  pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
  pass.draw(6, 1, 0, 0);
  pass.end();
}

export function renderSelectionFillCompositePass(
  ctx: GpuCanvasRendererColorEffectContext,
  args: RenderSelectionFillCompositePassArgs
): void {
  const { encoder, targetView, tileView, selectionView, tileRect, drawRegion, fillColor } = args;
  const sel = ctx.selectionMask.getMaskBindingInfo();
  const uniformOffset = ctx.writeSelectionFillUniforms({
    canvasWidth: ctx.width,
    canvasHeight: ctx.height,
    tileOriginX: tileRect.originX,
    tileOriginY: tileRect.originY,
    fillColor,
    selectionOriginX: sel.originX,
    selectionOriginY: sel.originY,
    selectionMode: sel.mode,
    selectionExtentPacked: sel.extentPacked,
  });

  const bindGroup = ctx.device.createBindGroup({
    layout: ctx.selectionFillBindGroupLayout,
    entries: [
      {
        binding: 0,
        resource: {
          buffer: ctx.selectionFillUniformBuffer,
          size: SELECTION_FILL_UNIFORM_BYTES,
        },
      },
      { binding: 1, resource: tileView },
      { binding: 2, resource: selectionView },
    ],
  });

  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: targetView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: args.loadExistingTarget ? 'load' : 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.setPipeline(ctx.selectionFillPipeline);
  pass.setBindGroup(0, bindGroup, [uniformOffset]);
  const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
  pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
  pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
  pass.draw(6, 1, 0, 0);
  pass.end();
}
