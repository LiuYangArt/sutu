import { FanBrushAccumulatorExtension } from './fanBrush/fanBrushAccumulatorHost';

const lassoPipelineState = vi.hoisted(() => ({
  constructor: vi.fn(),
  destroy: vi.fn(),
}));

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

vi.mock('./lassoStroke/renderLassoTextureToAccumulator', () => ({
  renderLassoTextureToAccumulator: vi.fn(),
}));

import { LassoStrokeAccumulatorExtension } from './lassoStroke/lassoStrokeAccumulatorExtension';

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

    fanBrush.destroy();
    lassoStroke.destroy();

    expect(device.createShaderModule).not.toHaveBeenCalled();
    expect(device.createRenderPipeline).not.toHaveBeenCalled();
    expect(lassoPipelineState.constructor).not.toHaveBeenCalled();
  });
});
