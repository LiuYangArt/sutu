import { markLayerContentChanged } from '@/stores/canvasContentActivity';
import { createRendererCorePipelines } from './gpuCanvasRendererPipelines';
import { GpuLayerStore, type TileCoord, type TileRect } from './GpuLayerStore';
import { TileResidencyManager } from './TileResidencyManager';
import { SelectionMaskGpu, type SelectionGpuR8Upload } from './SelectionMaskGpu';
import { GradientRampLut } from './GradientRampLut';
import { CurvesLut } from './CurvesLut';
import {
  commitCurvesEffect,
  commitGradientEffect,
  commitSelectionFillEffect,
  renderCurvesCompositePass,
  renderGradientCompositePass,
  type CommitCurvesParams,
  type CommitGradientParams,
  type CommitSelectionFillParams,
  type CommitStrokeHistoryCapture,
  type GpuCanvasRendererColorEffectContext,
} from './gpuCanvasRendererColorEffects';
import type { GpuStrokeHistoryStore, GpuStrokeHistoryTileApplyItem } from './GpuStrokeHistoryStore';
import {
  captureLayerHistoryTiles as captureLayerHistoryTilesToStore,
  captureLayerTileSnapshot as captureLayerTileSnapshotToStore,
} from './gpuLayerSnapshotCapture';
import {
  buildAboveCacheSignature,
  buildBelowCacheSignature,
  buildComposedStackSignature,
} from './layerStackCache';
import { computeTileDrawRegion, type TileDrawRegion } from './dirtyTileClip';
import {
  estimateStrokeHistoryBytesForRenderer,
  type EstimateStrokeHistoryBytesParams,
} from './gpuStrokeHistoryEstimate';
import { getTilesForRect as getTileCoordsForRect } from './gpuTileRect';
import { GpuBindGroupCache, getStableTextureView } from './gpuBindGroupCache';
import { GpuUniformBatchBuffer } from './gpuUniformBatchBuffer';
import {
  DEFAULT_TILE_CACHE_LRU_LIMIT,
  LruTileTextureCache,
  resolveActiveVisibleTiles,
  type ComposedFrameOverlayState,
} from './gpuTileCompositeCache';
import { executeLayerStackDisplayPass } from './gpuCanvasRendererDisplayPass';
import {
  areViewportTransformsEqual,
  createViewportDisplayPipelineResources,
  VIEWPORT_DISPLAY_UNIFORM_BYTES,
  type ViewportDisplayPipelineResources,
  type ViewportTransformParams,
} from './gpuViewportDisplay';
import { GpuSkyspherePanoramaSource } from './gpuSkyspherePanoramaSource';

import { computeClampedDisplayViewport } from './displayViewport';
import {
  readbackFlattenedExport,
  readbackLayerExport,
  readbackTilesToLayer,
  type GpuCanvasRendererReadbackContext,
  type ReadbackFlattenedExportParams,
  type ReadbackLayerExportParams,
  type ReadbackTarget,
} from './gpuCanvasRendererReadback';
import {
  bucketTransformCellsByTiles,
  captureLayerTransformSource as captureLayerTransformSourceTexture,
  releaseTransformSources as releaseTransformSourceTextures,
  renderTransformCompositePass,
  resolveTransformSourceView,
  transformSelectionMaskByCells,
  type CaptureLayerTransformSourceParams,
  type TransformCompositePipelines,
  type TransformSourceTextureCache,
} from './gpuCanvasRendererTransform';
import {
  blendLayerIntoCurrent,
  drawDisplayTileInstances,
  resolveTilingPreviewCellOffsets,
  renderCompositePass,
  resolveLayerTileRef,
  type GpuCanvasRendererCompositeContext,
  type TileSourceRef,
  type TilingPreviewLayout,
} from './gpuCanvasRendererComposite';
import { samplePixelColorWithGpuPick, type GpuPickSamplingParams } from './gpuPickSampling';
import {
  createRendererUniformBuffer,
  ensureRendererUniformBufferCapacity,
  encodeGradientShape,
  encodeLayerBlendMode,
  packTileCompositeUniform,
  resolveSelectionFillColor,
  toGradientLutInput,
  writeCurvesUniform,
  writeGradientUniform,
  writeSelectionFillUniform,
  writeTransformUniformBatch,
} from './gpuCanvasRendererUniforms';
import type { TransformUniformWriteArgs as RendererTransformUniformWriteArgs } from './gpuCanvasRendererUniforms';
import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import {
  GpuLayerResidencyHelper,
  sampleLayerPixelWithResidency,
  type LayerCanvasResolver,
} from './gpuCanvasRendererResidency';
import type { Rect } from '@/utils/strokeBuffer';
import type {
  GpuCurvesRenderParams,
  GpuGradientRenderParams,
  GpuRenderableLayer,
  GpuTransformRenderParams,
  SparseScratchCompositeSource,
  StrokeCompositeMode,
} from '../types';
import {
  createSolidMaskTexture1x1,
  createSolidTexture1x1Float,
  createSolidTextureUnorm,
} from './gpuCanvasRendererUtils';

interface GpuCanvasRendererOptions {
  tileSize: number;
  layerFormat: GPUTextureFormat;
  width?: number;
  height?: number;
}
interface RenderFrameParams {
  layerId: string;
  scratchTexture: GPUTexture | null;
  strokeOpacity: number;
  compositeMode?: StrokeCompositeMode;
  renderScale: number;
}
interface CommitStrokeParams {
  layerId: string;
  scratchTexture?: GPUTexture | null;
  scratchSource?: SparseScratchCompositeSource | null;
  dirtyRect: Rect;
  strokeOpacity: number;
  compositeMode: StrokeCompositeMode;
  renderScale: number;
  applyDither: boolean;
  ditherStrength: number;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

interface RenderLayerStackFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  scratchTexture: GPUTexture | null;
  scratchSource?: SparseScratchCompositeSource | null;
  scratchDirtyRect?: Rect | null;
  scratchUpdateRect?: Rect | null;
  scratchStrokeSessionId?: number | null;
  strokeOpacity: number;
  compositeMode?: StrokeCompositeMode;
  renderScale: number;
  gradientPreview?: GpuGradientRenderParams | null;
  curvesPreview?: GpuCurvesRenderParams | null;
  transformPreview?: GpuTransformRenderParams | null;
  tilingPreview?: RenderLayerStackTilingPreviewParams | null;
}

interface RenderLayerStackGradientPreviewFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  gradient: GpuGradientRenderParams;
  tilingPreviewEnabled?: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
}

interface RenderLayerStackCurvesPreviewFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  curves: GpuCurvesRenderParams;
  tilingPreviewEnabled?: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
}

interface RenderLayerStackTilingPreviewParams {
  enabled: boolean;
  layout?: TilingPreviewLayout;
}

export interface GpuLayerStackCacheStats {
  enabled: boolean;
  belowCacheHits: number;
  belowCacheMisses: number;
  belowCacheTileCount: number;
  aboveCacheHits?: number;
  aboveCacheMisses?: number;
  aboveCacheTileCount?: number;
  composedCacheHits?: number;
  composedCacheMisses?: number;
  composedCacheTileCount?: number;
  activeVisibleTileCount?: number;
  lastInvalidationReason: string | null;
}

const DEFAULT_DITHER_STRENGTH = 1.0;
const UNIFORM_STRUCT_BYTES = 80;
const INITIAL_UNIFORM_SLOTS = 1024;
const LAYER_BLEND_UNIFORM_BYTES = 32;
const INITIAL_LAYER_BLEND_UNIFORM_SLOTS = 1024;
const GRADIENT_UNIFORM_BYTES = 80;
const INITIAL_GRADIENT_UNIFORM_SLOTS = 1024;
const CURVES_UNIFORM_BYTES = 32;
const INITIAL_CURVES_UNIFORM_SLOTS = 1024;
const SELECTION_FILL_UNIFORM_BYTES = 48;
const INITIAL_SELECTION_FILL_UNIFORM_SLOTS = 1024;
const TRANSFORM_UNIFORM_BYTES = 144;
const INITIAL_TRANSFORM_UNIFORM_SLOTS = 1024;
export class GpuCanvasRenderer {
  private device: GPUDevice;
  private canvas: HTMLCanvasElement;
  private context: GPUCanvasContext;
  private canvasFormat: GPUTextureFormat;
  private layerStore: GpuLayerStore;
  private residency: TileResidencyManager;
  private residencyHelper = new GpuLayerResidencyHelper();
  private selectionMask: SelectionMaskGpu;

  private tileCompositeUniforms: GpuUniformBatchBuffer;
  private uniformData: ArrayBuffer;
  private bindGroupLayout: GPUBindGroupLayout;
  private displayPipeline: GPURenderPipeline;
  private commitPipeline: GPURenderPipeline;
  private layerBlendBindGroupLayout: GPUBindGroupLayout;
  private layerBlendPipeline: GPURenderPipeline;
  private layerBlendUniforms: GpuUniformBatchBuffer;
  private bindGroupCache = new GpuBindGroupCache();
  private viewportDisplayResources: ViewportDisplayPipelineResources;
  private viewportDisplayUniforms: GpuUniformBatchBuffer;
  private viewportTransform: ViewportTransformParams | null = null;
  private skyspherePanorama: GpuSkyspherePanoramaSource;
  private gradientBindGroupLayout: GPUBindGroupLayout;
  private gradientPipeline: GPURenderPipeline;
  private gradientUniformBuffer: GPUBuffer;
  private gradientUniformStride: number;
  private gradientUniformSlots: number;
  private gradientUniformWriteIndex = 0;
  private gradientRampLut: GradientRampLut;
  private curvesBindGroupLayout: GPUBindGroupLayout;
  private curvesPipeline: GPURenderPipeline;
  private curvesUniformBuffer: GPUBuffer;
  private curvesUniformStride: number;
  private curvesUniformSlots: number;
  private curvesUniformWriteIndex = 0;
  private curvesLut: CurvesLut;
  private selectionFillBindGroupLayout: GPUBindGroupLayout;
  private selectionFillPipeline: GPURenderPipeline;
  private selectionFillUniformBuffer: GPUBuffer;
  private selectionFillUniformStride: number;
  private selectionFillUniformSlots: number;
  private selectionFillUniformWriteIndex = 0;
  private transformBindGroupLayout: GPUBindGroupLayout;
  private transformPipelines: TransformCompositePipelines;
  private transformUniformBuffer: GPUBuffer;
  private transformUniformStride: number;
  private transformUniformSlots: number;
  private transformUniformWriteIndex = 0;
  private retiredTransformUniformBuffers: GPUBuffer[] = [];
  private transformUniformRetireScheduled = false;
  private transformSourceTextures: TransformSourceTextureCache = new Map();

