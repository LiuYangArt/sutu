import { describe, expect, it } from 'vitest';
import { formatHistoryEntryLabel, getHistoryEntryKey } from './historyTimeline';
import type { StrokeEntry, TransformEntry } from '@/stores/history';

function createStrokeEntry(entryId: string): StrokeEntry {
  return {
    type: 'stroke',
    layerId: 'layer-1',
    entryId,
    snapshotMode: 'cpu',
    beforeImage: new ImageData(1, 1),
    timestamp: Date.now(),
  };
}

function createTransformEntry(entryId: string): TransformEntry {
  return {
    type: 'transform',
    entryId,
    layers: [
      {
        layerId: 'layer-1',
        beforeImage: new ImageData(1, 1),
        afterImage: new ImageData(1, 1),
      },
    ],
    timestamp: Date.now(),
  };
}

describe('historyTimeline.formatHistoryEntryLabel', () => {
  it('maps stroke entry prefixes to specific labels', () => {
    expect(formatHistoryEntryLabel(createStrokeEntry('fill-selection-1'))).toBe('Fill Selection');
    expect(formatHistoryEntryLabel(createStrokeEntry('fill-layer-1'))).toBe('Fill Layer');
    expect(formatHistoryEntryLabel(createStrokeEntry('selection-fill-1'))).toBe('Selection Fill');
    expect(formatHistoryEntryLabel(createStrokeEntry('clear-selection-1'))).toBe('Clear Selection');
    expect(formatHistoryEntryLabel(createStrokeEntry('clear-layer-1'))).toBe('Clear Layer');
    expect(formatHistoryEntryLabel(createStrokeEntry('gradient-1'))).toBe('Gradient Fill');
    expect(formatHistoryEntryLabel(createStrokeEntry('curves-1'))).toBe('Curves Adjustment');
  });

  it('falls back to brush stroke label', () => {
    expect(formatHistoryEntryLabel(createStrokeEntry('stroke-1'))).toBe('Brush Stroke');
  });

  it('formats transform entry label and stable key', () => {
    const entry = createTransformEntry('transform-abc');
    expect(formatHistoryEntryLabel(entry)).toBe('Free Transform');
    expect(getHistoryEntryKey(entry, 0)).toBe('transform-transform-abc');
  });
});
