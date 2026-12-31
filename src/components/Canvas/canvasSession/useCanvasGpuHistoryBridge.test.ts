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

it('retains every tile history of a grouped transform', () => {
  const live = new Set<string>();
  collectLiveGpuHistoryEntries(
    [
      {
        type: 'transform',
        entryId: 'doc',
        snapshotMode: 'gpu',
        timestamp: 0,
        layers: [
          { layerId: 'a', gpuOnly: true, historyId: 'doc/0' },
          { layerId: 'b', gpuOnly: true, historyId: 'doc/1' },
        ],
      },
    ],
    live
  );
  expect(live).toEqual(new Set(['doc', 'doc/0', 'doc/1']));
});