  private whiteMaskTexture: GPUTexture;
  private whiteMaskView: GPUTextureView;
  private transparentLayerTexture: GPUTexture;
  private transparentLayerView: GPUTextureView;
  private transparentScratchTexture: GPUTexture;
  private transparentScratchView: GPUTextureView;
  private workTileTextureA: GPUTexture;
  private workTileViewA: GPUTextureView;
  private workTileTextureB: GPUTexture;
  private workTileViewB: GPUTextureView;
  private activePreviewTexture: GPUTexture;
  private activePreviewView: GPUTextureView;
  private transformCellPingTexture: GPUTexture;
  private transformCellPingView: GPUTextureView;

  private width: number;
  private height: number;
  private presentationWidth: number;
  private presentationHeight: number;
  private tileSize: number;
  private layerFormat: GPUTextureFormat;
  private visibleTiles: TileCoord[] = [];
  private visibleDocRect: Rect | null = null;
  private visibleTileKeySignature: string = '';
  private lastActiveVisibleTileCount = 0;
  private layerRevisions: Map<string, number> = new Map();
  private layerContentGenerations: Map<string, number> = new Map();
  private belowCacheTiles: LruTileTextureCache;
  private belowCacheSignature: string | null = null;
  private belowCacheHits = 0;
  private belowCacheMisses = 0;
  private belowCacheLastInvalidationReason: string | null = null;
  private aboveCacheTiles: LruTileTextureCache;
  private aboveCacheSignature: string | null = null;
  private aboveCacheHits = 0;
  private aboveCacheMisses = 0;
  private composedTileCache: LruTileTextureCache;
  private composedCacheSignature: string | null = null;
  private composedOverlayState: ComposedFrameOverlayState | null = null;
  private composedCacheHits = 0;
  private composedCacheMisses = 0;

