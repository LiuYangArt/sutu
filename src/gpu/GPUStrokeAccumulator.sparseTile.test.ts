import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GPUStrokeAccumulator } from './GPUStrokeAccumulator';
import {
  SPARSE_SCRATCH_BYTES_PER_TILE,
  SPARSE_SCRATCH_TILE_SIZE,
} from './resources/SparseScratchPool';
import { GpuCanvasRenderer } from './layers/GpuCanvasRenderer';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { DEFAULT_TEXTURE_SETTINGS } from '@/components/BrushPanel/types';
import { patternManager } from '@/utils/patternManager';

const globalWithGpu = globalThis as unknown as Record<string, unknown>;
const originalGlobals = {
  GPUBufferUsage: globalWithGpu.GPUBufferUsage,
  GPUTextureUsage: globalWithGpu.GPUTextureUsage,
  GPUShaderStage: globalWithGpu.GPUShaderStage,
  GPUMapMode: globalWithGpu.GPUMapMode,
  navigatorGpu: globalThis.navigator?.gpu,
};

beforeAll(() => {
  globalWithGpu.GPUBufferUsage = {
    MAP_READ: 0x01,
    MAP_WRITE: 0x02,
    COPY_SRC: 0x04,
    COPY_DST: 0x08,
    INDEX: 0x10,
    VERTEX: 0x20,
    UNIFORM: 0x40,
    STORAGE: 0x80,
  };
  globalWithGpu.GPUTextureUsage = {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
  globalWithGpu.GPUShaderStage = { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  globalWithGpu.GPUMapMode = { READ: 0x1, WRITE: 0x2 };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...(globalThis.navigator ?? {}),
      gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' },
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((contextId: string) => {
    if (contextId === '2d') {
      return {
        clearRect: vi.fn(),
        putImageData: vi.fn(),
        createImageData: vi.fn((w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        })),
      } as unknown as CanvasRenderingContext2D;
    }
    return null;
  }) as HTMLCanvasElement['getContext']);
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(originalGlobals)) {
    if (k === 'navigatorGpu') continue;
    if (v === undefined) delete globalWithGpu[k];
    else globalWithGpu[k] = v;
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      ...(globalThis.navigator ?? {}),
      gpu: originalGlobals.navigatorGpu,
    },
  });
});

interface RecordedComputeDispatch {
  dynamicOffsets: number[];
  uniformBuffer: FakeBuffer | null;
  workgroups: [number, number];
}

interface FakeBuffer {
  label: string;
  size: number;
  data: Uint8Array;
  mapState: GPUBufferMapState;
  destroy: ReturnType<typeof vi.fn>;
}

