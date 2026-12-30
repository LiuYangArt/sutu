import { describe, expect, it, vi } from 'vitest';
import { GpuCanvasRenderer } from './GpuCanvasRenderer';
import { getStableTextureView } from './gpuBindGroupCache';
import type { GpuRenderableLayer } from '../types';

function createMockWebGpuEnvironment(width: number, height: number) {
  const counters = {
    beginRenderPass: 0,
    swapchainRenderPass: 0,
    createBindGroup: 0,
    writeBuffer: 0,
    createTexture: 0,
    textureCreateView: 0,
  };

  let nextId = 1;
  const swapchainView = { __tag: 'swapchain-view' } as unknown as GPUTextureView;

  const makeTexture = (label = 'tex'): GPUTexture => {
    counters.createTexture += 1;
    const id = nextId++;
    return {
      label: `${label}#${id}`,
      width: 512,
      height: 512,
      createView: vi.fn(() => {
        counters.textureCreateView += 1;
        return { __tag: `view-${label}#${id}` } as unknown as GPUTextureView;
      }),
      destroy: vi.fn(),
    } as unknown as GPUTexture;
  };

  const device = {
    limits: {
      minUniformBufferOffsetAlignment: 256,
    },
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
      label: desc.label ?? 'buf',
      size: desc.size,
      destroy: vi.fn(),
    })),
    createTexture: vi.fn((desc: GPUTextureDescriptor) => makeTexture(desc.label)),
    createSampler: vi.fn(() => ({})),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => ({ desc })),
    createPipelineLayout: vi.fn(() => ({})),
    createShaderModule: vi.fn(() => ({})),
    createRenderPipeline: vi.fn((desc: GPURenderPipelineDescriptor) => ({ label: desc.label })),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => {
      counters.createBindGroup += 1;
      return { desc };
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn((desc: GPURenderPassDescriptor) => {
        counters.beginRenderPass += 1;
        const firstAttachment = Array.from(desc.colorAttachments)[0];
        if (firstAttachment?.view === swapchainView) {
          counters.swapchainRenderPass += 1;
        }
        return {
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setViewport: vi.fn(),
          setScissorRect: vi.fn(),
          draw: vi.fn(),
          end: vi.fn(),
        };
      }),
      copyTextureToTexture: vi.fn(),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(() => {
        counters.writeBuffer += 1;
      }),
      writeTexture: vi.fn(),
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
    },
  } as unknown as GPUDevice;

  const gpuContext = {
    configure: vi.fn(),
    getCurrentTexture: vi.fn(() => ({
      createView: vi.fn(() => swapchainView),
    })),
  };

  const canvas = {
    width,
    height,
    getContext: vi.fn(() => gpuContext),
  } as unknown as HTMLCanvasElement;

  const origGpu = globalThis.navigator?.gpu;
  const g = globalThis as unknown as Record<string, unknown>;
  const origGlobals = {
    GPUBufferUsage: g.GPUBufferUsage,
    GPUTextureUsage: g.GPUTextureUsage,
    GPUShaderStage: g.GPUShaderStage,
    GPUMapMode: g.GPUMapMode,
  };
  g.GPUBufferUsage = { UNIFORM: 0x40, COPY_DST: 0x08, COPY_SRC: 0x04, MAP_READ: 0x01 };
  g.GPUTextureUsage = {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
  g.GPUShaderStage = { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  g.GPUMapMode = { READ: 0x1, WRITE: 0x2 };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...(globalThis.navigator ?? {}),
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
      },
    },
  });

  const resetCounters = () => {
    counters.beginRenderPass = 0;
    counters.swapchainRenderPass = 0;
    counters.createBindGroup = 0;
    counters.writeBuffer = 0;
    counters.createTexture = 0;
    counters.textureCreateView = 0;
  };

  const restore = () => {
    for (const [key, val] of Object.entries(origGlobals)) {
      if (val === undefined) delete g[key];
      else g[key] = val;
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        ...(globalThis.navigator ?? {}),
        gpu: origGpu,
      },
    });
  };

  return { device, canvas, counters, makeTexture, resetCounters, restore };
}

function makeLayer(id: string, overrides: Partial<GpuRenderableLayer> = {}): GpuRenderableLayer {
  return {
    id,
    visible: true,
    opacity: 100,
    blendMode: 'normal',
    revision: 1,
    ...overrides,
  };
}