  constructor(device: GPUDevice, canvas: HTMLCanvasElement, options: GpuCanvasRendererOptions) {
    this.device = device;
    this.canvas = canvas;
    this.context = canvas.getContext('webgpu') as GPUCanvasContext;
    if (!this.context) {
      throw new Error('[GpuCanvasRenderer] WebGPU context unavailable');
    }

    this.canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    this.tileSize = options.tileSize;
    this.layerFormat = options.layerFormat;
    this.width = options.width ?? canvas.width;
    this.height = options.height ?? canvas.height;
    this.presentationWidth = canvas.width;
    this.presentationHeight = canvas.height;

    this.context.configure({
      device,
      format: this.canvasFormat,
      alphaMode: 'premultiplied',
    });

    this.residency = new TileResidencyManager();
    this.layerStore = new GpuLayerStore({
      device,
      tileSize: this.tileSize,
      format: this.layerFormat,
      width: this.width,
      height: this.height,
      residency: this.residency,
    });

    this.selectionMask = new SelectionMaskGpu(device);
    this.belowCacheTiles = new LruTileTextureCache(device, DEFAULT_TILE_CACHE_LRU_LIMIT);
    this.aboveCacheTiles = new LruTileTextureCache(device, DEFAULT_TILE_CACHE_LRU_LIMIT);
    this.composedTileCache = new LruTileTextureCache(device, DEFAULT_TILE_CACHE_LRU_LIMIT);

    this.uniformData = new ArrayBuffer(UNIFORM_STRUCT_BYTES);
    this.tileCompositeUniforms = new GpuUniformBatchBuffer({
      device,
      label: 'Tile Composite Uniforms',
      structBytes: UNIFORM_STRUCT_BYTES,
      initialSlots: INITIAL_UNIFORM_SLOTS,
    });

    const corePipelines = createRendererCorePipelines({
      device,
      canvasFormat: this.canvasFormat,
      layerFormat: this.layerFormat,
      uniformStructBytes: UNIFORM_STRUCT_BYTES,
      layerBlendUniformBytes: LAYER_BLEND_UNIFORM_BYTES,
      gradientUniformBytes: GRADIENT_UNIFORM_BYTES,
      curvesUniformBytes: CURVES_UNIFORM_BYTES,
      selectionFillUniformBytes: SELECTION_FILL_UNIFORM_BYTES,
      transformUniformBytes: TRANSFORM_UNIFORM_BYTES,
    });
    this.bindGroupLayout = corePipelines.bindGroupLayout;
    this.displayPipeline = corePipelines.displayPipeline;
    this.commitPipeline = corePipelines.commitPipeline;
    this.layerBlendBindGroupLayout = corePipelines.layerBlendBindGroupLayout;
    this.layerBlendPipeline = corePipelines.layerBlendPipeline;
    this.layerBlendUniforms = new GpuUniformBatchBuffer({
      device,
      label: 'Tile Layer Blend Uniforms',
      structBytes: LAYER_BLEND_UNIFORM_BYTES,
      initialSlots: INITIAL_LAYER_BLEND_UNIFORM_SLOTS,
    });
    this.viewportDisplayResources = createViewportDisplayPipelineResources(
      device,
      this.canvasFormat
    );
    this.viewportDisplayUniforms = new GpuUniformBatchBuffer({
      device,
      label: 'Tile Viewport Display Uniforms',
      structBytes: VIEWPORT_DISPLAY_UNIFORM_BYTES,
      initialSlots: INITIAL_UNIFORM_SLOTS,
    });
    this.skyspherePanorama = new GpuSkyspherePanoramaSource(device);
    this.gradientBindGroupLayout = corePipelines.gradientBindGroupLayout;
    this.gradientPipeline = corePipelines.gradientPipeline;
    this.gradientUniformStride = alignTo(
      GRADIENT_UNIFORM_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.gradientUniformSlots = INITIAL_GRADIENT_UNIFORM_SLOTS;
    this.gradientUniformBuffer = createRendererUniformBuffer({
      device,
      label: 'Tile Gradient Composite Uniforms',
      stride: this.gradientUniformStride,
      slots: this.gradientUniformSlots,
    });
    this.gradientRampLut = new GradientRampLut(device);
    this.curvesBindGroupLayout = corePipelines.curvesBindGroupLayout;
    this.curvesPipeline = corePipelines.curvesPipeline;
    this.curvesUniformStride = alignTo(
      CURVES_UNIFORM_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.curvesUniformSlots = INITIAL_CURVES_UNIFORM_SLOTS;
    this.curvesUniformBuffer = createRendererUniformBuffer({
      device,
      label: 'Tile Curves Composite Uniforms',
      stride: this.curvesUniformStride,
      slots: this.curvesUniformSlots,
    });
    this.curvesLut = new CurvesLut(device);
    this.selectionFillBindGroupLayout = corePipelines.selectionFillBindGroupLayout;
    this.selectionFillPipeline = corePipelines.selectionFillPipeline;
    this.selectionFillUniformStride = alignTo(
      SELECTION_FILL_UNIFORM_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.selectionFillUniformSlots = INITIAL_SELECTION_FILL_UNIFORM_SLOTS;
    this.selectionFillUniformBuffer = createRendererUniformBuffer({
      device,
      label: 'Tile Selection Fill Composite Uniforms',
      stride: this.selectionFillUniformStride,
      slots: this.selectionFillUniformSlots,
    });
    this.transformBindGroupLayout = corePipelines.transformBindGroupLayout;
    this.transformPipelines = corePipelines.transformPipelines;
    this.transformUniformStride = alignTo(
      TRANSFORM_UNIFORM_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.transformUniformSlots = INITIAL_TRANSFORM_UNIFORM_SLOTS;
    this.transformUniformBuffer = createRendererUniformBuffer({
      device,
      label: 'Tile Transform Composite Uniforms',
      stride: this.transformUniformStride,
      slots: this.transformUniformSlots,
    });

    this.whiteMaskTexture = createSolidMaskTexture1x1(device, 'Selection Mask Fallback', 255);
    this.whiteMaskView = this.whiteMaskTexture.createView();

    this.transparentLayerTexture = createSolidTextureUnorm(
      device,
      'Layer Fallback',
      this.tileSize,
      [0, 0, 0, 0],
      GPUTextureUsage.COPY_SRC
    );
    this.transparentLayerView = this.transparentLayerTexture.createView();

    this.transparentScratchTexture = createSolidTexture1x1Float(
      device,
      'Scratch Fallback',
      [0, 0, 0, 0]
    );
    this.transparentScratchView = this.transparentScratchTexture.createView();

    this.workTileTextureA = this.createTileRenderTexture('Tile Work A');
    this.workTileViewA = this.workTileTextureA.createView();
    this.workTileTextureB = this.createTileRenderTexture('Tile Work B');
    this.workTileViewB = this.workTileTextureB.createView();
    this.activePreviewTexture = this.createTileRenderTexture('Active Preview Tile');
    this.activePreviewView = this.activePreviewTexture.createView();
    this.transformCellPingTexture = this.createTileRenderTexture('Transform Cell Ping Tile');
    this.transformCellPingView = this.transformCellPingTexture.createView();

    this.rebuildVisibleTiles();
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.layerStore.resize(width, height);
    markLayerContentChanged();
    this.invalidateAllLayerStackCaches('canvas-resize');
    this.rebuildVisibleTiles();
  }

  setViewportTransform(transform: ViewportTransformParams | null): boolean {
    const normalized = transform ? { ...transform } : null;
    if (areViewportTransformsEqual(this.viewportTransform, normalized)) {
      return false;
    }
    this.viewportTransform = normalized;
    return true;
  }

  getViewportTransform(): ViewportTransformParams | null {
    return this.viewportTransform ? { ...this.viewportTransform } : null;
  }

  getPresentationSize(): { width: number; height: number } {
    return { width: this.presentationWidth, height: this.presentationHeight };
  }

  setSkyspherePanoramaEnabled(enabled: boolean): boolean {
    return this.skyspherePanorama.setEnabled(enabled);
  }

  getSkyspherePanoramaTexture(): GPUTexture | null {
    return this.skyspherePanorama.getTexture();
  }

  setVisibleDocRect(rect: Rect | null): boolean {
    this.visibleDocRect = rect ? { ...rect } : null;
    const nextTiles = this.getActiveVisibleTiles(false);
    const nextSig = nextTiles.map((coord) => `${coord.x}_${coord.y}`).join(',');
    const changed = nextSig !== this.visibleTileKeySignature;
    this.visibleTileKeySignature = nextSig;
    return changed;
  }

  getVisibleDocRect(): Rect | null {
    return this.visibleDocRect ? { ...this.visibleDocRect } : null;
  }

  getActiveVisibleTiles(
    tilingPreviewEnabled: boolean = false,
    tilingPreviewLayout?: TilingPreviewLayout
  ): TileCoord[] {
    return resolveActiveVisibleTiles({
      allTiles: this.visibleTiles,
      visibleDocRect: this.visibleDocRect,
      width: this.width,
      height: this.height,
      tilingPreviewEnabled,
      tilingPreviewLayout,
      getTilesForRect: this.getTilesForRect.bind(this),
    });
  }

  setPresentationSize(width: number, height: number): void {
    const nextWidth = Math.max(1, Math.floor(width));
    const nextHeight = Math.max(1, Math.floor(height));
    if (nextWidth === this.presentationWidth && nextHeight === this.presentationHeight) {
      return;
    }
    this.canvas.width = nextWidth;
    this.canvas.height = nextHeight;
    this.presentationWidth = nextWidth;
    this.presentationHeight = nextHeight;
    this.context.configure({
      device: this.device,
      format: this.canvasFormat,
      alphaMode: 'premultiplied',
    });
  }
  /** Updates the renderer-wide selection mask texture; callers must upload the mask needed by each consuming pass before rendering or committing. */
  setSelectionMask(
    mask: ImageData | null,
    bounds?: Rect | null,
    gpuMaskR8?: SelectionGpuR8Upload | null
  ): void {
    this.selectionMask.update(mask, bounds, gpuMaskR8);
  }

  setResidencyBudgetBytes(maxBytes: number): void {
    this.residency.setBudgetBytes(maxBytes);
  }

  setLayerCanvasResolver(resolver: LayerCanvasResolver | null): void {
    this.residencyHelper.setLayerCanvasResolver(resolver);
  }

  setLayerTilesPinned(layerId: string, tiles: readonly TileCoord[], pinned: boolean): void {
    this.layerStore.setTilesPinned(layerId, tiles, pinned);
  }

  unpinLayerTiles(layerId: string): void {
    this.layerStore.unpinLayer(layerId);
  }

  removeLayer(layerId: string): void {
    this.residencyHelper.forgetLayer(layerId);
    this.layerStore.removeLayer(layerId);
    this.layerRevisions.delete(layerId);
    this.layerContentGenerations.delete(layerId);
    this.invalidateAllLayerStackCaches(`remove-${layerId}`);
  }

  getLayerStackCacheStats(): GpuLayerStackCacheStats {
    return {
      enabled: true,
      belowCacheHits: this.belowCacheHits,
      belowCacheMisses: this.belowCacheMisses,
      belowCacheTileCount: this.belowCacheTiles.size,
      aboveCacheHits: this.aboveCacheHits,
      aboveCacheMisses: this.aboveCacheMisses,
      aboveCacheTileCount: this.aboveCacheTiles.size,
      composedCacheHits: this.composedCacheHits,
      composedCacheMisses: this.composedCacheMisses,
      composedCacheTileCount: this.composedTileCache.size,
      activeVisibleTileCount: this.lastActiveVisibleTileCount,
      lastInvalidationReason: this.belowCacheLastInvalidationReason,
    };
  }

  captureLayerTransformSource(args: CaptureLayerTransformSourceParams): boolean {
    return captureLayerTransformSourceTexture({
      device: this.device,
      layerFormat: this.layerFormat,
      layerStore: this.layerStore,
      ensureEvictedTilesResident: (layerId) =>
        this.residencyHelper.ensureEvictedTilesResident(this.layerStore, layerId),
      transformSourceTextures: this.transformSourceTextures,
      ...args,
    });
  }
  releaseTransformSources(sourceIds?: readonly string[]): void {
    releaseTransformSourceTextures(this.device, this.transformSourceTextures, sourceIds);
  }
  syncEmptyLayer(layerId: string, revision: number): void {
    const prevRevision = this.layerRevisions.get(layerId);
    if (prevRevision === revision) return;
    this.layerStore.removeLayer(layerId);
    this.layerStore.ensureLayer(layerId);
    this.layerRevisions.set(layerId, revision);
    this.composedTileCache.markAllDirty();
    this.bumpLayerContentGeneration(layerId);
  }

  syncLayerFromCanvas(layerId: string, canvas: HTMLCanvasElement, revision: number): void {
    this.residencyHelper.rememberLayerCanvas(layerId, canvas);
    const prevRevision = this.layerRevisions.get(layerId);
    if (prevRevision === revision) return;
    this.layerStore.uploadLayerFromCanvas(layerId, canvas);
    this.layerStore.unpinLayer(layerId);
    this.layerRevisions.set(layerId, revision);
    this.composedTileCache.markAllDirty();
    this.bumpLayerContentGeneration(layerId);
  }

  syncLayerTilesFromCanvas(layerId: string, canvas: HTMLCanvasElement, tiles: TileCoord[]): void {
    this.residencyHelper.rememberLayerCanvas(layerId, canvas);
    this.layerStore.uploadTilesFromCanvas(layerId, canvas, tiles);
    if (tiles.length > 0) {
      this.layerStore.setTilesPinned(layerId, tiles, false);
      this.invalidateComposedTilesForCoords(tiles);
      this.bumpLayerContentGeneration(layerId);
    }
  }

  renderFrame(params: RenderFrameParams): void {
    this.syncCanvasDimensionsIfNeeded();
    const { layerId, scratchTexture, strokeOpacity, renderScale } = params;
    const compositeMode = params.compositeMode ?? 'paint';
    const clampedOpacity = Math.max(0, Math.min(1, strokeOpacity));
    const activeVisibleTiles = this.getActiveVisibleTiles(false);
    this.tileCompositeUniforms.reset();
    this.tileCompositeUniforms.ensureCapacity(Math.max(1, activeVisibleTiles.length));
    const view = this.context.getCurrentTexture().createView();
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });

    pass.setPipeline(this.displayPipeline);

    const scratchView = scratchTexture
      ? getStableTextureView(scratchTexture)
      : this.transparentScratchView;
    const sel = this.selectionMask.getMaskBindingInfo();
    const selectionView = sel.view ?? this.whiteMaskView;

    for (const coord of activeVisibleTiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const viewport = computeClampedDisplayViewport(
        rect,
        this.presentationWidth,
        this.presentationHeight
      );
      if (!viewport) continue;

      const tile = this.residencyHelper.ensureTileResident(this.layerStore, layerId, coord);
      const tileView = tile ? tile.view : this.transparentLayerView;

      const slot = this.tileCompositeUniforms.allocateSlot();
      packTileCompositeUniform(slot.view, slot.byteOffset, {
        canvasWidth: this.width,
        canvasHeight: this.height,
        tileOriginX: rect.originX,
        tileOriginY: rect.originY,
        positionOriginX: 0,
        positionOriginY: 0,
        strokeOpacity: clampedOpacity,
        compositeMode,
        applyDither: false,
        ditherStrength: DEFAULT_DITHER_STRENGTH,
        renderScale,
        selectionOriginX: sel.originX,
        selectionOriginY: sel.originY,
        selectionMode: sel.mode,
        selectionExtentPacked: sel.extentPacked,
      });

      const bindGroup = this.bindGroupCache.getTileCompositeBindGroup({
        device: this.device,
        layout: this.bindGroupLayout,
        uniformBuffer: this.tileCompositeUniforms.buffer,
        uniformStructBytes: UNIFORM_STRUCT_BYTES,
        tileView,
        scratchView,
        selectionView,
      });

      pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
      pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
      pass.setBindGroup(0, bindGroup, [slot.byteOffset]);
      pass.draw(6, 1, 0, 0);
    }

    pass.end();
    this.tileCompositeUniforms.flush();
    this.device.queue.submit([encoder.finish()]);
  }

  renderLayerStackFrame(params: RenderLayerStackFrameParams): void {
    this.syncCanvasDimensionsIfNeeded();
    const {
      layers,
      activeLayerId,
      scratchTexture,
      scratchSource = null,
      strokeOpacity,
      renderScale,
    } = params;
    const gradientPreview = params.gradientPreview ?? null;
    const curvesPreview = params.curvesPreview ?? null;
    const transformPreview = params.transformPreview ?? null;
    const tilingPreviewEnabled = params.tilingPreview?.enabled === true;
    const tilingPreviewCellOffsets = resolveTilingPreviewCellOffsets(params.tilingPreview?.layout);
    const compositeMode = params.compositeMode ?? 'paint';
    this.pruneLayerRevisionState(layers);
    const visibleLayers = layers.filter((layer) => layer.visible);
    if (visibleLayers.length === 0) {
      const encoder = this.device.createCommandEncoder();
      if (this.skyspherePanorama.isEnabled()) {
        this.skyspherePanorama.clear(encoder, this.width, this.height);
      } else {
        const view = this.context.getCurrentTexture().createView();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view,
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
        });
        pass.end();
      }
      this.device.queue.submit([encoder.finish()]);
      this.flushRetiredTransformUniformBuffers();
      return;
    }

    const activeIndex = activeLayerId
      ? visibleLayers.findIndex((layer) => layer.id === activeLayerId)
      : -1;
    const belowLayers = activeIndex > 0 ? visibleLayers.slice(0, activeIndex) : [];
    const activeLayer = activeIndex >= 0 ? (visibleLayers[activeIndex] ?? null) : null;
    const aboveLayers = activeIndex >= 0 ? visibleLayers.slice(activeIndex + 1) : visibleLayers;

    const belowSignature = this.createBelowCacheSignature(activeLayer?.id ?? null, belowLayers);
    if (belowSignature !== this.belowCacheSignature) {
      this.invalidateBelowCache('below-signature-changed');
      this.belowCacheSignature = belowSignature;
    }
    const aboveSignature = buildAboveCacheSignature({
      activeLayerId: activeLayer?.id ?? null,
      aboveLayers,
      getContentGeneration: (layerId) => this.getLayerContentGeneration(layerId),
    });
    if (aboveSignature !== this.aboveCacheSignature) {
      this.aboveCacheTiles.clear();
      this.aboveCacheSignature = aboveSignature;
    }
    const composedSignature = buildComposedStackSignature({
      activeLayerId: activeLayer?.id ?? null,
      visibleLayers,
      getContentGeneration: (layerId) => this.getLayerContentGeneration(layerId),
    });
    if (composedSignature !== this.composedCacheSignature) {
      this.composedTileCache.markAllDirty();
      this.composedCacheSignature = composedSignature;
      this.composedOverlayState = null;
    }

    const activeVisibleTiles = this.getActiveVisibleTiles(
      tilingPreviewEnabled,
      params.tilingPreview?.layout
    );
    this.lastActiveVisibleTileCount = activeVisibleTiles.length;
    const displayInstanceCount = tilingPreviewEnabled ? tilingPreviewCellOffsets.length : 1;
    this.tileCompositeUniforms.reset();
    this.tileCompositeUniforms.ensureCapacity(
      Math.max(1, activeVisibleTiles.length * (displayInstanceCount + 1))
    );
    this.viewportDisplayUniforms.reset();
    if (this.viewportTransform || this.skyspherePanorama.isEnabled()) {
      this.viewportDisplayUniforms.ensureCapacity(
        Math.max(1, activeVisibleTiles.length * displayInstanceCount)
      );
    }
    const estimatedBlendPasses =
      activeVisibleTiles.length * Math.max(1, visibleLayers.length) + visibleLayers.length;
    this.layerBlendUniforms.reset();
    this.layerBlendUniforms.ensureCapacity(Math.max(1, estimatedBlendPasses));
    if (gradientPreview) {
      this.ensureGradientUniformBufferCapacity(Math.max(1, activeVisibleTiles.length));
      this.gradientRampLut.update(toGradientLutInput(gradientPreview));
    }
    if (curvesPreview) {
      this.ensureCurvesUniformBufferCapacity(Math.max(1, activeVisibleTiles.length));
      this.curvesLut.update(curvesPreview);
    }
    if (transformPreview) {
      this.ensureTransformUniformBufferCapacity(
        this.estimateTransformUniformSlotsForTiles(
          Math.max(1, activeVisibleTiles.length),
          transformPreview
        )
      );
    }
    const transformCellBuckets =
      transformPreview && transformPreview.layerId === activeLayer?.id
        ? bucketTransformCellsByTiles({
            transform: transformPreview,
            tiles: activeVisibleTiles,
            tileSize: this.tileSize,
          })
        : null;
    this.gradientUniformWriteIndex = 0;
    this.curvesUniformWriteIndex = 0;
    this.transformUniformWriteIndex = 0;
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;
    const scratchView = scratchTexture ? getStableTextureView(scratchTexture) : null;
    const clampedStrokeOpacity = Math.max(0, Math.min(1, strokeOpacity));
    const colorEffectContext = this.createColorEffectContext();
    const compositeContext = this.createCompositeContext();
    const canvasView = this.skyspherePanorama.isEnabled()
      ? null
      : this.context.getCurrentTexture().createView();
    let uniformIndex = 0;
    void drawDisplayTileInstances;

    const result = executeLayerStackDisplayPass(
      {
        device: this.device,
        width: this.width,
        height: this.height,
        presentationWidth: this.presentationWidth,
        presentationHeight: this.presentationHeight,
        tileSize: this.tileSize,
        displayPipeline: this.displayPipeline,
        canvasView,
        viewportTransform: this.viewportTransform,
        viewportDisplayResources: this.viewportDisplayResources,
        viewportDisplayUniforms: this.viewportDisplayUniforms,
        bindGroupCache: this.bindGroupCache,
        skyspherePanorama: this.skyspherePanorama,
        transparentLayerTexture: this.transparentLayerTexture,
        transparentLayerView: this.transparentLayerView,
        compositeContext,
        belowCache: this.belowCacheTiles,
        aboveCache: this.aboveCacheTiles,
        composedCache: this.composedTileCache,
        getTileKey: this.getTileKey.bind(this),
        getTileRect: (coord) => this.layerStore.getTileRect(coord),
        getTilesForRect: this.getTilesForRect.bind(this),
        createTileRenderTexture: this.createTileRenderTexture.bind(this),
        allocateCompositeUniformIndex: () => {
          const next = uniformIndex;
          uniformIndex += 1;
          return next;
        },
        flushUniformBuffers: () => {
          this.tileCompositeUniforms.flush();
          this.layerBlendUniforms.flush();
          this.viewportDisplayUniforms.flush();
        },
        recordComposedCacheHit: () => {
          this.composedCacheHits += 1;
        },
        recordComposedCacheMiss: () => {
          this.composedCacheMisses += 1;
        },
        resolveActiveLayerSource: (args) =>
          this.resolveActiveLayerTileSource({
            ...args,
            colorEffectContext,
            compositeContext,
            transformCellBuckets,
          }),
      },
      {
        activeVisibleTiles,
        belowLayers,
        activeLayer,
        aboveLayers,
        scratchTexture,
        scratchSource,
        scratchView,
        scratchDirtyRect: params.scratchDirtyRect,
        scratchUpdateRect: params.scratchUpdateRect,
        scratchStrokeSessionId: params.scratchStrokeSessionId ?? null,
        strokeOpacity: clampedStrokeOpacity,
        compositeMode,
        renderScale,
        selectionView,
        hasActiveSelectionMask: this.selectionMask.hasActiveMask(),
        selectionBounds: this.selectionMask.getActiveBounds(),
        selectionMaskGeneration: this.selectionMask.getGeneration(),
        gradientPreview,
        curvesPreview,
        transformPreview,
        tilingPreviewEnabled,
        tilingPreviewLayout: params.tilingPreview?.layout,
        previousOverlayState: this.composedOverlayState,
      }
    );

    this.composedOverlayState = result.nextOverlayState;
    this.flushRetiredTransformUniformBuffers();
  }

