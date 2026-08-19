import { initializeStrokeAccumulatorPresentableTextures } from './startup';

describe('initializeStrokeAccumulatorPresentableTextures', () => {
  it('does not initialize optional full-canvas textures for a large default canvas', () => {
    const finish = vi.fn(() => ({ commandBuffer: true }));
    const device = {
      limits: { maxBufferSize: 268_435_456 },
      createCommandEncoder: vi.fn(() => ({ finish })),
      queue: { submit: vi.fn() },
    } as unknown as GPUDevice;
    const pingPongBuffer = {
      clear: vi.fn(),
      source: {},
    };
    const dualMaskBuffer = {
      clear: vi.fn(),
      source: {},
    };
    const computeDualBlendPipeline = { dispatch: vi.fn() };
    const pushDiagnosticEvent = vi.fn();

    initializeStrokeAccumulatorPresentableTextures({
      device,
      width: 4000,
      height: 4000,
      currentRenderScale: 1,
      pingPongBuffer: pingPongBuffer as never,
      dualMaskBuffer: dualMaskBuffer as never,
      dualBlendTexture: {} as GPUTexture,
      computeDualBlendPipeline: computeDualBlendPipeline as never,
      prewarmDualMaskCompute: vi.fn(),
      prewarmDualReadback: vi.fn(),
      pushDiagnosticEvent,
    });

    expect(pingPongBuffer.clear).toHaveBeenCalledOnce();
    expect(dualMaskBuffer.clear).not.toHaveBeenCalled();
    expect(computeDualBlendPipeline.dispatch).not.toHaveBeenCalled();
    expect(pushDiagnosticEvent).toHaveBeenCalledWith(
      'startup-dual-prewarm-skipped',
      expect.objectContaining({ width: 4000, height: 4000 })
    );
  });
});
