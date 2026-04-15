import { describe, expect, it } from 'vitest';
import { buildSutuBoardSaveRequest } from '@/artboard/sutuSavePayload';
import { bytesToBase64, bytesToDataUrl } from '@/artboard/utils';
import type { ArtboardRuntimeBoardState } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';

function createBytes(length: number, seed: number): number[] {
  return Array.from({ length }, (_, index) => (seed + index) % 251);
}

function createPreviewDataUrl(length: number, seed: number): string {
  const dataUrl = bytesToDataUrl(createBytes(length, seed), 'application/octet-stream');
  if (!dataUrl) {
    throw new Error('Failed to create preview data url');
  }
  return dataUrl;
}

function createProjectSnapshot(index: number): ProjectDataV2 {
  return {
    width: 1024,
    height: 1024,
    dpi: 72,
    layers: [
      {
        id: `layer-${index}`,
        name: `Layer ${index}`,
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 1,
        blendMode: 'normal',
        offsetX: 0,
        offsetY: 0,
        layerPngBytes: new Uint8Array(createBytes(64 * 1024, index)),
      },
    ],
    thumbnailPngBytes: new Uint8Array(createBytes(12 * 1024, index + 17)),
    flattenedPngBytes: createBytes(32 * 1024, index + 29),
  };
}

function createRuntimeState(itemCount: number): ArtboardRuntimeBoardState {
  const items = Array.from({ length: itemCount }, (_, index) => ({
    id: `item-${index}`,
    kind: 'canvas' as const,
    name: `Canvas ${index}`,
    source: {
      ownership: 'managed' as const,
      runtime: 'desktop-file' as const,
      format: 'ora' as const,
    },
    documentSize: { width: 1024, height: 1024, dpi: 72 },
    transform: { x: index * 40, y: index * 20, scale: 1 },
    preview: {
      cacheKey: `preview-${index}`,
      width: 1024,
      height: 1024,
      updatedAtMs: index,
      sourceVersion: null,
    },
  }));

  return {
    board: {
      version: 1,
      boardId: 'board-benchmark',
      title: 'Benchmark Board',
      viewport: { scale: 1, offsetX: 0, offsetY: 0 },
      storageKind: 'desktop-file',
      items,
      lastOpenedItemId: items[0]?.id ?? null,
      snapEnabled: true,
      gridEnabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    },
    boardPath: 'C:\\bench\\board.sutu',
    isBoardTempPath: false,
    previews: Object.fromEntries(
      items.map((item, index) => [
        item.id,
        {
          itemId: item.id,
          dataUrl: createPreviewDataUrl(24 * 1024, index + 11),
        },
      ])
    ),
    managedSnapshots: Object.fromEntries(
      items.map((item, index) => [item.id, createProjectSnapshot(index + 1)])
    ),
    sutuSession: {
      sessionId: 'session-benchmark',
      accessMode: 'read-write',
      conflictSessionIds: [],
      crashedSessionIds: [],
      hasRecoveryCandidate: false,
      heartbeatIntervalMs: 5000,
      staleTimeoutMs: 20000,
    },
  };
}

