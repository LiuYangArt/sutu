import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
      'pointerdown-enter',
      'session-start',
      'selection-extract-start',
      'selection-extract-end',
      'base-build-start',
      'base-build-end',
      'floating-session-bind',
      'floating-session-upsert',
      'floating-session-clone',
      'gpu-sync-start',
      'gpu-sync-end',
      'history-capture-start',
      'history-capture-end',
      'history-ready',
      'gpu-prepare-start',
      'gpu-prepare-success',
      'gpu-prepare-fail',
      'gpu-preview-first-submit',
      'first-preview-painted',
      'commit-start',
      'commit-success',
      'commit-fail',
      'session-cancel',
      'session-cleanup',
      'undo-start',
      'undo-end',
      'redo-start',
      'redo-end',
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

  it('derives user-visible first-paint, commit, undo, and redo latencies', () => {
    enableMoveSelectionPerfDiag();
    const nowSpy = vi.spyOn(performance, 'now');
    for (const [atMs, event] of [
      [10, 'pointerdown-enter'],
      [42, 'first-preview-painted'],
      [50, 'commit-start'],
      [70, 'session-cleanup'],
      [80, 'undo-start'],
      [105, 'undo-render-end'],
      [110, 'redo-start'],
      [139, 'redo-render-end'],
    ] as const) {
      nowSpy.mockReturnValueOnce(atMs);
      logMoveSelectionPerfDiag(
        event,
        event === 'session-cleanup' ? { cpuDurationMs: 20 } : undefined
      );
    }

    expect(getMoveSelectionPerfDiagSnapshot().phases).toMatchObject({
      'pointerdown-to-first-painted': { count: 1, p95Ms: 32 },
      'pointerup-to-stable': { count: 1, p95Ms: 20 },
      'undo-to-stable': { count: 1, p95Ms: 25 },
      'redo-to-stable': { count: 1, p95Ms: 29 },
    });
    nowSpy.mockRestore();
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
    logMoveSelectionPerfDiag('gpu-sync-end', { cpuDurationMs: 4, bytes: 1024 });
    logMoveSelectionPerfDiag('history-capture-end', { cpuDurationMs: 6, bytes: 2048 });
    logMoveSelectionPerfDiag('undo-end', { cpuDurationMs: 12 });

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
      phases: {
        'gpu-sync': { count: 1, p50Ms: 4, p95Ms: 4, p99Ms: 4, bytes: 1024 },
        'history-capture': { count: 1, p50Ms: 6, p95Ms: 6, p99Ms: 6, bytes: 2048 },
        undo: { count: 1, p50Ms: 12, p95Ms: 12, p99Ms: 12 },
      },
    });
  });
});