  private resolveActiveLayerTileSource(args: {
    encoder: GPUCommandEncoder;
    coord: TileCoord;
    tileRect: TileRect;
    activeLayer: GpuRenderableLayer;
    activeSource: TileSourceRef;
    scratchView: GPUTextureView | null;
    scratchOriginX?: number;
    scratchOriginY?: number;
    skipScratchComposite: boolean;
    selectionView: GPUTextureView;
    strokeOpacity: number;
    compositeMode: StrokeCompositeMode;
    renderScale: number;
    gradientPreview: GpuGradientRenderParams | null;
    curvesPreview: GpuCurvesRenderParams | null;
    transformPreview: GpuTransformRenderParams | null;
    allocateCompositeUniformIndex: () => number;
    colorEffectContext: GpuCanvasRendererColorEffectContext;
    compositeContext: GpuCanvasRendererCompositeContext;
    transformCellBuckets: ReturnType<typeof bucketTransformCellsByTiles> | null;
  }): TileSourceRef {
    const {
      encoder,
      coord,
      tileRect: rect,
      activeLayer,
      scratchView,
      scratchOriginX = 0,
      scratchOriginY = 0,
      skipScratchComposite,
      selectionView,
      strokeOpacity: clampedStrokeOpacity,
      compositeMode,
      renderScale,
      gradientPreview,
      curvesPreview,
      transformPreview,
      allocateCompositeUniformIndex,
      colorEffectContext,
      compositeContext,
      transformCellBuckets,
    } = args;
    let activeSource = args.activeSource;

    if (gradientPreview) {
      const previewDrawRegion = gradientPreview.dirtyRect
        ? computeTileDrawRegion(rect, gradientPreview.dirtyRect)
        : { x: 0, y: 0, width: rect.width, height: rect.height };
      if (previewDrawRegion) {
        const preserveOutsideDirtyRegion = !this.isFullTileDraw(previewDrawRegion, rect);
        if (preserveOutsideDirtyRegion) {
          encoder.copyTextureToTexture(
            { texture: activeSource.texture },
            { texture: this.activePreviewTexture },
            [this.tileSize, this.tileSize, 1]
          );
        }
        renderGradientCompositePass(colorEffectContext, {
          encoder,
          targetView: this.activePreviewView,
          tileView: activeSource.view,
          selectionView,
          tileRect: rect,
          drawRegion: previewDrawRegion,
          gradient: gradientPreview,
          loadExistingTarget: preserveOutsideDirtyRegion,
        });
        activeSource = {
          texture: this.activePreviewTexture,
          view: this.activePreviewView,
          source: 'active-preview',
        };
      }
    } else if (curvesPreview) {
      const previewDrawRegion = curvesPreview.dirtyRect
        ? computeTileDrawRegion(rect, curvesPreview.dirtyRect)
        : { x: 0, y: 0, width: rect.width, height: rect.height };
      if (previewDrawRegion) {
        const preserveOutsideDirtyRegion = !this.isFullTileDraw(previewDrawRegion, rect);
        if (preserveOutsideDirtyRegion) {
          encoder.copyTextureToTexture(
            { texture: activeSource.texture },
            { texture: this.activePreviewTexture },
            [this.tileSize, this.tileSize, 1]
          );
        }
        renderCurvesCompositePass(colorEffectContext, {
          encoder,
          targetView: this.activePreviewView,
          tileView: activeSource.view,
          selectionView,
          tileRect: rect,
          drawRegion: previewDrawRegion,
          curves: curvesPreview,
          loadExistingTarget: preserveOutsideDirtyRegion,
        });
        activeSource = {
          texture: this.activePreviewTexture,
          view: this.activePreviewView,
          source: 'active-preview',
        };
      }
    } else if (transformPreview && transformPreview.layerId === activeLayer.id) {
      const transformCellsForTile = transformCellBuckets?.get(this.getTileKey(coord));
      if (transformCellsForTile && transformCellsForTile.length > 0) {
        const previewDrawRegion = transformPreview.dirtyRect
          ? computeTileDrawRegion(rect, transformPreview.dirtyRect)
          : { x: 0, y: 0, width: rect.width, height: rect.height };
        if (previewDrawRegion) {
          const transformSourceView = resolveTransformSourceView({
            device: this.device,
            layerFormat: this.layerFormat,
            transform: transformPreview,
            transformSourceTextures: this.transformSourceTextures,
          });
          if (transformSourceView) {
            // Prime the target with the current tile content before drawing clipped transform cells.
            // A tile may have drawRegion=full while cell coverage is sparse, so clear+partial draw
            // can leak transparent checkerboard blocks.
            encoder.copyTextureToTexture(
              { texture: activeSource.texture },
              { texture: this.activePreviewTexture },
              [this.tileSize, this.tileSize, 1]
            );
            const sel =
              transformPreview.useSelectionMask || transformPreview.moveSourceSelectionAndHole
                ? this.selectionMask.getMaskBindingInfo()
                : null;
            const didRenderTransformPreview = renderTransformCompositePass({
              device: this.device,
              width: this.width,
              height: this.height,
              tileSize: this.tileSize,
              transformUniformByteSize: TRANSFORM_UNIFORM_BYTES,
              transformBindGroupLayout: this.transformBindGroupLayout,
              transformUniformBuffer: this.transformUniformBuffer,
              transformPipeline: this.transformPipelines.composite,
              transformCellSamplePipeline: this.transformPipelines.cellSample,
              transformCellCompositePipeline: this.transformPipelines.cellComposite,
              transformCellPingTexture: this.transformCellPingTexture,
              transformCellPingView: this.transformCellPingView,
              writeTransformUniforms: (uniforms) =>
                this.writeTransformUniformBatchToBuffer(uniforms),
              encoder,
              targetTexture: this.activePreviewTexture,
              targetView: this.activePreviewView,
              tileView: activeSource.view,
              sourceView: transformSourceView,
              selectionView: sel?.view ?? this.whiteMaskView,
              selectionOriginX: sel?.originX ?? 0,
              selectionOriginY: sel?.originY ?? 0,
              selectionMode: sel?.mode ?? 0,
              selectionExtentPacked: sel?.extentPacked ?? 0,
              tileRect: rect,
              drawRegion: previewDrawRegion,
              transform: transformPreview,
              candidateCells: transformCellsForTile,
              loadExistingTarget: true,
            });
            if (didRenderTransformPreview) {
              activeSource = {
                texture: this.activePreviewTexture,
                view: this.activePreviewView,
                source: 'active-preview',
              };
            }
          }
        }
      }
    } else if (scratchView && !skipScratchComposite) {
      const sel = this.selectionMask.getMaskBindingInfo();
      renderCompositePass(compositeContext, {
        encoder,
        targetView: this.activePreviewView,
        tileView: activeSource.view,
        scratchView,
        selectionView,
        selectionOriginX: sel.originX,
        selectionOriginY: sel.originY,
        selectionMode: sel.mode,
        selectionExtentPacked: sel.extentPacked,
        scratchOriginX,
        scratchOriginY,
        tileRect: rect,
        strokeOpacity: clampedStrokeOpacity,
        compositeMode,
        renderScale,
        applyDither: false,
        ditherStrength: DEFAULT_DITHER_STRENGTH,
        uniformIndex: allocateCompositeUniformIndex(),
      });
      activeSource = {
        texture: this.activePreviewTexture,
        view: this.activePreviewView,
        source: 'active-preview',
      };
    }

    return activeSource;
  }