describe('sutuSavePayload benchmark helpers', () => {
  it('omits previews and managed snapshots for metadata-only requests', () => {
    const state = createRuntimeState(6);
    const { request, benchmark } = buildSutuBoardSaveRequest({
      state,
      targetPath: 'C:\\bench\\metadata-only.sutu',
      options: {
        managedSnapshotWriteMode: 'none',
        previewWriteMode: 'none',
      },
    });
    const payloadJsonBytes = new TextEncoder().encode(JSON.stringify(request)).length;

    expect(request.managedSnapshotWriteMode).toBe('none');
    expect(request.previewWriteMode).toBe('none');
    expect(request.managedSnapshots).toBeUndefined();
    expect(request.previews).toBeUndefined();
    expect(benchmark.decodedPreviewCount).toBe(0);
    expect(benchmark.managedSnapshotCount).toBe(0);
    expect(benchmark.managedLayerCount).toBe(0);
    expect(payloadJsonBytes).toBeLessThan(10_000);
  });

  it('counts binary payload sizes when snapshot payloads are included', () => {
    const snapshot: ProjectDataV2 = {
      width: 128,
      height: 128,
      dpi: 72,
      layers: [
        {
          id: 'layer-mixed',
          name: 'Mixed',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 1,
          blendMode: 'normal',
          offsetX: 0,
          offsetY: 0,
          layerPngBytes: new Uint8Array(createBytes(1024, 1)).buffer,
        },
      ],
      thumbnailPngBytes: new Uint8Array(createBytes(256, 2)),
      flattenedPngBytes: createBytes(512, 3),
    };

    const { benchmark } = buildSutuBoardSaveRequest({
      state: {
        ...createRuntimeState(1),
        managedSnapshots: { 'item-0': snapshot },
      },
      targetPath: 'C:\\bench\\mixed-bytes.sutu',
      options: {
        managedSnapshotWriteMode: 'all',
        previewWriteMode: 'none',
      },
    });

    expect(benchmark.managedSnapshotCount).toBe(1);
    expect(benchmark.managedLayerCount).toBe(1);
    expect(benchmark.managedLayerBytes).toBe(1024);
    expect(benchmark.thumbnailBytes).toBe(256);
    expect(benchmark.flattenedBytes).toBe(512);
  });

  it('encodes preview and dirty tile payload transport as base64 request fields', () => {
    const { request, benchmark } = buildSutuBoardSaveRequest({
      state: createRuntimeState(1),
      targetPath: 'C:\\bench\\dirty-tiles.sutu',
      options: {
        managedSnapshotWriteMode: 'dirty',
        previewWriteMode: 'dirty',
        dirtyItemIds: ['item-0'],
        dirtyPreviewItemIds: ['item-0'],
        dirtyTilePayloadsByItem: {
          'item-0': {
            'layer-1': [
              {
                x: 1,
                y: 2,
                rgbaBase64: bytesToBase64(createBytes(1024, 7)),
                rgbaByteLength: 1024,
                rgbaCodec: 'raw_rgba_lz4',
              },
            ],
          },
        },
      },
    });

    expect(request.previews?.['item-0']).toEqual(
      expect.objectContaining({
        mimeType: 'application/octet-stream',
        bytesBase64: expect.any(String),
      })
    );
    expect(request.previews?.['item-0']?.bytes).toBeUndefined();
    expect(request.dirtyTilePayloadsByItem?.['item-0']?.['layer-1']?.[0]).toEqual(
      expect.objectContaining({
        rgbaBase64: expect.any(String),
        rgbaByteLength: 1024,
        rgbaCodec: 'raw_rgba_lz4',
      })
    );
    expect(
      request.dirtyTilePayloadsByItem?.['item-0']?.['layer-1']?.[0]?.rgbaBytes
    ).toBeUndefined();
    expect(benchmark.dirtyTilePayloadItemCount).toBe(1);
    expect(benchmark.dirtyTilePayloadLayerCount).toBe(1);
    expect(benchmark.dirtyTilePayloadCount).toBe(1);
    expect(benchmark.dirtyTilePayloadBytes).toBe(1024);
  });

  it('encodes raw dirty tile bytes into base64 request payloads when needed', () => {
    const rawBytes = createBytes(64, 21);
    const { request, benchmark } = buildSutuBoardSaveRequest({
      state: createRuntimeState(1),
      targetPath: 'C:\\bench\\dirty-tiles-raw.sutu',
      options: {
        managedSnapshotWriteMode: 'dirty',
        previewWriteMode: 'none',
        dirtyItemIds: ['item-0'],
        dirtyTilePayloadsByItem: {
          'item-0': {
            'layer-1': [
              {
                x: 3,
                y: 4,
                rgbaBytes: rawBytes,
                rgbaCodec: 'raw_rgba',
              },
            ],
          },
        },
      },
    });

    expect(request.dirtyTilePayloadsByItem?.['item-0']?.['layer-1']?.[0]).toEqual({
      x: 3,
      y: 4,
      rgbaBase64: bytesToBase64(rawBytes),
      rgbaByteLength: rawBytes.length,
      rgbaCodec: 'raw_rgba',
    });
    expect(benchmark.dirtyTilePayloadBytes).toBe(rawBytes.length);
  });
});
