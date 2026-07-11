import tileCompositeShader from '../shaders/tileComposite.wgsl?raw';
import tileLayerBlendShader from '../shaders/tileLayerBlend.wgsl?raw';
import tileGradientCompositeShader from '../shaders/tileGradientComposite.wgsl?raw';
import tileCurvesCompositeShader from '../shaders/tileCurvesComposite.wgsl?raw';
import tileSelectionFillCompositeShader from '../shaders/tileSelectionFillComposite.wgsl?raw';
import tileTransformCompositeShader from '../shaders/tileTransformComposite.wgsl?raw';
import { GpuLayerStore, type TileCoord, type TileRect } from './GpuLayerStore';
import { TileResidencyManager } from './TileResidencyManager';
import { SelectionMaskGpu } from './SelectionMaskGpu';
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
import { buildBelowCacheSignature } from './layerStackCache';
import { computeTileDrawRegion, type TileDrawRegion } from './dirtyTileClip';
import { getTilesForRect as getTileCoordsForRect } from './gpuTileRect';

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
  type CaptureLayerTransformSourceParams,
  type TransformSourceTextureCache,
} from './gpuCanvasRendererTransform';
import {
  blendLayerIntoCurrent,
  drawDisplayTileInstances,
  resolveTilingPreviewCellOffsets,
  renderCompositePass,
  resolveBelowCompositeTile,
  resolveLayerTileRef,
  type GpuCanvasRendererCompositeContext,
  type TilingPreviewLayout,
} from './gpuCanvasRendererComposite';
import { samplePixelColorWithGpuPick, type GpuPickSamplingParams } from './gpuPickSampling';
import {
  createRendererUniformBuffer,
  encodeGradientShape,
  resolveSelectionFillColor,
  toGradientLutInput,
  writeCurvesUniform,
  writeGradientUniform,
  writeSelectionFillUniform,
  writeTileCompositeUniform,
  writeTransformUniform,
} from './gpuCanvasRendererUniforms';
import { alignTo } from '../utils/textureCopyRect';
import type { Rect } from '@/utils/strokeBuffer';
import type {
  GpuCurvesRenderParams,
  GpuGradientRenderParams,
  GpuRenderableLayer,
  GpuTransformRenderParams,
  StrokeCompositeMode,
} from '../types';
import {
  createSolidMaskTexture1x1,
  createSolidTexture1x1Float,
  createSolidTextureUnorm,
  pointInQuad,
  projectPointByHomography,
  sampleBilinearMaskAlpha,
} from './gpuCanvasRendererUtils';

interface GpuCanvasRendererOptions {
  tileSize: number;
  layerFormat: GPUTextureFormat;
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
  scratchTexture: GPUTexture;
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
  lastInvalidationReason: string | null;
}

const DEFAULT_DITHER_STRENGTH = 1.0;
const UNIFORM_STRUCT_BYTES = 48;
const INITIAL_UNIFORM_SLOTS = 1024;
const LAYER_BLEND_UNIFORM_BYTES = 32;
const INITIAL_LAYER_BLEND_UNIFORM_SLOTS = 1024;
const GRADIENT_UNIFORM_BYTES = 64;
const INITIAL_GRADIENT_UNIFORM_SLOTS = 1024;
const CURVES_UNIFORM_BYTES = 32;
const INITIAL_CURVES_UNIFORM_SLOTS = 1024;
const SELECTION_FILL_UNIFORM_BYTES = 32;
const INITIAL_SELECTION_FILL_UNIFORM_SLOTS = 1024;
const TRANSFORM_UNIFORM_BYTES = 128;
const INITIAL_TRANSFORM_UNIFORM_SLOTS = 1024;
export class GpuCanvasRenderer {
  private device: GPUDevice;
  private canvas: HTMLCanvasElement;
  private context: GPUCanvasContext;
  private canvasFormat: GPUTextureFormat;
  private layerStore: GpuLayerStore;
  private residency: TileResidencyManager;
  private selectionMask: SelectionMaskGpu;

