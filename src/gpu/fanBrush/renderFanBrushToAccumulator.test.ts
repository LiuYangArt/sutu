import { describe, expect, it, vi } from 'vitest';
import { renderFanBrushToAccumulator } from './renderFanBrushToAccumulator';

describe('fan brush accumulator rendering', () => {
  it('passes clear targets into the same pipeline render', () => {
    const clearTargets = [{}, {}, {}] as GPUTexture[];
    const target = {} as GPUTexture;
    const pipeline = { render: vi.fn() };
    const host = {
      active: true,
      fanBrushActive: false,
      width: 100,
      height: 100,
      device: {} as GPUDevice,
      pingPongBuffer: { source: target, getClearTargets: () => clearTargets },
      beginStroke: vi.fn(),
      expandDirtyRectForRect: vi.fn(),
      requestPreviewUpdate: vi.fn(),
    };
    const points = [
      { x: 10, y: 10, pressure: 1, index: 0 },
      { x: 20, y: 20, pressure: 1, index: 1 },
      { x: 30, y: 20, pressure: 1, index: 2 },
    ];
    renderFanBrushToAccumulator(host, pipeline as never, points, {} as never);
    expect(pipeline.render).toHaveBeenCalledOnce();
    expect(pipeline.render.mock.calls[0]?.[5]).toBe(clearTargets);
  });
});