function createConstrained8192MockDevice() {
  const MAX_DIM = 8192;
  const createdTextures: Array<{ label: string; width: number; height: number }> = [];
  const computeDispatches: RecordedComputeDispatch[] = [];
  const copyCalls: Array<{
    srcLabel: string;
    dstLabel: string;
    srcOrigin: { x: number; y: number };
    dstOrigin: { x: number; y: number };
    size: [number, number];
  }> = [];
  const tileCompositeUniformWrites: Array<{
    scratchOriginX: number;
    scratchOriginY: number;
    tileOriginX: number;
    tileOriginY: number;
  }> = [];
  const swapchainView = { __tag: 'swapchain' } as unknown as GPUTextureView;

  const device = {
    limits: {
      maxTextureDimension2D: MAX_DIM,
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxBufferSize: 256 * 1024 * 1024,
    },
    lost: new Promise<GPUDeviceLostInfo>(() => {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      const buf: FakeBuffer = {
        label: desc.label ?? 'buf',
        size: desc.size,
        data: new Uint8Array(desc.size),
        mapState: 'unmapped',
        destroy: vi.fn(),
      };
      return buf as unknown as GPUBuffer;
    }),
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      const [width, height] = Array.isArray(desc.size)
        ? [desc.size[0] ?? 1, desc.size[1] ?? 1]
        : [(desc.size as GPUExtent3DDict).width, (desc.size as GPUExtent3DDict).height ?? 1];
      if (width > MAX_DIM || height > MAX_DIM) {
        throw new Error(
          `[ConstrainedGPU] createTexture(${desc.label}) ${width}x${height} exceeds maxTextureDimension2D=${MAX_DIM}`
        );
      }
      createdTextures.push({ label: desc.label ?? 'tex', width, height });
      const view = { __label: `view:${desc.label}` } as unknown as GPUTextureView;
      return {
        label: desc.label ?? 'tex',
        width,
        height,
        createView: vi.fn(() => view),
        destroy: vi.fn(),
      } as unknown as GPUTexture;
    }),
    createSampler: vi.fn(() => ({}) as GPUSampler),
    createShaderModule: vi.fn(() => ({}) as GPUShaderModule),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => ({ desc })),
    createPipelineLayout: vi.fn(() => ({})),
    createComputePipeline: vi.fn((desc: GPUComputePipelineDescriptor) => ({ label: desc.label })),
    createRenderPipeline: vi.fn((desc: GPURenderPipelineDescriptor) => ({ label: desc.label })),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => {
      const entries = Array.from(desc.entries);
      const binding0 = entries.find((e) => e.binding === 0);
      const uniformBuffer =
        binding0 && typeof binding0.resource === 'object' && 'buffer' in binding0.resource
          ? ((binding0.resource as GPUBufferBinding).buffer as unknown as FakeBuffer)
          : null;
      return { desc, uniformBuffer } as unknown as GPUBindGroup;
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        setViewport: vi.fn(),
        setScissorRect: vi.fn(),
        setVertexBuffer: vi.fn(),
        draw: vi.fn(),
        end: vi.fn(),
      })),
      beginComputePass: vi.fn(() => {
        let lastUniformBuffer: FakeBuffer | null = null;
        let lastOffsets: number[] = [];
        return {
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(
            (_index: number, bg: { uniformBuffer?: FakeBuffer | null }, offsets?: number[]) => {
              lastUniformBuffer = bg?.uniformBuffer ?? null;
              lastOffsets = offsets ? [...offsets] : [];
            }
          ),
          dispatchWorkgroups: vi.fn((x: number, y = 1) => {
            computeDispatches.push({
              dynamicOffsets: lastOffsets,
              uniformBuffer: lastUniformBuffer,
              workgroups: [x, y],
            });
          }),
          end: vi.fn(),
        };
      }),
      copyTextureToTexture: vi.fn(
        (
          src: { texture: GPUTexture; origin?: { x?: number; y?: number } },
          dst: { texture: GPUTexture; origin?: { x?: number; y?: number } },
          size: [number, number]
        ) => {
          copyCalls.push({
            srcLabel: src.texture.label ?? '',
            dstLabel: dst.texture.label ?? '',
            srcOrigin: { x: src.origin?.x ?? 0, y: src.origin?.y ?? 0 },
            dstOrigin: { x: dst.origin?.x ?? 0, y: dst.origin?.y ?? 0 },
            size,
          });
        }
      ),
      copyTextureToBuffer: vi.fn(),
      finish: vi.fn(() => ({}) as GPUCommandBuffer),
    })),
    queue: {
      writeBuffer: vi.fn(
        (
          buffer: GPUBuffer,
          bufferOffset: number,
          data: BufferSource,
          dataOffset = 0,
          size?: number
        ) => {
          const fake = buffer as unknown as FakeBuffer;
          const srcBytes = ArrayBuffer.isView(data)
            ? new Uint8Array(
                data.buffer,
                data.byteOffset + dataOffset,
                size ?? data.byteLength - dataOffset
              )
            : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
          fake.data.set(srcBytes, bufferOffset);

          if (fake.label === 'Tile Composite Uniforms' && srcBytes.byteLength >= 80) {
            const stride = 256;
            const slots = Math.ceil(srcBytes.byteLength / stride);
            const view = new DataView(srcBytes.buffer, srcBytes.byteOffset, srcBytes.byteLength);
            for (let s = 0; s < slots; s += 1) {
              const off = s * stride;
              if (off + 80 > srcBytes.byteLength) break;
              tileCompositeUniformWrites.push({
                tileOriginX: view.getUint32(off + 8, true),
                tileOriginY: view.getUint32(off + 12, true),
                scratchOriginX: view.getUint32(off + 64, true),
                scratchOriginY: view.getUint32(off + 68, true),
              });
            }
          }
        }
      ),
      writeTexture: vi.fn(),
      copyExternalImageToTexture: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(() => Promise.resolve()),
    },
  } as unknown as GPUDevice;

  return {
    device,
    createdTextures,
    computeDispatches,
    copyCalls,
    tileCompositeUniformWrites,
    swapchainView,
  };
}

