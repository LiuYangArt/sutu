import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueuedPointSink } from '../inputSession/queuedPointSink';
import type { InputSessionLaneMeta, QueuedPoint } from '../inputSession/types';

vi.mock('@/utils/tabletTrace', () => ({
  logTabletTrace: vi.fn(),
}));

function createQueuedPoint(overrides: Partial<QueuedPoint> = {}): QueuedPoint {
  return {
    x: 10,
    y: 12,
    pressure: 0.5,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs: 100,
    source: 'pointerevent',
    phase: 'move',
    hostTimeUs: 100_000,
    deviceTimeUs: 90_000,
    pointIndex: 1,
    ...overrides,
  };
}

describe('queuedPointSink', () => {
  beforeEach(() => {
    window.__strokeDiagnostics = {
      onPointBuffered: vi.fn(),
    } as unknown as typeof window.__strokeDiagnostics;
  });

  it('finalizes points with current session lane metadata', () => {
    const laneMeta: InputSessionLaneMeta = {
      sessionOwner: 'native_fallback',
      ingressPath: 'native_tick',
      seedState: 'seed_bound',
    };
    const recordQueuedPointAccepted = vi.fn();
    const sink = createQueuedPointSink({
      pendingPointsRef: { current: [] },
      inputQueueRef: { current: [] },
      getSessionLaneMeta: () => laneMeta,
      evaluateQueuedPoint: () => ({ accepted: true, event: null }),
      recordQueuedPointAccepted,
    });

    const finalized = sink.finalizePoint(createQueuedPoint());

    expect(finalized).toMatchObject(laneMeta);
    expect(recordQueuedPointAccepted).toHaveBeenCalledTimes(1);
  });

  it('buffers points into pending queue for starting strokes', () => {
    const diagnostics = vi.fn();
    window.__strokeDiagnostics = {
      onPointBuffered: diagnostics,
    } as unknown as typeof window.__strokeDiagnostics;
    const pendingPointsRef = { current: [] as QueuedPoint[] };
    const sink = createQueuedPointSink({
      pendingPointsRef,
      inputQueueRef: { current: [] },
      getSessionLaneMeta: () => ({
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      }),
      evaluateQueuedPoint: () => ({ accepted: true, event: null }),
      recordQueuedPointAccepted: vi.fn(),
    });

    const accepted = sink.pushByStrokeState(createQueuedPoint(), 'starting');

    expect(accepted).toBe(true);
    expect(pendingPointsRef.current).toHaveLength(1);
    expect(diagnostics).toHaveBeenCalledTimes(1);
  });

  it('replaces pending seed points through the sink API', () => {
    const diagnostics = vi.fn();
    window.__strokeDiagnostics = {
      onPointBuffered: diagnostics,
    } as unknown as typeof window.__strokeDiagnostics;
    const pendingPointsRef = { current: [createQueuedPoint({ pointIndex: 0 })] };
    const sink = createQueuedPointSink({
      pendingPointsRef,
      inputQueueRef: { current: [] },
      getSessionLaneMeta: () => ({
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      }),
      evaluateQueuedPoint: () => ({ accepted: true, event: null }),
      recordQueuedPointAccepted: vi.fn(),
    });
    const nextPoints = [createQueuedPoint({ pointIndex: 2 }), createQueuedPoint({ pointIndex: 3 })];

    sink.replacePendingPoints(nextPoints);

    expect(pendingPointsRef.current).toEqual(nextPoints);
    expect(diagnostics).toHaveBeenCalledTimes(2);
  });
});
