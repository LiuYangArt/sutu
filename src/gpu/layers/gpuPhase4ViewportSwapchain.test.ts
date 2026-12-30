import { describe, expect, it, vi } from 'vitest';
import { GpuCanvasRenderer } from './GpuCanvasRenderer';
import {
  computeViewportPhysicalSize,
  docPointToViewportPhysicalPixel,
  projectTileInstanceToViewport,
  resolveViewportDisplayFilterMode,
  resolveViewportTilingClipRect,
  type ViewportTransformParams,
} from './gpuViewportDisplay';
import { computeSkyspherePanoramaSize } from './gpuSkyspherePanoramaSource';
import { evaluateGpuTilingPreviewSupport } from '../tilingPreviewLimits';
import type { GpuRenderableLayer } from '../types';

function createMockViewportWebGpuEnv(
  presentationWidth: number,
  presentationHeight: number,
  maxTextureDimension2D = 8192
) {
  const counters = {
    beginRenderPass: 0,
    swapchainRenderPass: 0,
    panoramaRenderPass: 0,
    createBindGroup: 0,
    drawCalls: 0,
    destroyCalls: 0,
  };
  const createdTextures: Array<{
    label: string;
    size: unknown;
    destroy: ReturnType<typeof vi.fn<[], void>>;
  }> = [];
  const swapchainView = { __tag: 'swapchain-view' } as unknown as GPUTextureView;
  let panoramaView: GPUTextureView | null = null;
  let nextId = 1;

  const device = {
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxTextureDimension2D,
    },
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
      label: desc.label ?? 'buf',
      size: desc.size,
      destroy: vi.fn(),
    })),
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const id = nextId++;
      const label = desc.label ?? `tex#${id}`;
      const destroy = vi.fn(() => {
        counters.destroyCalls += 1;
      });
      const texView = { __tag: `view-${label}#${id}` } as unknown as GPUTextureView;
      if (label === 'Skysphere Offscreen Panorama Source') {
        panoramaView = texView;
      }
      createdTextures.push({ label, size: desc.size, destroy });
      return {
        label,
        createView: vi.fn(() => texView),
        destroy,
      } as unknown as GPUTexture;
    }),
    createSampler: vi.fn((desc?: GPUSamplerDescriptor) => ({ label: desc?.label ?? 'sampler' })),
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
        if (panoramaView && firstAttachment?.view === panoramaView) {
          counters.panoramaRenderPass += 1;
        }
        return {
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setViewport: vi.fn(),
          setScissorRect: vi.fn(),
          draw: vi.fn(() => {
            counters.drawCalls += 1;
          }),
          end: vi.fn(),
        };
      }),
      copyTextureToTexture: vi.fn(),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(),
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
    width: presentationWidth,
    height: presentationHeight,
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
    counters.panoramaRenderPass = 0;
    counters.createBindGroup = 0;
    counters.drawCalls = 0;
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

  return { device, canvas, counters, createdTextures, resetCounters, restore };
}

function makeLayer(id: string): GpuRenderableLayer {
  return {
    id,
    visible: true,
    opacity: 100,
    blendMode: 'normal',
    revision: 1,
  };
}

