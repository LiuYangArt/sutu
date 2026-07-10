import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  enableMoveSelectionPerfDiag,
  getMoveSelectionPerfDiagEvents,
  getMoveSelectionPerfDiagSnapshot,
  isMoveSelectionPerfDiagEnabled,
  logMoveSelectionPerfDiag,
  resetMoveSelectionPerfDiagEvents,
} from '../moveSelectionPerfDiag';

describe('moveSelectionPerfDiag', () => {
  beforeEach(() => {
    enableMoveSelectionPerfDiag(false);
    resetMoveSelectionPerfDiagEvents();
  });

  afterEach(() => {
    enableMoveSelectionPerfDiag(false);
    resetMoveSelectionPerfDiagEvents();
  });

  it('is disabled by default and ignores events while disabled', () => {
    expect(isMoveSelectionPerfDiagEnabled()).toBe(false);

    logMoveSelectionPerfDiag('session-start', { sessionId: 'move-1' });

    expect(getMoveSelectionPerfDiagEvents()).toEqual([]);
    expect(getMoveSelectionPerfDiagSnapshot()).toMatchObject({
      enabled: false,
      count: 0,
      nextSeq: 1,
    });
  });

  it('records the full session lifecycle and resets sequence state', () => {
    enableMoveSelectionPerfDiag();
    const events = [
      'session-start',
      'history-ready',
      'gpu-prepare-start',
      'gpu-prepare-success',
      'gpu-prepare-fail',
      'commit-start',
      'commit-success',
      'commit-fail',
      'session-cancel',
      'session-cleanup',
    ] as const;

    for (const event of events) logMoveSelectionPerfDiag(event, { sessionId: 'move-1' });

    const snapshot = getMoveSelectionPerfDiagSnapshot();
    expect(snapshot.count).toBe(events.length);
    expect(snapshot.nextSeq).toBe(events.length + 1);
    expect(snapshot.events.map((entry) => entry.event)).toEqual(events);
    for (const event of events) expect(snapshot.eventCounts[event]).toBe(1);

    expect(resetMoveSelectionPerfDiagEvents()).toBe(true);
    expect(getMoveSelectionPerfDiagSnapshot()).toMatchObject({ count: 0, nextSeq: 1 });
  });

  it('summarizes frame percentiles, tile counts, uploads, and readbacks', () => {
    enableMoveSelectionPerfDiag();
    const durations = [1, 2, 3, 4, 5, 6, 7, 8, 9, 100];
    for (const [index, cpuDurationMs] of durations.entries()) {
      logMoveSelectionPerfDiag('preview-frame', {
        cpuDurationMs,
        backend: index < 8 ? 'webgpu' : 'canvas2d',
        dirtyTileCount: index + 1,
      });
    }
    logMoveSelectionPerfDiag('base-upload', { bytes: 64 });
    logMoveSelectionPerfDiag('source-upload', { bytes: 128 });
    logMoveSelectionPerfDiag('source-upload', { bytes: 256 });
    logMoveSelectionPerfDiag('readback', { bytes: 512 });

    expect(getMoveSelectionPerfDiagSnapshot()).toMatchObject({
      eventCounts: {
        'preview-frame': 10,
        'base-upload': 1,
        'source-upload': 2,
        readback: 1,
      },
      frame: {
        sampleCount: 10,
        p50Ms: 5,
        p95Ms: 100,
        p99Ms: 100,
        dirtyTileCount: 55,
        maxDirtyTileCount: 10,
        backendCounts: { webgpu: 8, canvas2d: 2 },
      },
      upload: {
        total: { count: 3, bytes: 448 },
        base: { count: 1, bytes: 64 },
        source: { count: 2, bytes: 384 },
      },
      readback: { count: 1, bytes: 512 },
    });
  });
});
