import tileCompositeShader from '../shaders/tileComposite.wgsl?raw';
import tileLayerBlendShader from '../shaders/tileLayerBlend.wgsl?raw';
import tileGradientCompositeShader from '../shaders/tileGradientComposite.wgsl?raw';
import tileCurvesCompositeShader from '../shaders/tileCurvesComposite.wgsl?raw';
import tileSelectionFillCompositeShader from '../shaders/tileSelectionFillComposite.wgsl?raw';
import tileTransformCompositeShader from '../shaders/tileTransformComposite.wgsl?raw';
import { GpuLayerStore, type TileCoord, type TileRect } from './GpuLayerStore';
import { TileResidencyManager } from './TileResidencyManager';
import { SelectionMaskGpu } from './SelectionMaskGpu';
import { GradientRampLut, type GradientRampLutUpdateInput } from './GradientRampLut';
import { CurvesLut } from './CurvesLut';
import type { GpuStrokeHistoryStore, GpuStrokeHistoryTileApplyItem } from './GpuStrokeHistoryStore';
import { buildBelowCacheSignature } from './layerStackCache';
import { computeTileDrawRegion, type TileDrawRegion } from './dirtyTileClip';
import { computeClampedDisplayViewport } from './displayViewport';
import {
  buildExportChunkRects,
  computeReadbackBytesPerRow,
  copyMappedRowsToImageData,
  normalizeExportChunkSize,
} from './exportReadback';
import { alignTo } from '../utils/textureCopyRect';
import type { Rect } from '@/utils/strokeBuffer';
import { TRANSPARENT_BACKDROP_EPS } from '@/utils/layerBlendMath';
import type {
  GpuCurvesRenderParams,
  GpuGradientRenderParams,
  GpuRenderableLayer,
  GpuSelectionFillRenderParams,
  GpuTransformRenderParams,
  StrokeCompositeMode,
} from '../types';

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

interface CommitStrokeHistoryCapture {
  entryId: string;
  store: GpuStrokeHistoryStore;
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

interface ReadbackTarget {
  layerId: string;
  tiles: TileCoord[];
  targetCtx: CanvasRenderingContext2D;
}

interface ReadbackLayerExportParams {
  layerId: string;
  chunkSize?: number;
  targetCtx?: CanvasRenderingContext2D;
}

interface ReadbackFlattenedExportParams {
  layers: GpuRenderableLayer[];
  chunkSize?: number;
  targetCtx?: CanvasRenderingContext2D;
}

interface RenderLayerStackGradientPreviewFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  gradient: GpuGradientRenderParams;
  tilingPreviewEnabled?: boolean;
}

interface RenderLayerStackCurvesPreviewFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  curves: GpuCurvesRenderParams;
  tilingPreviewEnabled?: boolean;
}

interface RenderLayerStackTilingPreviewParams {
  enabled: boolean;
}

interface CommitGradientParams {
  layerId: string;
  gradient: GpuGradientRenderParams;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

interface CommitCurvesParams {
  layerId: string;
  curves: GpuCurvesRenderParams;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

interface CommitSelectionFillParams {
  layerId: string;
  fill: GpuSelectionFillRenderParams;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

export interface GpuLayerStackCacheStats {
  enabled: boolean;
  belowCacheHits: number;
  belowCacheMisses: number;
  belowCacheTileCount: number;
  lastInvalidationReason: string | null;
}

type TileSourceKind =
  | 'transparent'
  | 'layer'
  | 'below-cache'
  | 'work-a'
  | 'work-b'
  | 'active-preview';

interface TileSourceRef {
  texture: GPUTexture;
  view: GPUTextureView;
  source: TileSourceKind;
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
const TRANSFORM_CELL_EPSILON = 1e-3;
const TILING_PREVIEW_CELL_OFFSETS: ReadonlyArray<{ x: number; y: number }> = Object.freeze([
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

type TransformQuadTuple = readonly [number, number, number, number, number, number, number, number];

function orient2d(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
  return (px - ax) * (by - ay) - (py - ay) * (bx - ax);
}

function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): boolean {
  const e0 = orient2d(ax, ay, bx, by, px, py);
  const e1 = orient2d(bx, by, cx, cy, px, py);
  const e2 = orient2d(cx, cy, ax, ay, px, py);
  const hasNeg =
    e0 < -TRANSFORM_CELL_EPSILON || e1 < -TRANSFORM_CELL_EPSILON || e2 < -TRANSFORM_CELL_EPSILON;
  const hasPos =
    e0 > TRANSFORM_CELL_EPSILON || e1 > TRANSFORM_CELL_EPSILON || e2 > TRANSFORM_CELL_EPSILON;
  return !(hasNeg && hasPos);
}

function pointInQuad(px: number, py: number, quad: TransformQuadTuple): boolean {
  const x0 = quad[0] ?? 0;
  const y0 = quad[1] ?? 0;
  const x1 = quad[2] ?? 0;
  const y1 = quad[3] ?? 0;
  const x2 = quad[4] ?? 0;
  const y2 = quad[5] ?? 0;
  const x3 = quad[6] ?? 0;
  const y3 = quad[7] ?? 0;
  return (
    pointInTriangle(px, py, x0, y0, x1, y1, x3, y3) ||
    pointInTriangle(px, py, x1, y1, x2, y2, x3, y3)
  );
}

function projectPointByHomography(
  matrix: readonly [number, number, number, number, number, number, number, number, number],
  x: number,
  y: number
): { x: number; y: number } | null {
  const wx = (matrix[0] ?? 1) * x + (matrix[1] ?? 0) * y + (matrix[2] ?? 0);
  const wy = (matrix[3] ?? 0) * x + (matrix[4] ?? 1) * y + (matrix[5] ?? 0);
  const wz = (matrix[6] ?? 0) * x + (matrix[7] ?? 0) * y + (matrix[8] ?? 1);
  if (Math.abs(wz) <= 1e-6) return null;
  return { x: wx / wz, y: wy / wz };
}

function sampleBilinearMaskAlpha(mask: ImageData, x: number, y: number): number {
  const width = mask.width;
  const height = mask.height;
  if (width <= 0 || height <= 0) return 0;

  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);
  const sampleX = Math.max(0, Math.min(maxX, x));
  const sampleY = Math.max(0, Math.min(maxY, y));
  const x0 = Math.floor(sampleX);
  const y0 = Math.floor(sampleY);
  const x1 = Math.min(maxX, x0 + 1);
  const y1 = Math.min(maxY, y0 + 1);
  const tx = sampleX - x0;
  const ty = sampleY - y0;
  const idx = (xx: number, yy: number) => (yy * width + xx) * 4 + 3;

  const a00 = mask.data[idx(x0, y0)] ?? 0;
  const a10 = mask.data[idx(x1, y0)] ?? 0;
  const a01 = mask.data[idx(x0, y1)] ?? 0;
  const a11 = mask.data[idx(x1, y1)] ?? 0;
  const a0 = a00 + (a10 - a00) * tx;
  const a1 = a01 + (a11 - a01) * tx;
  return a0 + (a1 - a0) * ty;
}

function createSolidMaskTexture1x1(device: GPUDevice, label: string, value: number): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, new Uint8Array([value]), { bytesPerRow: 1 }, [1, 1]);
  return texture;
}

function createSolidTextureUnorm(
  device: GPUDevice,
  label: string,
  size: number,
  rgba: [number, number, number, number],
  extraUsage: GPUTextureUsageFlags = 0
): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [size, size],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | extraUsage,
  });

  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: texture.createView(),
        clearValue: {
          r: rgba[0] / 255,
          g: rgba[1] / 255,
          b: rgba[2] / 255,
          a: rgba[3] / 255,
        },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.end();
  device.queue.submit([encoder.finish()]);
  return texture;
}

