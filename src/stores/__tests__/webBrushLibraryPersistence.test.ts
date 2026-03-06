import { beforeEach, describe, expect, it } from 'vitest';
import { BaseDirectory, readTextFile, writeTextFile } from '@/platform/adapter';
import type { PatternInfo } from '@/components/BrushPanel/types';
import {
  __resetBrushTextureCacheForTests,
  getCachedBrushTexture,
  registerBrushTextureGray,
} from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';
import { failNextIndexedDbTransaction, setIndexedDbRecord } from '@/test/browserStorageMocks';
import {
  clearPersistedWebBrushLibraryState,
  loadPersistedWebBrushLibraryState,
  persistWebBrushLibraryState,
  type PersistedBrushLibrarySnapshot,
} from '../webBrushLibraryPersistence';

const TEST_DB = 'sutu-web-brush-library';
const META_STORE = 'meta';
const SNAPSHOT_STORE = 'snapshot';
const META_KEY = 'library';
const SNAPSHOT_KEY = 'current';
const LEGACY_FILE = 'web-brush-library.json';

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

async function seedRuntimeAssets(): Promise<void> {
  registerBrushTextureGray(TEST_TEXTURE_ID, 2, 2, TEST_TEXTURE_GRAY);
  patternManager.registerPattern({
    id: TEST_PATTERN_ID,
    width: 2,
    height: 2,
    data: TEST_PATTERN_RGBA,
  });
}

function buildLegacyPayload(): string {
  return JSON.stringify({
    version: 1,
    snapshot: TEST_SNAPSHOT,
    patterns: [TEST_PATTERN_INFO],
    tipTextures: [
      {
        id: TEST_TEXTURE_ID,
        width: 2,
        height: 2,
        grayBytes: [...TEST_TEXTURE_GRAY],
      },
    ],
    patternPayloads: [
      {
        id: TEST_PATTERN_ID,
        name: TEST_PATTERN_INFO.name,
        width: 2,
        height: 2,
        mode: TEST_PATTERN_INFO.mode,
        rgbaBytes: [...TEST_PATTERN_RGBA],
      },
    ],
  });
}

describe('webBrushLibraryPersistence', () => {
  beforeEach(async () => {
    await clearPersistedWebBrushLibraryState();
    await writeTextFile(LEGACY_FILE, JSON.stringify({ version: 0 }), {
      baseDir: BaseDirectory.AppConfig,
    });
    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);
  });

  it('persists and restores web brush library assets from IndexedDB', async () => {
    await seedRuntimeAssets();

    const persistResult = await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);
    expect(persistResult.ok).toBe(true);

    __resetBrushTextureCacheForTests();
    patternManager.removePattern(TEST_PATTERN_ID);

    const restored = await loadPersistedWebBrushLibraryState();

    expect(restored.kind).toBe('success');
    if (restored.kind !== 'success') {
      throw new Error('expected success load result');
    }

    expect(restored.state.snapshot).toEqual(TEST_SNAPSHOT);
    expect(restored.state.patterns).toEqual([TEST_PATTERN_INFO]);

    const restoredTexture = getCachedBrushTexture(TEST_TEXTURE_ID);
    expect(restoredTexture?.width).toBe(2);
    expect(restoredTexture?.height).toBe(2);
    expect(restoredTexture?.data[0]).toBe(0);
    expect(restoredTexture?.data[4]).toBe(64);

    const restoredPattern = patternManager.getPattern(TEST_PATTERN_ID);
    expect(restoredPattern?.data).toEqual(TEST_PATTERN_RGBA);
  });

  it('returns empty when no persisted web brush library exists', async () => {
    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('empty');
  });

  it('maps quota failures and keeps the previous database state untouched', async () => {
    await seedRuntimeAssets();
    failNextIndexedDbTransaction('QuotaExceededError');

    const persistResult = await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);
    expect(persistResult.ok).toBe(false);
    if (persistResult.ok) {
      throw new Error('expected persist to fail');
    }
    expect(persistResult.issue.code).toBe('quota-exceeded');

    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('empty');
  });

  it('reports origin mismatch when persisted meta belongs to another origin', async () => {
    await seedRuntimeAssets();
    await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);

    setIndexedDbRecord(TEST_DB, META_STORE, META_KEY, {
      schemaVersion: 1,
      lastSavedOrigin: 'https://preview.example.com',
      lastSavedAt: Date.now(),
      persistRequested: true,
      persistGranted: false,
      lastSaveErrorCode: null,
    });

    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('origin-mismatch');
    if (restored.kind !== 'origin-mismatch') {
      throw new Error('expected origin mismatch');
    }
    expect(restored.issue.code).toBe('origin-mismatch');
  });

  it('reports corrupt snapshot data', async () => {
    await seedRuntimeAssets();
    await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);

    setIndexedDbRecord(TEST_DB, SNAPSHOT_STORE, SNAPSHOT_KEY, {
      id: SNAPSHOT_KEY,
      snapshot: { presets: 'bad-data' },
      patterns: [],
    });

    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('error');
    if (restored.kind !== 'error') {
      throw new Error('expected restore error');
    }
    expect(restored.issue.code).toBe('corrupt-data');
  });

  it('repairs nested preset and tip records written by older broken web imports', async () => {
    await seedRuntimeAssets();
    await persistWebBrushLibraryState(TEST_SNAPSHOT, [TEST_PATTERN_INFO]);

    setIndexedDbRecord(TEST_DB, SNAPSHOT_STORE, SNAPSHOT_KEY, {
      id: SNAPSHOT_KEY,
      snapshot: {
        presets: [
          {
            preset: {
              ...TEST_SNAPSHOT.presets[0],
            },
            tipId: TEST_TEXTURE_ID,
            group: 'Imported',
            source: 'example.abr',
            contentHash: 'hash-preset-1',
          },
        ],
        tips: [
          {
            tip: {
              ...TEST_SNAPSHOT.tips[0],
            },
            source: 'example.abr',
            contentHash: 'hash-tip-1',
          },
        ],
        groups: [{ name: 'Imported', preset_ids: ['web-preset-1'] }],
      },
      patterns: [TEST_PATTERN_INFO],
    });

    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('success');
    if (restored.kind !== 'success') {
      throw new Error('expected repaired load result');
    }

    expect(restored.state.snapshot).toEqual(TEST_SNAPSHOT);
  });

  it('migrates legacy localStorage payload into IndexedDB once', async () => {
    await writeTextFile(LEGACY_FILE, buildLegacyPayload(), {
      baseDir: BaseDirectory.AppConfig,
    });

    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('success');
    if (restored.kind !== 'success') {
      throw new Error('expected migration success');
    }
    expect(restored.state.migratedLegacy).toBe(true);
    expect(restored.state.snapshot).toEqual(TEST_SNAPSHOT);

    const legacyTombstone = await readTextFile(LEGACY_FILE, {
      baseDir: BaseDirectory.AppConfig,
    });
    expect(JSON.parse(legacyTombstone)).toEqual({
      version: 0,
      migratedTo: 'indexeddb',
    });
  });

  it('returns a warning when legacy migration payload is invalid', async () => {
    await writeTextFile(LEGACY_FILE, '{"version":1,"snapshot":"broken"}', {
      baseDir: BaseDirectory.AppConfig,
    });

    const restored = await loadPersistedWebBrushLibraryState();
    expect(restored.kind).toBe('empty');
    if (restored.kind !== 'empty') {
      throw new Error('expected empty result');
    }
    expect(restored.warning?.stage).toBe('migrate-legacy');
  });
});