describe('GpuCanvasRenderer Phase 3 single-pass display, caches, and WeakMap bind groups', () => {
  it('reuses stable scratchView, batches uniforms, uses 1 swapchain pass, and hits zero createBindGroup on steady frames', () => {
    const env = createMockWebGpuEnvironment(2048, 2048); // 4x4 = 16 tiles
    try {
      const renderer = new GpuCanvasRenderer(env.device, env.canvas, {
        tileSize: 512,
        layerFormat: 'rgba8unorm',
      });
      const fakeCanvas = {
        width: 2048,
        height: 2048,
        getContext: () => null,
      } as unknown as HTMLCanvasElement;
      const layers: GpuRenderableLayer[] = [
        makeLayer('bg', { opacity: 100, blendMode: 'normal' }),
        makeLayer('active', { opacity: 100, blendMode: 'normal' }),
        makeLayer('above1', { opacity: 25, blendMode: 'normal' }),
        makeLayer('above2', { opacity: 25, blendMode: 'normal' }),
        makeLayer('above3', { opacity: 25, blendMode: 'normal' }),
      ];
      for (const l of layers) {
        renderer.syncLayerFromCanvas(l.id, fakeCanvas, 1);
      }

      const scratchTexture = env.makeTexture('scratch');
      // Stable view helper must return identical view object for same texture
      expect(getStableTextureView(scratchTexture)).toBe(getStableTextureView(scratchTexture));

      // Frame 1: cold populate all 16 tiles
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'active',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      // Batched uniform uploads: at most 1 for tileComposite + 1 for layerBlend
      expect(env.counters.writeBuffer).toBeLessThanOrEqual(2);

      // Frame 2: stroke begins on 1 tile (top-left 0..300)
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'active',
        scratchTexture,
        scratchDirtyRect: { left: 10, top: 10, right: 300, bottom: 300 },
        scratchUpdateRect: { left: 10, top: 10, right: 300, bottom: 300 },
        scratchStrokeSessionId: 1,
        strokeOpacity: 0.8,
        renderScale: 1,
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      // Only 1 dirty tile recomposited: composite(1) + blendActive(1) + blendAboveCache(1) + swapchain(1) = 4
      expect(env.counters.beginRenderPass).toBe(4);
      expect(env.counters.writeBuffer).toBeLessThanOrEqual(2);

      // Frame 3: same tile updated incrementally -> bindGroups already cached -> 0 createBindGroup!
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'active',
        scratchTexture,
        scratchDirtyRect: { left: 10, top: 10, right: 350, bottom: 350 },
        scratchUpdateRect: { left: 100, top: 100, right: 350, bottom: 350 },
        scratchStrokeSessionId: 1,
        strokeOpacity: 0.8,
        renderScale: 1,
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      expect(env.counters.beginRenderPass).toBe(4);
      expect(env.counters.createBindGroup).toBe(0);
      expect(env.counters.textureCreateView).toBe(0);
      expect(env.counters.writeBuffer).toBeLessThanOrEqual(2);

      // Frame 4: idle tick with no new flushed dabs (scratchUpdateRect = null) -> only 1 swapchain pass!
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'active',
        scratchTexture,
        scratchDirtyRect: { left: 10, top: 10, right: 350, bottom: 350 },
        scratchUpdateRect: null,
        scratchStrokeSessionId: 1,
        strokeOpacity: 0.8,
        renderScale: 1,
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      expect(env.counters.beginRenderPass).toBe(1);
      expect(env.counters.createBindGroup).toBe(0);
      expect(env.counters.writeBuffer).toBe(1);

      const stats = renderer.getLayerStackCacheStats();
      expect(stats.composedCacheHits).toBeGreaterThan(0);
      expect(stats.aboveCacheTileCount).toBeGreaterThan(0);
    } finally {
      env.restore();
    }
  });

  it('invalidates composedTileCache accurately on history apply, layer property change, and viewport culling', () => {
    const env = createMockWebGpuEnvironment(2048, 2048); // 4x4 = 16 tiles
    try {
      const renderer = new GpuCanvasRenderer(env.device, env.canvas, {
        tileSize: 512,
        layerFormat: 'rgba8unorm',
      });
      const fakeCanvas = {
        width: 2048,
        height: 2048,
        getContext: () => null,
      } as unknown as HTMLCanvasElement;
      const layers: GpuRenderableLayer[] = [
        makeLayer('bg'),
        makeLayer('active'),
        makeLayer('top', { opacity: 40, blendMode: 'normal' }),
      ];
      for (const l of layers) {
        renderer.syncLayerFromCanvas(l.id, fakeCanvas, 1);
      }

      // Cull viewport to only top-left 2x2 tiles (0..900, 0..900)
      expect(renderer.setVisibleDocRect({ left: 0, top: 0, right: 900, bottom: 900 })).toBe(true);
      expect(renderer.setVisibleDocRect({ left: 10, top: 10, right: 890, bottom: 890 })).toBe(
        false
      );

      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'active',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      expect(renderer.getLayerStackCacheStats().activeVisibleTileCount).toBe(4);
      expect(renderer.getLayerStackCacheStats().composedCacheTileCount).toBe(4);

      // Undo/history apply on tile (0,0) invalidates only that tile
      renderer.applyHistoryTiles({
        layerId: 'active',
        tiles: [{ coord: { x: 0, y: 0 }, texture: null }],
      });
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'active',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      // Only tile (0,0) recomposited: blendActive(1) + blendTop(1) + swapchain(1) = 3
      expect(env.counters.beginRenderPass).toBe(3);

      // Changing top layer opacity invalidates all visible tiles
      const updatedLayers = [
        layers[0]!,
        layers[1]!,
        makeLayer('top', { opacity: 75, blendMode: 'normal' }),
      ];
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers: updatedLayers,
        activeLayerId: 'active',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      // 4 visible tiles * 2 blend passes + 1 swapchain pass = 9
      expect(env.counters.beginRenderPass).toBe(9);

      // Panning viewport to bottom-right exposes new tiles and returns true
      expect(renderer.setVisibleDocRect({ left: 1100, top: 1100, right: 2048, bottom: 2048 })).toBe(
        true
      );
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers: updatedLayers,
        activeLayerId: 'active',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      expect(renderer.getLayerStackCacheStats().activeVisibleTileCount).toBe(4);
      expect(env.counters.swapchainRenderPass).toBe(1);
    } finally {
      env.restore();
    }
  });
});
