import { describe, expect, it } from 'vitest';
import {
  UnifiedSessionRouterV3,
  createIngressCursorV3,
  createIngressGateStateV3,
  type UnifiedIngressPointV3,
} from '../unifiedSessionRouterV3';

function makePoint(overrides: Partial<UnifiedIngressPointV3>): UnifiedIngressPointV3 {
  return {
    seq: overrides.seq ?? 1,
    stroke_id: overrides.stroke_id ?? 1,
    pointer_id: overrides.pointer_id ?? 7,
    source: overrides.source ?? 'macnative',
    phase: overrides.phase ?? 'move',
    x_px: overrides.x_px ?? 100,
    y_px: overrides.y_px ?? 120,
    pressure_0_1: overrides.pressure_0_1 ?? 0.5,
    tilt_x_deg: overrides.tilt_x_deg ?? 0,
    tilt_y_deg: overrides.tilt_y_deg ?? 0,
    rotation_deg: overrides.rotation_deg ?? 0,
    host_time_us: overrides.host_time_us ?? 10_000,
    device_time_us: overrides.device_time_us ?? 9_900,
  };
}

describe('UnifiedSessionRouterV3', () => {
  it('accepts down/move/up in same stroke and keeps cursor state', () => {
    const router = new UnifiedSessionRouterV3();
    const cursor = createIngressCursorV3();

    const result = router.route({
      points: [
        makePoint({ seq: 1, stroke_id: 3, phase: 'down' }),
        makePoint({ seq: 2, stroke_id: 3, phase: 'move' }),
        makePoint({ seq: 3, stroke_id: 3, phase: 'up' }),
      ],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    expect(result.acceptedEvents.map((event) => event.phase)).toEqual(['down', 'move', 'up']);
    expect(result.nextCursor.seq).toBe(3);
    expect(result.nextCursor.activeStrokeId).toBeNull();
  });

  it('drops events when gesture gate is active', () => {
    const router = new UnifiedSessionRouterV3();
    const cursor = createIngressCursorV3();

    const result = router.route({
      points: [
        makePoint({ seq: 1, stroke_id: 4, phase: 'down' }),
        makePoint({ seq: 2, stroke_id: 4, phase: 'move' }),
      ],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3({ spacePressed: true, isPanning: true }),
    });

    expect(result.acceptedEvents).toHaveLength(0);
    expect(result.diagnosticsDelta.gesture_block_drop_count).toBe(2);
    expect(result.nextCursor.seq).toBe(2);
  });

  it('rejects mixed source for the same stroke_id', () => {
    const router = new UnifiedSessionRouterV3();
    let cursor = createIngressCursorV3();

    const first = router.route({
      points: [makePoint({ seq: 1, stroke_id: 8, phase: 'down', source: 'macnative' })],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    cursor = first.nextCursor;
    const mixed = router.route({
      points: [makePoint({ seq: 2, stroke_id: 8, phase: 'move', source: 'pointerevent' })],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    expect(mixed.acceptedEvents).toHaveLength(0);
    expect(mixed.diagnosticsDelta.mixed_source_reject_count).toBe(1);
  });

  it('drops late tail after explicit stroke teardown and accepts next down', () => {
    const router = new UnifiedSessionRouterV3();
    let cursor = createIngressCursorV3();

    const started = router.route({
      points: [makePoint({ seq: 1, stroke_id: 9, phase: 'down', source: 'wintab' })],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    const ended = router.endActiveStroke(started.nextCursor);
    expect(ended.endedStrokeId).toBe(9);
    cursor = ended.nextCursor;

    const lateTail = router.route({
      points: [
        makePoint({ seq: 2, stroke_id: 9, phase: 'move', source: 'wintab' }),
        makePoint({ seq: 3, stroke_id: 9, phase: 'up', source: 'wintab' }),
      ],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });
    expect(lateTail.acceptedEvents).toHaveLength(0);
    expect(lateTail.diagnosticsDelta.native_down_without_seed_count).toBe(2);

    const nextStroke = router.route({
      points: [makePoint({ seq: 4, stroke_id: 10, phase: 'down', source: 'wintab' })],
      cursor: lateTail.nextCursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });
    expect(nextStroke.acceptedEvents.map((event) => event.phase)).toEqual(['down']);
    expect(nextStroke.nextCursor.activeStrokeId).toBe(10);
  });

  it('skips recoverable pre-down noise when a down appears later in same batch', () => {
    const router = new UnifiedSessionRouterV3();
    const cursor = createIngressCursorV3();

    const result = router.route({
      points: [
        makePoint({ seq: 1, stroke_id: 12, phase: 'move', source: 'wintab' }),
        makePoint({ seq: 2, stroke_id: 12, phase: 'down', source: 'wintab' }),
        makePoint({ seq: 3, stroke_id: 12, phase: 'move', source: 'wintab' }),
      ],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    expect(result.acceptedEvents.map((event) => event.phase)).toEqual(['down', 'move']);
    expect(result.diagnosticsDelta.native_down_without_seed_count).toBe(0);
    expect(result.diagnosticsDelta.stroke_tail_drop_count).toBe(1);
    expect(result.nextCursor.seq).toBe(3);
    expect(result.nextCursor.activeStrokeId).toBe(12);
  });

  it('does not mark seq_rewind_recovery_fail when rebased batch has recoverable down', () => {
    const router = new UnifiedSessionRouterV3();
    const cursor = createIngressCursorV3({
      seq: 57,
      bufferEpoch: 1,
      activeStrokeId: null,
      activeSource: null,
    });

    const result = router.route({
      points: [
        makePoint({ seq: 1, stroke_id: 31, phase: 'move', source: 'wintab' }),
        makePoint({ seq: 2, stroke_id: 31, phase: 'down', source: 'wintab' }),
      ],
      cursor,
      bufferEpoch: 2,
      gateState: createIngressGateStateV3(),
    });

    expect(result.acceptedEvents.map((event) => event.phase)).toEqual(['down']);
    expect(result.diagnosticsDelta.seq_rewind_recovery_fail_count).toBe(0);
    expect(result.diagnosticsDelta.native_down_without_seed_count).toBe(0);
    expect(result.nextCursor.bufferEpoch).toBe(2);
    expect(result.nextCursor.seq).toBe(2);
    expect(result.nextCursor.activeStrokeId).toBe(31);
  });

  it('drops pre-down native tail as stale noise when stale-tail isolation is armed', () => {
    const router = new UnifiedSessionRouterV3();
    const cursor = createIngressCursorV3();
    router.armStaleTailIsolation();

    const result = router.route({
      points: [
        makePoint({ seq: 1, stroke_id: 40, phase: 'move', source: 'wintab' }),
        makePoint({ seq: 2, stroke_id: 40, phase: 'up', source: 'wintab' }),
        makePoint({ seq: 3, stroke_id: 41, phase: 'down', source: 'wintab' }),
      ],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    expect(result.acceptedEvents.map((event) => event.phase)).toEqual(['down']);
    expect(result.diagnosticsDelta.stroke_tail_drop_count).toBe(2);
    expect(result.diagnosticsDelta.native_down_without_seed_count).toBe(0);
    expect(result.nextCursor.activeStrokeId).toBe(41);
  });

  it('does not stale-drop pointerevent tail when stale-tail isolation is armed', () => {
    const router = new UnifiedSessionRouterV3();
    const cursor = createIngressCursorV3();
    router.armStaleTailIsolation();

    const tailOnly = router.route({
      points: [
        makePoint({ seq: 1, stroke_id: 50, phase: 'move', source: 'pointerevent' }),
        makePoint({ seq: 2, stroke_id: 50, phase: 'up', source: 'pointerevent' }),
      ],
      cursor,
      bufferEpoch: 0,
      gateState: createIngressGateStateV3(),
    });

    expect(tailOnly.acceptedEvents).toHaveLength(0);
    expect(tailOnly.diagnosticsDelta.stroke_tail_drop_count).toBe(0);
    expect(tailOnly.diagnosticsDelta.native_down_without_seed_count).toBe(2);
  });
});
