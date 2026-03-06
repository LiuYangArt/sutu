import { beforeEach, describe, expect, it } from 'vitest';
import type { PatternInfo } from '@/components/BrushPanel/types';
import {
  __resetBrushTextureCacheForTests,
  getCachedBrushTexture,
  registerBrushTextureGray,
} from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';
import {
  clearPersistedWebBrushLibraryState,
  loadPersistedWebBrushLibraryState,
  persistWebBrushLibraryState,
  type PersistedBrushLibrarySnapshot,
} from '../webBrushLibraryPersistence';

const TEST_TEXTURE_ID = 'web-persist-tip-1';
const TEST_PATTERN_ID = 'web-persist-pattern-1';

const TEST_SNAPSHOT: PersistedBrushLibrarySnapshot = {
  presets: [
    {
      id: 'web-preset-1',
      tipId: TEST_TEXTURE_ID,
      sourceUuid: 'source-1',
      name: 'Imported Web Brush',
      diameter: 48,
      spacing: 25,
      hardness: 80,
      angle: 12,
      roundness: 90,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      group: 'Imported',
      source: 'example.abr',
      contentHash: 'hash-preset-1',
    },
  ],
  tips: [
    {
      id: TEST_TEXTURE_ID,
      sourceUuid: 'tip-source-1',
      name: 'Imported Tip',
      diameter: 48,
      spacing: 25,
      hardness: 80,
      angle: 12,
      roundness: 90,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      source: 'example.abr',
      contentHash: 'hash-tip-1',
    },
  ],
  groups: [{ name: 'Imported', presetIds: ['web-preset-1'] }],
};

const TEST_PATTERN_INFO: PatternInfo = {
  id: TEST_PATTERN_ID,
  name: 'Imported Pattern',
  width: 2,
  height: 2,
  mode: 'rgb',
};

const TEST_TEXTURE_GRAY = Uint8Array.from([0, 64, 128, 255]);
const TEST_PATTERN_RGBA = Uint8Array.from([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
]);

describe('webBrushLibraryPersistence', () => {
  beforeEach(async () => {
    localStorage.clear();
    await clearPersistedWebBrushLibraryState();
    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);
  });

  it('persists and restores web brush library assets', async () => {
    registerBrushTextureGray(TEST_TEXTURE_ID, 2, 2, TEST_TEXTURE_GRAY);
    patternManager.registerPattern({
      id: TEST_PATTERN_ID,
      width: 2,
      height: 2,
      data: TEST_PATTERN_RGBA,
    });

    await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);

    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);

    const restored = await loadPersistedWebBrushLibraryState();

    expect(restored).not.toBeNull();
    expect(restored?.snapshot).toEqual(TEST_SNAPSHOT);
    expect(restored?.patterns).toEqual([TEST_PATTERN_INFO]);

    const restoredTexture = getCachedBrushTexture(TEST_TEXTURE_ID);
    expect(restoredTexture).not.toBeNull();
    expect(restoredTexture?.width).toBe(2);
    expect(restoredTexture?.height).toBe(2);
    expect(restoredTexture?.data[0]).toBe(0);
    expect(restoredTexture?.data[4]).toBe(64);
    expect(restoredTexture?.data[8]).toBe(128);
    expect(restoredTexture?.data[12]).toBe(255);

    const restoredPattern = patternManager.getPattern(TEST_PATTERN_ID);
    expect(restoredPattern).not.toBeUndefined();
    expect(restoredPattern?.data).toEqual(TEST_PATTERN_RGBA);
  });

  it('returns null when no persisted web brush library exists', async () => {
    await clearPersistedWebBrushLibraryState();
    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored).toBeNull();
  });
});