describe('Phase 4 viewport Swapchain projection, multi-DPR alignment, tiling preview, and skysphere source', () => {
  it('maintains watertight seam alignment and <=1px coordinate accuracy across DPR (1.0/1.25/1.5/2.0) and zoom (0.2x/1.0x/4.0x)', () => {
    const dprs = [1.0, 1.25, 1.5, 2.0];
    const zooms = [0.2, 1.0, 4.0];
    const viewportWidth = 1280;
    const viewportHeight = 800;

    for (const dpr of dprs) {
      const phys = computeViewportPhysicalSize(viewportWidth, viewportHeight, dpr);
      expect(phys.width).toBe(Math.round(viewportWidth * dpr));
      expect(phys.height).toBe(Math.round(viewportHeight * dpr));

      for (const zoom of zooms) {
        // Sutu convention: displayScale = zoom / dpr so physicalScale = zoom.
        const displayScale = zoom / dpr;
        // Center the tile seam at docX = 512 inside the viewport at every zoom level.
        const transform: ViewportTransformParams = {
          offsetX: 640.5 - 512 * displayScale,
          offsetY: 71.25,
          displayScale,
          dpr,
          viewportWidth,
          viewportHeight,
        };

        const filterMode = resolveViewportDisplayFilterMode(transform, phys.width);
        if (zoom < 1.0) {
          expect(filterMode).toBe('linear');
        } else {
          expect(filterMode).toBe('nearest');
        }

        const clipRect = resolveViewportTilingClipRect(6000, 6000, false);
        const tile0 = projectTileInstanceToViewport({
          tileRect: { originX: 0, originY: 0, width: 512, height: 512 },
          tileSize: 512,
          docOffsetX: 0,
          docOffsetY: 0,
          clipRect,
          transform,
        });
        const tile1 = projectTileInstanceToViewport({
          tileRect: { originX: 512, originY: 0, width: 512, height: 512 },
          tileSize: 512,
          docOffsetX: 0,
          docOffsetY: 0,
          clipRect,
          transform,
        });

        expect(tile0).not.toBeNull();
        expect(tile1).not.toBeNull();
        // Adjacent tiles share the EXACT bit-identical NDC seam coordinate (zero cracks/overlaps).
        expect(tile0!.ndcRight).toBe(tile1!.ndcLeft);
        expect(tile0!.ndcTop).toBe(tile1!.ndcTop);
        expect(tile0!.ndcBottom).toBe(tile1!.ndcBottom);

        // Verify projected physical pixel matches expected CSS->physical mapping within <= 1px.
        const expectedPhysX = (transform.offsetX + 512 * displayScale) * dpr;
        const actualPhysX = (tile0!.ndcRight + 1) * 0.5 * phys.width;
        expect(Math.abs(actualPhysX - expectedPhysX)).toBeLessThanOrEqual(0.5);

        const mappedPixel = docPointToViewportPhysicalPixel({
          docX: 512,
          docY: 120,
          transform,
          presentationWidth: phys.width,
          presentationHeight: phys.height,
        });
        const expectedCenterX = Math.floor((transform.offsetX + 512.5 * displayScale) * dpr);
        const expectedCenterY = Math.floor((transform.offsetY + 120.5 * displayScale) * dpr);
        expect(Math.abs(mappedPixel.x - expectedCenterX)).toBeLessThanOrEqual(1);
        expect(Math.abs(mappedPixel.y - expectedCenterY)).toBeLessThanOrEqual(1);
      }
    }
  });

  it('clamps partial edge tiles (6000 % 512 = 368) and panoramaX strips to prevent texel bleed', () => {
    const transform: ViewportTransformParams = {
      offsetX: 300,
      offsetY: 50,
      displayScale: 0.1,
      dpr: 1,
      viewportWidth: 1280,
      viewportHeight: 800,
    };

    // Edge tile x=11 on 6000x6000 has valid width 368 inside a 512x512 backing texture.
    const edgeSpec = projectTileInstanceToViewport({
      tileRect: { originX: 5632, originY: 0, width: 368, height: 512 },
      tileSize: 512,
      docOffsetX: 0,
      docOffsetY: 0,
      clipRect: resolveViewportTilingClipRect(6000, 6000, false),
      transform,
    });
    expect(edgeSpec).not.toBeNull();
    expect(edgeSpec!.uvMinX).toBeCloseTo(0.5 / 512, 6);
    expect(edgeSpec!.uvMaxX).toBeCloseTo(367.5 / 512, 6);
    expect(edgeSpec!.minTexelX).toBe(0);
    expect(edgeSpec!.maxTexelX).toBe(367);

    // PanoramaX left strip on 6000px doc spans [-1500, 0] -> doc tile [4096..4608] shifted by -6000
    // lies at [-1904..-1392], so only local texels [404..512] fall inside [-1500, 0].
    const panoramaClip = resolveViewportTilingClipRect(6000, 6000, true, 'panoramaX');
    expect(panoramaClip).toEqual({ left: -1500, top: 0, right: 7500, bottom: 6000 });
    const leftStripSpec = projectTileInstanceToViewport({
      tileRect: { originX: 4096, originY: 0, width: 512, height: 512 },
      tileSize: 512,
      docOffsetX: -6000,
      docOffsetY: 0,
      clipRect: panoramaClip,
      transform,
    });
    expect(leftStripSpec).not.toBeNull();
    expect(leftStripSpec!.minTexelX).toBe(404);
    expect(leftStripSpec!.maxTexelX).toBe(511);
    expect(leftStripSpec!.uvMinX).toBeCloseTo(404.5 / 512, 6);
    expect(leftStripSpec!.uvMaxX).toBeCloseTo(511.5 / 512, 6);
  });

  it('supports 6000x6000 and 10000x10000 tiling preview (tileXY & panoramaX) in a window-sized Swapchain and reuses composedTileCache on pan/zoom', () => {
    const env = createMockViewportWebGpuEnv(1280, 800, 8192);
    try {
      for (const docDim of [6000, 10000]) {
        const supportTileXY = evaluateGpuTilingPreviewSupport({
          width: docDim,
          height: docDim,
          maxTextureDimension2D: 8192,
          mode: 'tileXY',
          viewportPresentation: true,
          viewportWidth: 1280,
          viewportHeight: 800,
        });
        expect(supportTileXY.supported).toBe(true);
      }

      const renderer = new GpuCanvasRenderer(env.device, env.canvas, {
        tileSize: 512,
        layerFormat: 'rgba8unorm',
        width: 10000,
        height: 10000,
      });
      // Swapchain remains strictly window-sized (1280x800 = 4.1 MB/buffer, <= 12.3 MB triple-buffered).
      expect(renderer.getPresentationSize()).toEqual({ width: 1280, height: 800 });
      expect(1280 * 800 * 4 * 3).toBeLessThan(30 * 1024 * 1024);

      const layers = [makeLayer('bg')];
      const baseTransform: ViewportTransformParams = {
        offsetX: 200,
        offsetY: 100,
        displayScale: 0.05,
        dpr: 1,
        viewportWidth: 1280,
        viewportHeight: 800,
      };
      renderer.setViewportTransform(baseTransform);
      renderer.setVisibleDocRect({ left: -2000, top: -2000, right: 12000, bottom: 12000 });

      // Render tileXY tiling preview on 10000x10000 canvas in a single Swapchain pass.
      env.resetCounters();
      renderer.renderLayerStackFrameWithTilingPreview({
        layers,
        activeLayerId: 'bg',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
        tilingPreviewLayout: 'tileXY',
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      expect(env.counters.drawCalls).toBeGreaterThan(0);

      // Render panoramaX tiling preview on 10000x10000 canvas.
      env.resetCounters();
      renderer.renderLayerStackFrameWithTilingPreview({
        layers,
        activeLayerId: 'bg',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
        tilingPreviewLayout: 'panoramaX',
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      expect(env.counters.drawCalls).toBeGreaterThan(0);

      // Zoomed-in pan within the already-composed tiles: 1 Swapchain pass, 0 recomposition passes, 0 createBindGroup!
      renderer.setVisibleDocRect({ left: 0, top: 0, right: 1000, bottom: 1000 });
      renderer.setViewportTransform({
        offsetX: 0,
        offsetY: 0,
        displayScale: 1,
        dpr: 1,
        viewportWidth: 1280,
        viewportHeight: 800,
      });
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'bg',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });

      env.resetCounters();
      expect(
        renderer.setViewportTransform({
          offsetX: -40,
          offsetY: -20,
          displayScale: 1,
          dpr: 1,
          viewportWidth: 1280,
          viewportHeight: 800,
        })
      ).toBe(true);
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'bg',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      expect(env.counters.swapchainRenderPass).toBe(1);
      expect(env.counters.beginRenderPass).toBe(1);
      expect(env.counters.createBindGroup).toBe(0);
    } finally {
      env.restore();
    }
  });

  it('decouples 3D skysphere panorama rendering from the 2D viewport Swapchain and releases VRAM on exit', async () => {
    expect(computeSkyspherePanoramaSize(8192, 4096, 16384)).toEqual({ width: 4096, height: 2048 });
    expect(computeSkyspherePanoramaSize(2048, 1024, 16384)).toEqual({ width: 2048, height: 1024 });

    const env = createMockViewportWebGpuEnv(1280, 800, 16384);
    try {
      const renderer = new GpuCanvasRenderer(env.device, env.canvas, {
        tileSize: 512,
        layerFormat: 'rgba8unorm',
        width: 4096,
        height: 2048,
      });
      renderer.setViewportTransform({
        offsetX: -500,
        offsetY: -300,
        displayScale: 3.0,
        dpr: 2,
        viewportWidth: 1280,
        viewportHeight: 800,
      });
      expect(renderer.getSkyspherePanoramaTexture()).toBeNull();

      // Enable 3D skysphere mode: renders into offscreen equirectangular texture, skipping 2D Swapchain.
      expect(renderer.setSkyspherePanoramaEnabled(true)).toBe(true);
      renderer.setVisibleDocRect(null);

      const layers = [makeLayer('sky')];
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'sky',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });

      const panoramaTex = renderer.getSkyspherePanoramaTexture();
      expect(panoramaTex).not.toBeNull();
      expect(env.counters.panoramaRenderPass).toBe(1);
      expect(env.counters.swapchainRenderPass).toBe(0);

      // Camera rotation frame with no layer changes skips redundant panorama re-blit.
      env.resetCounters();
      renderer.renderLayerStackFrame({
        layers,
        activeLayerId: 'sky',
        scratchTexture: null,
        strokeOpacity: 1,
        renderScale: 1,
      });
      expect(env.counters.panoramaRenderPass).toBe(0);
      expect(env.counters.swapchainRenderPass).toBe(0);

      // Exiting 3D skysphere mode releases the offscreen panorama texture via deferred destroy.
      expect(renderer.setSkyspherePanoramaEnabled(false)).toBe(true);
      expect(renderer.getSkyspherePanoramaTexture()).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const panoramaRecord = env.createdTextures.find(
        (t) => t.label === 'Skysphere Offscreen Panorama Source'
      );
      expect(panoramaRecord?.destroy).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });
});
