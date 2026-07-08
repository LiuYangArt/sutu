import type { Rect } from '@/utils/strokeBuffer';
import { alignTo } from '../utils/textureCopyRect';
import type { GpuRenderableLayer } from '../types';
import type { GpuCanvasRenderer } from './GpuCanvasRenderer';
import type { TileCoord, TileRect } from './GpuLayerStore';
import {
  blendLayerIntoCurrent,
  resolveBelowCompositeTile,
  resolveLayerTileRef,
  type GpuCanvasRendererCompositeContext,
  type TileSourceRef,
} from './gpuCanvasRendererComposite';

const PICK_READBACK_MIN_SIZE = 256;
const LAYER_STORAGE_ALPHA_MODE = 'straight' as const;

export interface GpuPickColorResult {
  r: number;
  g: number;
  b: number;
}

export interface GpuPickSamplingParams {
  x: number;
  y: number;
  sampleSize: number;
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
}

export type GpuPickLayerAlphaMode = 'straight' | 'premultiplied';
export type GpuPickChannelOrder = 'rgba' | 'bgra';

export interface PickReadbackLayerStore {
  getTileRect: (coord: TileCoord) => TileRect;
}

export interface PickReadbackLayoutSource {
  layerStore: PickReadbackLayerStore;
  getTilesForRect: (rect: Rect) => TileCoord[];
}

interface PickRendererInternals extends PickReadbackLayoutSource {
  device: GPUDevice;
  width: number;
  height: number;
  tileSize: number;
  layerFormat: GPUTextureFormat;
  layerBlendUniformWriteIndex: number;
  ensureLayerBlendUniformCapacity: (requiredSlots: number) => void;
  createCompositeContext: () => GpuCanvasRendererCompositeContext;
  createTileRenderTexture: (label: string) => GPUTexture;
}

interface GpuPickSamplingState {
  workTileTextureA: GPUTexture;
  workTileViewA: GPUTextureView;
  workTileTextureB: GPUTexture;
  workTileViewB: GPUTextureView;
  readbackBuffer: GPUBuffer | null;
  readbackBufferSize: number;
  tileSize: number;
}

interface LayerStackSlices {
  belowLayers: GpuRenderableLayer[];
  activeLayer: GpuRenderableLayer | null;
  aboveLayers: GpuRenderableLayer[];
}

export interface PickReadbackPlan {
  coord: TileCoord;
  tileRect: TileRect;
  localX: number;
  localY: number;
  copyWidth: number;
  copyHeight: number;
  bytesPerRow: number;
  bufferOffset: number;
}

export interface PickReadbackLayout {
  plans: PickReadbackPlan[];
  totalBytes: number;
}

export interface PickColorAccumulator {
  red: number;
  green: number;
  blue: number;
  alphaWeight: number;
}

const pickStates = new WeakMap<GpuCanvasRenderer, GpuPickSamplingState>();

export async function samplePixelColorWithGpuPick(
  this: GpuCanvasRenderer,
  params: GpuPickSamplingParams
): Promise<GpuPickColorResult | null> {
  const renderer = this as unknown as PickRendererInternals;
  const state = getPickState(this, renderer);
  const tempTextures: GPUTexture[] = [];
  let readbackBuffer: GPUBuffer | null = null;

  try {
    const sampleRect = computeSampleRect(renderer.width, renderer.height, params);
    if (!sampleRect) return null;

    const visibleLayers = params.layers.filter((layer) => layer.visible);
    if (visibleLayers.length === 0) return null;

    const readbackLayout = buildReadbackLayout(renderer, sampleRect);
    if (readbackLayout.plans.length === 0) return null;

    renderer.layerBlendUniformWriteIndex = 0;
    renderer.ensureLayerBlendUniformCapacity(
      readbackLayout.plans.length * Math.max(1, visibleLayers.length)
    );

    const belowCacheTiles = new Map<string, { texture: GPUTexture; view: GPUTextureView }>();
    const compositeContext = createPickCompositeContext(renderer, state, {
      belowCacheTiles,
      tempTextures,
    });
    const stack = resolveLayerStack(visibleLayers, params.activeLayerId);
    const mapSize = alignTo(readbackLayout.totalBytes, 8);
    readbackBuffer = getPickReadbackBuffer(renderer.device, state, mapSize);

    const encoder = renderer.device.createCommandEncoder({ label: 'GPU Pick Sampling Encoder' });
    for (const plan of readbackLayout.plans) {
      const current = composeTile(compositeContext, encoder, plan, stack);
      encoder.copyTextureToBuffer(
        { texture: current.texture, origin: { x: plan.localX, y: plan.localY } },
        {
          buffer: readbackBuffer,
          offset: plan.bufferOffset,
          bytesPerRow: plan.bytesPerRow,
          rowsPerImage: plan.copyHeight,
        },
        [plan.copyWidth, plan.copyHeight, 1]
      );
    }

    renderer.device.queue.submit([encoder.finish()]);
    await readbackBuffer.mapAsync(GPUMapMode.READ, 0, mapSize);
    const mapped = new Uint8Array(readbackBuffer.getMappedRange(0, mapSize));
    return averageMappedPixels(mapped, readbackLayout.plans, {
      channelOrder: resolveChannelOrder(renderer.layerFormat),
      alphaMode: LAYER_STORAGE_ALPHA_MODE,
    });
  } catch {
    return null;
  } finally {
    if (readbackBuffer?.mapState === 'mapped') {
      readbackBuffer.unmap();
    }
    for (const texture of tempTextures) {
      texture.destroy();
    }
  }
}