function createSolidTexture1x1Float(
  device: GPUDevice,
  label: string,
  rgba: [number, number, number, number]
): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, new Float32Array(rgba), { bytesPerRow: 16 }, [1, 1]);
  return texture;
}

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
  private transformSourceTextures: Map<
    string,
    {
      texture: GPUTexture;
      view: GPUTextureView;
      width: number;
      height: number;
    }
  > = new Map();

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
    this.uniformBuffer = this.createUniformBuffer(this.uniformSlots);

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
    this.layerBlendUniformBuffer = this.createLayerBlendUniformBuffer(this.layerBlendUniformSlots);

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
    this.gradientUniformBuffer = this.createGradientUniformBuffer(this.gradientUniformSlots);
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
    this.curvesUniformBuffer = this.createCurvesUniformBuffer(this.curvesUniformSlots);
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
    this.selectionFillUniformBuffer = this.createSelectionFillUniformBuffer(
      this.selectionFillUniformSlots
    );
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
    this.transformUniformBuffer = this.createTransformUniformBuffer(this.transformUniformSlots);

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

  setSelectionMask(mask: ImageData | null): void {
    this.selectionMask.update(mask);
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

  releaseTransformSources(sourceIds?: readonly string[]): void {
    if (!sourceIds) {
      for (const item of this.transformSourceTextures.values()) {
        item.texture.destroy();
      }
      this.transformSourceTextures.clear();
      return;
    }

    for (const sourceId of sourceIds) {
      const cached = this.transformSourceTextures.get(sourceId);
      if (!cached) continue;
      cached.texture.destroy();
      this.transformSourceTextures.delete(sourceId);
    }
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

      const uniformOffset = this.writeUniforms(drawIndex, {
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

    const displayInstanceCount = tilingPreviewEnabled ? TILING_PREVIEW_CELL_OFFSETS.length : 1;
    this.ensureUniformBufferCapacity(this.visibleTiles.length * (displayInstanceCount + 1));
    const estimatedBlendPasses =
      this.visibleTiles.length * Math.max(1, visibleLayers.length) + visibleLayers.length;
    this.ensureLayerBlendUniformCapacity(estimatedBlendPasses);
    if (gradientPreview) {
      this.ensureGradientUniformBufferCapacity(this.visibleTiles.length);
      this.gradientRampLut.update(this.toGradientLutInput(gradientPreview));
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
        ? this.bucketTransformCellsByTiles(transformPreview, this.visibleTiles)
        : null;
    this.layerBlendUniformWriteIndex = 0;
    this.gradientUniformWriteIndex = 0;
    this.curvesUniformWriteIndex = 0;
    this.transformUniformWriteIndex = 0;
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;
    const scratchView = scratchTexture ? scratchTexture.createView() : null;
    const clampedStrokeOpacity = Math.max(0, Math.min(1, strokeOpacity));

    const encoder = this.device.createCommandEncoder();
    const canvasView = this.context.getCurrentTexture().createView();

    let uniformIndex = 0;
    let hasDrawnTile = false;
    for (const coord of this.visibleTiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;

      let current = this.resolveBelowCompositeTile({
        encoder,
        coord,
        tileRect: rect,
        belowLayers,
      });

      if (activeLayer) {
        let activeSource = this.resolveLayerTileRef(activeLayer.id, coord);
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
            this.renderGradientCompositePass({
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
            this.renderCurvesCompositePass({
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
              const transformSourceView = this.resolveTransformSourceView(transformPreview);
              if (transformSourceView) {
                // Prime the target with the current tile content before drawing clipped transform cells.
                // A tile may have drawRegion=full while cell coverage is sparse, so clear+partial draw
                // can leak transparent checkerboard blocks.
                encoder.copyTextureToTexture(
                  { texture: activeSource.texture },
                  { texture: this.activePreviewTexture },
                  [this.tileSize, this.tileSize, 1]
                );
                const didRenderTransformPreview = this.renderTransformCompositePass({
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
          this.renderCompositePass({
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

        current = this.blendLayerIntoCurrent({
          encoder,
          current,
          layer: activeLayer,
          source: activeSource,
          tileRect: rect,
        });
      }

      for (const layer of aboveLayers) {
        const source = this.resolveLayerTileRef(layer.id, coord);
        current = this.blendLayerIntoCurrent({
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
      const drawCount = this.drawDisplayTileInstances({
        pass: displayPass,
        tileView: current.view,
        tileRect: rect,
        uniformIndex,
        tilingPreviewEnabled,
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

  renderLayerStackFrameWithTilingPreview(
    params: Omit<RenderLayerStackFrameParams, 'tilingPreview'>
  ): void {
    this.renderLayerStackFrame({
      ...params,
      tilingPreview: { enabled: true },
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
      tilingPreview: params.tilingPreviewEnabled ? { enabled: true } : null,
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
      tilingPreview: params.tilingPreviewEnabled ? { enabled: true } : null,
    });
  }

  renderLayerStackFrameWithTransformPreview(params: {
    layers: GpuRenderableLayer[];
    activeLayerId: string | null;
    transforms: GpuTransformRenderParams[];
    tilingPreviewEnabled?: boolean;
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
      tilingPreview: params.tilingPreviewEnabled ? { enabled: true } : null,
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

    const sourceView = this.resolveTransformSourceView(transform);
    if (!sourceView) return [];

    this.ensureTransformUniformBufferCapacity(
      this.estimateTransformUniformSlotsForTiles(tiles.length, transform)
    );
    this.transformUniformWriteIndex = 0;
    const selectionView = transform.useSelectionMask
      ? (this.selectionMask.getTextureView() ?? this.whiteMaskView)
      : this.whiteMaskView;
    const transformCellBuckets = this.bucketTransformCellsByTiles(transform, tiles);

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

        const didRenderTransform = this.renderTransformCompositePass({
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
        this.renderTransformCompositePass({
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

        this.renderCompositePass({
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
        this.renderCompositePass({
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
    const { layerId, gradient, baseLayerCanvas, historyCapture } = params;
    const gradientDirtyRect = gradient.dirtyRect ?? {
      left: 0,
      top: 0,
      right: this.width,
      bottom: this.height,
    };
    const tiles = this.getTilesForRect(gradientDirtyRect);
    if (tiles.length === 0) return [];

    this.ensureGradientUniformBufferCapacity(tiles.length);
    this.gradientUniformWriteIndex = 0;
    this.gradientRampLut.update(this.toGradientLutInput(gradient));
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;

    const encoder = this.device.createCommandEncoder();
    let activeLayerTmpTexture: GPUTexture | null = null;
    let activeLayerTmpView: GPUTextureView | null = null;
    const committedTiles: TileCoord[] = [];

    for (const coord of tiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const drawRegion = computeTileDrawRegion(rect, gradientDirtyRect);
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

        this.renderGradientCompositePass({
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
        this.renderGradientCompositePass({
          encoder,
          targetView: newTile.view,
          tileView: this.transparentLayerView,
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

      committedTiles.push(coord);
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

  commitCurves(params: CommitCurvesParams): TileCoord[] {
    const { layerId, curves, baseLayerCanvas, historyCapture } = params;
    const curvesDirtyRect = curves.dirtyRect ?? {
      left: 0,
      top: 0,
      right: this.width,
      bottom: this.height,
    };
    const tiles = this.getTilesForRect(curvesDirtyRect);
    if (tiles.length === 0) return [];

    this.ensureCurvesUniformBufferCapacity(tiles.length);
    this.curvesUniformWriteIndex = 0;
    this.curvesLut.update(curves);
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;

    const encoder = this.device.createCommandEncoder();
    let activeLayerTmpTexture: GPUTexture | null = null;
    let activeLayerTmpView: GPUTextureView | null = null;
    const committedTiles: TileCoord[] = [];

    for (const coord of tiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const drawRegion = computeTileDrawRegion(rect, curvesDirtyRect);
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

        this.renderCurvesCompositePass({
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
        this.renderCurvesCompositePass({
          encoder,
          targetView: newTile.view,
          tileView: this.transparentLayerView,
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

      committedTiles.push(coord);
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

  commitSelectionFill(params: CommitSelectionFillParams): TileCoord[] {
    const { layerId, fill, baseLayerCanvas, historyCapture } = params;
    const fillDirtyRect = fill.dirtyRect ?? {
      left: 0,
      top: 0,
      right: this.width,
      bottom: this.height,
    };
    const tiles = this.getTilesForRect(fillDirtyRect);
    if (tiles.length === 0) return [];

    this.ensureSelectionFillUniformBufferCapacity(tiles.length);
    this.selectionFillUniformWriteIndex = 0;
    const selectionView = this.selectionMask.getTextureView() ?? this.whiteMaskView;
    const fillColor = this.resolveSelectionFillColor(fill.color, fill.opacity);

    const encoder = this.device.createCommandEncoder();
    let activeLayerTmpTexture: GPUTexture | null = null;
    let activeLayerTmpView: GPUTextureView | null = null;
    const committedTiles: TileCoord[] = [];

    for (const coord of tiles) {
      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;
      const drawRegion = computeTileDrawRegion(rect, fillDirtyRect);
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

        this.renderSelectionFillCompositePass({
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
        this.renderSelectionFillCompositePass({
          encoder,
          targetView: newTile.view,
          tileView: this.transparentLayerView,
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

      committedTiles.push(coord);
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
      this.bumpLayerContentGeneration(layerId);
    }
    return appliedTiles;
  }

  async readbackTilesToLayer(params: ReadbackTarget): Promise<void> {
    const { layerId, tiles, targetCtx } = params;
    if (tiles.length === 0) return;

    await this.device.queue.onSubmittedWorkDone();

    for (const coord of tiles) {
      const tile = this.layerStore.getTile(layerId, coord);
      if (!tile) continue;

      const rect = this.layerStore.getTileRect(coord);
      if (rect.width <= 0 || rect.height <= 0) continue;

      const bytesPerRow = alignTo(rect.width * 4, 256);
      const bufferSize = bytesPerRow * rect.height;
      const readbackBuffer = this.device.createBuffer({
        label: 'Tile Readback',
        size: bufferSize,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });

      const encoder = this.device.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: tile.texture, origin: { x: 0, y: 0 } },
        { buffer: readbackBuffer, bytesPerRow },
        [rect.width, rect.height]
      );
      this.device.queue.submit([encoder.finish()]);

      await readbackBuffer.mapAsync(GPUMapMode.READ);
      const mapped = readbackBuffer.getMappedRange();
      const src = new Uint8Array(mapped);
      const data = new Uint8ClampedArray(rect.width * rect.height * 4);

      for (let y = 0; y < rect.height; y += 1) {
        const rowStart = y * bytesPerRow;
        const dstStart = y * rect.width * 4;
        data.set(src.subarray(rowStart, rowStart + rect.width * 4), dstStart);
      }

      readbackBuffer.unmap();
      readbackBuffer.destroy();

      const imageData = new ImageData(data, rect.width, rect.height);
      targetCtx.putImageData(imageData, rect.originX, rect.originY);
    }
  }

  async readbackLayerExport(params: ReadbackLayerExportParams): Promise<ImageData> {
    const { layerId, targetCtx } = params;
    const chunkSize = normalizeExportChunkSize(params.chunkSize, this.tileSize);
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    const chunks = buildExportChunkRects(this.width, this.height, chunkSize);

    for (const chunk of chunks) {
      const tiles = this.getTilesForRect({
        left: chunk.x,
        top: chunk.y,
        right: chunk.x + chunk.width,
        bottom: chunk.y + chunk.height,
      });

      for (const coord of tiles) {
        const rect = this.layerStore.getTileRect(coord);
        if (rect.width <= 0 || rect.height <= 0) continue;
        const tile = this.layerStore.getTile(layerId, coord);
        const sourceTexture = tile?.texture ?? this.transparentLayerTexture;
        await this.readbackTextureRectToImageData({
          texture: sourceTexture,
          rect,
          out,
          destroyTextureAfterReadback: false,
        });
      }
    }

    const image = new ImageData(out, this.width, this.height);
    targetCtx?.putImageData(image, 0, 0);
    return image;
  }

  async readbackFlattenedExport(params: ReadbackFlattenedExportParams): Promise<ImageData> {
    const { targetCtx } = params;
    const visibleLayers = params.layers.filter((layer) => layer.visible);
    const chunkSize = normalizeExportChunkSize(params.chunkSize, this.tileSize);
    const out = new Uint8ClampedArray(this.width * this.height * 4);

    if (visibleLayers.length === 0) {
      const image = new ImageData(out, this.width, this.height);
      targetCtx?.putImageData(image, 0, 0);
      return image;
    }

    this.layerBlendUniformWriteIndex = 0;

    const chunks = buildExportChunkRects(this.width, this.height, chunkSize);
    for (const chunk of chunks) {
      const tiles = this.getTilesForRect({
        left: chunk.x,
        top: chunk.y,
        right: chunk.x + chunk.width,
        bottom: chunk.y + chunk.height,
      });

      for (const coord of tiles) {
        const rect = this.layerStore.getTileRect(coord);
        if (rect.width <= 0 || rect.height <= 0) continue;
        const sourceTexture = await this.composeFlattenedTileTexture({
          coord,
          tileRect: rect,
          layers: visibleLayers,
        });
        await this.readbackTextureRectToImageData({
          texture: sourceTexture,
          rect,
          out,
          destroyTextureAfterReadback: true,
        });
      }
    }

    const image = new ImageData(out, this.width, this.height);
    targetCtx?.putImageData(image, 0, 0);
    return image;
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

  private resolveBelowCompositeTile(args: {
    encoder: GPUCommandEncoder;
    coord: TileCoord;
    tileRect: TileRect;
    belowLayers: GpuRenderableLayer[];
  }): TileSourceRef {
    const { encoder, coord, tileRect, belowLayers } = args;
    if (belowLayers.length === 0) {
      return {
        texture: this.transparentLayerTexture,
        view: this.transparentLayerView,
        source: 'transparent',
      };
    }

    const key = this.getTileKey(coord);
    const cached = this.belowCacheTiles.get(key);
    if (cached) {
      this.belowCacheHits += 1;
      return {
        texture: cached.texture,
        view: cached.view,
        source: 'below-cache',
      };
    }

    this.belowCacheMisses += 1;
    const belowTarget = this.createTileRenderTexture(`Below Cache ${key}`);
    const belowTargetView = belowTarget.createView();
    this.belowCacheTiles.set(key, { texture: belowTarget, view: belowTargetView });

    let current: TileSourceRef = {
      texture: this.transparentLayerTexture,
      view: this.transparentLayerView,
      source: 'transparent',
    };
    for (const layer of belowLayers) {
      const source = this.resolveLayerTileRef(layer.id, coord);
      current = this.blendLayerIntoCurrent({
        encoder,
        current,
        layer,
        source,
        tileRect,
      });
    }

    encoder.copyTextureToTexture({ texture: current.texture }, { texture: belowTarget }, [
      this.tileSize,
      this.tileSize,
      1,
    ]);
    return {
      texture: belowTarget,
      view: belowTargetView,
      source: 'below-cache',
    };
  }

  private resolveLayerTileRef(layerId: string, coord: TileCoord): TileSourceRef {
    const tile = this.layerStore.getTile(layerId, coord);
    if (tile) {
      return {
        texture: tile.texture,
        view: tile.view,
        source: 'layer',
      };
    }
    return {
      texture: this.transparentLayerTexture,
      view: this.transparentLayerView,
      source: 'transparent',
    };
  }

  private resolveTransformSourceView(transform: GpuTransformRenderParams): GPUTextureView | null {
    const sourceCanvas = transform.sourceCanvas;
    if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
      return null;
    }

    const cached = this.transformSourceTextures.get(transform.sourceId);
    if (cached && cached.width === sourceCanvas.width && cached.height === sourceCanvas.height) {
      return cached.view;
    }

    if (cached) {
      cached.texture.destroy();
      this.transformSourceTextures.delete(transform.sourceId);
    }

    const texture = this.device.createTexture({
      label: `Transform Source ${transform.sourceId}`,
      size: [sourceCanvas.width, sourceCanvas.height],
      format: this.layerFormat,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (!this.uploadCanvasToTexture(texture, sourceCanvas)) {
      texture.destroy();
      return null;
    }
    const view = texture.createView();
    this.transformSourceTextures.set(transform.sourceId, {
      texture,
      view,
      width: sourceCanvas.width,
      height: sourceCanvas.height,
    });
    return view;
  }

  private uploadCanvasToTexture(texture: GPUTexture, canvas: HTMLCanvasElement): boolean {
    const width = canvas.width;
    const height = canvas.height;
    if (width <= 0 || height <= 0) {
      return false;
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      return false;
    }
    const image = ctx.getImageData(0, 0, width, height);
    const rowBytes = width * 4;
    const bytesPerRow = alignTo(rowBytes, 256);
    let upload: Uint8Array<ArrayBuffer>;

    if (bytesPerRow === rowBytes) {
      upload = new Uint8Array(new ArrayBuffer(image.data.length));
      upload.set(image.data);
    } else {
      upload = new Uint8Array(new ArrayBuffer(bytesPerRow * height));
      for (let y = 0; y < height; y += 1) {
        const srcStart = y * rowBytes;
        const dstStart = y * bytesPerRow;
        upload.set(image.data.subarray(srcStart, srcStart + rowBytes), dstStart);
      }
    }

    this.device.queue.writeTexture(
      { texture },
      upload,
      { bytesPerRow, rowsPerImage: height },
      { width, height }
    );
    return true;
  }

  private blendLayerIntoCurrent(args: {
    encoder: GPUCommandEncoder;
    current: TileSourceRef;
    layer: GpuRenderableLayer;
    source: TileSourceRef;
    tileRect: TileRect;
  }): TileSourceRef {
    const { encoder, current, layer, source, tileRect } = args;
    const opacity = Math.max(0, Math.min(1, layer.opacity / 100));
    if (opacity <= 0) {
      return current;
    }

    const target =
      current.source === 'work-a'
        ? {
            texture: this.workTileTextureB,
            view: this.workTileViewB,
            source: 'work-b' as const,
          }
        : {
            texture: this.workTileTextureA,
            view: this.workTileViewA,
            source: 'work-a' as const,
          };

    this.renderLayerBlendPass({
      encoder,
      targetView: target.view,
      baseView: current.view,
      sourceView: source.view,
      tileRect,
      layerOpacity: opacity,
      blendMode: this.normalizeBlendMode(layer.blendMode),
    });

    return target;
  }

  private drawDisplayTileInstances(args: {
    pass: GPURenderPassEncoder;
    tileView: GPUTextureView;
    tileRect: TileRect;
    uniformIndex: number;
    tilingPreviewEnabled: boolean;
  }): number {
    const { pass, tileView, tileRect, uniformIndex, tilingPreviewEnabled } = args;
    if (!tilingPreviewEnabled) {
      return this.drawDisplayTile({
        pass,
        tileView,
        tileRect,
        uniformIndex,
        canvasWidth: this.presentationWidth,
        canvasHeight: this.presentationHeight,
      })
        ? 1
        : 0;
    }

    let drawCount = 0;
    for (const offset of TILING_PREVIEW_CELL_OFFSETS) {
      const drawOffsetX = (offset.x + 1) * this.width;
      const drawOffsetY = (offset.y + 1) * this.height;
      const drawn = this.drawDisplayTile({
        pass,
        tileView,
        tileRect,
        uniformIndex: uniformIndex + drawCount,
        canvasWidth: this.presentationWidth,
        canvasHeight: this.presentationHeight,
        drawOffsetX,
        drawOffsetY,
      });
      if (drawn) {
        drawCount += 1;
      }
    }
    return drawCount;
  }

  private drawDisplayTile(args: {
    pass: GPURenderPassEncoder;
    tileView: GPUTextureView;
    tileRect: TileRect;
    uniformIndex: number;
    canvasWidth: number;
    canvasHeight: number;
    drawOffsetX?: number;
    drawOffsetY?: number;
  }): boolean {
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
    if (!viewport) return false;
    const uniformOffset = this.writeUniforms(uniformIndex, {
      canvasWidth,
      canvasHeight,
      tileOriginX: displayRect.originX,
      tileOriginY: displayRect.originY,
      positionOriginX: 0,
      positionOriginY: 0,
      strokeOpacity: 0,
      compositeMode: 'paint',
      applyDither: false,
      ditherStrength: DEFAULT_DITHER_STRENGTH,
      renderScale: 1,
    });

    const bindGroup = this.device.createBindGroup({
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer, size: UNIFORM_STRUCT_BYTES } },
        { binding: 1, resource: tileView },
        { binding: 2, resource: this.transparentScratchView },
        { binding: 3, resource: this.whiteMaskView },
      ],
    });

    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.setBindGroup(0, bindGroup, [uniformOffset]);
    pass.draw(6, 1, 0, 0);
    return true;
  }

  private async composeFlattenedTileTexture(args: {
    coord: TileCoord;
    tileRect: TileRect;
    layers: GpuRenderableLayer[];
  }): Promise<GPUTexture> {
    const { coord, tileRect, layers } = args;
    const encoder = this.device.createCommandEncoder();

    let current: TileSourceRef = {
      texture: this.transparentLayerTexture,
      view: this.transparentLayerView,
      source: 'transparent',
    };

    for (const layer of layers) {
      const source = this.resolveLayerTileRef(layer.id, coord);
      current = this.blendLayerIntoCurrent({
        encoder,
        current,
        layer,
        source,
        tileRect,
      });
    }

    const copyTarget = this.createTempTileTexture();
    encoder.copyTextureToTexture({ texture: current.texture }, { texture: copyTarget }, [
      this.tileSize,
      this.tileSize,
      1,
    ]);
    this.device.queue.submit([encoder.finish()]);
    await this.device.queue.onSubmittedWorkDone();
    return copyTarget;
  }

  private async readbackTextureRectToImageData(args: {
    texture: GPUTexture;
    rect: TileRect;
    out: Uint8ClampedArray;
    destroyTextureAfterReadback: boolean;
  }): Promise<void> {
    const { texture, rect, out, destroyTextureAfterReadback } = args;
    const bytesPerRow = computeReadbackBytesPerRow(rect.width);
    const bufferSize = bytesPerRow * rect.height;
    const readbackBuffer = this.device.createBuffer({
      label: 'Export Tile Readback',
      size: bufferSize,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    try {
      const encoder = this.device.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture, origin: { x: 0, y: 0 } },
        { buffer: readbackBuffer, bytesPerRow },
        [rect.width, rect.height]
      );
      this.device.queue.submit([encoder.finish()]);
      await readbackBuffer.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(readbackBuffer.getMappedRange());
      copyMappedRowsToImageData({
        mapped,
        bytesPerRow,
        width: rect.width,
        height: rect.height,
        dest: out,
        destWidth: this.width,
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

  private renderLayerBlendPass(args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    baseView: GPUTextureView;
    sourceView: GPUTextureView;
    tileRect: TileRect;
    layerOpacity: number;
    blendMode: GpuRenderableLayer['blendMode'];
  }): void {
    const { encoder, targetView, baseView, sourceView, tileRect, layerOpacity, blendMode } = args;
    const uniformOffset = this.nextLayerBlendUniformOffset();
    const blendData = new ArrayBuffer(LAYER_BLEND_UNIFORM_BYTES);
    const blendView = new DataView(blendData);
    blendView.setUint32(0, this.encodeBlendMode(blendMode), true);
    blendView.setFloat32(4, layerOpacity, true);
    blendView.setFloat32(8, TRANSPARENT_BACKDROP_EPS, true);
    blendView.setUint32(12, 0, true);
    blendView.setUint32(16, tileRect.originX >>> 0, true);
    blendView.setUint32(20, tileRect.originY >>> 0, true);
    blendView.setUint32(24, 0, true);
    blendView.setUint32(28, 0, true);
    this.device.queue.writeBuffer(this.layerBlendUniformBuffer, uniformOffset, blendData);

    const bindGroup = this.device.createBindGroup({
      layout: this.layerBlendBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this.layerBlendUniformBuffer,
            offset: uniformOffset,
            size: LAYER_BLEND_UNIFORM_BYTES,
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
    pass.setPipeline(this.layerBlendPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setViewport(0, 0, tileRect.width, tileRect.height, 0, 1);
    pass.setScissorRect(0, 0, tileRect.width, tileRect.height);
    pass.draw(6, 1, 0, 0);
    pass.end();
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

  private renderCompositePass(args: {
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
  }): void {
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

    const uniformOffset = this.writeUniforms(uniformIndex, {
      canvasWidth: this.width,
      canvasHeight: this.height,
      tileOriginX: tileRect.originX,
      tileOriginY: tileRect.originY,
      positionOriginX: tileRect.originX,
      positionOriginY: tileRect.originY,
      strokeOpacity,
      compositeMode,
      applyDither,
      ditherStrength,
      renderScale,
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

    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: loadExistingTarget ? 'load' : 'clear',
          storeOp: 'store',
        },
      ],
    });

    pass.setPipeline(this.commitPipeline);
    pass.setBindGroup(0, bindGroup, [uniformOffset]);
    const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.draw(6, 1, 0, 0);
    pass.end();
  }

  private renderGradientCompositePass(args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    tileView: GPUTextureView;
    selectionView: GPUTextureView;
    tileRect: TileRect;
    drawRegion?: TileDrawRegion;
    gradient: GpuGradientRenderParams;
    loadExistingTarget?: boolean;
  }): void {
    const {
      encoder,
      targetView,
      tileView,
      selectionView,
      tileRect,
      drawRegion,
      gradient,
      loadExistingTarget,
    } = args;
    const uniformOffset = this.writeGradientUniforms({
      canvasWidth: this.width,
      canvasHeight: this.height,
      tileOriginX: tileRect.originX,
      tileOriginY: tileRect.originY,
      startX: gradient.start.x,
      startY: gradient.start.y,
      endX: gradient.end.x,
      endY: gradient.end.y,
      opacity: Math.max(0, Math.min(1, gradient.opacity)),
      ditherEnabled: gradient.dither,
      ditherStrength: DEFAULT_DITHER_STRENGTH,
      shape: this.encodeGradientShape(gradient.shape),
      blendMode: this.encodeBlendMode(gradient.blendMode),
      transparentBackdropEps: TRANSPARENT_BACKDROP_EPS,
    });

    const bindGroup = this.device.createBindGroup({
      layout: this.gradientBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this.gradientUniformBuffer,
            size: GRADIENT_UNIFORM_BYTES,
          },
        },
        { binding: 1, resource: tileView },
        { binding: 2, resource: selectionView },
        { binding: 3, resource: this.gradientRampLut.getTextureView() },
        { binding: 4, resource: this.gradientRampLut.getSampler() },
      ],
    });

    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: loadExistingTarget ? 'load' : 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.gradientPipeline);
    pass.setBindGroup(0, bindGroup, [uniformOffset]);
    const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.draw(6, 1, 0, 0);
    pass.end();
  }

  private renderCurvesCompositePass(args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    tileView: GPUTextureView;
    selectionView: GPUTextureView;
    tileRect: TileRect;
    drawRegion?: TileDrawRegion;
    curves: GpuCurvesRenderParams;
    loadExistingTarget?: boolean;
  }): void {
    const {
      encoder,
      targetView,
      tileView,
      selectionView,
      tileRect,
      drawRegion,
      loadExistingTarget,
    } = args;
    const uniformOffset = this.writeCurvesUniforms({
      canvasWidth: this.width,
      canvasHeight: this.height,
      tileOriginX: tileRect.originX,
      tileOriginY: tileRect.originY,
    });

    const bindGroup = this.device.createBindGroup({
      layout: this.curvesBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this.curvesUniformBuffer,
            size: CURVES_UNIFORM_BYTES,
          },
        },
        { binding: 1, resource: tileView },
        { binding: 2, resource: selectionView },
        { binding: 3, resource: this.curvesLut.getTextureView('rgb') },
        { binding: 4, resource: this.curvesLut.getTextureView('red') },
        { binding: 5, resource: this.curvesLut.getTextureView('green') },
        { binding: 6, resource: this.curvesLut.getTextureView('blue') },
      ],
    });

    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: loadExistingTarget ? 'load' : 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.curvesPipeline);
    pass.setBindGroup(0, bindGroup, [uniformOffset]);
    const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.draw(6, 1, 0, 0);
    pass.end();
  }

  private renderSelectionFillCompositePass(args: {
    encoder: GPUCommandEncoder;
    targetView: GPUTextureView;
    tileView: GPUTextureView;
    selectionView: GPUTextureView;
    tileRect: TileRect;
    drawRegion?: TileDrawRegion;
    fillColor: [number, number, number, number];
    loadExistingTarget?: boolean;
  }): void {
    const {
      encoder,
      targetView,
      tileView,
      selectionView,
      tileRect,
      drawRegion,
      fillColor,
      loadExistingTarget,
    } = args;
    const uniformOffset = this.writeSelectionFillUniforms({
      canvasWidth: this.width,
      canvasHeight: this.height,
      tileOriginX: tileRect.originX,
      tileOriginY: tileRect.originY,
      fillColor,
    });

    const bindGroup = this.device.createBindGroup({
      layout: this.selectionFillBindGroupLayout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this.selectionFillUniformBuffer,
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
          loadOp: loadExistingTarget ? 'load' : 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.selectionFillPipeline);
    pass.setBindGroup(0, bindGroup, [uniformOffset]);
    const viewport = drawRegion ?? { x: 0, y: 0, width: tileRect.width, height: tileRect.height };
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.draw(6, 1, 0, 0);
    pass.end();
  }

  private renderTransformCompositePass(args: {
    encoder: GPUCommandEncoder;
    targetTexture: GPUTexture;
    targetView: GPUTextureView;
    tileView: GPUTextureView;
    sourceView: GPUTextureView;
    selectionView: GPUTextureView;
    tileRect: TileRect;
    drawRegion?: TileDrawRegion;
    transform: GpuTransformRenderParams;
    candidateCells?: readonly GpuTransformRenderParams['cells'][number][];
    loadExistingTarget?: boolean;
  }): boolean {
    const {
      encoder,
      targetTexture,
      targetView,
      tileView,
      sourceView,
      selectionView,
      tileRect,
      drawRegion,
      transform,
      candidateCells,
      loadExistingTarget,
    } = args;
    const cells =
      candidateCells && candidateCells.length > 0
        ? candidateCells
        : transform.cells.length > 0
          ? transform.cells
          : [
              {
                row: 0,
                col: 0,
                inverseMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] as const,
                destinationQuad: transform.quad,
              },
            ];
    if (candidateCells && candidateCells.length <= 0) return false;

    let hasRenderedAnyCell = false;
    let baseSourceView = tileView;
    const cellRenderQueue: Array<{
      cell: (typeof cells)[number];
      viewport: TileDrawRegion;
    }> = [];
    for (const cell of cells) {
      const cellDrawRegion = this.resolveTransformCellDrawRegion({
        tileRect,
        baseDrawRegion: drawRegion,
        destinationQuad: cell.destinationQuad,
      });
      if (!cellDrawRegion) continue;
      cellRenderQueue.push({ cell, viewport: cellDrawRegion });
    }
    if (cellRenderQueue.length <= 0) return false;

    const renderCell = (
      cell: (typeof cells)[number],
      viewport: TileDrawRegion,
      loadOp: GPULoadOp
    ): void => {
      const uniformOffset = this.writeTransformUniforms({
        canvasWidth: this.width,
        canvasHeight: this.height,
        tileOriginX: tileRect.originX,
        tileOriginY: tileRect.originY,
        sourceBounds: transform.sourceBounds,
        sourceEdgePaddingPx: transform.sourceEdgePaddingPx,
        clampSourceSamplingToBounds: transform.clampSourceSamplingToBounds,
        inverseMatrix: cell.inverseMatrix,
        destinationQuad: cell.destinationQuad,
        quality: transform.quality,
        clipToCell: true,
      });

      const bindGroup = this.device.createBindGroup({
        layout: this.transformBindGroupLayout,
        entries: [
          {
            binding: 0,
            resource: {
              buffer: this.transformUniformBuffer,
              size: TRANSFORM_UNIFORM_BYTES,
            },
          },
          { binding: 1, resource: baseSourceView },
          { binding: 2, resource: sourceView },
          { binding: 3, resource: selectionView },
        ],
      });

      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targetView,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp,
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(this.transformPipeline);
      pass.setBindGroup(0, bindGroup, [uniformOffset]);
      pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
      pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
      pass.draw(3, 1, 0, 0);
      pass.end();
      hasRenderedAnyCell = true;
    };

    const firstEntry = cellRenderQueue[0];
    if (!firstEntry) return false;
    renderCell(firstEntry.cell, firstEntry.viewport, loadExistingTarget ? 'load' : 'clear');
    if (hasRenderedAnyCell && cellRenderQueue.length > 1) {
      encoder.copyTextureToTexture(
        { texture: targetTexture },
        { texture: this.transformCellPingTexture },
        [this.tileSize, this.tileSize, 1]
      );
      baseSourceView = this.transformCellPingView;
    }

    for (let i = 1; i < cellRenderQueue.length; i += 1) {
      const entry = cellRenderQueue[i];
      if (!entry) continue;
      renderCell(entry.cell, entry.viewport, 'load');
      if (hasRenderedAnyCell && i < cellRenderQueue.length - 1) {
        encoder.copyTextureToTexture(
          { texture: targetTexture },
          { texture: this.transformCellPingTexture },
          [this.tileSize, this.tileSize, 1]
        );
        baseSourceView = this.transformCellPingView;
      }
    }
    return hasRenderedAnyCell;
  }

  private resolveTransformCellDrawRegion(args: {
    tileRect: TileRect;
    baseDrawRegion?: TileDrawRegion;
    destinationQuad: readonly [number, number, number, number, number, number, number, number];
  }): TileDrawRegion | null {
    const { tileRect, baseDrawRegion, destinationQuad } = args;
    const minX = Math.min(
      destinationQuad[0] ?? 0,
      destinationQuad[2] ?? 0,
      destinationQuad[4] ?? 0,
      destinationQuad[6] ?? 0
    );
    const maxX = Math.max(
      destinationQuad[0] ?? 0,
      destinationQuad[2] ?? 0,
      destinationQuad[4] ?? 0,
      destinationQuad[6] ?? 0
    );
    const minY = Math.min(
      destinationQuad[1] ?? 0,
      destinationQuad[3] ?? 0,
      destinationQuad[5] ?? 0,
      destinationQuad[7] ?? 0
    );
    const maxY = Math.max(
      destinationQuad[1] ?? 0,
      destinationQuad[3] ?? 0,
      destinationQuad[5] ?? 0,
      destinationQuad[7] ?? 0
    );

    let left = Math.floor(minX - TRANSFORM_CELL_EPSILON) - tileRect.originX;
    let top = Math.floor(minY - TRANSFORM_CELL_EPSILON) - tileRect.originY;
    let right = Math.ceil(maxX + TRANSFORM_CELL_EPSILON) - tileRect.originX;
    let bottom = Math.ceil(maxY + TRANSFORM_CELL_EPSILON) - tileRect.originY;

    left = Math.max(0, left);
    top = Math.max(0, top);
    right = Math.min(tileRect.width, right);
    bottom = Math.min(tileRect.height, bottom);

    if (baseDrawRegion) {
      left = Math.max(left, baseDrawRegion.x);
      top = Math.max(top, baseDrawRegion.y);
      right = Math.min(right, baseDrawRegion.x + baseDrawRegion.width);
      bottom = Math.min(bottom, baseDrawRegion.y + baseDrawRegion.height);
    }
    if (right <= left || bottom <= top) return null;
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    };
  }

  private bucketTransformCellsByTiles(
    transform: GpuTransformRenderParams,
    tiles: readonly TileCoord[]
  ): Map<string, GpuTransformRenderParams['cells']> {
    const buckets = new Map<string, GpuTransformRenderParams['cells']>();
    if (tiles.length <= 0) return buckets;

    let minTileX = Number.POSITIVE_INFINITY;
    let minTileY = Number.POSITIVE_INFINITY;
    let maxTileX = Number.NEGATIVE_INFINITY;
    let maxTileY = Number.NEGATIVE_INFINITY;
    for (const tile of tiles) {
      minTileX = Math.min(minTileX, tile.x);
      minTileY = Math.min(minTileY, tile.y);
      maxTileX = Math.max(maxTileX, tile.x);
      maxTileY = Math.max(maxTileY, tile.y);
    }
    if (
      !Number.isFinite(minTileX) ||
      !Number.isFinite(minTileY) ||
      !Number.isFinite(maxTileX) ||
      !Number.isFinite(maxTileY)
    ) {
      return buckets;
    }

    const cells =
      transform.cells.length > 0
        ? transform.cells
        : [
            {
              row: 0,
              col: 0,
              inverseMatrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] as const,
              destinationQuad: transform.quad,
            },
          ];
    for (const cell of cells) {
      const quad = cell.destinationQuad;
      const minX = Math.min(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0);
      const maxX = Math.max(quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0);
      const minY = Math.min(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0);
      const maxY = Math.max(quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0);

      let startTileX = Math.floor((minX - TRANSFORM_CELL_EPSILON) / this.tileSize);
      let endTileXExclusive = Math.ceil((maxX + TRANSFORM_CELL_EPSILON) / this.tileSize);
      let startTileY = Math.floor((minY - TRANSFORM_CELL_EPSILON) / this.tileSize);
      let endTileYExclusive = Math.ceil((maxY + TRANSFORM_CELL_EPSILON) / this.tileSize);

      startTileX = Math.max(minTileX, startTileX);
      startTileY = Math.max(minTileY, startTileY);
      endTileXExclusive = Math.min(maxTileX + 1, endTileXExclusive);
      endTileYExclusive = Math.min(maxTileY + 1, endTileYExclusive);

      if (endTileXExclusive <= startTileX || endTileYExclusive <= startTileY) continue;
      for (let tileY = startTileY; tileY < endTileYExclusive; tileY += 1) {
        for (let tileX = startTileX; tileX < endTileXExclusive; tileX += 1) {
          const key = `${tileX}_${tileY}`;
          let bucket = buckets.get(key);
          if (!bucket) {
            bucket = [];
            buckets.set(key, bucket);
          }
          bucket.push(cell);
        }
      }
    }

    return buckets;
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

  private writeGradientUniforms(args: {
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
  }): number {
    const offset = this.nextGradientUniformOffset();
    const data = new ArrayBuffer(GRADIENT_UNIFORM_BYTES);
    const view = new DataView(data);
    view.setUint32(0, args.canvasWidth >>> 0, true);
    view.setUint32(4, args.canvasHeight >>> 0, true);
    view.setUint32(8, args.tileOriginX >>> 0, true);
    view.setUint32(12, args.tileOriginY >>> 0, true);
    view.setFloat32(16, args.startX, true);
    view.setFloat32(20, args.startY, true);
    view.setFloat32(24, args.endX, true);
    view.setFloat32(28, args.endY, true);
    view.setFloat32(32, args.opacity, true);
    view.setUint32(36, args.ditherEnabled ? 1 : 0, true);
    view.setFloat32(40, args.ditherStrength, true);
    view.setUint32(44, args.shape >>> 0, true);
    view.setUint32(48, args.blendMode >>> 0, true);
    view.setFloat32(52, args.transparentBackdropEps, true);
    view.setUint32(56, 0, true);
    view.setUint32(60, 0, true);
    this.device.queue.writeBuffer(this.gradientUniformBuffer, offset, data);
    return offset;
  }

  private writeCurvesUniforms(args: {
    canvasWidth: number;
    canvasHeight: number;
    tileOriginX: number;
    tileOriginY: number;
  }): number {
    const offset = this.nextCurvesUniformOffset();
    const data = new ArrayBuffer(CURVES_UNIFORM_BYTES);
    const view = new DataView(data);
    view.setUint32(0, args.canvasWidth >>> 0, true);
    view.setUint32(4, args.canvasHeight >>> 0, true);
    view.setUint32(8, args.tileOriginX >>> 0, true);
    view.setUint32(12, args.tileOriginY >>> 0, true);
    view.setUint32(16, 0, true);
    view.setUint32(20, 0, true);
    view.setUint32(24, 0, true);
    view.setUint32(28, 0, true);
    this.device.queue.writeBuffer(this.curvesUniformBuffer, offset, data);
    return offset;
  }

  private writeSelectionFillUniforms(args: {
    canvasWidth: number;
    canvasHeight: number;
    tileOriginX: number;
    tileOriginY: number;
    fillColor: [number, number, number, number];
  }): number {
    const offset = this.nextSelectionFillUniformOffset();
    const data = new ArrayBuffer(SELECTION_FILL_UNIFORM_BYTES);
    const view = new DataView(data);
    view.setUint32(0, args.canvasWidth >>> 0, true);
    view.setUint32(4, args.canvasHeight >>> 0, true);
    view.setUint32(8, args.tileOriginX >>> 0, true);
    view.setUint32(12, args.tileOriginY >>> 0, true);
    view.setFloat32(16, args.fillColor[0], true);
    view.setFloat32(20, args.fillColor[1], true);
    view.setFloat32(24, args.fillColor[2], true);
    view.setFloat32(28, args.fillColor[3], true);
    this.device.queue.writeBuffer(this.selectionFillUniformBuffer, offset, data);
    return offset;
  }

  private writeTransformUniforms(args: {
    canvasWidth: number;
    canvasHeight: number;
    tileOriginX: number;
    tileOriginY: number;
    sourceBounds: Rect | null;
    sourceEdgePaddingPx: number;
    clampSourceSamplingToBounds: boolean;
    inverseMatrix:
      | readonly [number, number, number, number, number, number, number, number, number]
      | undefined;
    destinationQuad: readonly [number, number, number, number, number, number, number, number];
    quality: GpuTransformRenderParams['quality'];
    clipToCell: boolean;
  }): number {
    const offset = this.nextTransformUniformOffset();
    const data = new ArrayBuffer(TRANSFORM_UNIFORM_BYTES);
    const view = new DataView(data);
    const matrix = args.inverseMatrix ?? ([1, 0, 0, 0, 1, 0, 0, 0, 1] as const);
    const sourceBounds = args.sourceBounds ?? {
      left: 0,
      top: 0,
      right: args.canvasWidth,
      bottom: args.canvasHeight,
    };

    view.setUint32(0, args.tileOriginX >>> 0, true);
    view.setUint32(4, args.tileOriginY >>> 0, true);
    view.setUint32(8, args.canvasWidth >>> 0, true);
    view.setUint32(12, args.canvasHeight >>> 0, true);

    view.setFloat32(16, matrix[0] ?? 1, true);
    view.setFloat32(20, matrix[1] ?? 0, true);
    view.setFloat32(24, matrix[2] ?? 0, true);
    view.setFloat32(28, 0, true);

    view.setFloat32(32, matrix[3] ?? 0, true);
    view.setFloat32(36, matrix[4] ?? 1, true);
    view.setFloat32(40, matrix[5] ?? 0, true);
    view.setFloat32(44, 0, true);

    view.setFloat32(48, matrix[6] ?? 0, true);
    view.setFloat32(52, matrix[7] ?? 0, true);
    view.setFloat32(56, matrix[8] ?? 1, true);
    view.setFloat32(60, 0, true);

    view.setFloat32(64, sourceBounds.left, true);
    view.setFloat32(68, sourceBounds.top, true);
    view.setFloat32(72, sourceBounds.right, true);
    view.setFloat32(76, sourceBounds.bottom, true);

    view.setFloat32(80, args.destinationQuad[0] ?? 0, true);
    view.setFloat32(84, args.destinationQuad[1] ?? 0, true);
    view.setFloat32(88, args.destinationQuad[2] ?? 0, true);
    view.setFloat32(92, args.destinationQuad[3] ?? 0, true);

    view.setFloat32(96, args.destinationQuad[4] ?? 0, true);
    view.setFloat32(100, args.destinationQuad[5] ?? 0, true);
    view.setFloat32(104, args.destinationQuad[6] ?? 0, true);
    view.setFloat32(108, args.destinationQuad[7] ?? 0, true);

    view.setUint32(112, args.quality === 'commit' ? 1 : 0, true);
    view.setUint32(116, args.clipToCell ? 1 : 0, true);
    view.setFloat32(120, Math.max(0, args.sourceEdgePaddingPx), true);
    view.setUint32(124, args.clampSourceSamplingToBounds ? 1 : 0, true);
    this.device.queue.writeBuffer(this.transformUniformBuffer, offset, data);
    return offset;
  }

  private resolveSelectionFillColor(
    color: string,
    opacity: number
  ): [number, number, number, number] {
    const alpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;
    const normalized = color.trim().startsWith('#') ? color.trim().slice(1) : color.trim();
    const expanded =
      normalized.length === 3
        ? normalized
            .split('')
            .map((segment) => `${segment}${segment}`)
            .join('')
        : normalized;
    if (!/^[0-9a-fA-F]{6}$/.test(expanded)) {
      return [0, 0, 0, alpha];
    }
    const r = Number.parseInt(expanded.slice(0, 2), 16) / 255;
    const g = Number.parseInt(expanded.slice(2, 4), 16) / 255;
    const b = Number.parseInt(expanded.slice(4, 6), 16) / 255;
    return [r, g, b, alpha];
  }

  private toGradientLutInput(gradient: GpuGradientRenderParams): GradientRampLutUpdateInput {
    return {
      colorStops: gradient.colorStops,
      opacityStops: gradient.opacityStops,
      reverse: gradient.reverse,
      transparency: gradient.transparency,
      foregroundColor: gradient.foregroundColor,
      backgroundColor: gradient.backgroundColor,
    };
  }

  private encodeGradientShape(shape: GpuGradientRenderParams['shape']): number {
    switch (shape) {
      case 'radial':
        return 1;
      case 'angle':
        return 2;
      case 'reflected':
        return 3;
      case 'diamond':
        return 4;
      case 'linear':
      default:
        return 0;
    }
  }

  private writeUniforms(
    index: number,
    args: {
      canvasWidth: number;
      canvasHeight: number;
      tileOriginX: number;
      tileOriginY: number;
      positionOriginX: number;
      positionOriginY: number;
      strokeOpacity: number;
      compositeMode: StrokeCompositeMode;
      applyDither: boolean;
      ditherStrength: number;
      renderScale: number;
    }
  ): number {
    const offset = index * this.uniformStride;
    const view = new DataView(this.uniformData);
    view.setUint32(0, args.canvasWidth, true);
    view.setUint32(4, args.canvasHeight, true);
    view.setUint32(8, args.tileOriginX, true);
    view.setUint32(12, args.tileOriginY, true);
    view.setUint32(16, args.positionOriginX, true);
    view.setUint32(20, args.positionOriginY, true);
    view.setFloat32(24, args.strokeOpacity, true);
    view.setUint32(28, args.applyDither ? 1 : 0, true);
    view.setFloat32(32, args.ditherStrength, true);
    view.setFloat32(36, args.renderScale, true);
    view.setUint32(40, args.compositeMode === 'erase' ? 1 : 0, true);
    this.device.queue.writeBuffer(this.uniformBuffer, offset, this.uniformData);
    return offset;
  }

  private createUniformBuffer(slots: number): GPUBuffer {
    const size = Math.max(this.uniformStride, this.uniformStride * slots);
    return this.device.createBuffer({
      label: 'Tile Composite Uniforms',
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
    this.uniformBuffer = this.createUniformBuffer(this.uniformSlots);
  }

  private createLayerBlendUniformBuffer(slots: number): GPUBuffer {
    const size = Math.max(this.layerBlendUniformStride, this.layerBlendUniformStride * slots);
    return this.device.createBuffer({
      label: 'Tile Layer Blend Uniforms',
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
    this.layerBlendUniformBuffer = this.createLayerBlendUniformBuffer(this.layerBlendUniformSlots);
  }

  private createGradientUniformBuffer(slots: number): GPUBuffer {
    const size = Math.max(this.gradientUniformStride, this.gradientUniformStride * slots);
    return this.device.createBuffer({
      label: 'Tile Gradient Composite Uniforms',
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
    this.gradientUniformBuffer = this.createGradientUniformBuffer(this.gradientUniformSlots);
  }

  private createCurvesUniformBuffer(slots: number): GPUBuffer {
    const size = Math.max(this.curvesUniformStride, this.curvesUniformStride * slots);
    return this.device.createBuffer({
      label: 'Tile Curves Composite Uniforms',
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
    this.curvesUniformBuffer = this.createCurvesUniformBuffer(this.curvesUniformSlots);
  }

  private createSelectionFillUniformBuffer(slots: number): GPUBuffer {
    const size = Math.max(this.selectionFillUniformStride, this.selectionFillUniformStride * slots);
    return this.device.createBuffer({
      label: 'Tile Selection Fill Composite Uniforms',
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
    this.selectionFillUniformBuffer = this.createSelectionFillUniformBuffer(
      this.selectionFillUniformSlots
    );
  }

  private createTransformUniformBuffer(slots: number): GPUBuffer {
    const size = Math.max(this.transformUniformStride, this.transformUniformStride * slots);
    return this.device.createBuffer({
      label: 'Tile Transform Composite Uniforms',
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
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
    this.transformUniformBuffer = this.createTransformUniformBuffer(this.transformUniformSlots);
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
    const left = Math.max(0, Math.floor(rect.left / this.tileSize));
    const top = Math.max(0, Math.floor(rect.top / this.tileSize));
    const right = Math.min(
      Math.ceil(rect.right / this.tileSize),
      Math.ceil(this.width / this.tileSize)
    );
    const bottom = Math.min(
      Math.ceil(rect.bottom / this.tileSize),
      Math.ceil(this.height / this.tileSize)
    );

    const tiles: TileCoord[] = [];
    for (let ty = top; ty < bottom; ty += 1) {
      for (let tx = left; tx < right; tx += 1) {
        tiles.push({ x: tx, y: ty });
      }
    }
    return tiles;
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
