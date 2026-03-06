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
const DUAL_PRIMARY_TIP_ID = 'web-dual-main-tip';
const DUAL_SECONDARY_TIP_ID = 'web-dual-secondary-tip';
const ORDERED_PRESET_IDS = ['preset-b', 'preset-a', 'preset-c'] as const;
const DUAL_TIP_IDS = [DUAL_PRIMARY_TIP_ID, DUAL_SECONDARY_TIP_ID] as const;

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

const ORDER_PRESERVING_SNAPSHOT: PersistedBrushLibrarySnapshot = {
  presets: [
    {
      id: 'preset-a',
      tipId: null,
      sourceUuid: 'preset-a-source',
      name: 'Alpha',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 0,
      roundness: 100,
      hasTexture: false,
      textureWidth: null,
      textureHeight: null,
      sizePressure: true,
      opacityPressure: true,
      group: 'Imported',
      source: 'ordered.abr',
      contentHash: 'hash-preset-a',
    },
    {
      id: 'preset-b',
      tipId: null,
      sourceUuid: 'preset-b-source',
      name: 'Beta',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 0,
      roundness: 100,
      hasTexture: false,
      textureWidth: null,
      textureHeight: null,
      sizePressure: true,
      opacityPressure: true,
      group: 'Imported',
      source: 'ordered.abr',
      contentHash: 'hash-preset-b',
    },
    {
      id: 'preset-c',
      tipId: null,
      sourceUuid: 'preset-c-source',
      name: 'Gamma',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 0,
      roundness: 100,
      hasTexture: false,
      textureWidth: null,
      textureHeight: null,
      sizePressure: true,
      opacityPressure: true,
      group: 'Imported',
      source: 'ordered.abr',
      contentHash: 'hash-preset-c',
    },
  ],
  tips: [],
  groups: [{ name: 'Imported', presetIds: ['preset-b', 'preset-a', 'preset-c'] }],
};

const DUAL_BRUSH_SNAPSHOT: PersistedBrushLibrarySnapshot = {
  presets: [
    {
      id: 'dual-main-preset',
      tipId: DUAL_PRIMARY_TIP_ID,
      sourceUuid: 'dual-main-preset-source',
      name: 'Dual Main Brush',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 0,
      roundness: 100,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      group: 'Imported',
      source: 'dual.abr',
      contentHash: 'hash-dual-main-preset',
      dualBrushSettings: {
        enabled: true,
        brushId: DUAL_SECONDARY_TIP_ID,
        brushName: 'Dual Secondary Tip',
        mode: 'overlay',
        flip: false,
        size: 32,
        roundness: 100,
        sizeRatio: 1,
        spacing: 0.2,
        scatter: 0,
        bothAxes: false,
        count: 1,
      },
    },
  ],
  tips: [
    {
      id: DUAL_PRIMARY_TIP_ID,
      sourceUuid: 'dual-main-tip-source',
      name: 'Dual Main Tip',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 0,
      roundness: 100,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      source: 'dual.abr',
      contentHash: 'hash-dual-main-tip',
    },
    {
      id: DUAL_SECONDARY_TIP_ID,
      sourceUuid: 'dual-secondary-tip-source',
      name: 'Dual Secondary Tip',
      diameter: 32,
      spacing: 20,
      hardness: 70,
      angle: 0,
      roundness: 100,
      hasTexture: true,
      textureWidth: 2,
      textureHeight: 2,
      sizePressure: true,
      opacityPressure: true,
      source: 'dual.abr',
      contentHash: 'hash-dual-secondary-tip',
    },
  ],
  groups: [{ name: 'Imported', presetIds: ['dual-main-preset'] }],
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

async function seedOrderPreservingLibrary(): Promise<void> {
  await persistWebBrushLibraryState(ORDER_PRESERVING_SNAPSHOT, []);
}

async function seedDualBrushLibrary(): Promise<void> {
  registerBrushTextureGray(DUAL_PRIMARY_TIP_ID, 2, 2, Uint8Array.from([0, 85, 170, 255]));
  registerBrushTextureGray(DUAL_SECONDARY_TIP_ID, 2, 2, Uint8Array.from([255, 170, 85, 0]));
  await persistWebBrushLibraryState(DUAL_BRUSH_SNAPSHOT, []);
}

function expectCurrentGroupOrder(): void {
  expect(useBrushLibraryStore.getState().groups[0]?.presetIds).toEqual(ORDERED_PRESET_IDS);
}

function expectCurrentDualTipIds(): void {
  expect(useBrushLibraryStore.getState().tips.map((tip) => tip.id)).toEqual(DUAL_TIP_IDS);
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

  it('preserves imported group preset order when web mutations persist the snapshot', async () => {
    await seedOrderPreservingLibrary();
    await useBrushLibraryStore.getState().loadLibrary();

    expectCurrentGroupOrder();

    await useBrushLibraryStore.getState().renamePreset('preset-a', 'Alpha Renamed');

    expectCurrentGroupOrder();

    resetBrushLibraryStore();
    await useBrushLibraryStore.getState().loadLibrary();

    expectCurrentGroupOrder();
  });

  it('retains dual-brush secondary tips that are only referenced by dual brush settings', async () => {
    await seedDualBrushLibrary();
    await useBrushLibraryStore.getState().loadLibrary();

    expectCurrentDualTipIds();

    await useBrushLibraryStore.getState().renamePreset('dual-main-preset', 'Dual Main Renamed');

    expectCurrentDualTipIds();

    resetBrushLibraryStore();
    await useBrushLibraryStore.getState().loadLibrary();

    const brushLibraryState = useBrushLibraryStore.getState();
    expectCurrentDualTipIds();

    brushLibraryState.applyPresetById('dual-main-preset');
    expect(useToolStore.getState().dualBrushEnabled).toBe(true);
    expect(useToolStore.getState().dualBrush.brushId).toBe(DUAL_SECONDARY_TIP_ID);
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