  private uniformBuffer: GPUBuffer;
  private uniformData: ArrayBuffer;
  private uniformStride: number;
  private uniformSlots: number;
  private bindGroupLayout: GPUBindGroupLayout;
  private pipelineLayout: GPUPipelineLayout;
  private displayPipeline: GPURenderPipeline;
  private commitPipeline: GPURenderPipeline;
  private layerBlendBindGroupLayout: GPUBindGroupLayout;
  private layerBlendPipelineLayout: GPUPipelineLayout;
  private layerBlendPipeline: GPURenderPipeline;
  private layerBlendUniformBuffer: GPUBuffer;
  private layerBlendUniformStride: number;
  private layerBlendUniformSlots: number;
  private layerBlendUniformWriteIndex = 0;
  private gradientBindGroupLayout: GPUBindGroupLayout;
  private gradientPipelineLayout: GPUPipelineLayout;
  private gradientPipeline: GPURenderPipeline;
  private gradientUniformBuffer: GPUBuffer;
  private gradientUniformStride: number;
  private gradientUniformSlots: number;
  private gradientUniformWriteIndex = 0;
  private gradientRampLut: GradientRampLut;
  private curvesBindGroupLayout: GPUBindGroupLayout;
  private curvesPipelineLayout: GPUPipelineLayout;
  private curvesPipeline: GPURenderPipeline;
  private curvesUniformBuffer: GPUBuffer;
  private curvesUniformStride: number;
  private curvesUniformSlots: number;
  private curvesUniformWriteIndex = 0;
  private curvesLut: CurvesLut;
  private selectionFillBindGroupLayout: GPUBindGroupLayout;
  private selectionFillPipelineLayout: GPUPipelineLayout;
  private selectionFillPipeline: GPURenderPipeline;
  private selectionFillUniformBuffer: GPUBuffer;
  private selectionFillUniformStride: number;
  private selectionFillUniformSlots: number;
  private selectionFillUniformWriteIndex = 0;
  private transformBindGroupLayout: GPUBindGroupLayout;
  private transformPipelineLayout: GPUPipelineLayout;
  private transformPipeline: GPURenderPipeline;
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
  private layerRevisions: Map<string, number> = new Map();
  private layerContentGenerations: Map<string, number> = new Map();
  private belowCacheTiles: Map<string, { texture: GPUTexture; view: GPUTextureView }> = new Map();
  private belowCacheSignature: string | null = null;
  private belowCacheHits = 0;
  private belowCacheMisses = 0;
  private belowCacheLastInvalidationReason: string | null = null;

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
    this.width = canvas.width;
    this.height = canvas.height;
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

