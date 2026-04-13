import { describe, expect, it } from 'vitest';
import {
  ARTBOARD_ITEM_DRAG_THRESHOLD_PX,
  hasExceededArtboardItemDragThreshold,
} from '@/components/Artboard/interactionUtils';

describe('artboard item drag threshold', () => {
  it('ignores small pointer jitter under threshold', () => {
    expect(
      hasExceededArtboardItemDragThreshold({
        originClientX: 100,
        originClientY: 100,
        nextClientX: 103,
        nextClientY: 103,
      })
    ).toBe(false);
  });

  it('activates drag when displacement reaches threshold', () => {
    expect(
      hasExceededArtboardItemDragThreshold({
        originClientX: 100,
        originClientY: 100,
        nextClientX: 100 + ARTBOARD_ITEM_DRAG_THRESHOLD_PX,
        nextClientY: 100,
      })
    ).toBe(true);
  });
});
