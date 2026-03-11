import { describe, expect, it } from 'vitest';
import {
  buildNativeTailTraceFields,
  shouldHoldNativeTailGrace,
  type NativeTailEvidenceSnapshot,
} from '../inputSession/nativeTailGrace';

function createEvidence(
  overrides: Partial<NativeTailEvidenceSnapshot> = {}
): NativeTailEvidenceSnapshot {
  return {
    activeStrokeId: 9,
    activeSource: 'wintab',
    activePointerId: 3,
    inProximity: false,
    lastNativeConsume: {
      source: 'wintab',
      pointerId: 3,
      strokeId: 9,
      phase: 'move',
      pressure: 0.04,
      hostTimeUs: 10_040,
      deviceTimeUs: 9_980,
      observedAtMs: 100,
      physicalXPx: 200,
      physicalYPx: 120,
      mappedCanvasX: 200,
      mappedCanvasY: 120,
    },
    lastPositivePressure: {
      source: 'wintab',
      pointerId: 3,
      strokeId: 9,
      phase: 'move',
      pressure: 0.04,
      hostTimeUs: 10_040,
      deviceTimeUs: 9_980,
      observedAtMs: 100,
      physicalXPx: 200,
      physicalYPx: 120,
      mappedCanvasX: 200,
      mappedCanvasY: 120,
    },
    lastMovement: {
      pointerId: 3,
      strokeId: 9,
      hostTimeUs: 10_040,
      observedAtMs: 102,
      displacementPhysicalPx: 0.32,
    },
    lastDabEmitHostTimeUs: 10_000,
    lastDabEmitTracePerfMs: 96,
    ...overrides,
  };
}

describe('nativeTailGrace', () => {
  it('holds teardown for recent low-pressure moving native tail', () => {
    const evidence = createEvidence();

    const decision = shouldHoldNativeTailGrace('dom_pointerup', 120, evidence);

    expect(decision).toEqual({
      hold: true,
      reason: 'recent_low_pressure_native_tail',
    });
  });

  it('does not hold teardown once pressure is no longer in the narrow tail window', () => {
    const evidence = createEvidence({
      lastPositivePressure: {
        ...createEvidence().lastPositivePressure!,
        pressure: 0.24,
      },
    });

    const decision = shouldHoldNativeTailGrace('dom_pointerup', 120, evidence);

    expect(decision.hold).toBe(false);
  });

  it('does not hold teardown when recent movement evidence is missing', () => {
    const evidence = createEvidence({
      lastMovement: {
        ...createEvidence().lastMovement!,
        observedAtMs: 20,
      },
    });

    const decision = shouldHoldNativeTailGrace('proximity_leave', 120, evidence);

    expect(decision.hold).toBe(false);
  });

  it('exposes comparable trace deltas for consume, pressure and dab emit evidence', () => {
    const fields = buildNativeTailTraceFields(120, createEvidence());

    expect(fields.tail_grace_last_native_consume_trace_age_ms).toBe(20);
    expect(fields.tail_grace_last_positive_pressure_trace_age_ms).toBe(20);
    expect(fields.tail_grace_last_dab_emit_host_gap_us).toBe(40);
  });
});