    this.uniformData = new ArrayBuffer(UNIFORM_STRUCT_BYTES);
    this.uniformStride = alignTo(
      UNIFORM_STRUCT_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.uniformSlots = INITIAL_UNIFORM_SLOTS;
    this.uniformBuffer = createRendererUniformBuffer({
      device,
      label: 'Tile Composite Uniforms',
      stride: this.uniformStride,
      slots: this.uniformSlots,
    });

    this.bindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: UNIFORM_STRUCT_BYTES,
          },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float' },
        },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });

    this.pipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.bindGroupLayout],
    });

    const shaderModule = device.createShaderModule({
      label: 'Tile Composite Shader',
      code: tileCompositeShader,
    });

    this.displayPipeline = device.createRenderPipeline({
      label: 'Tile Display Pipeline',
      layout: this.pipelineLayout,
      vertex: { module: shaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_display',
        targets: [{ format: this.canvasFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });

    this.commitPipeline = device.createRenderPipeline({
      label: 'Tile Commit Pipeline',
      layout: this.pipelineLayout,
      vertex: { module: shaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: shaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });

    const layerBlendShaderModule = device.createShaderModule({
      label: 'Tile Layer Blend Shader',
      code: tileLayerBlendShader,
    });
    this.layerBlendBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: LAYER_BLEND_UNIFORM_BYTES },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.layerBlendPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.layerBlendBindGroupLayout],
    });
    this.layerBlendPipeline = device.createRenderPipeline({
      label: 'Tile Layer Blend Pipeline',
      layout: this.layerBlendPipelineLayout,
      vertex: { module: layerBlendShaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: layerBlendShaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this.layerBlendUniformStride = alignTo(
      LAYER_BLEND_UNIFORM_BYTES,
      device.limits.minUniformBufferOffsetAlignment
    );
    this.layerBlendUniformSlots = INITIAL_LAYER_BLEND_UNIFORM_SLOTS;
    this.layerBlendUniformBuffer = createRendererUniformBuffer({
      device,
      label: 'Tile Layer Blend Uniforms',
      stride: this.layerBlendUniformStride,
      slots: this.layerBlendUniformSlots,
    });

    const gradientShaderModule = device.createShaderModule({
      label: 'Tile Gradient Composite Shader',
      code: tileGradientCompositeShader,
    });
    this.gradientBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: GRADIENT_UNIFORM_BYTES,
          },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    this.gradientPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.gradientBindGroupLayout],
    });
    this.gradientPipeline = device.createRenderPipeline({
      label: 'Tile Gradient Composite Pipeline',
      layout: this.gradientPipelineLayout,
      vertex: { module: gradientShaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: gradientShaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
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

    const curvesShaderModule = device.createShaderModule({
      label: 'Tile Curves Composite Shader',
      code: tileCurvesCompositeShader,
    });
    this.curvesBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: CURVES_UNIFORM_BYTES,
          },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.curvesPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.curvesBindGroupLayout],
    });
    this.curvesPipeline = device.createRenderPipeline({
      label: 'Tile Curves Composite Pipeline',
      layout: this.curvesPipelineLayout,
      vertex: { module: curvesShaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: curvesShaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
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

    const selectionFillShaderModule = device.createShaderModule({
      label: 'Tile Selection Fill Composite Shader',
      code: tileSelectionFillCompositeShader,
    });
    this.selectionFillBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: SELECTION_FILL_UNIFORM_BYTES,
          },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.selectionFillPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.selectionFillBindGroupLayout],
    });
    this.selectionFillPipeline = device.createRenderPipeline({
      label: 'Tile Selection Fill Composite Pipeline',
      layout: this.selectionFillPipelineLayout,
      vertex: { module: selectionFillShaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: selectionFillShaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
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
    const transformShaderModule = device.createShaderModule({
      label: 'Tile Transform Composite Shader',
      code: tileTransformCompositeShader,
    });
    this.transformBindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: {
            type: 'uniform',
            hasDynamicOffset: true,
            minBindingSize: TRANSFORM_UNIFORM_BYTES,
          },
        },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      ],
    });
    this.transformPipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [this.transformBindGroupLayout],
    });
    this.transformPipeline = device.createRenderPipeline({
      label: 'Tile Transform Composite Pipeline',
      layout: this.transformPipelineLayout,
      vertex: { module: transformShaderModule, entryPoint: 'vs_main' },
      fragment: {
        module: transformShaderModule,
        entryPoint: 'fs_main',
        targets: [{ format: this.layerFormat }],
      },
      primitive: { topology: 'triangle-list' },
    });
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
    this.width = width;
    this.height = height;
    this.layerStore.resize(width, height);
    this.invalidateBelowCache('canvas-resize');
    this.rebuildVisibleTiles();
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
  setSelectionMask(mask: ImageData | null, bounds?: Rect | null): void {
    this.selectionMask.update(mask, bounds);
  }

  setResidencyBudgetBytes(maxBytes: number): void {
    this.residency.setBudgetBytes(maxBytes);
  }

  getLayerStackCacheStats(): GpuLayerStackCacheStats {
    return {
      enabled: true,
      belowCacheHits: this.belowCacheHits,
      belowCacheMisses: this.belowCacheMisses,
      belowCacheTileCount: this.belowCacheTiles.size,
      lastInvalidationReason: this.belowCacheLastInvalidationReason,
    };
  }

  captureLayerTransformSource(args: CaptureLayerTransformSourceParams): boolean {
    return captureLayerTransformSourceTexture({
      device: this.device,
      layerFormat: this.layerFormat,
      layerStore: this.layerStore,
      transformSourceTextures: this.transformSourceTextures,
      ...args,
    });
  }
  releaseTransformSources(sourceIds?: readonly string[]): void {
    releaseTransformSourceTextures(this.transformSourceTextures, sourceIds);
  }
  syncLayerFromCanvas(layerId: string, canvas: HTMLCanvasElement, revision: number): void {
    const prevRevision = this.layerRevisions.get(layerId);
    if (prevRevision === revision) return;
    this.layerStore.uploadLayerFromCanvas(layerId, canvas);
    this.layerRevisions.set(layerId, revision);
    this.bumpLayerContentGeneration(layerId);
  }

  syncLayerTilesFromCanvas(layerId: string, canvas: HTMLCanvasElement, tiles: TileCoord[]): void {
    this.layerStore.uploadTilesFromCanvas(layerId, canvas, tiles);
    if (tiles.length > 0) {
      this.bumpLayerContentGeneration(layerId);
    }
  }

  renderFrame(params: RenderFrameParams): void {
    this.syncCanvasDimensionsIfNeeded();
    const { layerId, scratchTexture, strokeOpacity, renderScale } = params;
    const compositeMode = params.compositeMode ?? 'paint';
    const clampedOpacity = Math.max(0, Math.min(1, strokeOpacity));
    this.ensureUniformBufferCapacity(this.visibleTiles.length);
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

    const scratchView = scratchTexture ? scratchTexture.createView() : this.transparentScratchView;
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;
    let drawIndex = 0;

    for (const coord of this.visibleTiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const viewport = computeClampedDisplayViewport(
        rect,
        this.presentationWidth,
        this.presentationHeight
      );
      if (!viewport) continue;

      const tile = this.layerStore.getTile(layerId, coord);
      const tileView = tile ? tile.view : this.transparentLayerView;

      const uniformOffset = writeTileCompositeUniform({
        device: this.device,
        buffer: this.uniformBuffer,
        uniformData: this.uniformData,
        uniformStride: this.uniformStride,
        index: drawIndex,
        data: {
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
        },
      });

      const bindGroup = this.device.createBindGroup({
        layout: this.bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: this.uniformBuffer, size: UNIFORM_STRUCT_BYTES } },
          { binding: 1, resource: tileView },
          { binding: 2, resource: scratchView },
          { binding: 3, resource: selectionView },
        ],
      });

      pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
      pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
      pass.setBindGroup(0, bindGroup, [uniformOffset]);
      pass.draw(6, 1, 0, 0);
      drawIndex += 1;
    }

    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  renderLayerStackFrame(params: RenderLayerStackFrameParams): void {
    this.syncCanvasDimensionsIfNeeded();
    const { layers, activeLayerId, scratchTexture, strokeOpacity, renderScale } = params;
    const gradientPreview = params.gradientPreview ?? null;
    const curvesPreview = params.curvesPreview ?? null;
    const transformPreview = params.transformPreview ?? null;
    const tilingPreviewEnabled = params.tilingPreview?.enabled === true;
    const tilingPreviewCellOffsets = resolveTilingPreviewCellOffsets(params.tilingPreview?.layout);
    const compositeMode = params.compositeMode ?? 'paint';
    this.pruneLayerRevisionState(layers);
    const visibleLayers = layers.filter((layer) => layer.visible);
    if (visibleLayers.length === 0) {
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
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      this.flushRetiredTransformUniformBuffers();
      return;
    }

    const activeIndex = activeLayerId
      ? visibleLayers.findIndex((layer) => layer.id === activeLayerId)
      : -1;
    const belowLayers = activeIndex > 0 ? visibleLayers.slice(0, activeIndex) : [];
    const activeLayer = activeIndex >= 0 ? visibleLayers[activeIndex] : null;
    const aboveLayers = activeIndex >= 0 ? visibleLayers.slice(activeIndex + 1) : visibleLayers;

    const belowSignature = this.createBelowCacheSignature(activeLayer?.id ?? null, belowLayers);
    if (belowSignature !== this.belowCacheSignature) {
      this.invalidateBelowCache('below-signature-changed');
      this.belowCacheSignature = belowSignature;
    }

    const displayInstanceCount = tilingPreviewEnabled ? tilingPreviewCellOffsets.length : 1;
    this.ensureUniformBufferCapacity(this.visibleTiles.length * (displayInstanceCount + 1));
    const estimatedBlendPasses =
      this.visibleTiles.length * Math.max(1, visibleLayers.length) + visibleLayers.length;
    this.ensureLayerBlendUniformCapacity(estimatedBlendPasses);
    if (gradientPreview) {
      this.ensureGradientUniformBufferCapacity(this.visibleTiles.length);
      this.gradientRampLut.update(toGradientLutInput(gradientPreview));
    }
    if (curvesPreview) {
      this.ensureCurvesUniformBufferCapacity(this.visibleTiles.length);
      this.curvesLut.update(curvesPreview);
    }
    if (transformPreview) {
      this.ensureTransformUniformBufferCapacity(
        this.estimateTransformUniformSlotsForTiles(this.visibleTiles.length, transformPreview)
      );
    }
    const transformCellBuckets =
      transformPreview && transformPreview.layerId === activeLayer?.id
        ? bucketTransformCellsByTiles({
            transform: transformPreview,
            tiles: this.visibleTiles,
            tileSize: this.tileSize,
          })
        : null;
    this.layerBlendUniformWriteIndex = 0;
    this.gradientUniformWriteIndex = 0;
    this.curvesUniformWriteIndex = 0;
    this.transformUniformWriteIndex = 0;
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;
    const scratchView = scratchTexture ? scratchTexture.createView() : null;
    const clampedStrokeOpacity = Math.max(0, Math.min(1, strokeOpacity));
    const colorEffectContext = this.createColorEffectContext();
    const compositeContext = this.createCompositeContext();

    const encoder = this.device.createCommandEncoder();
    const canvasView = this.context.getCurrentTexture().createView();

    let uniformIndex = 0;
    let hasDrawnTile = false;
    for (const coord of this.visibleTiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;

      let current = resolveBelowCompositeTile(compositeContext, {
        encoder,
        coord,
        tileRect: rect,
        belowLayers,
      });

      if (activeLayer) {
        let activeSource = resolveLayerTileRef(compositeContext, activeLayer.id, coord);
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
          if (!transformCellsForTile || transformCellsForTile.length <= 0) {
            // Keep active source unchanged when warp cells do not intersect this tile.
          } else {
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
                const didRenderTransformPreview = renderTransformCompositePass({
                  device: this.device,
                  width: this.width,
                  height: this.height,
                  tileSize: this.tileSize,
                  transformUniformByteSize: TRANSFORM_UNIFORM_BYTES,
                  transformBindGroupLayout: this.transformBindGroupLayout,
                  transformUniformBuffer: this.transformUniformBuffer,
                  transformPipeline: this.transformPipeline,
                  transformCellPingTexture: this.transformCellPingTexture,
                  transformCellPingView: this.transformCellPingView,
                  writeTransformUniforms: (args) => {
                    const offset = this.nextTransformUniformOffset();
                    return writeTransformUniform({
                      device: this.device,
                      buffer: this.transformUniformBuffer,
                      offset,
                      data: args,
                      uniformBytes: TRANSFORM_UNIFORM_BYTES,
                    });
                  },
                  encoder,
                  targetTexture: this.activePreviewTexture,
                  targetView: this.activePreviewView,
                  tileView: activeSource.view,
                  sourceView: transformSourceView,
                  selectionView: transformPreview.useSelectionMask
                    ? selectionView
                    : this.whiteMaskView,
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
        } else if (scratchView) {
          renderCompositePass(compositeContext, {
            encoder,
            targetView: this.activePreviewView,
            tileView: activeSource.view,
            scratchView,
            selectionView,
            tileRect: rect,
            strokeOpacity: clampedStrokeOpacity,
            compositeMode,
            renderScale,
            applyDither: false,
            ditherStrength: DEFAULT_DITHER_STRENGTH,
            uniformIndex,
          });
          uniformIndex += 1;
          activeSource = {
            texture: this.activePreviewTexture,
            view: this.activePreviewView,
            source: 'active-preview',
          };
        }

        current = blendLayerIntoCurrent(compositeContext, {
          encoder,
          current,
          layer: activeLayer,
          source: activeSource,
          tileRect: rect,
        });
      }

      for (const layer of aboveLayers) {
        const source = resolveLayerTileRef(compositeContext, layer.id, coord);
        current = blendLayerIntoCurrent(compositeContext, {
          encoder,
          current,
          layer,
          source,
          tileRect: rect,
        });
      }

      const displayPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: canvasView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: hasDrawnTile ? 'load' : 'clear',
            storeOp: 'store',
          },
        ],
      });
      displayPass.setPipeline(this.displayPipeline);
      const drawCount = drawDisplayTileInstances(compositeContext, {
        pass: displayPass,
        tileView: current.view,
        tileRect: rect,
        uniformIndex,
        tilingPreviewEnabled,
        tilingPreviewCellOffsets,
      });
      displayPass.end();
      if (drawCount > 0) {
        hasDrawnTile = true;
        uniformIndex += drawCount;
      }
    }

    if (!hasDrawnTile) {
      const clearPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: canvasView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      clearPass.end();
    }
    this.device.queue.submit([encoder.finish()]);
    this.flushRetiredTransformUniformBuffers();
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
    const selectionView = transform.useSelectionMask
      ? (this.selectionMask.getTextureView() ?? this.whiteMaskView)
      : this.whiteMaskView;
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

      let existingTile = this.layerStore.getTile(layerId, coord);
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
        existingTile?.texture ?? this.transparentLayerTexture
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
          transformPipeline: this.transformPipeline,
          transformCellPingTexture: this.transformCellPingTexture,
          transformCellPingView: this.transformCellPingView,
          writeTransformUniforms: (args) => {
            const offset = this.nextTransformUniformOffset();
            return writeTransformUniform({
              device: this.device,
              buffer: this.transformUniformBuffer,
              offset,
              data: args,
              uniformBytes: TRANSFORM_UNIFORM_BYTES,
            });
          },
          encoder,
          targetTexture: activeLayerTmpTexture,
          targetView: activeLayerTmpView,
          tileView: existingTile.view,
          sourceView,
          selectionView,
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
          transformPipeline: this.transformPipeline,
          transformCellPingTexture: this.transformCellPingTexture,
          transformCellPingView: this.transformCellPingView,
          writeTransformUniforms: (args) => {
            const offset = this.nextTransformUniformOffset();
            return writeTransformUniform({
              device: this.device,
              buffer: this.transformUniformBuffer,
              offset,
              data: args,
              uniformBytes: TRANSFORM_UNIFORM_BYTES,
            });
          },
          encoder,
          targetTexture: newTile.texture,
          targetView: newTile.view,
          tileView: this.transparentLayerView,
          sourceView,
          selectionView,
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

      committedTiles.push(coord);
    }

    this.device.queue.submit([encoder.finish()]);
    this.flushRetiredTransformUniformBuffers();
    if (activeLayerTmpTexture) {
      activeLayerTmpTexture.destroy();
    }
    if (committedTiles.length > 0) {
      this.invalidateBelowCache(`transform-${layerId}`);
      this.bumpLayerContentGeneration(layerId);
    }
    return committedTiles;
  }

  transformSelectionMask(params: {
    selectionMask: ImageData;
    transform: GpuTransformRenderParams;
  }): ImageData {
    const { selectionMask, transform } = params;
    const output = new ImageData(selectionMask.width, selectionMask.height);
    const sourceBounds = transform.sourceBounds;
    if (!sourceBounds || transform.cells.length <= 0) {
      return output;
    }

    const dirtyRect = transform.dirtyRect ?? {
      left: 0,
      top: 0,
      right: output.width,
      bottom: output.height,
    };
    const left = Math.max(0, Math.floor(dirtyRect.left));
    const top = Math.max(0, Math.floor(dirtyRect.top));
    const right = Math.min(output.width, Math.ceil(dirtyRect.right));
    const bottom = Math.min(output.height, Math.ceil(dirtyRect.bottom));

    for (const cell of transform.cells) {
      const quad = cell.destinationQuad;
      const minX = Math.min(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0);
      const maxX = Math.max(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0);
      const minY = Math.min(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0);
      const maxY = Math.max(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0);
      const cellLeft = Math.max(left, Math.floor(minX));
      const cellTop = Math.max(top, Math.floor(minY));
      const cellRight = Math.min(right - 1, Math.ceil(maxX));
      const cellBottom = Math.min(bottom - 1, Math.ceil(maxY));
      if (cellRight < cellLeft || cellBottom < cellTop) continue;

      for (let y = cellTop; y <= cellBottom; y += 1) {
        for (let x = cellLeft; x <= cellRight; x += 1) {
          if (!pointInQuad(x, y, quad)) continue;
          const projected = projectPointByHomography(cell.inverseMatrix, x, y);
          if (!projected) continue;
          if (
            projected.x < sourceBounds.left ||
            projected.y < sourceBounds.top ||
            projected.x >= sourceBounds.right ||
            projected.y >= sourceBounds.bottom
          ) {
            continue;
          }
          const alpha = sampleBilinearMaskAlpha(selectionMask, projected.x, projected.y);
          if (alpha <= 0) continue;
          const outIndex = (y * output.width + x) * 4;
          const existingAlpha = output.data[outIndex + 3] ?? 0;
          const nextAlpha = Math.max(existingAlpha, Math.round(Math.max(0, Math.min(255, alpha))));
          output.data[outIndex] = 0;
          output.data[outIndex + 1] = 0;
          output.data[outIndex + 2] = 0;
          output.data[outIndex + 3] = nextAlpha;
        }
      }
    }
    return output;
  }

  commitStroke(params: CommitStrokeParams): TileCoord[] {
    const {
      layerId,
      scratchTexture,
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
    if (tiles.length === 0) return [];

    this.ensureUniformBufferCapacity(tiles.length);
    const scratchView = scratchTexture.createView();
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;

    const encoder = this.device.createCommandEncoder();
    const compositeContext = this.createCompositeContext();
    let activeLayerTmpTexture: GPUTexture | null = null;
    let activeLayerTmpView: GPUTextureView | null = null;
    const committedTiles: TileCoord[] = [];

    let drawIndex = 0;

    for (const coord of tiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const drawRegion = computeTileDrawRegion(rect, dirtyRect);
      if (!drawRegion) continue;

      let existingTile = this.layerStore.getTile(layerId, coord);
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
        existingTile?.texture ?? this.transparentLayerTexture
      );

      if (existingTile) {
        if (!activeLayerTmpTexture || !activeLayerTmpView) {
          activeLayerTmpTexture = this.createTempTileTexture();
          activeLayerTmpView = activeLayerTmpTexture.createView();
        }
        const preserveOutsideDirtyRegion = !this.isFullTileDraw(drawRegion, rect);
        if (preserveOutsideDirtyRegion) {
          encoder.copyTextureToTexture(
            { texture: existingTile.texture },
            { texture: activeLayerTmpTexture },
            [this.tileSize, this.tileSize, 1]
          );
        }

        renderCompositePass(compositeContext, {
          encoder,
          targetView: activeLayerTmpView,
          tileView: existingTile.view,
          scratchView,
          selectionView,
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

        encoder.copyTextureToTexture(
          { texture: activeLayerTmpTexture },
          { texture: existingTile.texture },
          [this.tileSize, this.tileSize, 1]
        );
        historyCapture?.store.captureAfterTile(
          historyCapture.entryId,
          encoder,
          layerId,
          coord,
          existingTile.texture
        );
      } else {
        const newTile = this.layerStore.getOrCreateTile(layerId, coord);
        renderCompositePass(compositeContext, {
          encoder,
          targetView: newTile.view,
          tileView: this.transparentLayerView,
          scratchView,
          selectionView,
          tileRect: rect,
          drawRegion,
          strokeOpacity: clampedOpacity,
          compositeMode,
          renderScale,
          applyDither,
          ditherStrength,
          uniformIndex: drawIndex,
        });
        historyCapture?.store.captureAfterTile(
          historyCapture.entryId,
          encoder,
          layerId,
          coord,
          newTile.texture
        );
      }
      committedTiles.push(coord);
      drawIndex += 1;
    }

    this.device.queue.submit([encoder.finish()]);
    if (activeLayerTmpTexture) {
      activeLayerTmpTexture.destroy();
    }
    if (committedTiles.length > 0) {
      this.bumpLayerContentGeneration(layerId);
    }
    return committedTiles;
  }

  commitGradient(params: CommitGradientParams): TileCoord[] {
    return commitGradientEffect(this.createColorEffectContext(), params);
  }

  commitCurves(params: CommitCurvesParams): TileCoord[] {
    return commitCurvesEffect(this.createColorEffectContext(), params);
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
      isFullTileDraw: this.isFullTileDraw.bind(this),
      bumpLayerContentGeneration: this.bumpLayerContentGeneration.bind(this),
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
      uniformBuffer: this.uniformBuffer,
      uniformData: this.uniformData,
      uniformStride: this.uniformStride,
      uniformStructBytes: UNIFORM_STRUCT_BYTES,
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
      layerBlendUniformBuffer: this.layerBlendUniformBuffer,
      layerBlendUniformBytes: LAYER_BLEND_UNIFORM_BYTES,
      nextLayerBlendUniformOffset: this.nextLayerBlendUniformOffset.bind(this),
      normalizeBlendMode: this.normalizeBlendMode.bind(this),
      encodeBlendMode: this.encodeBlendMode.bind(this),
      createTileRenderTexture: this.createTileRenderTexture.bind(this),
      belowCacheTiles: this.belowCacheTiles,
      getTileKey: this.getTileKey.bind(this),
      recordBelowCacheHit: () => {
        this.belowCacheHits += 1;
      },
      recordBelowCacheMiss: () => {
        this.belowCacheMisses += 1;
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
      resolveLayerTileRef: (layerId, coord) =>
        resolveLayerTileRef(compositeContext, layerId, coord),
      blendLayerIntoCurrent: (args) => blendLayerIntoCurrent(compositeContext, args),
    };
  }

  captureLayerHistoryTiles(params: {
    entryId: string;
    layerId: string;
    dirtyRect: Rect;
    historyStore: GpuStrokeHistoryStore;
    phase: 'before' | 'after';
  }): TileCoord[] {
    return captureLayerHistoryTilesToStore(
      {
        device: this.device,
        transparentLayerTexture: this.transparentLayerTexture,
        layerStore: this.layerStore,
        getTilesForRect: this.getTilesForRect.bind(this),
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
      appliedTiles.push(item.coord);
    }

    if (appliedTiles.length > 0) {
      this.device.queue.submit([encoder.finish()]);
      this.invalidateBelowCache(`history-${layerId}`);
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
    this.layerBlendUniformWriteIndex = 0;
    return readbackFlattenedExport(this.createReadbackContext(), params);
  }

  async sampleLayerPixel(
    layerId: string,
    canvasX: number,
    canvasY: number
  ): Promise<[number, number, number, number] | null> {
    const pixelX = Math.floor(canvasX);
    const pixelY = Math.floor(canvasY);
    if (pixelX < 0 || pixelX >= this.width || pixelY < 0 || pixelY >= this.height) {
      return null;
    }

    const tileCoord = {
      x: Math.floor(pixelX / this.tileSize),
      y: Math.floor(pixelY / this.tileSize),
    };
    const tile = this.layerStore.getTile(layerId, tileCoord);
    if (!tile) {
      return [0, 0, 0, 0];
    }

    const tileRect = this.layerStore.getTileRect(tileCoord);
    const localX = pixelX - tileRect.originX;
    const localY = pixelY - tileRect.originY;
    if (localX < 0 || localX >= tileRect.width || localY < 0 || localY >= tileRect.height) {
      return [0, 0, 0, 0];
    }

    const bytesPerRow = alignTo(4, 256);
    const readbackBuffer = this.device.createBuffer({
      label: 'Pixel Readback',
      size: bytesPerRow,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    try {
      const encoder = this.device.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: tile.texture, origin: { x: localX, y: localY } },
        { buffer: readbackBuffer, bytesPerRow },
        [1, 1]
      );
      this.device.queue.submit([encoder.finish()]);

      await readbackBuffer.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(readbackBuffer.getMappedRange());
      return [mapped[0] ?? 0, mapped[1] ?? 0, mapped[2] ?? 0, mapped[3] ?? 0];
    } finally {
      if (readbackBuffer.mapState === 'mapped') {
        readbackBuffer.unmap();
      }
      readbackBuffer.destroy();
    }
  }

  private normalizeBlendMode(
    blendMode: GpuRenderableLayer['blendMode']
  ): GpuRenderableLayer['blendMode'] {
    return blendMode;
  }

  private encodeBlendMode(blendMode: GpuRenderableLayer['blendMode']): number {
    switch (blendMode) {
      case 'normal':
        return 0;
      case 'dissolve':
        return 1;
      case 'darken':
        return 2;
      case 'multiply':
        return 3;
      case 'color-burn':
        return 4;
      case 'linear-burn':
        return 5;
      case 'darker-color':
        return 6;
      case 'lighten':
        return 7;
      case 'screen':
        return 8;
      case 'color-dodge':
        return 9;
      case 'linear-dodge':
        return 10;
      case 'lighter-color':
        return 11;
      case 'overlay':
        return 12;
      case 'soft-light':
        return 13;
      case 'hard-light':
        return 14;
      case 'vivid-light':
        return 15;
      case 'linear-light':
        return 16;
      case 'pin-light':
        return 17;
      case 'hard-mix':
        return 18;
      case 'difference':
        return 19;
      case 'exclusion':
        return 20;
      case 'subtract':
        return 21;
      case 'divide':
        return 22;
      case 'hue':
        return 23;
      case 'saturation':
        return 24;
      case 'color':
        return 25;
      case 'luminosity':
        return 26;
      default:
        return 0;
    }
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
    for (const entry of this.belowCacheTiles.values()) {
      entry.texture.destroy();
    }
    this.belowCacheTiles.clear();
    this.belowCacheSignature = null;
    this.belowCacheLastInvalidationReason = reason;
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

  private ensureUniformBufferCapacity(drawCount: number): void {
    if (drawCount <= this.uniformSlots) return;
    let nextSlots = this.uniformSlots;
    while (nextSlots < drawCount) {
      nextSlots *= 2;
    }
    this.uniformBuffer.destroy();
    this.uniformSlots = nextSlots;
    this.uniformBuffer = createRendererUniformBuffer({
      device: this.device,
      label: 'Tile Composite Uniforms',
      stride: this.uniformStride,
      slots: this.uniformSlots,
    });
  }

  private ensureLayerBlendUniformCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.layerBlendUniformSlots) return;
    let nextSlots = this.layerBlendUniformSlots;
    while (nextSlots < requiredSlots) {
      nextSlots *= 2;
    }
    this.layerBlendUniformBuffer.destroy();
    this.layerBlendUniformSlots = nextSlots;
    this.layerBlendUniformBuffer = createRendererUniformBuffer({
      device: this.device,
      label: 'Tile Layer Blend Uniforms',
      stride: this.layerBlendUniformStride,
      slots: this.layerBlendUniformSlots,
    });
  }

  private ensureGradientUniformBufferCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.gradientUniformSlots) return;
    let nextSlots = this.gradientUniformSlots;
    while (nextSlots < requiredSlots) {
      nextSlots *= 2;
    }
    this.gradientUniformBuffer.destroy();
    this.gradientUniformSlots = nextSlots;
    this.gradientUniformBuffer = createRendererUniformBuffer({
      device: this.device,
      label: 'Tile Gradient Composite Uniforms',
      stride: this.gradientUniformStride,
      slots: this.gradientUniformSlots,
    });
  }

  private ensureCurvesUniformBufferCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.curvesUniformSlots) return;
    let nextSlots = this.curvesUniformSlots;
    while (nextSlots < requiredSlots) {
      nextSlots *= 2;
    }
    this.curvesUniformBuffer.destroy();
    this.curvesUniformSlots = nextSlots;
    this.curvesUniformBuffer = createRendererUniformBuffer({
      device: this.device,
      label: 'Tile Curves Composite Uniforms',
      stride: this.curvesUniformStride,
      slots: this.curvesUniformSlots,
    });
  }

  private ensureSelectionFillUniformBufferCapacity(requiredSlots: number): void {
    if (requiredSlots <= this.selectionFillUniformSlots) return;
    let nextSlots = this.selectionFillUniformSlots;
    while (nextSlots < requiredSlots) {
      nextSlots *= 2;
    }
    this.selectionFillUniformBuffer.destroy();
    this.selectionFillUniformSlots = nextSlots;
    this.selectionFillUniformBuffer = createRendererUniformBuffer({
      device: this.device,
      label: 'Tile Selection Fill Composite Uniforms',
      stride: this.selectionFillUniformStride,
      slots: this.selectionFillUniformSlots,
    });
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

  private nextLayerBlendUniformOffset(): number {
    if (this.layerBlendUniformWriteIndex >= this.layerBlendUniformSlots) {
      this.ensureLayerBlendUniformCapacity(this.layerBlendUniformWriteIndex + 1);
    }
    const offset = this.layerBlendUniformWriteIndex * this.layerBlendUniformStride;
    this.layerBlendUniformWriteIndex += 1;
    return offset;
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

  private nextTransformUniformOffset(): number {
    if (this.transformUniformWriteIndex >= this.transformUniformSlots) {
      this.ensureTransformUniformBufferCapacity(this.transformUniformWriteIndex + 1);
    }
    const offset = this.transformUniformWriteIndex * this.transformUniformStride;
    this.transformUniformWriteIndex += 1;
    return offset;
  }

  private rebuildVisibleTiles(): void {
    this.visibleTiles = this.getTilesForRect({
      left: 0,
      top: 0,
      right: this.width,
      bottom: this.height,
    });
  }

  private getTilesForRect(rect: Rect): TileCoord[] {
    return getTileCoordsForRect({
      rect,
      tileSize: this.tileSize,
      width: this.width,
      height: this.height,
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
