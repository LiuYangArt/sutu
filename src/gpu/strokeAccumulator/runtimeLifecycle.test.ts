import { resizeStrokeAccumulator } from './runtimeLifecycle';

describe('resizeStrokeAccumulator', () => {
  it('defers optional dual texture resize until dual brush is enabled', () => {
    const host = {
      width: 1920,
      height: 1080,
      currentRenderScale: 1,
      device: { limits: { maxBufferSize: 268_435_456 } },
      pingPongBuffer: { resize: vi.fn(), textureWidth: 4000, textureHeight: 4000 },
      dualMaskBuffer: { resize: vi.fn(), textureWidth: 1920, textureHeight: 1080 },
      computeBrushPipeline: { updateCanvasSize: vi.fn() },
      computeTextureBrushPipeline: { updateCanvasSize: vi.fn() },
      wetEdgePipeline: { updateCanvasSize: vi.fn() },
      computeDualMaskPipeline: { updateCanvasSize: vi.fn() },
      computeDualTextureMaskPipeline: { updateCanvasSize: vi.fn() },
      computeDualBlendPipeline: { updateCanvasSize: vi.fn() },
      previewCanvas: document.createElement('canvas'),
      recreateReadbackBuffers: vi.fn(),
      recreateDualBlendTexture: vi.fn(),
      dualResourcesMatchCanvas: true,
      instanceBuffer: { clear: vi.fn() },
      textureInstanceBuffer: { clear: vi.fn() },
      secondaryInstanceBuffer: { clear: vi.fn() },
      secondaryTextureInstanceBuffer: { clear: vi.fn() },
      patternCache: { update: vi.fn() },
      previewCtx: { clearRect: vi.fn() },
    };

    resizeStrokeAccumulator(host, 4000, 4000);

    expect(host.pingPongBuffer.resize).toHaveBeenCalledWith(4000, 4000, 0.5);
    expect(host.dualMaskBuffer.resize).not.toHaveBeenCalled();
    expect(host.recreateDualBlendTexture).not.toHaveBeenCalled();
    expect(host.dualResourcesMatchCanvas).toBe(false);
  });
});
