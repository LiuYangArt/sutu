import { beforeEach, describe, expect, it } from 'vitest';
import type { PatternInfo } from '@/components/BrushPanel/types';
import { __resetBrushTextureCacheForTests, registerBrushTextureGray } from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';
import { useToolStore } from '@/stores/tool';
import { failNextIndexedDbTransaction } from '@/test/browserStorageMocks';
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

function resetBrushLibraryStore(): void {
  useBrushLibraryStore.setState({
    presets: [],
    tips: [],
    groups: [],
    selectedPresetByTool: { brush: null, eraser: null },
    searchQuery: '',
    hasLoaded: false,
    isLoading: false,
    error: null,
    persistenceStatus: 'idle',
    persistenceNotice: null,
    storageInfo: null,
  });
}

async function seedPersistedLibrary(): Promise<void> {
  registerBrushTextureGray(TEST_TEXTURE_ID, 2, 2, Uint8Array.from([0, 64, 128, 255]));
  patternManager.registerPattern({
    id: TEST_PATTERN_ID,
    width: 2,
    height: 2,
    data: Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]),
  });
  await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);
}

describe('brushLibrary web persistence integration', () => {
  beforeEach(async () => {
    await clearPersistedWebBrushLibraryState();
    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);
    useToolStore.getState().setPatterns([]);
    resetBrushLibraryStore();
  });

  it('loads persisted web brush library into the store on startup', async () => {
    await seedPersistedLibrary();

    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);

    await useBrushLibraryStore.getState().loadLibrary();

    const brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.hasLoaded).toBe(true);
    expect(brushLibraryState.presets).toEqual(TEST_SNAPSHOT.presets);
    expect(brushLibraryState.tips).toEqual(TEST_SNAPSHOT.tips);
    expect(brushLibraryState.groups).toEqual(TEST_SNAPSHOT.groups);
    expect(brushLibraryState.persistenceStatus).toBe('ready');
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
    expect(brushLibraryState.persistenceStatus).toBe('ready');
    expect(useToolStore.getState().patterns).toEqual([]);
  });

  it('keeps web-side rename and delete mutations after reload', async () => {
    await seedPersistedLibrary();
    await useBrushLibraryStore.getState().loadLibrary();

    await useBrushLibraryStore.getState().renamePreset('web-store-preset-1', 'Renamed Brush');
    await useBrushLibraryStore.getState().movePresetToGroup('web-store-preset-1', 'Moved');

    resetBrushLibraryStore();
    useToolStore.getState().setPatterns([]);
    patternManager.removePattern(TEST_PATTERN_ID);
    __resetBrushTextureCacheForTests();

    await useBrushLibraryStore.getState().loadLibrary();

    let brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.presets[0]?.name).toBe('Renamed Brush');
    expect(brushLibraryState.presets[0]?.group).toBe('Moved');

    await useBrushLibraryStore.getState().deleteGroup('Moved');

    resetBrushLibraryStore();
    useToolStore.getState().setPatterns([]);
    patternManager.removePattern(TEST_PATTERN_ID);
    __resetBrushTextureCacheForTests();

    await useBrushLibraryStore.getState().loadLibrary();
    brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.presets).toEqual([]);
    expect(brushLibraryState.tips).toEqual([]);
    expect(useToolStore.getState().patterns).toEqual([]);
  });

  it('keeps current runtime changes when persistence fails and exposes a warning state', async () => {
    await seedPersistedLibrary();
    await useBrushLibraryStore.getState().loadLibrary();

    failNextIndexedDbTransaction('QuotaExceededError');
    await useBrushLibraryStore.getState().renamePreset('web-store-preset-1', 'Volatile Rename');

    const brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.presets[0]?.name).toBe('Volatile Rename');
    expect(brushLibraryState.persistenceStatus).toBe('persist-warning');
    expect(brushLibraryState.persistenceNotice?.reason).toBe('quota-exceeded');
  });

  it('clears web cache and resets in-memory library state', async () => {
    await seedPersistedLibrary();
    await useBrushLibraryStore.getState().loadLibrary();

    await useBrushLibraryStore.getState().clearWebBrushCache();

    const brushLibraryState = useBrushLibraryStore.getState();
    expect(brushLibraryState.presets).toEqual([]);
    expect(brushLibraryState.tips).toEqual([]);
    expect(brushLibraryState.groups).toEqual([]);
    expect(brushLibraryState.persistenceNotice).toBeNull();
    expect(useToolStore.getState().patterns).toEqual([]);
  });
});
