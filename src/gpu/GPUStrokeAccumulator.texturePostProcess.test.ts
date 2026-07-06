import { describe, expect, it, vi } from 'vitest';
import { GPUStrokeAccumulator } from './GPUStrokeAccumulator';

type AnyRecord = Record<string, unknown>;

function createBaseMock(): AnyRecord {
  return {
    cpuTimer: {
      start: vi.fn(),
      stop: vi.fn(() => 1),
    },
    profiler: {
      resolveTimestamps: vi.fn(() => Promise.resolve()),
      recordFrame: vi.fn(),
    },
    requestPreviewUpdate: vi.fn(),
    addPendingPreviewRect: vi.fn(),
    rectFromBbox: vi.fn((bbox: unknown) => bbox),
    shouldUseStrokeLevelPatternPass: vi.fn(() => true),
    submitStrokeLevelPostProcess: vi.fn(() => true),
    applyWetEdgeToDisplay: vi.fn(),
    submitEncoder: vi.fn(),
    dirtyRect: { left: 10, top: 12, right: 80, bottom: 96 },
    currentRenderScale: 1,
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
    dualBlendTexture: { label: 'dual-blend' } as GPUTexture,
    pingPongBuffer: {
      source: { label: 'pp-src' } as GPUTexture,
      dest: { label: 'pp-dst' } as GPUTexture,
      display: { label: 'pp-display' } as GPUTexture,
      textureWidth: 512,
      textureHeight: 512,
      copyRect: vi.fn(),
      swap: vi.fn(),
    },
    patternCache: {
      getTexture: vi.fn(() => null),
    },
    device: {
      createCommandEncoder: vi.fn((args: { label: string }) => ({ label: args.label })),
    },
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
  const mock = Object.create(GPUStrokeAccumulator.prototype) as AnyRecord;
  mock.dualBrushMode = 'multiply';
  mock.dualMaskActive = true;
  mock.currentRenderScale = 1;
  mock.wetEdgeEnabled = args.wetEdgeEnabled;
  mock.wetEdgeStrength = args.wetEdgeStrength;
  mock.strokeMode = 'parametric';
  mock.currentPatternSettings = null;
  mock.strokeLevelPatternPreviewActive = false;
  mock.patternCache = {
    getTexture: vi.fn(() => null),
  };
  mock.pingPongBuffer = {
    textureWidth: 512,
    textureHeight: 512,
    source: { label: 'pp-src' } as GPUTexture,
    display: { label: 'pp-display' } as GPUTexture,
  };
  mock.dualMaskBuffer = {
    source: { label: 'dual-src' } as GPUTexture,
  };
  mock.dualBlendTexture = { label: 'dual-blend' } as GPUTexture;
  mock.computeDualBlendPipeline = {
    dispatch: vi.fn(),
  };
  mock.wetEdgePipeline = {
    dispatch: vi.fn(),
  };
  mock.wetEdgeHardness = 0.5;
  mock.device = {
    createCommandEncoder: vi.fn((encoderArgs: { label: string }) => ({
      label: encoderArgs.label,
      finish: () => ({ label: encoderArgs.label }),
    })),
    queue: {
      submit: vi.fn(),
    },
  };
  mock.dirtyRect = { left: 10, top: 12, right: 80, bottom: 96 };
  mock.dualDirtyRect = { left: 0, top: 0, right: 0, bottom: 0 };
  mock.submitHistory = [];
  mock.diagnosticEvents = [];
  mock.lastSubmitLabel = null;
  mock.lastSubmitAtMs = null;
  mock.requestPreviewUpdate = vi.fn();
  mock.profiler = {
    resolveTimestamps: vi.fn(() => Promise.resolve()),
    recordFrame: vi.fn(),
  };
  return mock;
}

describe('GPUStrokeAccumulator texture post-process scheduling regression', () => {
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
      (mock.computeDualBlendPipeline as { dispatch: ReturnType<typeof vi.fn> }).dispatch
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
      (mock.wetEdgePipeline as { dispatch: ReturnType<typeof vi.fn> }).dispatch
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
      getBoundingBox: vi.fn(() => ({ left: 10, top: 12, right: 80, bottom: 96 })),
      flush: vi.fn(),
    };
    mock.computeBrushPipeline = {
      dispatch: vi.fn(() => true),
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
      getBoundingBox: vi.fn(() => ({ left: 10, top: 12, right: 80, bottom: 96 })),
      flush: vi.fn(),
    };
    mock.computeBrushPipeline = {
      dispatch: vi.fn(() => {
        events.push('dispatch-main');
        return true;
      }),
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
      getBoundingBox: vi.fn(() => ({ left: 10, top: 12, right: 80, bottom: 96 })),
      flush: vi.fn(),
    };
    mock.computeBrushPipeline = {
      dispatch: vi.fn(() => true),
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as { flushBatch: (deferPost?: boolean) => boolean }
    ).flushBatch.call(mock, true);

    expect(ok).toBe(true);
    expect(mock.submitStrokeLevelPostProcess).not.toHaveBeenCalled();
    expect(mock.dualPostPending).toBe(true);
    expect(mock.addPendingPreviewRect).toHaveBeenCalledTimes(1);
  });

  it('flushTextureBatch: skysphere texture brush uses projective dispatch', () => {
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
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
    };
    mock.computeTextureBrushPipeline = texturePipeline;
    const pingPongBuffer = mock.pingPongBuffer as {
      source: GPUTexture;
      dest: GPUTexture;
    };

    const ok = (
      GPUStrokeAccumulator.prototype as unknown as {
        flushTextureBatch: (deferPost?: boolean) => boolean;
      }
    ).flushTextureBatch.call(mock, false);

    expect(ok).toBe(true);
    expect(texturePipeline.dispatch).not.toHaveBeenCalled();
    expect(texturePipeline.dispatchProjective).toHaveBeenCalledWith(
      expect.anything(),
      pingPongBuffer.source,
      pingPongBuffer.dest,
      brushTexture,
      textureDabs,
      mock.currentSkysphereProjection,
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

  it('flushSecondaryBatches: skysphere dual mask uses projective dispatch', () => {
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
    mock.dualMaskBuffer = {
      textureWidth: 512,
      textureHeight: 512,
      source: { label: 'dual-src' } as GPUTexture,
      dest: { label: 'dual-dst' } as GPUTexture,
      copySourceToDest: vi.fn(),
      swap: vi.fn(),
    };
    const dualMaskBuffer = mock.dualMaskBuffer as { source: GPUTexture; dest: GPUTexture };
    const dualMaskPipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
    };
    mock.computeDualMaskPipeline = dualMaskPipeline;
    mock.computeDualTextureMaskPipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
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
    expect(dualMaskPipeline.dispatch).not.toHaveBeenCalled();
    expect(dualMaskPipeline.dispatchProjective).toHaveBeenCalledWith(
      expect.anything(),
      dualMaskBuffer.source,
      dualMaskBuffer.dest,
      secondaryDabs,
      mock.currentSkysphereProjection
    );
  });

  it('flushSecondaryBatches: skysphere dual texture mask uses projective dispatch', () => {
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
    mock.dualMaskBuffer = {
      textureWidth: 512,
      textureHeight: 512,
      source: { label: 'dual-src' } as GPUTexture,
      dest: { label: 'dual-dst' } as GPUTexture,
      copySourceToDest: vi.fn(),
      swap: vi.fn(),
    };
    const dualMaskBuffer = mock.dualMaskBuffer as { source: GPUTexture; dest: GPUTexture };
    mock.dualTextureAtlas = {
      getCurrentTexture: vi.fn(() => ({ texture: brushTexture })),
    };
    const dualTexturePipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
    };
    mock.computeDualMaskPipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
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
    expect(dualTexturePipeline.dispatch).not.toHaveBeenCalled();
    expect(dualTexturePipeline.dispatchProjective).toHaveBeenCalledWith(
      expect.anything(),
      dualMaskBuffer.source,
      dualMaskBuffer.dest,
      brushTexture,
      secondaryTextureDabs,
      mock.currentSkysphereProjection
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
    mock.computeTextureDabsBoundingBox = vi.fn(() => ({
      left: 10,
      top: 12,
      right: 80,
      bottom: 96,
    }));
    mock.computeTextureBrushPipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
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
    mock.computeTextureDabsBoundingBox = vi.fn(() => ({
      left: 10,
      top: 12,
      right: 80,
      bottom: 96,
    }));
    mock.computeTextureBrushPipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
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
    mock.computeTextureDabsBoundingBox = vi.fn(() => ({
      left: 10,
      top: 12,
      right: 80,
      bottom: 96,
    }));
    mock.computeTextureBrushPipeline = {
      dispatch: vi.fn(() => true),
      dispatchProjective: vi.fn(() => true),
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
