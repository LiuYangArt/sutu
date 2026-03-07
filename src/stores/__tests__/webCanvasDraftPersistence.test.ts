import { beforeEach, describe, expect, it } from 'vitest';
import { failNextIndexedDbTransaction, setIndexedDbRecord } from '@/test/browserStorageMocks';
import {
  __webCanvasDraftPersistenceTestIds,
  clearPersistedWebCanvasDraft,
  loadPersistedWebCanvasDraft,
  persistWebCanvasDraft,
} from '../webCanvasDraftPersistence';

const TEST_SNAPSHOT = {
  width: 1024,
  height: 768,
  dpi: 144,
  layers: [
    {
      id: 'layer-1',
      name: 'Layer 1',
      type: 'raster',
      visible: true,
      locked: false,
      opacity: 1,
      blendMode: 'normal',
      offsetX: 0,
      offsetY: 0,
      layerPngBytes: [1, 2, 3, 4],
    },
  ],
};

describe('webCanvasDraftPersistence', () => {
  beforeEach(async () => {
    await clearPersistedWebCanvasDraft().catch(() => undefined);
  });

  it('persists and restores the current web canvas draft from IndexedDB', async () => {
    const persistResult = await persistWebCanvasDraft({
      snapshot: TEST_SNAPSHOT,
      sourceName: 'untitled.ora',
      fileFormatHint: 'ora',
    });
    expect(persistResult.ok).toBe(true);

    const restored = await loadPersistedWebCanvasDraft();
    expect(restored.kind).toBe('success');
    if (restored.kind !== 'success') {
      throw new Error('expected success load result');
    }

    expect(restored.draft.sourceName).toBe('untitled.ora');
    expect(restored.draft.fileFormatHint).toBe('ora');
    expect(restored.draft.width).toBe(1024);
    expect(restored.draft.layerCount).toBe(1);
    expect(restored.draft.snapshot.layers[0]?.layerPngBytes).toBeInstanceOf(Uint8Array);
    expect(
      Array.from(new Uint8Array(restored.draft.snapshot.layers[0]?.layerPngBytes ?? []))
    ).toEqual([1, 2, 3, 4]);
  });

  it('returns empty when no persisted draft exists', async () => {
    const restored = await loadPersistedWebCanvasDraft();
    expect(restored.kind).toBe('empty');
  });

  it('maps quota failures and leaves previous draft state untouched', async () => {
    failNextIndexedDbTransaction('QuotaExceededError');

    const persistResult = await persistWebCanvasDraft({
      snapshot: TEST_SNAPSHOT,
      sourceName: null,
      fileFormatHint: null,
    });
    expect(persistResult.ok).toBe(false);
    if (persistResult.ok) {
      throw new Error('expected persist to fail');
    }
    expect(persistResult.issue.code).toBe('quota-exceeded');

    const restored = await loadPersistedWebCanvasDraft();
    expect(restored.kind).toBe('empty');
  });

  it('reports origin mismatch when persisted meta belongs to another origin', async () => {
    await persistWebCanvasDraft({
      snapshot: TEST_SNAPSHOT,
      sourceName: 'draft.ora',
      fileFormatHint: 'ora',
    });

    setIndexedDbRecord(
      __webCanvasDraftPersistenceTestIds.database,
      __webCanvasDraftPersistenceTestIds.metaStore,
      __webCanvasDraftPersistenceTestIds.currentKey,
      {
        schemaVersion: 1,
        lastSavedOrigin: 'https://preview.example.com',
        lastSavedAt: Date.now(),
        lastRestoredAt: null,
        persistRequested: true,
        persistGranted: false,
        lastSaveErrorCode: null,
      }
    );

    const restored = await loadPersistedWebCanvasDraft();
    expect(restored.kind).toBe('origin-mismatch');
    if (restored.kind !== 'origin-mismatch') {
      throw new Error('expected origin mismatch');
    }
    expect(restored.issue.code).toBe('origin-mismatch');
  });

  it('reports corrupt draft payloads', async () => {
    await persistWebCanvasDraft({
      snapshot: TEST_SNAPSHOT,
      sourceName: null,
      fileFormatHint: null,
    });

    setIndexedDbRecord(
      __webCanvasDraftPersistenceTestIds.database,
      __webCanvasDraftPersistenceTestIds.draftStore,
      __webCanvasDraftPersistenceTestIds.currentKey,
      {
        id: 'current',
        snapshot: { width: 'broken' },
        updatedAt: Date.now(),
        width: 1,
        height: 1,
        dpi: 72,
        layerCount: 0,
      }
    );

    const restored = await loadPersistedWebCanvasDraft();
    expect(restored.kind).toBe('error');
    if (restored.kind !== 'error') {
      throw new Error('expected restore error');
    }
    expect(restored.issue.code).toBe('corrupt-data');
  });
});
