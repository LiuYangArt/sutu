import { beforeEach, describe, expect, it } from 'vitest';
import type { PatternInfo } from '@/components/BrushPanel/types';
import { __resetBrushTextureCacheForTests, registerBrushTextureGray } from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';
import { useToolStore } from '@/stores/tool';
import { useBrushLibraryStore } from '../brushLibrary';
import {
  clearPersistedWebBrushLibraryState,
  persistWebBrushLibraryState,
  type PersistedBrushLibrarySnapshot,
} from '../webBrushLibraryPersistence';

const TEST_TEXTURE_ID = 'web-store-tip-1';
const TEST_PATTERN_ID = 'web-store-pattern-1';

const TEST_SNAPSHOT: PersistedBrushLibrarySnapshot = {
  presets: [
    {
      id: 'web-store-preset-1',
      tipId: TEST_TEXTURE_ID,
      sourceUuid: 'source-1',
      name: 'Web Startup Brush',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 18,
      roundness: 95,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      group: 'Imported',
      source: 'startup.abr',
      contentHash: 'hash-store-preset-1',
    },
  ],
  tips: [
    {
      id: TEST_TEXTURE_ID,
      sourceUuid: 'tip-source-1',
      name: 'Web Startup Tip',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 18,
      roundness: 95,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      source: 'startup.abr',
      contentHash: 'hash-store-tip-1',
    },
  ],
  groups: [{ name: 'Imported', presetIds: ['web-store-preset-1'] }],
};

const TEST_PATTERN_INFO: PatternInfo = {
  id: TEST_PATTERN_ID,
  name: 'Web Startup Pattern',
  width: 2,
  height: 2,
  mode: 'rgb',
};

describe('brushLibrary web persistence integration', () => {
  beforeEach(async () => {
    localStorage.clear();
    await clearPersistedWebBrushLibraryState();
    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);
    useToolStore.getState().setPatterns([]);
    useBrushLibraryStore.setState({
      presets: [],
      tips: [],
      groups: [],
      selectedPresetByTool: { brush: null, eraser: null },
      searchQuery: '',
      hasLoaded: false,
      isLoading: false,
      error: null,
    });
  });

  it('loads persisted web brush library into the store on startup', async () => {
    registerBrushTextureGray(TEST_TEXTURE_ID, 2, 2, Uint8Array.from([0, 64, 128, 255]));
    patternManager.registerPattern({
      id: TEST_PATTERN_ID,
      width: 2,
      height: 2,
      data: Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]),
    });

    await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);

    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);

    await useBrushLibraryStore.getState().loadLibrary();

    const brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.hasLoaded).toBe(true);
    expect(brushLibraryState.presets).toEqual(TEST_SNAPSHOT.presets);
    expect(brushLibraryState.tips).toEqual(TEST_SNAPSHOT.tips);
    expect(brushLibraryState.groups).toEqual(TEST_SNAPSHOT.groups);
    expect(useToolStore.getState().patterns).toEqual([TEST_PATTERN_INFO]);
  });

  it('keeps an empty library when nothing has been persisted yet', async () => {
    useToolStore.getState().setPatterns([
      {
        id: 'stale-pattern',
        name: 'Stale Pattern',
        width: 1,
        height: 1,
        mode: 'rgb',
      },
    ]);

    await useBrushLibraryStore.getState().loadLibrary();

    const brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.hasLoaded).toBe(true);
    expect(brushLibraryState.presets).toEqual([]);
    expect(brushLibraryState.tips).toEqual([]);
    expect(brushLibraryState.groups).toEqual([]);
    expect(useToolStore.getState().patterns).toEqual([]);
  });
});
