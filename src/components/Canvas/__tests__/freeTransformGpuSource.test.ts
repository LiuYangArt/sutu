import { describe, expect, it } from 'vitest';
import { resolveFreeTransformGpuSourceId } from '../freeTransform/useFreeTransformPreviewController';

describe('resolveFreeTransformGpuSourceId', () => {
  it('reuses a handed-off move source so the active move history remains undoable', () => {
    const borrowedMoveSourceId = 'move-selection-session';
    const sourceId = resolveFreeTransformGpuSourceId(
      'transform-session',
      'layer-1',
      borrowedMoveSourceId
    );

    expect(sourceId).toBe(borrowedMoveSourceId);
  });

  it('allocates a transform-owned source when there is no move handoff', () => {
    expect(resolveFreeTransformGpuSourceId('transform-session', 'layer-1')).toBe(
      'transform-session:layer-1'
    );
  });
});
