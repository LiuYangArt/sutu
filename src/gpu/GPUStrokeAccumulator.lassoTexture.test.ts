import { describe, expect, it, vi } from 'vitest';
import { GPUStrokeAccumulator } from './GPUStrokeAccumulator';

describe('GPUStrokeAccumulator Lasso Texture output', () => {
  it('uses the clipped texture for preview and commit when the mode is active', () => {
    const clipped = { label: 'lasso-clipped' } as GPUTexture;
    const raw = { label: 'lasso-raw' } as GPUTexture;
    const accumulator = Object.create(GPUStrokeAccumulator.prototype) as Record<string, unknown>;
    accumulator.lassoStroke = { getPresentableTexture: vi.fn(() => clipped) };
    accumulator.fanBrushActive = false;
    accumulator.wetEdgeEnabled = false;
    accumulator.wetEdgeStrength = 0;
    accumulator.dualMaskActive = false;
    accumulator.strokeLevelPatternPreviewActive = false;
    accumulator.pingPongBuffer = { source: raw };

    const presentable = GPUStrokeAccumulator.prototype.getPresentableTexture.call(accumulator);
    const scratch = GPUStrokeAccumulator.prototype.getScratchTexture.call(accumulator);

    expect(presentable).toBe(clipped);
    expect(scratch).toBe(clipped);
  });

  it('keeps the raw accumulator texture when clipping is inactive', () => {
    const raw = { label: 'lasso-raw' } as GPUTexture;
    const accumulator = Object.create(GPUStrokeAccumulator.prototype) as Record<string, unknown>;
    accumulator.lassoStroke = { getPresentableTexture: vi.fn(() => null) };
    accumulator.fanBrushActive = false;
    accumulator.wetEdgeEnabled = false;
    accumulator.wetEdgeStrength = 0;
    accumulator.dualMaskActive = false;
    accumulator.strokeLevelPatternPreviewActive = false;
    accumulator.pingPongBuffer = { source: raw };

    expect(GPUStrokeAccumulator.prototype.getScratchTexture.call(accumulator)).toBe(raw);
  });
});
