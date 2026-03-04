import { describe, expect, it } from 'vitest';
import { computeGenerationRatio } from '@/utils/ai/ratio';
import { computeSmartCanvasResizePlan } from '@/utils/ai/smartCanvasRatio';

describe('AI ratio helpers', () => {
  it('derives generation ratio from selection when selection mode is enabled', () => {
    const ratio = computeGenerationRatio({
      canvasWidth: 1920,
      canvasHeight: 1080,
      selectionEnabled: true,
      hasSelection: true,
      selectionBounds: {
        x: 10,
        y: 10,
        width: 1000,
        height: 1000,
      },
    });
    expect(ratio).toBe('1:1');
  });

  it('falls back to canvas ratio when selection mode is disabled', () => {
    const ratio = computeGenerationRatio({
      canvasWidth: 1920,
      canvasHeight: 1080,
      selectionEnabled: false,
      hasSelection: true,
      selectionBounds: {
        x: 0,
        y: 0,
        width: 1000,
        height: 1000,
      },
    });
    expect(ratio).toBe('16:9');
  });

  it('expands canvas to nearest PS ratio without shrinking', () => {
    const plan = computeSmartCanvasResizePlan(2000, 1000);
    expect(plan.targetRatio).toBe('16:9');
    expect(plan.changed).toBe(true);
    expect(plan.targetWidth).toBe(2000);
    expect(plan.targetHeight).toBe(1125);
  });

  it('returns unchanged plan when canvas already matches nearest ratio', () => {
    const plan = computeSmartCanvasResizePlan(1920, 1080);
    expect(plan.targetRatio).toBe('16:9');
    expect(plan.changed).toBe(false);
    expect(plan.targetWidth).toBe(1920);
    expect(plan.targetHeight).toBe(1080);
  });
});