  samplePixelColor(params: GpuPickSamplingParams): ReturnType<typeof samplePixelColorWithGpuPick> {
    return samplePixelColorWithGpuPick.call(this, params);
  }
  renderLayerStackFrameWithTilingPreview(
    params: Omit<RenderLayerStackFrameParams, 'tilingPreview'> & {
      tilingPreviewLayout?: TilingPreviewLayout;
    }
  ): void {
    this.renderLayerStackFrame({
      ...params,
      tilingPreview: { enabled: true, layout: params.tilingPreviewLayout },
    });
  }

  renderLayerStackFrameWithGradientPreview(
    params: RenderLayerStackGradientPreviewFrameParams
  ): void {
    this.renderLayerStackFrame({
      layers: params.layers,
      activeLayerId: params.activeLayerId,
      scratchTexture: null,
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      gradientPreview: params.gradient,
      tilingPreview: params.tilingPreviewEnabled
        ? { enabled: true, layout: params.tilingPreviewLayout }
        : null,
    });
  }

  renderLayerStackFrameWithCurvesPreview(params: RenderLayerStackCurvesPreviewFrameParams): void {
    this.renderLayerStackFrame({
      layers: params.layers,
      activeLayerId: params.activeLayerId,
      scratchTexture: null,
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      curvesPreview: params.curves,
      tilingPreview: params.tilingPreviewEnabled
        ? { enabled: true, layout: params.tilingPreviewLayout }
        : null,
    });
  }

  renderLayerStackFrameWithTransformPreview(params: {
    layers: GpuRenderableLayer[];
    activeLayerId: string | null;
    transforms: GpuTransformRenderParams[];
    tilingPreviewEnabled?: boolean;
    tilingPreviewLayout?: TilingPreviewLayout;
  }): void {
    const activeLayerId = params.activeLayerId;
    const activeTransform =
      activeLayerId === null
        ? null
        : (params.transforms.find((item) => item.layerId === activeLayerId) ?? null);
    this.renderLayerStackFrame({
      layers: params.layers,
      activeLayerId,
      scratchTexture: null,
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      gradientPreview: null,
      curvesPreview: null,
      transformPreview: activeTransform,
      tilingPreview: params.tilingPreviewEnabled
        ? { enabled: true, layout: params.tilingPreviewLayout }
        : null,
    });
  }