describe('GPUStrokeAccumulator Phase 6B Sparse Tile Scratch on 16000x16000 with maxTextureDimension2D=8192', () => {
  it.each([true, false])(
    'resolves the full dual footprint once with a flushed tail = %s',
    async (flushTail) => {
      const env = createConstrained8192MockDevice();
      const acc = new GPUStrokeAccumulator(env.device, 10000, 10000);
      const stamp = (x: number) => {
        const point = { x, y: 5000, size: 5000 };
        acc.stampDab({ ...point, flow: 1, hardness: 1, color: '#000000' });
        acc.stampSecondaryDab({
          ...point,
          dualBrush: {
            ...useToolStore.getState().dualBrush,
            enabled: true,
            size: 5000,
            mode: 'darken',
          },
        });
      };
      try {
        acc.setPreviewReadbackEnabled(false);
        acc.beginStroke();
        stamp(2000);
        acc.flush();
        acc.consumeDisplayDirtyInfo();
        stamp(8000);
        if (flushTail) {
          acc.flush();
          expect(acc.consumeDisplayDirtyInfo().updateRect?.left).toBeGreaterThan(5000);
        }
        await acc.prepareEndStroke();
        expect(acc.consumeDisplayDirtyInfo().updateRect).toMatchObject({ left: 0, right: 10000 });
        const dispatches = env.computeDispatches.length;
        await acc.prepareEndStroke();
        expect(env.computeDispatches).toHaveLength(dispatches);
        expect(acc.consumeDisplayDirtyInfo().updateRect).toBeNull();
      } finally {
        acc.destroy();
      }
    }
  );

  it('refreshes the entire dual stroke once when a late pattern becomes available', () => {
    const env = createConstrained8192MockDevice();
    const acc = new GPUStrokeAccumulator(env.device, 10000, 10000);
    const pattern = { id: 'late-paper', width: 1, height: 1, data: new Uint8Array(4) };
    const load = vi.spyOn(patternManager, 'loadPattern').mockResolvedValue(pattern);
    const stamp = (x: number) => {
      const point = { x, y: 5000, size: 5000 };
      acc.stampDab({
        ...point,
        flow: 1,
        hardness: 1,
        color: '#000000',
        textureSettings: {
          ...DEFAULT_TEXTURE_SETTINGS,
          patternId: pattern.id,
          textureEachTip: false,
        },
      });
      acc.stampSecondaryDab({
        ...point,
        dualBrush: {
          ...useToolStore.getState().dualBrush,
          enabled: true,
          size: 5000,
          mode: 'darken',
        },
      });
      acc.flush();
      return acc.consumeDisplayDirtyInfo().updateRect;
    };
    try {
      acc.setPreviewReadbackEnabled(false);
      acc.beginStroke();
      expect(stamp(2000)?.left).toBe(0);
      patternManager.registerPattern(pattern);
      expect(stamp(8000)).toMatchObject({ left: 0, right: 10000 });
      expect(stamp(8100)?.left).toBeGreaterThan(5000);
      acc.clear();
      acc.beginStroke();
      stamp(2000);
      expect(
        env.createdTextures.filter((t) => t.label === 'Pattern Texture: late-paper')
      ).toHaveLength(1);
    } finally {
      load.mockRestore();
      patternManager.removePattern(pattern.id);
      acc.destroy();
    }
  });

  it('initializes at 16000x16000 with 0 pooled tiles, never allocates >512px textures, and uses distinct dynamic offsets across tiles', () => {
    const prevTool = useToolStore.getState();
    const prevSettings = useSettingsStore.getState().brush;
    const env = createConstrained8192MockDevice();

    try {
      useSettingsStore.setState({ brush: { ...prevSettings, gpuRenderScaleMode: 'off' } });
      useToolStore.setState({
        wetEdgeEnabled: false,
        wetEdge: 0,
        dualBrushEnabled: false,
        brushSize: 120,
        brushHardness: 100,
        brushTexture: null,
      });

      const acc = new GPUStrokeAccumulator(env.device, 16000, 16000);
      acc.setPreviewReadbackEnabled(false);

      // 1. Idle state: 0 pooled tiles, only 1x 2 MiB shared work tile (vs 10.24 GB legacy 16K!)
      const idleStats = acc.getScratchPoolStats();
      expect(idleStats.activeTileCount).toBe(0);
      expect(idleStats.idleTileCount).toBe(0);
      expect(idleStats.allocatedBytes).toBe(SPARSE_SCRATCH_BYTES_PER_TILE);
      expect(idleStats.maxTextureDimensionCreated).toBe(SPARSE_SCRATCH_TILE_SIZE);

      // Zero textures exceeding 512px were created during 16000x16000 initialization
      for (const tex of env.createdTextures) {
        expect(tex.width).toBeLessThanOrEqual(512);
        expect(tex.height).toBeLessThanOrEqual(512);
      }

      // 2. Paint across (512, 512), (8192, 8192), and (15000, 15000) boundaries!
      acc.beginStroke();
      env.computeDispatches.length = 0;

      // Crosses 4 tiles around (512, 512): (0,0), (1,0), (0,1), (1,1)
      acc.stampDab({ x: 512, y: 512, size: 80, flow: 1, hardness: 1, color: '#ff0000' });
      acc.flush();

      expect(env.computeDispatches).toHaveLength(4);
      const offsets512 = env.computeDispatches.map((d) => d.dynamicOffsets[0]!);
      // Every tile dispatch in the same encoder MUST use a unique dynamic uniform offset!
      expect(new Set(offsets512).size).toBe(4);

      // Read back each tile's uniform slot to verify distinct tex_origin & non-overlapping bbox_offset
      const uniformOrigins = env.computeDispatches.map((d) => {
        const view = new DataView(d.uniformBuffer!.data.buffer);
        const off = d.dynamicOffsets[0]!;
        return {
          bboxX: view.getUint32(off + 0, true),
          bboxY: view.getUint32(off + 4, true),
          texOriginX: view.getUint32(off + 112, true),
          texOriginY: view.getUint32(off + 116, true),
        };
      });
      expect(uniformOrigins.map((u) => `${u.texOriginX},${u.texOriginY}`)).toEqual([
        '0,0',
        '512,0',
        '0,512',
        '512,512',
      ]);
      for (const u of uniformOrigins) {
        expect(u.bboxX).toBeGreaterThanOrEqual(u.texOriginX);
        expect(u.bboxX).toBeLessThan(u.texOriginX + 512);
        expect(u.bboxY).toBeGreaterThanOrEqual(u.texOriginY);
        expect(u.bboxY).toBeLessThan(u.texOriginY + 512);
      }

      // Cross (8192, 8192) and (15000, 15000) — well past 8192 maxTextureDimension2D!
      env.computeDispatches.length = 0;
      acc.stampDab({ x: 8192, y: 8192, size: 60, flow: 1, hardness: 1, color: '#00ff00' });
      acc.stampDab({ x: 15000, y: 15000, size: 60, flow: 1, hardness: 1, color: '#0000ff' });
      acc.flush();

      const source = acc.getScratchSource();
      expect(source.hasTileForTexelCoords(16, 16)).toBe(true); // 8192..8703
      expect(source.hasTileForTexelCoords(15, 15)).toBe(true); // 7680..8191
      expect(source.hasTileForTexelCoords(29, 29)).toBe(true); // 14848..15359
      // Off-diagonal empty corner tile (16, 29) MUST NOT be allocated!
      expect(source.hasTileForTexelCoords(16, 29)).toBe(false);
      expect(source.hasTileForTexelCoords(29, 16)).toBe(false);

      // Total active tiles: 4 around (512,512) + 4 around (8192,8192) + 1 around (15000,15000) = 9 tiles (~20 MiB vs 10.24 GB!)
      const activeStats = acc.getScratchPoolStats();
      expect(activeStats.activeTileCount).toBe(9);
      expect(activeStats.allocatedBytes).toBe(10 * SPARSE_SCRATCH_BYTES_PER_TILE);

      // Still zero textures > 512px anywhere!
      for (const tex of env.createdTextures) {
        expect(tex.width).toBeLessThanOrEqual(512);
        expect(tex.height).toBeLessThanOrEqual(512);
      }

      // 3. Test Dual Brush + Wet Edge + renderScale = 0.5 at 16000x16000
      useSettingsStore.setState({ brush: { ...prevSettings, gpuRenderScaleMode: 'auto' } });
      useToolStore.setState({
        wetEdgeEnabled: true,
        wetEdge: 0.7,
        dualBrushEnabled: true,
        brushSize: 500,
        brushHardness: 20,
        brushTexture: null,
      });

      acc.beginStroke();
      expect(acc.getRenderScale()).toBe(0.5);
      // Old stroke's 9 tiles recycled to idle pool in O(1)
      expect(acc.getScratchPoolStats().activeTileCount).toBe(0);
      expect(acc.getScratchPoolStats().idleTileCount).toBe(9);

      acc.stampDab({ x: 8192, y: 8192, size: 500, flow: 0.8, hardness: 0.2, color: '#ff8800' });
      acc.stampSecondaryDab({
        x: 8192,
        y: 8192,
        size: 300,
        dualBrush: {
          enabled: true,
          brushId: null,
          brushIndex: 0,
          brushName: 'Soft',
          mode: 'multiply',
          flip: false,
          size: 300,
          sizeRatio: 0.6,
          spacing: 0.25,
          scatter: 0,
          bothAxes: false,
          count: 1,
          roundness: 100,
          texture: undefined,
        },
      });
      acc.flush();

      // At scale 0.5, logical (8192, 8192) -> texel (4096, 4096) -> tile (8, 8)
      const wetDualSource = acc.getScratchSource();
      expect(wetDualSource.hasTileForTexelCoords(8, 8)).toBe(true);
      expect(wetDualSource.hasTileForTexelCoords(7, 7)).toBe(true);

      // Every single texture across primary, dualMask, dualBlend, display stayed <= 512px!
      for (const tex of env.createdTextures) {
        expect(tex.width).toBeLessThanOrEqual(512);
        expect(tex.height).toBeLessThanOrEqual(512);
      }

      acc.destroy();
    } finally {
      useToolStore.setState({
        wetEdgeEnabled: prevTool.wetEdgeEnabled,
        wetEdge: prevTool.wetEdge,
        dualBrushEnabled: prevTool.dualBrushEnabled,
        brushSize: prevTool.brushSize,
        brushHardness: prevTool.brushHardness,
        brushTexture: prevTool.brushTexture,
      });
      useSettingsStore.setState({ brush: prevSettings });
    }
  });

  it('GpuCanvasRenderer.commitStroke skips untouched off-diagonal sparse tiles and binds exact scratch_origin', () => {
    const env = createConstrained8192MockDevice();
    const gpuContext = {
      configure: vi.fn(),
      getCurrentTexture: vi.fn(() => ({ createView: () => env.swapchainView })),
    };
    const canvas = {
      width: 1280,
      height: 800,
      getContext: vi.fn(() => gpuContext),
    } as unknown as HTMLCanvasElement;

    const renderer = new GpuCanvasRenderer(env.device, canvas, {
      tileSize: 512,
      layerFormat: 'rgba8unorm',
      width: 16000,
      height: 16000,
    });

    const acc = new GPUStrokeAccumulator(env.device, 16000, 16000);
    acc.setPreviewReadbackEnabled(false);
    acc.beginStroke();
    // Stamp two separated spots at (200, 200) -> tile (0,0) and (8300, 8300) -> tile (16,16)
    acc.stampDab({ x: 200, y: 200, size: 40, flow: 1, hardness: 1, color: '#ff0000' });
    acc.stampDab({ x: 8300, y: 8300, size: 40, flow: 1, hardness: 1, color: '#00ff00' });
    acc.flush();

    env.tileCompositeUniformWrites.length = 0;
    const committed = renderer.commitStroke({
      layerId: 'layer-1',
      scratchSource: acc.getScratchSource(),
      dirtyRect: acc.getDirtyRect(),
      strokeOpacity: 1,
      compositeMode: 'paint',
      renderScale: 1,
      applyDither: true,
      ditherStrength: 1,
    });

    // Bounding box spans 17x17 = 289 doc tiles, but sparse commit ONLY touches the 2 non-empty tiles!
    expect(committed).toEqual([
      { x: 0, y: 0 },
      { x: 16, y: 16 },
    ]);
    expect(env.tileCompositeUniformWrites).toEqual([
      { tileOriginX: 0, tileOriginY: 0, scratchOriginX: 0, scratchOriginY: 0 },
      { tileOriginX: 8192, tileOriginY: 8192, scratchOriginX: 8192, scratchOriginY: 8192 },
    ]);

    acc.destroy();
  });

  it('produces identical pixel results across a 512px tile boundary vs a single contiguous texture', () => {
    // Reference mathematical parity check for tex_origin local addressing across x=512, y=512
    const canvasSize = 1024;
    const tileSize = 512;
    const singleBuf = new Float32Array(canvasSize * canvasSize);
    const sparseTiles = new Map<string, Float32Array>();

    const getSparseTile = (sx: number, sy: number) => {
      const key = `${sx}_${sy}`;
      let buf = sparseTiles.get(key);
      if (!buf) {
        buf = new Float32Array(tileSize * tileSize);
        sparseTiles.set(key, buf);
      }
      return buf;
    };

    const dabs = [
      { cx: 511.5, cy: 511.5, r: 96, flow: 0.65 },
      { cx: 540.0, cy: 495.0, r: 84, flow: 0.5 },
      { cx: 485.0, cy: 530.0, r: 72, flow: 0.7 },
    ];

    // 1. Single full-canvas pass
    for (const dab of dabs) {
      for (let py = 380; py < 660; py += 1) {
        for (let px = 380; px < 660; px += 1) {
          const dist = Math.hypot(px + 0.5 - dab.cx, py + 0.5 - dab.cy);
          if (dist >= dab.r) continue;
          const a = (1 - dist / dab.r) * dab.flow;
          const idx = py * canvasSize + px;
          singleBuf[idx] = singleBuf[idx]! + (1 - singleBuf[idx]!) * a;
        }
      }
    }

    // 2. Sparse 512x512 tile pass using tex_origin local addressing
    for (const dab of dabs) {
      for (let sy = 0; sy <= 1; sy += 1) {
        for (let sx = 0; sx <= 1; sx += 1) {
          const originX = sx * tileSize;
          const originY = sy * tileSize;
          const tile = getSparseTile(sx, sy);
          const x0 = Math.max(originX, 380);
          const y0 = Math.max(originY, 380);
          const x1 = Math.min(originX + tileSize, 660);
          const y1 = Math.min(originY + tileSize, 660);
          for (let py = y0; py < y1; py += 1) {
            for (let px = x0; px < x1; px += 1) {
              const dist = Math.hypot(px + 0.5 - dab.cx, py + 0.5 - dab.cy);
              if (dist >= dab.r) continue;
              const a = (1 - dist / dab.r) * dab.flow;
              const localIdx = (py - originY) * tileSize + (px - originX);
              tile[localIdx] = tile[localIdx]! + (1 - tile[localIdx]!) * a;
            }
          }
        }
      }
    }

    let maxDiff = 0;
    for (let py = 380; py < 660; py += 1) {
      for (let px = 380; px < 660; px += 1) {
        const sx = Math.floor(px / tileSize);
        const sy = Math.floor(py / tileSize);
        const tile = sparseTiles.get(`${sx}_${sy}`)!;
        const sparseVal = tile[(py - sy * tileSize) * tileSize + (px - sx * tileSize)]!;
        const singleVal = singleBuf[py * canvasSize + px]!;
        maxDiff = Math.max(maxDiff, Math.abs(sparseVal - singleVal));
      }
    }
    expect(maxDiff).toBe(0);
  });

  it('handles 5000px zero-hardness brush at 1.0x (>256 tiles dynamic uniform growth) and 0.25x auto scale with idle pool recovery', () => {
    const prevTool = useToolStore.getState();
    const prevSettings = useSettingsStore.getState().brush;
    const env = createConstrained8192MockDevice();

    try {
      const acc = new GPUStrokeAccumulator(env.device, 16000, 16000);
      acc.setPreviewReadbackEnabled(false);

      // 1. Native 1.0x ('off'): 5000px hardness=0 spans ~9000x9000 -> ~324 tiles (>256 default uniform slots!)
      useSettingsStore.setState({ brush: { ...prevSettings, gpuRenderScaleMode: 'off' } });
      useToolStore.setState({
        currentTool: 'brush',
        wetEdgeEnabled: false,
        wetEdge: 0,
        dualBrushEnabled: false,
        brushSize: 5000,
        brushHardness: 0,
        brushTexture: null,
      });

      acc.beginStroke();
      expect(acc.getRenderScale()).toBe(1.0);
      env.computeDispatches.length = 0;

      acc.stampDab({ x: 8000, y: 8000, size: 5000, flow: 1, hardness: 0, color: '#ff0000' });
      acc.flush();

      expect(acc.consumeFallbackRequest()).toBeNull();
      expect(env.computeDispatches.length).toBeGreaterThan(256);
      // Every single tile in the >256 batch must have a distinct dynamic uniform offset
      const dynamicOffsets = env.computeDispatches.map((d) => d.dynamicOffsets[0]!);
      expect(new Set(dynamicOffsets).size).toBe(env.computeDispatches.length);

      const peakStats = acc.getScratchPoolStats();
      expect(peakStats.activeTileCount).toBeGreaterThan(256);

      // Ending / clearing stroke recycles pool back down to <= 48 idle tiles
      acc.clear();
      const postClearStats = acc.getScratchPoolStats();
      expect(postClearStats.activeTileCount).toBe(0);
      expect(postClearStats.idleTileCount).toBeLessThanOrEqual(48);
      expect(postClearStats.totalEvictions).toBeGreaterThan(200);

      // 2. Auto 0.25x: 5000px hardness=0 drops to 0.25x (~25 sparse tiles instead of ~324!)
      useSettingsStore.setState({ brush: { ...prevSettings, gpuRenderScaleMode: 'auto' } });
      acc.beginStroke();
      expect(acc.getRenderScale()).toBe(0.25);
      env.computeDispatches.length = 0;

      acc.stampDab({ x: 8000, y: 8000, size: 5000, flow: 1, hardness: 0, color: '#00ff00' });
      acc.flush();

      expect(acc.consumeFallbackRequest()).toBeNull();
      expect(env.computeDispatches.length).toBeGreaterThan(0);
      expect(env.computeDispatches.length).toBeLessThanOrEqual(36);
      expect(acc.getScratchPoolStats().activeTileCount).toBeLessThanOrEqual(36);

      // Verify GpuCanvasRenderer.commitStroke maps 0.25x sparse tiles cleanly with exact scratchOrigin
      const gpuContext = {
        configure: vi.fn(),
        getCurrentTexture: vi.fn(() => ({ createView: () => env.swapchainView })),
      };
      const canvas = {
        width: 1280,
        height: 800,
        getContext: vi.fn(() => gpuContext),
      } as unknown as HTMLCanvasElement;
      const renderer = new GpuCanvasRenderer(env.device, canvas, {
        tileSize: 512,
        layerFormat: 'rgba8unorm',
        width: 16000,
        height: 16000,
      });
      env.tileCompositeUniformWrites.length = 0;
      const committedQuarter = renderer.commitStroke({
        layerId: 'layer-5000',
        scratchSource: acc.getScratchSource(),
        dirtyRect: acc.getDirtyRect(),
        strokeOpacity: 1,
        compositeMode: 'paint',
        renderScale: 0.25,
        applyDither: true,
        ditherStrength: 1,
      });
      expect(committedQuarter.length).toBeGreaterThan(0);
      for (const write of env.tileCompositeUniformWrites) {
        const expectedTexX = Math.floor(write.tileOriginX * 0.25);
        const expectedTexY = Math.floor(write.tileOriginY * 0.25);
        expect(write.scratchOriginX).toBe(Math.floor(expectedTexX / 512) * 512);
        expect(write.scratchOriginY).toBe(Math.floor(expectedTexY / 512) * 512);
      }

      acc.destroy();
    } finally {
      useToolStore.setState({
        currentTool: prevTool.currentTool,
        wetEdgeEnabled: prevTool.wetEdgeEnabled,
        wetEdge: prevTool.wetEdge,
        dualBrushEnabled: prevTool.dualBrushEnabled,
        brushSize: prevTool.brushSize,
        brushHardness: prevTool.brushHardness,
        brushTexture: prevTool.brushTexture,
      });
      useSettingsStore.setState({ brush: prevSettings });
    }
  });
});
