import { FanBrushAccumulatorExtension } from './fanBrush/fanBrushAccumulatorHost';

const lassoPipelineState = vi.hoisted(() => ({
  constructor: vi.fn(),
  destroy: vi.fn(),
}));
const clipPipelineState = vi.hoisted(() => ({
  constructor: vi.fn(),
  destroy: vi.fn(),
  resetSession: vi.fn(),
  resize: vi.fn(),
  presentable: null as GPUTexture | null,
}));
const renderLassoTexture = vi.hoisted(() => vi.fn());

vi.mock('./lassoStroke/LassoTextureStrokePipeline', () => ({
  LassoTextureStrokePipeline: class {
    constructor() {
      lassoPipelineState.constructor();
    }

    destroy(): void {
      lassoPipelineState.destroy();
    }
  },
}));

vi.mock('./lassoStroke/LassoTextureClipPipeline', () => ({
  LassoTextureClipPipeline: class {
    constructor() {
      clipPipelineState.constructor();
    }

    getPresentableTexture(): GPUTexture | null {
      return clipPipelineState.presentable;
    }

    resetSession(): void {
      clipPipelineState.resetSession();
    }

    resize(): void {
      clipPipelineState.resize();
    }

    destroy(): void {
      clipPipelineState.destroy();
    }
  },
}));

vi.mock('./lassoStroke/renderLassoTextureToAccumulator', () => ({
  renderLassoTextureToAccumulator: renderLassoTexture,
}));

import { LassoStrokeAccumulatorExtension } from './lassoStroke/lassoStrokeAccumulatorExtension';

const BASE_SETTINGS = {
  color: '#000000',
  opacity: 1,
  size: 20,
  jitter: 0.44,
  colorStroke: 1,
  strokeTime: 1,
  texture: { id: 'radial-grain', maskUrl: '/mask.png', colorNoiseUrl: '/noise.png' } as const,
};

describe('optional stroke accumulator extensions', () => {
  it('does not allocate optional GPU pipelines until their tools are used', () => {
    const device = {
      createShaderModule: vi.fn(),
      createRenderPipeline: vi.fn(),
    } as unknown as GPUDevice;
    const host = {
      pingPongBuffer: {
        format: 'rgba16float' as GPUTextureFormat,
      },
    };

    const fanBrush = new FanBrushAccumulatorExtension(device, 'rgba16float', host);
    const lassoStroke = new LassoStrokeAccumulatorExtension(device, host as never);

    expect(device.createShaderModule).not.toHaveBeenCalled();
    expect(device.createRenderPipeline).not.toHaveBeenCalled();
    expect(lassoPipelineState.constructor).not.toHaveBeenCalled();
    expect(clipPipelineState.constructor).not.toHaveBeenCalled();

    fanBrush.destroy();
    lassoStroke.destroy();

    expect(device.createShaderModule).not.toHaveBeenCalled();
    expect(device.createRenderPipeline).not.toHaveBeenCalled();
    expect(lassoPipelineState.constructor).not.toHaveBeenCalled();
    expect(clipPipelineState.constructor).not.toHaveBeenCalled();
  });

  it('keeps clipping resources lazy and exposes clipped output only for the enabled mode', () => {
    const device = {} as GPUDevice;
    const host = { pingPongBuffer: { format: 'rgba16float' as GPUTextureFormat } };
    const extension = new LassoStrokeAccumulatorExtension(device, host as never);
    const points = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 0, y: 10 },
    ];

    extension.render(points, { ...BASE_SETTINGS, constrainToLasso: false });
    expect(clipPipelineState.constructor).not.toHaveBeenCalled();
    expect(renderLassoTexture.mock.calls[0]?.[4]).toBeNull();

    extension.render(points, { ...BASE_SETTINGS, constrainToLasso: true });
    expect(clipPipelineState.constructor).toHaveBeenCalledTimes(1);
    expect(renderLassoTexture.mock.calls[1]?.[4]).not.toBeNull();

    const clipped = { label: 'clipped' } as GPUTexture;
    clipPipelineState.presentable = clipped;
    expect(extension.getPresentableTexture()).toBe(clipped);
    extension.resetSession();
    extension.resize();
    extension.destroy();
    expect(clipPipelineState.resetSession).toHaveBeenCalledTimes(1);
    expect(clipPipelineState.resize).toHaveBeenCalledTimes(1);
    expect(clipPipelineState.destroy).toHaveBeenCalledTimes(1);
  });
});
