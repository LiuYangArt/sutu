import { describe, expect, it } from 'vitest';
import type { HistoryEntry } from '@/stores/history';
import { collectLiveGpuHistoryEntries } from './useCanvasGpuHistoryBridge';

describe('collectLiveGpuHistoryEntries', () => {
  it('keeps combined move-transform GPU history alive for undo', () => {
    const entries: HistoryEntry[] = [
      {
        type: 'transform',
        entryId: 'move-transform',
        snapshotMode: 'gpu',
        layers: [{ layerId: 'layer-1', beforeImage: new ImageData(1, 1) }],
        timestamp: 1,
      },
    ];
    const liveIds = new Set<string>();

    collectLiveGpuHistoryEntries(entries, liveIds);

    expect(liveIds).toEqual(new Set(['move-transform']));
  });
});
