import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const readPointBufferSinceMock = vi.fn();

vi.mock('@/stores/tablet', () => ({
  readPointBufferSince: (...args: unknown[]) => readPointBufferSinceMock(...args),
}));

import {
  useUnifiedInputIngress,
  createIngressGateStateV3,
  type UnifiedIngressPointV3,
} from '../useUnifiedInputIngress';

function makePoint(overrides: Partial<UnifiedIngressPointV3>): UnifiedIngressPointV3 {
  return {
    seq: overrides.seq ?? 1,
    stroke_id: overrides.stroke_id ?? 1,
    pointer_id: overrides.pointer_id ?? 7,
    source: overrides.source ?? 'macnative',
    phase: overrides.phase ?? 'move',
    x_px: overrides.x_px ?? 10,
    y_px: overrides.y_px ?? 20,
    pressure_0_1: overrides.pressure_0_1 ?? 0.5,
    tilt_x_deg: overrides.tilt_x_deg ?? 0,
    tilt_y_deg: overrides.tilt_y_deg ?? 0,
    rotation_deg: overrides.rotation_deg ?? 0,
    host_time_us: overrides.host_time_us ?? 1000,
    device_time_us: overrides.device_time_us ?? 900,
  };
}

describe('useUnifiedInputIngress', () => {
  beforeEach(() => {
    readPointBufferSinceMock.mockReset();
  });

  it('consumes native points through unified router', () => {
    readPointBufferSinceMock.mockReturnValue({
      points: [
        {
          ...makePoint({ seq: 1, phase: 'down' }),
          device_id: 'd1',
          x: 10,
          y: 20,
          pressure: 0.5,
          tilt_x: 0,
          tilt_y: 0,
          rotation: 0,
          timestamp_ms: 1,
        },
      ],
      nextSeq: 1,
      bufferEpoch: 0,
    });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () => createIngressGateStateV3(),
      })
    );

    const batch = result.current.consumeNativeRoutedPoints('test.native');

    expect(batch?.events).toHaveLength(1);
    expect(batch?.events[0]?.phase).toBe('down');
    expect(batch?.cursor.seq).toBe(1);
  });

  it('drops native points when gesture gate is active', () => {
    readPointBufferSinceMock.mockReturnValue({
      points: [
        {
          ...makePoint({ seq: 2, phase: 'move' }),
          device_id: 'd1',
          x: 10,
          y: 20,
          pressure: 0.5,
          tilt_x: 0,
          tilt_y: 0,
          rotation: 0,
          timestamp_ms: 1,
        },
      ],
      nextSeq: 2,
      bufferEpoch: 0,
    });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () =>
          createIngressGateStateV3({
            spacePressed: true,
            isPanning: true,
          }),
      })
    );

    const batch = result.current.consumeNativeRoutedPoints('test.gesture_block');

    expect(batch?.events).toHaveLength(0);
    expect(batch?.diagnosticsDelta.gesture_block_drop_count).toBe(1);
  });

  it('does not replay native points collected during a gesture after the gate opens', () => {
    let gestureActive = true;
    readPointBufferSinceMock.mockImplementation((readCursor: number) => {
      if (readCursor === 0) {
        return {
          points: [
            {
              ...makePoint({ seq: 1, stroke_id: 8, phase: 'down', source: 'wintab' }),
              device_id: 'd1',
              x: 10,
              y: 20,
              pressure: 0.5,
              tilt_x: 0,
              tilt_y: 0,
              rotation: 0,
              timestamp_ms: 1,
            },
            {
              ...makePoint({ seq: 2, stroke_id: 8, phase: 'up', source: 'wintab' }),
              device_id: 'd1',
              x: 12,
              y: 22,
              pressure: 0,
              tilt_x: 0,
              tilt_y: 0,
              rotation: 0,
              timestamp_ms: 2,
            },
          ],
          nextSeq: 2,
          bufferEpoch: 0,
        };
      }
      return { points: [], nextSeq: 2, bufferEpoch: 0 };
    });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () =>
          createIngressGateStateV3({
            spacePressed: gestureActive,
            isPanning: gestureActive,
          }),
      })
    );

    const blockedBatch = result.current.consumeNativeRoutedPoints('test.gesture_block');
    expect(blockedBatch.events).toHaveLength(0);
    expect(blockedBatch.cursor.seq).toBe(2);

    gestureActive = false;
    const afterGestureBatch = result.current.consumeNativeRoutedPoints('test.after_gesture');
    expect(afterGestureBatch.events).toHaveLength(0);
    expect(readPointBufferSinceMock.mock.calls[1]?.[0]).toBe(2);
  });

  it('routes pointer ingress points with synthetic seq', () => {
    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () => createIngressGateStateV3(),
      })
    );

    const batch = result.current.routePointerIngressPoints('test.pointer', [
      makePoint({ seq: 0, stroke_id: 11, phase: 'down', source: 'pointerevent' }),
      makePoint({ seq: 0, stroke_id: 11, phase: 'move', source: 'pointerevent' }),
    ]);

    expect(batch?.events).toHaveLength(2);
    expect(batch?.events[0]?.seq).toBeGreaterThan(0);
    expect(batch?.events[1]?.seq).toBeGreaterThan(batch?.events[0]?.seq ?? 0);
  });

  it('discards buffered native points without routing through gate', () => {
    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [
          {
            ...makePoint({ seq: 1, phase: 'move', source: 'wintab' }),
            device_id: 'd1',
            x: 10,
            y: 20,
            pressure: 0.5,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 1,
          },
        ],
        nextSeq: 1,
        bufferEpoch: 0,
      })
      .mockReturnValueOnce({
        points: [],
        nextSeq: 1,
        bufferEpoch: 0,
      });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () =>
          createIngressGateStateV3({
            spacePressed: true,
            isPanning: true,
          }),
      })
    );

    const discarded = result.current.discardNativeRoutedPoints('test.discard');
    expect(discarded.rawPoints).toHaveLength(1);
    expect(discarded.cursor.seq).toBe(1);

    const nextBatch = result.current.consumeNativeRoutedPoints('test.after_discard');
    expect(nextBatch.events).toHaveLength(0);
    expect(readPointBufferSinceMock.mock.calls[0]?.[0]).toBe(0);
    expect(readPointBufferSinceMock.mock.calls[1]?.[0]).toBe(1);
  });

  it('ends active ingress stroke and rejects late native tail from the same stroke', () => {
    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [
          {
            ...makePoint({ seq: 1, stroke_id: 5, phase: 'down', source: 'wintab' }),
            device_id: 'd1',
            x: 10,
            y: 20,
            pressure: 0.5,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 1,
          },
        ],
        nextSeq: 1,
        bufferEpoch: 0,
      })
      .mockReturnValueOnce({
        points: [
          {
            ...makePoint({ seq: 2, stroke_id: 5, phase: 'move', source: 'wintab' }),
            device_id: 'd1',
            x: 11,
            y: 21,
            pressure: 0.5,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 2,
          },
          {
            ...makePoint({ seq: 3, stroke_id: 5, phase: 'up', source: 'wintab' }),
            device_id: 'd1',
            x: 12,
            y: 22,
            pressure: 0,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 3,
          },
        ],
        nextSeq: 3,
        bufferEpoch: 0,
      });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () => createIngressGateStateV3(),
      })
    );

    const firstBatch = result.current.consumeNativeRoutedPoints('test.native.start');
    expect(firstBatch.events.map((event) => event.phase)).toEqual(['down']);

    const teardown = result.current.endUnifiedStroke('test.native.end');
    expect(teardown.endedStrokeId).toBe(5);

    const lateTailBatch = result.current.consumeNativeRoutedPoints('test.native.late_tail');
    expect(lateTailBatch.events).toHaveLength(0);
    expect(lateTailBatch.diagnosticsDelta.native_down_without_seed_count).toBe(2);
  });

  it('arms stale-tail isolation so proximity tail is dropped until the next down', () => {
    readPointBufferSinceMock
      .mockReturnValueOnce({
        points: [
          {
            ...makePoint({ seq: 1, stroke_id: 7, phase: 'down', source: 'wintab' }),
            device_id: 'd1',
            x: 10,
            y: 20,
            pressure: 0.5,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 1,
          },
        ],
        nextSeq: 1,
        bufferEpoch: 0,
      })
      .mockReturnValueOnce({
        points: [
          {
            ...makePoint({ seq: 2, stroke_id: 7, phase: 'move', source: 'wintab' }),
            device_id: 'd1',
            x: 11,
            y: 21,
            pressure: 0.4,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 2,
          },
          {
            ...makePoint({ seq: 3, stroke_id: 7, phase: 'up', source: 'wintab' }),
            device_id: 'd1',
            x: 12,
            y: 22,
            pressure: 0,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 3,
          },
          {
            ...makePoint({ seq: 4, stroke_id: 8, phase: 'down', source: 'wintab' }),
            device_id: 'd1',
            x: 13,
            y: 23,
            pressure: 0.6,
            tilt_x: 0,
            tilt_y: 0,
            rotation: 0,
            timestamp_ms: 4,
          },
        ],
        nextSeq: 4,
        bufferEpoch: 0,
      });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () => createIngressGateStateV3(),
      })
    );

    const started = result.current.consumeNativeRoutedPoints('test.proximity.start');
    expect(started.events.map((event) => event.phase)).toEqual(['down']);

    result.current.endUnifiedStroke('test.proximity.end');
    result.current.armStaleTailIsolation('test.proximity.arm');

    const batch = result.current.consumeNativeRoutedPoints('test.proximity.tail');
    expect(batch.events.map((event) => event.phase)).toEqual(['down']);
    expect(batch.diagnosticsDelta.stroke_tail_drop_count).toBe(2);
    expect(batch.diagnosticsDelta.native_down_without_seed_count).toBe(0);
  });
});