  commitTransform(params: {
    layerId: string;
    transform: GpuTransformRenderParams;
    baseLayerCanvas?: HTMLCanvasElement | null;
    historyCapture?: CommitStrokeHistoryCapture;
  }): TileCoord[] {
    const { layerId, transform, baseLayerCanvas, historyCapture } = params;
    const dirtyRect = transform.dirtyRect ?? {
      left: 0,
      top: 0,
      right: this.width,
      bottom: this.height,
    };
    if (!transform.sourceBounds) return [];
    const tiles = this.getTilesForRect(dirtyRect);
    if (tiles.length === 0) return [];

    const sourceView = resolveTransformSourceView({
      device: this.device,
      layerFormat: this.layerFormat,
      transform,
      transformSourceTextures: this.transformSourceTextures,
    });
    if (!sourceView) return [];

    this.ensureTransformUniformBufferCapacity(
      this.estimateTransformUniformSlotsForTiles(tiles.length, transform)
    );
    this.transformUniformWriteIndex = 0;
    const sel =
      transform.useSelectionMask || transform.moveSourceSelectionAndHole
        ? this.selectionMask.getMaskBindingInfo()
        : null;
    const selectionView = sel?.view ?? this.whiteMaskView;
    const transformCellBuckets = bucketTransformCellsByTiles({
      transform,
      tiles,
      tileSize: this.tileSize,
    });

    const encoder = this.device.createCommandEncoder();
    let activeLayerTmpTexture: GPUTexture | null = null;
    let activeLayerTmpView: GPUTextureView | null = null;
    const committedTiles: TileCoord[] = [];

    for (const coord of tiles) {
      const transformCellsForTile = transformCellBuckets.get(this.getTileKey(coord));
      if (!transformCellsForTile || transformCellsForTile.length <= 0) continue;
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const drawRegion = computeTileDrawRegion(rect, dirtyRect);
      if (!drawRegion) continue;

      let existingTile = this.residencyHelper.ensureTileResident(
        this.layerStore,
        layerId,
        coord,
        baseLayerCanvas
      );
      if (!existingTile && baseLayerCanvas) {
        this.layerStore.uploadTilesFromCanvas(layerId, baseLayerCanvas, [coord], {
          onlyMissing: true,
        });
        existingTile = this.layerStore.getTile(layerId, coord);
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
          activeLayerTmpTexture = this.createTempTileTexture();
          activeLayerTmpView = activeLayerTmpTexture.createView();
        }
        encoder.copyTextureToTexture(
          { texture: existingTile.texture },
          { texture: activeLayerTmpTexture },
          [this.tileSize, this.tileSize, 1]
        );

        const didRenderTransform = renderTransformCompositePass({
          device: this.device,
          width: this.width,
          height: this.height,
          tileSize: this.tileSize,
          transformUniformByteSize: TRANSFORM_UNIFORM_BYTES,
          transformBindGroupLayout: this.transformBindGroupLayout,
          transformUniformBuffer: this.transformUniformBuffer,
          transformPipeline: this.transformPipelines.composite,
          transformCellSamplePipeline: this.transformPipelines.cellSample,
          transformCellCompositePipeline: this.transformPipelines.cellComposite,
          transformCellPingTexture: this.transformCellPingTexture,
          transformCellPingView: this.transformCellPingView,
          writeTransformUniforms: (uniforms) => this.writeTransformUniformBatchToBuffer(uniforms),
          encoder,
          targetTexture: activeLayerTmpTexture,
          targetView: activeLayerTmpView,
          tileView: existingTile.view,
          sourceView,
          selectionView,
          selectionOriginX: sel?.originX ?? 0,
          selectionOriginY: sel?.originY ?? 0,
          selectionMode: sel?.mode ?? 0,
          selectionExtentPacked: sel?.extentPacked ?? 0,
          tileRect: rect,
          drawRegion,
          transform,
          candidateCells: transformCellsForTile,
          loadExistingTarget: true,
        });
        if (didRenderTransform) {
          encoder.copyTextureToTexture(
            { texture: activeLayerTmpTexture },
            { texture: existingTile.texture },
            [this.tileSize, this.tileSize, 1]
          );
        }
        historyCapture?.store.captureAfterTile(
          historyCapture.entryId,
          encoder,
          layerId,
          coord,
          existingTile.texture
        );
      } else {
        const newTile = this.layerStore.getOrCreateTile(layerId, coord);
        renderTransformCompositePass({
          device: this.device,
          width: this.width,
          height: this.height,
          tileSize: this.tileSize,
          transformUniformByteSize: TRANSFORM_UNIFORM_BYTES,
          transformBindGroupLayout: this.transformBindGroupLayout,
          transformUniformBuffer: this.transformUniformBuffer,
          transformPipeline: this.transformPipelines.composite,
          transformCellSamplePipeline: this.transformPipelines.cellSample,
          transformCellCompositePipeline: this.transformPipelines.cellComposite,
          transformCellPingTexture: this.transformCellPingTexture,
          transformCellPingView: this.transformCellPingView,
          writeTransformUniforms: (uniforms) => this.writeTransformUniformBatchToBuffer(uniforms),
          encoder,
          targetTexture: newTile.texture,
          targetView: newTile.view,
          tileView: this.transparentLayerView,
          sourceView,
          selectionView,
          selectionOriginX: sel?.originX ?? 0,
          selectionOriginY: sel?.originY ?? 0,
          selectionMode: sel?.mode ?? 0,
          selectionExtentPacked: sel?.extentPacked ?? 0,
          tileRect: rect,
          drawRegion,
          transform,
          candidateCells: transformCellsForTile,
        });
        historyCapture?.store.captureAfterTile(
          historyCapture.entryId,
          encoder,
          layerId,
          coord,
          newTile.texture
        );
      }

      this.layerStore.setTilePinned(layerId, coord, true);
      committedTiles.push(coord);
    }

