import { describe, expect, it } from 'vitest';
import { resolveFreeTransformGpuSourceId } from '../freeTransform/useFreeTransformPreviewController';

describe('resolveFreeTransformGpuSourceId', () => {
  it('isolates free-transform uploads from a handed-off move source cache', () => {
    const borrowedMoveSourceId = 'move-selection-session';
    const sourceId = resolveFreeTransformGpuSourceId('transform-session', 'layer-1');

    expect(sourceId).toBe('transform-session:layer-1');
    expect(sourceId).not.toBe(borrowedMoveSourceId);
  });
});
