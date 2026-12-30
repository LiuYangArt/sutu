import { describe, expect, it, vi } from 'vitest';
import { GPUStrokeAccumulator } from './GPUStrokeAccumulator';
import { SparseScratchPlane, SparseScratchTilePool } from './resources/SparseScratchPool';

vi.stubGlobal('GPUTextureUsage', {
  RENDER_ATTACHMENT: 1,
  TEXTURE_BINDING: 2,
  STORAGE_BINDING: 4,
  COPY_SRC: 8,
  COPY_DST: 16,
});

type AnyRecord = Record<string, unknown>;

function createMockDeviceForPool() {
  const device = {
    createTexture: vi.fn((desc: { label?: string }) => ({
      label: desc.label ?? 'tex',
      createView: vi.fn(() => ({ label: `view-${desc.label ?? 'tex'}` }) as GPUTextureView),
      destroy: vi.fn(),
    })),
    createCommandEncoder: vi.fn((encoderArgs?: { label?: string }) => ({
      label: encoderArgs?.label ?? 'enc',
      beginRenderPass: vi.fn(() => ({ end: vi.fn() })),
      finish: vi.fn(() => ({ label: encoderArgs?.label ?? 'enc' })),
    })),
    queue: {
      writeTexture: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;
  return device;
}

function createSparsePlanes(device: GPUDevice, width = 512, height = 512) {
  const scratchPool = new SparseScratchTilePool(device);
  const primaryScratch = new SparseScratchPlane(scratchPool, width, height);
  const displayScratch = new SparseScratchPlane(scratchPool, width, height);
  const dualMaskScratch = new SparseScratchPlane(scratchPool, width, height);
  const dualBlendScratch = new SparseScratchPlane(scratchPool, width, height);
  return { scratchPool, primaryScratch, displayScratch, dualMaskScratch, dualBlendScratch };
}

function createBaseMock(): AnyRecord {
  const device = createMockDeviceForPool();
  const planes = createSparsePlanes(device, 512, 512);
  return {
    requestPreviewUpdate: vi.fn(),
    addPendingPreviewRect: vi.fn(),
    shouldUseStrokeLevelPatternPass: vi.fn(() => true),
    submitStrokeLevelPostProcess: vi.fn(() => true),
    applyWetEdgeToDisplay: vi.fn(),
    submitEncoder: vi.fn(),
    dirtyRect: { left: 10, top: 12, right: 80, bottom: 96 },
    currentRenderScale: 1,
    currentSurfaceMode: 'plane',
    currentSkysphereProjection: null,
    currentPatternSettings: null,
    noiseTexture: {} as GPUTexture,
    currentNoiseEnabled: false,
    currentNoiseSize: 100,
    currentNoiseSizeJitter: 0,
    currentNoiseDensityJitter: 0,
    wetEdgeEnabled: false,
    wetEdgeStrength: 0,
    wetEdgeHardness: 0.5,
    dualPostPending: false,
    ...planes,
    patternCache: {
      getTexture: vi.fn(() => null),
    },
    device,
    lastPrimaryBatchRect: null,
    lastPrimaryBatchLabel: null,
    width: 512,
    height: 512,
  };
}

function createDualBlendMock(args: {
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
}): AnyRecord {
  const device = createMockDeviceForPool();
  const planes = createSparsePlanes(device, 512, 512);
  // Seed primaryScratch tile (0,0) so dual blend has an active primary tile to process.
  planes.primaryScratch.getOrAllocateTile(0, 0);

  const mock = Object.create(GPUStrokeAccumulator.prototype) as AnyRecord;
  mock.dualBrushMode = 'multiply';
  mock.dualMaskActive = true;
  mock.currentRenderScale = 1;
  mock.wetEdgeEnabled = args.wetEdgeEnabled;
  mock.wetEdgeStrength = args.wetEdgeStrength;
  mock.strokeMode = 'parametric';
  mock.currentPatternSettings = null;
  mock.strokeLevelPatternPreviewActive = false;
  mock.patternCache = { getTexture: vi.fn(() => null) };
  Object.assign(mock, planes);
  mock.computeDualBlendPipeline = { dispatchTiles: vi.fn() };
  mock.wetEdgePipeline = { dispatchTiles: vi.fn() };
  mock.wetEdgeHardness = 0.5;
  mock.device = device;
  mock.width = 512;
  mock.height = 512;
  mock.dirtyRect = { left: 10, top: 12, right: 80, bottom: 96 };
  mock.dualDirtyRect = { left: 0, top: 0, right: 0, bottom: 0 };
  mock.submitHistory = [];
  mock.diagnosticEvents = [];
  mock.lastSubmitLabel = null;
  mock.lastSubmitAtMs = null;
  mock.requestPreviewUpdate = vi.fn();
  return mock;
}

describe('GPUStrokeAccumulator texture post-process scheduling regression', () => {
  it.each([
    ['darken', false, 0],
    ['multiply', false, 0],
    ['colorBurn', false, 0],
    ['linearBurn', false, 0],
    ['darken', true, 1],
    ['overlay', false, 1],
    ['colorDodge', false, 1],
    ['hardMix', false, 1],
    ['linearHeight', false, 1],
  ] as const)('unmasked tiles in %s with wet edge %s allocate %i outputs', (mode, wet, count) => {
    const mock = createDualBlendMock({ wetEdgeEnabled: wet, wetEdgeStrength: wet ? 1 : 0 });
    mock.dualBrushMode = mode;
    (
      GPUStrokeAccumulator.prototype as unknown as { applyDualBlend: () => void }
    ).applyDualBlend.call(mock);
    expect((mock.dualBlendScratch as SparseScratchPlane).getTileCount()).toBe(count);
  });

  it('applyDualBlend: should use prototype pattern-pass host contract without throwing', () => {
    const mock = createDualBlendMock({
      wetEdgeEnabled: false,
      wetEdgeStrength: 0,
    });

    expect(() => {
      (
        GPUStrokeAccumulator.prototype as unknown as {
          applyDualBlend: () => void;
        }
      ).applyDualBlend.call(mock);
    }).not.toThrow();
    expect(
      (mock.computeDualBlendPipeline as { dispatchTiles: ReturnType<typeof vi.fn> }).dispatchTiles
    ).toHaveBeenCalledTimes(1);
    expect(mock.requestPreviewUpdate).toHaveBeenCalledWith(null);
    expect(mock.lastSubmitLabel).toBe('Dual Blend Encoder');
  });

  it('applyDualBlend: wet edge path should not require missing debug hooks', () => {
    const mock = createDualBlendMock({
      wetEdgeEnabled: true,
      wetEdgeStrength: 0.8,
    });

    expect(() => {
      (
        GPUStrokeAccumulator.prototype as unknown as {
          applyDualBlend: () => void;
        }
      ).applyDualBlend.call(mock);
    }).not.toThrow();
    expect(
      (mock.wetEdgePipeline as { dispatchTiles: ReturnType<typeof vi.fn> }).dispatchTiles
    ).toHaveBeenCalledTimes(1);
    expect(mock.lastSubmitLabel).toBe('Dual Blend Encoder');
  });

  it('flushBatch: should preserve host this binding for finalize callbacks', () => {
    const mock = createBaseMock();
    const events: string[] = [];
    mock.boundSubmitLog = [];
    mock.boundPreviewLog = [];
    mock.instanceBuffer = {
      count: 1,
      getDabsData: vi.fn(() => [{ id: 1 }]),
      getBoundingBox: vi.fn(() => ({ x: 10, y: 12, width: 70, height: 84 })),
      flush: vi.fn(),
    };
    mock.computeBrushPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.submitStrokeLevelPostProcess = vi.fn(() => true);
    mock.submitEncoder = function submitEncoder(
      this: AnyRecord,
      encoder: { label: string },
      label: string
    ) {
      (this.boundSubmitLog as string[]).push(label);
      events.push(`submit-${encoder.label}`);
    };
    mock.requestPreviewUpdate = function requestPreviewUpdate(this: AnyRecord, rect: unknown) {
      (this.boundPreviewLog as unknown[]).push(rect);
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as { flushBatch: (deferPost?: boolean) => boolean }
    ).flushBatch.call(mock, false);

    expect(ok).toBe(true);
    expect(mock.boundSubmitLog).toEqual(['Brush Batch Encoder']);
    expect(mock.boundPreviewLog).toEqual([mock.lastPrimaryBatchRect]);
    expect(events).toEqual(['submit-Brush Batch Encoder']);
  });

  it('flushBatch: dual off + stroke-level texture should submit main pass then post pass', () => {
    const mock = createBaseMock();
    const dabs = [{ id: 1 }];
    const events: string[] = [];

    mock.instanceBuffer = {
      count: 1,
      getDabsData: vi.fn(() => dabs),
      getBoundingBox: vi.fn(() => ({ x: 10, y: 12, width: 70, height: 84 })),
      flush: vi.fn(),
    };
    mock.computeBrushPipeline = {
      dispatchSparseTiles: vi.fn(() => {
        events.push('dispatch-main');
        return true;
      }),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.submitEncoder = vi.fn((encoder: { label: string }) => {
      events.push(`submit-${encoder.label}`);
    });
    mock.submitStrokeLevelPostProcess = vi.fn(() => {
      events.push('submit-post-helper');
      return true;
    });

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as { flushBatch: (deferPost?: boolean) => boolean }
    ).flushBatch.call(mock, false);

    expect(ok).toBe(true);
    expect(mock.submitStrokeLevelPostProcess).toHaveBeenCalledTimes(1);
    expect(mock.submitEncoder).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['dispatch-main', 'submit-Brush Batch Encoder', 'submit-post-helper']);
    expect(mock.requestPreviewUpdate).toHaveBeenCalledTimes(1);
    expect(mock.dualPostPending).toBe(false);
  });

  it('flushBatch: dual on (deferPost) should skip stroke-level post and mark dualPostPending', () => {
    const mock = createBaseMock();
    mock.instanceBuffer = {
      count: 1,
      getDabsData: vi.fn(() => [{ id: 1 }]),
      getBoundingBox: vi.fn(() => ({ x: 10, y: 12, width: 70, height: 84 })),
      flush: vi.fn(),
    };
    mock.computeBrushPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as { flushBatch: (deferPost?: boolean) => boolean }
    ).flushBatch.call(mock, true);

    expect(ok).toBe(true);
    expect(mock.submitStrokeLevelPostProcess).not.toHaveBeenCalled();
    expect(mock.dualPostPending).toBe(true);
    expect(mock.addPendingPreviewRect).toHaveBeenCalledTimes(1);
  });

  it('flushTextureBatch: skysphere texture brush uses projective sparse dispatch', () => {
    const mock = createBaseMock();
    const brushTexture = {
      texture: { label: 'brush-tex' } as GPUTexture,
      view: {} as GPUTextureView,
      width: 64,
      height: 64,
    };
    const textureDabs = [
      {
        x: 256,
        y: 256,
        size: 32,
        roundness: 1,
        angle: 0,
        r: 0,
        g: 0,
        b: 0,
        dabOpacity: 1,
        flow: 1,
        texWidth: 64,
        texHeight: 64,
      },
    ];
    mock.currentSurfaceMode = 'skysphere3d';
    mock.currentSkysphereProjection = {
      angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
      documentWidth: 512,
      documentHeight: 512,
      surfaceWidth: 512,
      surfaceHeight: 512,
    };
    mock.textureInstanceBuffer = {
      count: textureDabs.length,
      getDabsData: vi.fn(() => textureDabs),
      flush: vi.fn(),
      clear: vi.fn(),
    };
    mock.textureAtlas = {
      getCurrentTexture: vi.fn(() => brushTexture),
    };
    const texturePipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.computeTextureBrushPipeline = texturePipeline;

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushTextureBatch: (deferPost?: boolean) => boolean;
      }
    ).flushTextureBatch.call(mock, false);

    expect(ok).toBe(true);
    expect(texturePipeline.dispatchSparseTiles).not.toHaveBeenCalled();
    expect(texturePipeline.dispatchProjectiveSparseTiles).toHaveBeenCalledWith(
      expect.anything(),
      brushTexture,
      textureDabs,
      mock.currentSkysphereProjection,
      expect.any(Function),
      null,
      null,
      mock.noiseTexture,
      false,
      1,
      expect.any(Number),
      expect.any(Number),
      expect.any(Number)
    );
  });

  it('flushSecondaryBatches: skysphere dual mask uses projective sparse dispatch', () => {
    const mock = createBaseMock();
    const secondaryDabs = [
      {
        x: 256,
        y: 256,
        size: 16,
        hardness: 1,
        r: 1,
        g: 1,
        b: 1,
        dabOpacity: 1,
        flow: 1,
        roundness: 1,
        angleCos: 1,
        angleSin: 0,
      },
    ];
    mock.currentSurfaceMode = 'skysphere3d';
    mock.currentSkysphereProjection = {
      angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
      documentWidth: 512,
      documentHeight: 512,
      surfaceWidth: 512,
      surfaceHeight: 512,
    };
    mock.secondaryInstanceBuffer = {
      count: secondaryDabs.length,
      getDabsData: vi.fn(() => secondaryDabs),
      clear: vi.fn(),
    };
    mock.secondaryTextureInstanceBuffer = {
      count: 0,
      getDabsData: vi.fn(() => []),
      clear: vi.fn(),
    };
    const dualMaskPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.computeDualMaskPipeline = dualMaskPipeline;
    mock.computeDualTextureMaskPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.dualMaskCopyCount = 0;
    mock.dualMaskCopyPixels = 0;
    mock.diagDualMaskCopyCount = 0;
    mock.diagDualMaskCopyPixels = 0;
    mock.lastDualBatchRect = null;
    mock.lastDualBatchLabel = null;
    mock.fallbackRequest = null;
    mock.pushDiagnosticEvent = vi.fn();
    mock.shouldLogUploadDebug = vi.fn(() => false);
    mock.requestCpuFallback = vi.fn();

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushSecondaryBatches: () => boolean;
      }
    ).flushSecondaryBatches.call(mock);

    expect(ok).toBe(true);
    expect(dualMaskPipeline.dispatchSparseTiles).not.toHaveBeenCalled();
    expect(dualMaskPipeline.dispatchProjectiveSparseTiles).toHaveBeenCalledWith(
      expect.anything(),
      secondaryDabs,
      mock.currentSkysphereProjection,
      expect.any(Function)
    );
  });

  it('flushSecondaryBatches: skysphere dual texture mask uses projective sparse dispatch', () => {
    const mock = createBaseMock();
    const secondaryTextureDabs = [
      {
        x: 256,
        y: 256,
        size: 32,
        roundness: 1,
        angle: 0,
        r: 1,
        g: 1,
        b: 1,
        dabOpacity: 1,
        flow: 1,
        texWidth: 64,
        texHeight: 64,
      },
    ];
    const brushTexture = { label: 'dual-brush' } as GPUTexture;
    mock.currentSurfaceMode = 'skysphere3d';
    mock.currentSkysphereProjection = {
      angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
      documentWidth: 512,
      documentHeight: 512,
      surfaceWidth: 512,
      surfaceHeight: 512,
    };
    mock.secondaryInstanceBuffer = {
      count: 0,
      getDabsData: vi.fn(() => []),
      clear: vi.fn(),
    };
    mock.secondaryTextureInstanceBuffer = {
      count: secondaryTextureDabs.length,
      getDabsData: vi.fn(() => secondaryTextureDabs),
      clear: vi.fn(),
    };
    mock.dualTextureAtlas = {
      getCurrentTexture: vi.fn(() => ({ texture: brushTexture })),
    };
    const dualTexturePipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.computeDualMaskPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.computeDualTextureMaskPipeline = dualTexturePipeline;
    mock.dualMaskCopyCount = 0;
    mock.dualMaskCopyPixels = 0;
    mock.diagDualMaskCopyCount = 0;
    mock.diagDualMaskCopyPixels = 0;
    mock.lastDualBatchRect = null;
    mock.lastDualBatchLabel = null;
    mock.fallbackRequest = null;
    mock.pushDiagnosticEvent = vi.fn();
    mock.shouldLogUploadDebug = vi.fn(() => false);
    mock.requestCpuFallback = vi.fn();

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushSecondaryBatches: () => boolean;
      }
    ).flushSecondaryBatches.call(mock);

    expect(ok).toBe(true);
    expect(dualTexturePipeline.dispatchSparseTiles).not.toHaveBeenCalled();
    expect(dualTexturePipeline.dispatchProjectiveSparseTiles).toHaveBeenCalledWith(
      expect.anything(),
      brushTexture,
      secondaryTextureDabs,
      mock.currentSkysphereProjection,
      expect.any(Function)
    );
  });

  it('flushTextureBatch: dual off + stroke-level texture should pass brushTexture to post helper', () => {
    const mock = createBaseMock();
    const brushTexture = {
      texture: { label: 'brush-tex' } as GPUTexture,
      view: {} as GPUTextureView,
      width: 64,
      height: 64,
    };
    mock.textureInstanceBuffer = {
      count: 1,
      getDabsData: vi.fn(() => [{ id: 1 }]),
      flush: vi.fn(),
      clear: vi.fn(),
    };
    mock.textureAtlas = {
      getCurrentTexture: vi.fn(() => brushTexture),
    };
    mock.computeTextureBrushPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushTextureBatch: (deferPost?: boolean) => boolean;
      }
    ).flushTextureBatch.call(mock, false);

    expect(ok).toBe(true);
    expect(mock.submitStrokeLevelPostProcess).toHaveBeenCalledTimes(1);
    expect(mock.submitStrokeLevelPostProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        brushTexture,
        runPostProcessPass: true,
        context: 'primary-texture',
      })
    );
    expect(mock.requestPreviewUpdate).toHaveBeenCalledTimes(1);
  });

  it('flushTextureBatch: dual on (deferPost) should skip stroke-level post and mark dualPostPending', () => {
    const mock = createBaseMock();
    const brushTexture = {
      texture: { label: 'brush-tex' } as GPUTexture,
      view: {} as GPUTextureView,
      width: 64,
      height: 64,
    };
    mock.textureInstanceBuffer = {
      count: 1,
      getDabsData: vi.fn(() => [{ id: 1 }]),
      flush: vi.fn(),
      clear: vi.fn(),
    };
    mock.textureAtlas = {
      getCurrentTexture: vi.fn(() => brushTexture),
    };
    mock.computeTextureBrushPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushTextureBatch: (deferPost?: boolean) => boolean;
      }
    ).flushTextureBatch.call(mock, true);

    expect(ok).toBe(true);
    expect(mock.submitStrokeLevelPostProcess).not.toHaveBeenCalled();
    expect(mock.dualPostPending).toBe(true);
    expect(mock.addPendingPreviewRect).toHaveBeenCalledTimes(1);
  });

  it('flushTextureBatch: should preserve host this binding for finalize callbacks', () => {
    const mock = createBaseMock();
    const brushTexture = {
      texture: { label: 'brush-tex' } as GPUTexture,
      view: {} as GPUTextureView,
      width: 64,
      height: 64,
    };
    mock.boundSubmitLog = [];
    mock.boundPendingRectLog = [];
    mock.textureInstanceBuffer = {
      count: 1,
      getDabsData: vi.fn(() => [{ id: 1 }]),
      flush: vi.fn(),
      clear: vi.fn(),
    };
    mock.textureAtlas = {
      getCurrentTexture: vi.fn(() => brushTexture),
    };
    mock.computeTextureBrushPipeline = {
      dispatchSparseTiles: vi.fn(() => true),
      dispatchProjectiveSparseTiles: vi.fn(() => true),
    };
    mock.submitStrokeLevelPostProcess = vi.fn(() => true);
    mock.submitEncoder = function submitEncoder(
      this: AnyRecord,
      _encoder: { label: string },
      label: string
    ) {
      (this.boundSubmitLog as string[]).push(label);
    };
    mock.addPendingPreviewRect = function addPendingPreviewRect(this: AnyRecord, rect: unknown) {
      (this.boundPendingRectLog as unknown[]).push(rect);
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushTextureBatch: (deferPost?: boolean) => boolean;
      }
    ).flushTextureBatch.call(mock, true);

    expect(ok).toBe(true);
    expect(mock.boundSubmitLog).toEqual(['Texture Brush Batch Encoder']);
    expect(mock.boundPendingRectLog).toEqual([mock.lastPrimaryBatchRect]);
  });
});
