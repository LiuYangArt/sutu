import { beforeEach, describe, expect, it } from 'vitest';
import { getRecentBrushPresetIds, recordRecentBrushPresetId } from '../recentBrushPresets';

describe('recentBrushPresets', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('records most recent presets first, deduplicates, and caps to 8 items', () => {
    for (let i = 1; i <= 10; i += 1) {
      recordRecentBrushPresetId(`preset-${i}`);
    }
    expect(getRecentBrushPresetIds()).toEqual([
      'preset-10',
      'preset-9',
      'preset-8',
      'preset-7',
      'preset-6',
      'preset-5',
      'preset-4',
      'preset-3',
    ]);

    recordRecentBrushPresetId('preset-5');
    expect(getRecentBrushPresetIds()[0]).toBe('preset-5');
    expect(getRecentBrushPresetIds()).toHaveLength(8);
  });
});