function getPickState(
  key: GpuCanvasRenderer,
  renderer: PickRendererInternals
): GpuPickSamplingState {
  const existing = pickStates.get(key);
  if (existing && existing.tileSize === renderer.tileSize) return existing;

  const workTileTextureA = renderer.createTileRenderTexture('GPU Pick Work A');
  const workTileTextureB = renderer.createTileRenderTexture('GPU Pick Work B');
  const state: GpuPickSamplingState = {
    workTileTextureA,
    workTileViewA: workTileTextureA.createView(),
    workTileTextureB,
    workTileViewB: workTileTextureB.createView(),
    readbackBuffer: null,
    readbackBufferSize: 0,
    tileSize: renderer.tileSize,
  };
  pickStates.set(key, state);
  return state;
}

function getPickReadbackBuffer(
  device: GPUDevice,
  state: GpuPickSamplingState,
  minBytes: number
): GPUBuffer {
  const required = Math.max(PICK_READBACK_MIN_SIZE, alignTo(minBytes, 256));
  if (state.readbackBuffer && required <= state.readbackBufferSize) {
    return state.readbackBuffer;
  }

  state.readbackBuffer?.destroy();
  state.readbackBuffer = device.createBuffer({
    label: 'GPU Pick Readback Buffer',
    size: required,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  state.readbackBufferSize = required;
  return state.readbackBuffer;
}

function createPickCompositeContext(
  renderer: PickRendererInternals,
  state: GpuPickSamplingState,
  args: {
    belowCacheTiles: Map<string, { texture: GPUTexture; view: GPUTextureView }>;
    tempTextures: GPUTexture[];
  }
): GpuCanvasRendererCompositeContext {
  const base = renderer.createCompositeContext();
  return {
    ...base,
    workTileTextureA: state.workTileTextureA,
    workTileViewA: state.workTileViewA,
    workTileTextureB: state.workTileTextureB,
    workTileViewB: state.workTileViewB,
    belowCacheTiles: args.belowCacheTiles,
    recordBelowCacheHit: () => undefined,
    recordBelowCacheMiss: () => undefined,
    createTileRenderTexture: (label: string) => {
      const texture = renderer.createTileRenderTexture(label);
      args.tempTextures.push(texture);
      return texture;
    },
  };
}

export function computeSampleRect(
  width: number,
  height: number,
  params: GpuPickSamplingParams
): Rect | null {
  const x = Math.floor(params.x);
  const y = Math.floor(params.y);
  if (width <= 0 || height <= 0 || x < 0 || x >= width || y < 0 || y >= height) {
    return null;
  }

  const sampleSize = Math.floor(params.sampleSize);
  if (sampleSize !== 1 && sampleSize !== 3 && sampleSize !== 5) {
    return null;
  }

  const radius = Math.floor(sampleSize / 2);
  const left = Math.max(0, x - radius);
  const top = Math.max(0, y - radius);
  const right = Math.min(width, x + radius + 1);
  const bottom = Math.min(height, y + radius + 1);
  return left < right && top < bottom ? { left, top, right, bottom } : null;
}

export function buildReadbackLayout(
  renderer: PickReadbackLayoutSource,
  sampleRect: Rect
): PickReadbackLayout {
  const plans: PickReadbackPlan[] = [];
  let nextOffset = 0;

  for (const coord of renderer.getTilesForRect(sampleRect)) {
    const tileRect = renderer.layerStore.getTileRect(coord);
    if (tileRect.width <= 0 || tileRect.height <= 0) continue;

    const left = Math.max(sampleRect.left, tileRect.originX);
    const top = Math.max(sampleRect.top, tileRect.originY);
    const right = Math.min(sampleRect.right, tileRect.originX + tileRect.width);
    const bottom = Math.min(sampleRect.bottom, tileRect.originY + tileRect.height);
    const copyWidth = right - left;
    const copyHeight = bottom - top;
    if (copyWidth <= 0 || copyHeight <= 0) continue;

    const bytesPerRow = alignTo(copyWidth * 4, 256);
    const bufferOffset = alignTo(nextOffset, 256);
    plans.push({
      coord,
      tileRect,
      localX: left - tileRect.originX,
      localY: top - tileRect.originY,
      copyWidth,
      copyHeight,
      bytesPerRow,
      bufferOffset,
    });
    nextOffset = bufferOffset + bytesPerRow * copyHeight;
  }

  return { plans, totalBytes: Math.max(256, alignTo(nextOffset, 256)) };
}

function resolveLayerStack(
  visibleLayers: GpuRenderableLayer[],
  activeLayerId: string | null
): LayerStackSlices {
  const activeIndex = activeLayerId
    ? visibleLayers.findIndex((layer) => layer.id === activeLayerId)
    : -1;
  return {
    belowLayers: activeIndex > 0 ? visibleLayers.slice(0, activeIndex) : [],
    activeLayer: activeIndex >= 0 ? (visibleLayers[activeIndex] ?? null) : null,
    aboveLayers: activeIndex >= 0 ? visibleLayers.slice(activeIndex + 1) : visibleLayers,
  };
}

function composeTile(
  ctx: GpuCanvasRendererCompositeContext,
  encoder: GPUCommandEncoder,
  plan: PickReadbackPlan,
  stack: LayerStackSlices
): TileSourceRef {
  let current = resolveBelowCompositeTile(ctx, {
    encoder,
    coord: plan.coord,
    tileRect: plan.tileRect,
    belowLayers: stack.belowLayers,
  });

  if (stack.activeLayer) {
    const activeSource = resolveLayerTileRef(ctx, stack.activeLayer.id, plan.coord);
    current = blendLayerIntoCurrent(ctx, {
      encoder,
      current,
      layer: stack.activeLayer,
      source: activeSource,
      tileRect: plan.tileRect,
    });
  }

  for (const layer of stack.aboveLayers) {
    const source = resolveLayerTileRef(ctx, layer.id, plan.coord);
    current = blendLayerIntoCurrent(ctx, {
      encoder,
      current,
      layer,
      source,
      tileRect: plan.tileRect,
    });
  }

  return current;
}

export function averageMappedPixels(
  mapped: Uint8Array,
  plans: PickReadbackPlan[],
  options: { channelOrder: GpuPickChannelOrder; alphaMode: GpuPickLayerAlphaMode }
): GpuPickColorResult | null {
  const accumulator: PickColorAccumulator = { red: 0, green: 0, blue: 0, alphaWeight: 0 };

  for (const plan of plans) {
    for (let row = 0; row < plan.copyHeight; row += 1) {
      const rowStart = plan.bufferOffset + row * plan.bytesPerRow;
      for (let col = 0; col < plan.copyWidth; col += 1) {
        accumulatePixel(accumulator, mapped, rowStart + col * 4, options);
      }
    }
  }

  if (accumulator.alphaWeight <= 0) return null;
  return {
    r: Math.round(accumulator.red / accumulator.alphaWeight),
    g: Math.round(accumulator.green / accumulator.alphaWeight),
    b: Math.round(accumulator.blue / accumulator.alphaWeight),
  };
}

export function accumulatePixel(
  accumulator: PickColorAccumulator,
  mapped: Uint8Array,
  offset: number,
  options: { channelOrder: GpuPickChannelOrder; alphaMode: GpuPickLayerAlphaMode }
): void {
  const alpha = mapped[offset + 3] ?? 0;
  if (alpha <= 0) return;

  const first = mapped[offset] ?? 0;
  const second = mapped[offset + 1] ?? 0;
  const third = mapped[offset + 2] ?? 0;
  let red = options.channelOrder === 'bgra' ? third : first;
  let green = second;
  let blue = options.channelOrder === 'bgra' ? first : third;

  if (options.alphaMode === 'premultiplied') {
    const scale = 255 / alpha;
    red = Math.min(255, red * scale);
    green = Math.min(255, green * scale);
    blue = Math.min(255, blue * scale);
  }

  accumulator.red += red * alpha;
  accumulator.green += green * alpha;
  accumulator.blue += blue * alpha;
  accumulator.alphaWeight += alpha;
}

function resolveChannelOrder(format: GPUTextureFormat): GpuPickChannelOrder {
  return format.startsWith('bgra') ? 'bgra' : 'rgba';
}