    this.device.queue.submit([encoder.finish()]);
    this.flushRetiredTransformUniformBuffers();
    if (activeLayerTmpTexture) {
      deferGpuResourceDestroy(this.device, activeLayerTmpTexture);
    }
    if (committedTiles.length > 0) {
      this.invalidateBelowCache(`transform-${layerId}`);
      this.invalidateComposedTilesForCoords(committedTiles);
      this.bumpLayerContentGeneration(layerId);
    }
    return committedTiles;
  }

  transformSelectionMask(params: {
    selectionMask: ImageData;
    transform: GpuTransformRenderParams;
  }): ImageData {
    return transformSelectionMaskByCells(params);
  }

  commitStroke(params: CommitStrokeParams): TileCoord[] {
    const {
      layerId,
      scratchTexture = null,
      scratchSource = null,
      dirtyRect,
      strokeOpacity,
      compositeMode,
      renderScale,
      applyDither,
      baseLayerCanvas,
      historyCapture,
    } = params;
    const clampedOpacity = Math.max(0, Math.min(1, strokeOpacity));
    const ditherStrength = params.ditherStrength ?? DEFAULT_DITHER_STRENGTH;
    const tiles = this.getTilesForRect(dirtyRect);
    if (tiles.length === 0 || (!scratchSource && !scratchTexture)) return [];

    this.tileCompositeUniforms.reset();
    this.tileCompositeUniforms.ensureCapacity(tiles.length);
    const fullScratchView = scratchTexture ? getStableTextureView(scratchTexture) : null;
    const sel = this.selectionMask.getMaskBindingInfo();
    const selectionView = sel.view ?? this.whiteMaskView;

    const encoder = this.device.createCommandEncoder();
    const compositeContext = this.createCompositeContext();
    const activeLayerTmpTexture = this.workTileTextureA;
    const activeLayerTmpView = this.workTileViewA;
    const committedTiles: TileCoord[] = [];

    let drawIndex = 0;

    for (const coord of tiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const drawRegion = computeTileDrawRegion(rect, dirtyRect);
      if (!drawRegion) continue;

      const sparseTile = scratchSource
        ? scratchSource.getTileForDocTile(rect.originX, rect.originY, renderScale)
        : null;
      const tileScratchView = scratchSource ? (sparseTile?.view ?? null) : fullScratchView;
      if (!tileScratchView) continue;
      const scratchOriginX = sparseTile?.originX ?? 0;
      const scratchOriginY = sparseTile?.originY ?? 0;

      let existingTile = this.residencyHelper.ensureTileResident(
        this.layerStore,
        layerId,
        coord,
        baseLayerCanvas
      );
      if (!existingTile && baseLayerCanvas) {
        this.layerStore.uploadTilesFromCanvas(layerId, baseLayerCanvas, [coord], {
          onlyMissing: true,
        });
        existingTile = this.layerStore.getTile(layerId, coord);
      }

      historyCapture?.store.captureBeforeTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        existingTile?.texture ?? null
      );

      const preserveOutsideDirtyRegion =
        Boolean(existingTile) && !this.isFullTileDraw(drawRegion, rect);
      const targetTile = existingTile ?? this.layerStore.getOrCreateTile(layerId, coord);
      if (existingTile && preserveOutsideDirtyRegion) {
        encoder.copyTextureToTexture(
          { texture: existingTile.texture },
          { texture: activeLayerTmpTexture },
          [this.tileSize, this.tileSize, 1]
        );
      }

      renderCompositePass(compositeContext, {
        encoder,
        targetView: existingTile ? activeLayerTmpView : targetTile.view,
        tileView: existingTile ? existingTile.view : this.transparentLayerView,
        scratchView: tileScratchView,
        selectionView,
        selectionOriginX: sel.originX,
        selectionOriginY: sel.originY,
        selectionMode: sel.mode,
        selectionExtentPacked: sel.extentPacked,
        scratchOriginX,
        scratchOriginY,
        tileRect: rect,
        drawRegion,
        strokeOpacity: clampedOpacity,
        compositeMode,
        renderScale,
        applyDither,
        ditherStrength,
        loadExistingTarget: preserveOutsideDirtyRegion,
        uniformIndex: drawIndex,
      });

      if (existingTile) {
        encoder.copyTextureToTexture(
          { texture: activeLayerTmpTexture },
          { texture: existingTile.texture },
          [this.tileSize, this.tileSize, 1]
        );
      }
      historyCapture?.store.captureAfterTile(
        historyCapture.entryId,
        encoder,
        layerId,
        coord,
        targetTile.texture
      );
      this.layerStore.setTilePinned(layerId, coord, true);
      committedTiles.push(coord);
      drawIndex += 1;
    }

    this.tileCompositeUniforms.flush();
    this.device.queue.submit([encoder.finish()]);
    if (committedTiles.length > 0) {
      this.invalidateComposedTilesForCoords(committedTiles);
      this.bumpLayerContentGeneration(layerId);
    }
    return committedTiles;
  }

  commitGradient(params: CommitGradientParams): TileCoord[] {
    const tiles = commitGradientEffect(this.createColorEffectContext(), params);
    if (tiles.length > 0) this.invalidateComposedTilesForCoords(tiles);
    return tiles;
  }

  commitCurves(params: CommitCurvesParams): TileCoord[] {
    const tiles = commitCurvesEffect(this.createColorEffectContext(), params);
    if (tiles.length > 0) this.invalidateComposedTilesForCoords(tiles);
    return tiles;
  }

  commitSelectionFill(params: CommitSelectionFillParams): TileCoord[] {
    return commitSelectionFillEffect(this.createColorEffectContext(), params);
  }

  private createColorEffectContext(): GpuCanvasRendererColorEffectContext {
    return {
      device: this.device,
      width: this.width,
      height: this.height,
      tileSize: this.tileSize,
      defaultDitherStrength: DEFAULT_DITHER_STRENGTH,
      layerStore: this.layerStore,
      selectionMask: this.selectionMask,
      whiteMaskView: this.whiteMaskView,
      transparentLayerTexture: this.transparentLayerTexture,
      transparentLayerView: this.transparentLayerView,
      gradientBindGroupLayout: this.gradientBindGroupLayout,
      gradientPipeline: this.gradientPipeline,
      gradientUniformBuffer: this.gradientUniformBuffer,
      gradientRampLut: this.gradientRampLut,
      curvesBindGroupLayout: this.curvesBindGroupLayout,
      curvesPipeline: this.curvesPipeline,
      curvesUniformBuffer: this.curvesUniformBuffer,
      curvesLut: this.curvesLut,
      selectionFillBindGroupLayout: this.selectionFillBindGroupLayout,
      selectionFillPipeline: this.selectionFillPipeline,
      selectionFillUniformBuffer: this.selectionFillUniformBuffer,
      ensureGradientUniformBufferCapacity: this.ensureGradientUniformBufferCapacity.bind(this),
      ensureCurvesUniformBufferCapacity: this.ensureCurvesUniformBufferCapacity.bind(this),
      ensureSelectionFillUniformBufferCapacity:
        this.ensureSelectionFillUniformBufferCapacity.bind(this),
      writeGradientUniforms: (args) => {
        const offset = this.nextGradientUniformOffset();
        return writeGradientUniform({
          device: this.device,
          buffer: this.gradientUniformBuffer,
          offset,
          data: args,
          uniformBytes: GRADIENT_UNIFORM_BYTES,
        });
      },
      writeCurvesUniforms: (args) => {
        const offset = this.nextCurvesUniformOffset();
        return writeCurvesUniform({
          device: this.device,
          buffer: this.curvesUniformBuffer,
          offset,
          data: args,
          uniformBytes: CURVES_UNIFORM_BYTES,
        });
      },
      writeSelectionFillUniforms: (args) => {
        const offset = this.nextSelectionFillUniformOffset();
        return writeSelectionFillUniform({
          device: this.device,
          buffer: this.selectionFillUniformBuffer,
          offset,
          data: args,
          uniformBytes: SELECTION_FILL_UNIFORM_BYTES,
        });
      },
      encodeBlendMode: this.encodeBlendMode.bind(this),
      encodeGradientShape,
      getTilesForRect: this.getTilesForRect.bind(this),
      createTempTileTexture: this.createTempTileTexture.bind(this),
      ensureTileResident: (layerId, coord, fallbackCanvas) =>
        this.residencyHelper.ensureTileResident(this.layerStore, layerId, coord, fallbackCanvas),
      isFullTileDraw: this.isFullTileDraw.bind(this),
      bumpLayerContentGeneration: (layerId) => {
        this.composedTileCache.markAllDirty();
        this.bumpLayerContentGeneration(layerId);
      },
      resolveSelectionFillColor,
      toGradientLutInput,
      resetGradientUniformWriteIndex: () => {
        this.gradientUniformWriteIndex = 0;
      },
      resetCurvesUniformWriteIndex: () => {
        this.curvesUniformWriteIndex = 0;
      },
      resetSelectionFillUniformWriteIndex: () => {
        this.selectionFillUniformWriteIndex = 0;
      },
    };
  }

  private createCompositeContext(): GpuCanvasRendererCompositeContext {
    return {
      device: this.device,
      width: this.width,
      height: this.height,
      presentationWidth: this.presentationWidth,
      presentationHeight: this.presentationHeight,
      tileSize: this.tileSize,
      layerStore: this.layerStore,
      uniformBuffer: this.tileCompositeUniforms.buffer,
      uniformData: this.uniformData,
      uniformStride: this.tileCompositeUniforms.strideBytes,
      uniformStructBytes: UNIFORM_STRUCT_BYTES,
      tileCompositeUniformBatch: this.tileCompositeUniforms,
      defaultDitherStrength: DEFAULT_DITHER_STRENGTH,
      bindGroupLayout: this.bindGroupLayout,
      commitPipeline: this.commitPipeline,
      transparentLayerTexture: this.transparentLayerTexture,
      transparentLayerView: this.transparentLayerView,
      transparentScratchView: this.transparentScratchView,
      whiteMaskView: this.whiteMaskView,
      workTileTextureA: this.workTileTextureA,
      workTileViewA: this.workTileViewA,
      workTileTextureB: this.workTileTextureB,
      workTileViewB: this.workTileViewB,
      layerBlendBindGroupLayout: this.layerBlendBindGroupLayout,
      layerBlendPipeline: this.layerBlendPipeline,
      layerBlendUniformBuffer: this.layerBlendUniforms.buffer,
      layerBlendUniformBytes: LAYER_BLEND_UNIFORM_BYTES,
      layerBlendUniformBatch: this.layerBlendUniforms,
      nextLayerBlendUniformOffset: () => this.layerBlendUniforms.allocateSlot().byteOffset,
      bindGroupCache: this.bindGroupCache,
      normalizeBlendMode: this.normalizeBlendMode.bind(this),
      encodeBlendMode: this.encodeBlendMode.bind(this),
      createTileRenderTexture: this.createTileRenderTexture.bind(this),
      belowCacheTiles: this.belowCacheTiles,
      aboveCacheTiles: this.aboveCacheTiles,
      getTileKey: this.getTileKey.bind(this),
      ensureTileResident: (layerId, coord) =>
        this.residencyHelper.ensureTileResident(this.layerStore, layerId, coord),
      recordBelowCacheHit: () => {
        this.belowCacheHits += 1;
      },
      recordBelowCacheMiss: () => {
        this.belowCacheMisses += 1;
      },
      recordAboveCacheHit: () => {
        this.aboveCacheHits += 1;
      },
      recordAboveCacheMiss: () => {
        this.aboveCacheMisses += 1;
      },
    };
  }

  private createReadbackContext(): GpuCanvasRendererReadbackContext {
    const compositeContext = this.createCompositeContext();
    return {
      device: this.device,
      width: this.width,
      height: this.height,
      tileSize: this.tileSize,
      layerStore: this.layerStore,
      transparentLayerTexture: this.transparentLayerTexture,
      transparentLayerView: this.transparentLayerView,
      getTilesForRect: this.getTilesForRect.bind(this),
      createTempTileTexture: this.createTempTileTexture.bind(this),
      ensureEvictedTilesResident: (layerId, coords) =>
        this.residencyHelper.ensureEvictedTilesResident(this.layerStore, layerId, null, coords),
      resolveLayerTileRef: (layerId, coord) =>
        resolveLayerTileRef(compositeContext, layerId, coord),
      blendLayerIntoCurrent: (args) => blendLayerIntoCurrent(compositeContext, args),
      resetLayerBlendUniforms: (requiredSlots = 1) =>
        this.resetLayerBlendUniformBatch(requiredSlots),
      flushLayerBlendUniforms: () => this.flushLayerBlendUniformBatch(),
    };
  }

  captureLayerHistoryTiles(params: {
    entryId: string;
    layerId: string;
    dirtyRect: Rect;
    historyStore: GpuStrokeHistoryStore;
    phase: 'before' | 'after';
    committedEntry?: boolean;
    tiles?: readonly TileCoord[];
  }): TileCoord[] {
    return captureLayerHistoryTilesToStore(
      {
        device: this.device,
        transparentLayerTexture: this.transparentLayerTexture,
        layerStore: this.layerStore,
        getTilesForRect: this.getTilesForRect.bind(this),
        ensureTileResident: (layerId, coord) =>
          this.residencyHelper.ensureTileResident(this.layerStore, layerId, coord),
      },
      params
    );
  }
  captureLayerTileSnapshot(params: {
    layerId: string;
    dirtyRect: Rect;
    historyStore: GpuStrokeHistoryStore;
  }) {
    return captureLayerTileSnapshotToStore(
      {
        device: this.device,
        transparentLayerTexture: this.transparentLayerTexture,
        layerStore: this.layerStore,
        getTilesForRect: this.getTilesForRect.bind(this),
        ensureTileResident: (layerId, coord) =>
          this.residencyHelper.ensureTileResident(this.layerStore, layerId, coord),
      },
      params
    );
  }
  applyHistoryTiles(params: {
    layerId: string;
    tiles: GpuStrokeHistoryTileApplyItem[];
  }): TileCoord[] {
    const { layerId, tiles } = params;
    if (tiles.length === 0) return [];

    const encoder = this.device.createCommandEncoder();
    const appliedTiles: TileCoord[] = [];

    for (const item of tiles) {
      const rect = this.layerStore.getTileRect(item.coord);
      if (rect.width <= 0 || rect.height <= 0) continue;

      const targetTile = this.layerStore.getOrCreateTile(layerId, item.coord);
      const sourceTexture = item.texture ?? this.transparentLayerTexture;
      encoder.copyTextureToTexture({ texture: sourceTexture }, { texture: targetTile.texture }, [
        this.tileSize,
        this.tileSize,
        1,
      ]);
      this.layerStore.setTilePinned(layerId, item.coord, true);
      appliedTiles.push(item.coord);
    }

    if (appliedTiles.length > 0) {
      this.device.queue.submit([encoder.finish()]);
      this.invalidateBelowCache(`history-${layerId}`);
      this.invalidateComposedTilesForCoords(appliedTiles);
      this.bumpLayerContentGeneration(layerId);
    }
    return appliedTiles;
  }

  async readbackTilesToLayer(params: ReadbackTarget): Promise<void> {
    await readbackTilesToLayer(this.createReadbackContext(), params);
  }

  async readbackLayerExport(params: ReadbackLayerExportParams): Promise<ImageData> {
    return readbackLayerExport(this.createReadbackContext(), params);
  }

  async readbackFlattenedExport(params: ReadbackFlattenedExportParams): Promise<ImageData> {
    this.resetLayerBlendUniformBatch(Math.max(1, params.layers.length));
    return readbackFlattenedExport(this.createReadbackContext(), params);
  }

  async sampleLayerPixel(
    layerId: string,
    canvasX: number,
    canvasY: number
  ): Promise<[number, number, number, number] | null> {
    return sampleLayerPixelWithResidency({
      device: this.device,
      width: this.width,
      height: this.height,
      tileSize: this.tileSize,
      layerStore: this.layerStore,
      residencyHelper: this.residencyHelper,
      layerId,
      canvasX,
      canvasY,
    });
  }

  private normalizeBlendMode(
    blendMode: GpuRenderableLayer['blendMode']
  ): GpuRenderableLayer['blendMode'] {
    return blendMode;
  }

  private encodeBlendMode(blendMode: GpuRenderableLayer['blendMode']): number {
    return encodeLayerBlendMode(blendMode);
  }

  private createBelowCacheSignature(
    activeLayerId: string | null,
    belowLayers: GpuRenderableLayer[]
  ): string {
    return buildBelowCacheSignature({
      activeLayerId,
      belowLayers,
      getContentGeneration: (layerId) => this.getLayerContentGeneration(layerId),
    });
  }

  private getLayerContentGeneration(layerId: string): number {
    return this.layerContentGenerations.get(layerId) ?? 0;
  }

  private bumpLayerContentGeneration(layerId: string): void {
    this.layerContentGenerations.set(layerId, this.getLayerContentGeneration(layerId) + 1);
    markLayerContentChanged(layerId);
  }

  private pruneLayerRevisionState(layers: readonly GpuRenderableLayer[]): void {
    const liveIds = new Set(layers.map((layer) => layer.id));
    for (const layerId of this.layerRevisions.keys()) {
      if (!liveIds.has(layerId)) {
        this.layerRevisions.delete(layerId);
      }
    }
    for (const layerId of this.layerContentGenerations.keys()) {
      if (!liveIds.has(layerId)) {
        this.layerContentGenerations.delete(layerId);
      }
    }
  }

  private invalidateBelowCache(reason: string): void {
    this.belowCacheTiles.clear();
    this.belowCacheSignature = null;
    this.belowCacheLastInvalidationReason = reason;
  }

  private invalidateAllLayerStackCaches(reason: string): void {
    this.invalidateBelowCache(reason);
    this.aboveCacheTiles.clear();
    this.aboveCacheSignature = null;
    this.composedTileCache.clear();
    this.composedCacheSignature = null;
    this.composedOverlayState = null;
    this.skyspherePanorama.invalidate();
  }

  private invalidateComposedTilesForCoords(coords: readonly TileCoord[]): void {
    for (const coord of coords) {
      this.composedTileCache.markDirty(this.getTileKey(coord));
    }
  }

  private resetLayerBlendUniformBatch(requiredSlots: number = 1): void {
    this.layerBlendUniforms.reset();
    this.layerBlendUniforms.ensureCapacity(Math.max(1, requiredSlots));
  }

  private flushLayerBlendUniformBatch(): void {
    this.layerBlendUniforms.flush();
  }

  private getTileKey(coord: TileCoord): string {
    return `${coord.x}_${coord.y}`;
  }

  private isFullTileDraw(drawRegion: TileDrawRegion, tileRect: TileRect): boolean {
    return (
      drawRegion.x === 0 &&
      drawRegion.y === 0 &&
      drawRegion.width === tileRect.width &&
      drawRegion.height === tileRect.height
    );
  }

  private syncCanvasDimensionsIfNeeded(): void {
    const canvasWidth = this.canvas.width;
    const canvasHeight = this.canvas.height;
    if (canvasWidth === this.presentationWidth && canvasHeight === this.presentationHeight) return;
    this.presentationWidth = canvasWidth;
    this.presentationHeight = canvasHeight;
    this.context.configure({
      device: this.device,
      format: this.canvasFormat,
      alphaMode: 'premultiplied',
    });
  }

  private ensureGradientUniformBufferCapacity(requiredSlots: number): void {
    const grown = ensureRendererUniformBufferCapacity({
      device: this.device,
      label: 'Tile Gradient Composite Uniforms',
      stride: this.gradientUniformStride,
      currentSlots: this.gradientUniformSlots,
      requiredSlots,
      currentBuffer: this.gradientUniformBuffer,
    });
    if (grown) {
      this.gradientUniformSlots = grown.slots;
      this.gradientUniformBuffer = grown.buffer;
    }
  }

  private ensureCurvesUniformBufferCapacity(requiredSlots: number): void {
    const grown = ensureRendererUniformBufferCapacity({
      device: this.device,
      label: 'Tile Curves Composite Uniforms',
      stride: this.curvesUniformStride,
      currentSlots: this.curvesUniformSlots,
      requiredSlots,
      currentBuffer: this.curvesUniformBuffer,
    });
    if (grown) {
      this.curvesUniformSlots = grown.slots;
      this.curvesUniformBuffer = grown.buffer;
    }
  }

  private ensureSelectionFillUniformBufferCapacity(requiredSlots: number): void {
    const grown = ensureRendererUniformBufferCapacity({
      device: this.device,
      label: 'Tile Selection Fill Composite Uniforms',
      stride: this.selectionFillUniformStride,
      currentSlots: this.selectionFillUniformSlots,
      requiredSlots,
      currentBuffer: this.selectionFillUniformBuffer,
    });
    if (grown) {
      this.selectionFillUniformSlots = grown.slots;
      this.selectionFillUniformBuffer = grown.buffer;
    }
  }

  private ensureTransformUniformBufferCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.transformUniformSlots) return;
    let nextSlots = this.transformUniformSlots;
    while (nextSlots < requiredSlots) {
      nextSlots *= 2;
    }
    this.retireTransformUniformBuffer(this.transformUniformBuffer);
    this.transformUniformSlots = nextSlots;
    this.transformUniformBuffer = createRendererUniformBuffer({
      device: this.device,
      label: 'Tile Transform Composite Uniforms',
      stride: this.transformUniformStride,
      slots: this.transformUniformSlots,
    });
  }

  private estimateTransformUniformSlotsForTiles(
    tileCount: number,
    transform: GpuTransformRenderParams
  ): number {
    const normalizedTileCount = Math.max(1, tileCount);
    const perTilePassCount = Math.max(1, transform.cells.length);
    return normalizedTileCount * perTilePassCount;
  }

  private retireTransformUniformBuffer(buffer: GPUBuffer): void {
    this.retiredTransformUniformBuffers.push(buffer);
  }

  private flushRetiredTransformUniformBuffers(): void {
    if (this.retiredTransformUniformBuffers.length <= 0 || this.transformUniformRetireScheduled) {
      return;
    }
    this.transformUniformRetireScheduled = true;
    void this.device.queue
      .onSubmittedWorkDone()
      .catch(() => undefined)
      .then(() => {
        const retired = this.retiredTransformUniformBuffers.splice(0);
        for (const buffer of retired) {
          buffer.destroy();
        }
      })
      .finally(() => {
        this.transformUniformRetireScheduled = false;
        if (this.retiredTransformUniformBuffers.length > 0) {
          this.flushRetiredTransformUniformBuffers();
        }
      });
  }

  private nextGradientUniformOffset(): number {
    if (this.gradientUniformWriteIndex >= this.gradientUniformSlots) {
      this.ensureGradientUniformBufferCapacity(this.gradientUniformWriteIndex + 1);
    }
    const offset = this.gradientUniformWriteIndex * this.gradientUniformStride;
    this.gradientUniformWriteIndex += 1;
    return offset;
  }

  private nextCurvesUniformOffset(): number {
    if (this.curvesUniformWriteIndex >= this.curvesUniformSlots) {
      this.ensureCurvesUniformBufferCapacity(this.curvesUniformWriteIndex + 1);
    }
    const offset = this.curvesUniformWriteIndex * this.curvesUniformStride;
    this.curvesUniformWriteIndex += 1;
    return offset;
  }

  private nextSelectionFillUniformOffset(): number {
    if (this.selectionFillUniformWriteIndex >= this.selectionFillUniformSlots) {
      this.ensureSelectionFillUniformBufferCapacity(this.selectionFillUniformWriteIndex + 1);
    }
    const offset = this.selectionFillUniformWriteIndex * this.selectionFillUniformStride;
    this.selectionFillUniformWriteIndex += 1;
    return offset;
  }

  private writeTransformUniformBatchToBuffer(
    data: readonly RendererTransformUniformWriteArgs[]
  ): number[] {
    if (data.length <= 0) return [];
    this.ensureTransformUniformBufferCapacity(this.transformUniformWriteIndex + data.length);
    const offset = this.transformUniformWriteIndex * this.transformUniformStride;
    this.transformUniformWriteIndex += data.length;
    return writeTransformUniformBatch({
      device: this.device,
      buffer: this.transformUniformBuffer,
      offset,
      data,
      uniformBytes: TRANSFORM_UNIFORM_BYTES,
      uniformStride: this.transformUniformStride,
    });
  }

  private rebuildVisibleTiles(): void {
    this.visibleTiles = this.getTilesForRect({
      left: 0,
      top: 0,
      right: this.width,
      bottom: this.height,
    });
  }

  getTilesForRect(rect: Rect): TileCoord[] {
    return getTileCoordsForRect({
      rect,
      tileSize: this.tileSize,
      width: this.width,
      height: this.height,
    });
  }

  estimateStrokeHistoryBytes(params: EstimateStrokeHistoryBytesParams): number {
    return estimateStrokeHistoryBytesForRenderer({
      ...params,
      layerStore: this.layerStore,
      getTilesForRect: (rect) => this.getTilesForRect(rect),
    });
  }

  private createTempTileTexture(): GPUTexture {
    return this.device.createTexture({
      label: 'Temp Tile',
      size: [this.tileSize, this.tileSize],
      format: this.layerFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
    });
  }

  private createTileRenderTexture(label: string): GPUTexture {
    return this.device.createTexture({
      label,
      size: [this.tileSize, this.tileSize],
      format: this.layerFormat,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
  }
}
