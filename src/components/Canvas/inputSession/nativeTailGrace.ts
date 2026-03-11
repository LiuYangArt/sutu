export const NATIVE_TAIL_GRACE_WINDOW_MS = 32;

const NATIVE_TAIL_RECENT_CONSUME_WINDOW_MS = 48;
const NATIVE_TAIL_RECENT_MOVEMENT_WINDOW_MS = 64;
const NATIVE_TAIL_LOW_PRESSURE_MAX = 0.12;
const NATIVE_TAIL_MIN_MOVEMENT_PHYSICAL_PX = 0.2;

export type NativeTailGraceTrigger = 'dom_pointerup' | 'proximity_leave';
export type NativeTailGraceSource = 'wintab' | 'macnative';
export type NativeTailGracePhase = 'down' | 'move' | 'up';

export interface NativeTailPointEvidence {
  source: NativeTailGraceSource;
  pointerId: number;
  strokeId: number;
  phase: NativeTailGracePhase;
  pressure: number;
  hostTimeUs: number;
  deviceTimeUs: number;
  observedAtMs: number;
  physicalXPx: number;
  physicalYPx: number;
  mappedCanvasX: number;
  mappedCanvasY: number;
}

export interface NativeTailMovementEvidence {
  pointerId: number;
  strokeId: number;
  hostTimeUs: number;
  observedAtMs: number;
  displacementPhysicalPx: number;
}

export interface NativeTailEvidenceSnapshot {
  activeStrokeId: number | null;
  activeSource: NativeTailGraceSource | 'pointerevent' | null;
  activePointerId: number | null;
  inProximity: boolean | null;
  lastNativeConsume: NativeTailPointEvidence | null;
  lastPositivePressure: NativeTailPointEvidence | null;
  lastMovement: NativeTailMovementEvidence | null;
  lastDabEmitHostTimeUs: number | null;
  lastDabEmitTracePerfMs: number | null;
}

export interface NativeTailGraceDecision {
  hold: boolean;
  reason: 'recent_low_pressure_native_tail' | 'none';
}

function resolveAgeMs(nowMs: number, observedAtMs: number | null | undefined): number | null {
  if (typeof observedAtMs !== 'number' || !Number.isFinite(observedAtMs)) {
    return null;
  }
  return Math.max(0, nowMs - observedAtMs);
}

export function isNativeTailGraceSource(
  source: NativeTailEvidenceSnapshot['activeSource']
): source is NativeTailGraceSource {
  return source === 'wintab' || source === 'macnative';
}

export function shouldHoldNativeTailGrace(
  trigger: NativeTailGraceTrigger,
  nowMs: number,
  evidence: NativeTailEvidenceSnapshot
): NativeTailGraceDecision {
  if (!isNativeTailGraceSource(evidence.activeSource)) {
    return { hold: false, reason: 'none' };
  }
  const lastNativeConsume = evidence.lastNativeConsume;
  if (!lastNativeConsume) {
    return { hold: false, reason: 'none' };
  }
  if (evidence.activeStrokeId !== null && lastNativeConsume.strokeId !== evidence.activeStrokeId) {
    return { hold: false, reason: 'none' };
  }
  if (
    evidence.activePointerId !== null &&
    lastNativeConsume.pointerId !== evidence.activePointerId
  ) {
    return { hold: false, reason: 'none' };
  }

  const lastConsumeAgeMs = resolveAgeMs(nowMs, lastNativeConsume.observedAtMs);
  if (
    lastConsumeAgeMs === null ||
    lastConsumeAgeMs > NATIVE_TAIL_RECENT_CONSUME_WINDOW_MS ||
    lastNativeConsume.phase === 'up'
  ) {
    return { hold: false, reason: 'none' };
  }

  const lastPositivePressure = evidence.lastPositivePressure;
  if (!lastPositivePressure) {
    return { hold: false, reason: 'none' };
  }
  const lastPositivePressureAgeMs = resolveAgeMs(nowMs, lastPositivePressure.observedAtMs);
  if (
    lastPositivePressureAgeMs === null ||
    lastPositivePressureAgeMs > NATIVE_TAIL_RECENT_CONSUME_WINDOW_MS ||
    lastPositivePressure.pressure <= 0 ||
    lastPositivePressure.pressure > NATIVE_TAIL_LOW_PRESSURE_MAX
  ) {
    return { hold: false, reason: 'none' };
  }

  const lastMovement = evidence.lastMovement;
  if (!lastMovement) {
    return { hold: false, reason: 'none' };
  }
  const lastMovementAgeMs = resolveAgeMs(nowMs, lastMovement.observedAtMs);
  if (
    lastMovementAgeMs === null ||
    lastMovementAgeMs > NATIVE_TAIL_RECENT_MOVEMENT_WINDOW_MS ||
    lastMovement.displacementPhysicalPx < NATIVE_TAIL_MIN_MOVEMENT_PHYSICAL_PX
  ) {
    return { hold: false, reason: 'none' };
  }

  if (trigger === 'proximity_leave' && evidence.inProximity === true) {
    return { hold: false, reason: 'none' };
  }

  return {
    hold: true,
    reason: 'recent_low_pressure_native_tail',
  };
}

export function buildNativeTailTraceFields(
  nowMs: number,
  evidence: NativeTailEvidenceSnapshot
): Record<string, unknown> {
  const lastNativeConsumeAgeMs = resolveAgeMs(nowMs, evidence.lastNativeConsume?.observedAtMs);
  const lastPositivePressureAgeMs = resolveAgeMs(
    nowMs,
    evidence.lastPositivePressure?.observedAtMs
  );
  const lastMovementAgeMs = resolveAgeMs(nowMs, evidence.lastMovement?.observedAtMs);
  const lastDabEmitTraceAgeMs = resolveAgeMs(nowMs, evidence.lastDabEmitTracePerfMs);
  const lastNativeHostTimeUs = evidence.lastNativeConsume?.hostTimeUs ?? null;
  const lastDabEmitHostGapUs =
    lastNativeHostTimeUs !== null && typeof evidence.lastDabEmitHostTimeUs === 'number'
      ? lastNativeHostTimeUs - evidence.lastDabEmitHostTimeUs
      : null;

  return {
    tail_grace_active_source: evidence.activeSource,
    tail_grace_active_stroke_id: evidence.activeStrokeId,
    tail_grace_active_pointer_id: evidence.activePointerId,
    tail_grace_in_proximity: evidence.inProximity,
    tail_grace_last_native_consume_phase: evidence.lastNativeConsume?.phase ?? null,
    tail_grace_last_native_consume_pressure_0_1: evidence.lastNativeConsume?.pressure ?? null,
    tail_grace_last_native_consume_host_time_us: lastNativeHostTimeUs,
    tail_grace_last_native_consume_trace_age_ms: lastNativeConsumeAgeMs,
    tail_grace_last_positive_pressure_0_1: evidence.lastPositivePressure?.pressure ?? null,
    tail_grace_last_positive_pressure_host_time_us:
      evidence.lastPositivePressure?.hostTimeUs ?? null,
    tail_grace_last_positive_pressure_trace_age_ms: lastPositivePressureAgeMs,
    tail_grace_last_movement_trace_age_ms: lastMovementAgeMs,
    tail_grace_last_movement_displacement_physical_px:
      evidence.lastMovement?.displacementPhysicalPx ?? null,
    tail_grace_last_dab_emit_host_time_us: evidence.lastDabEmitHostTimeUs,
    tail_grace_last_dab_emit_trace_age_ms: lastDabEmitTraceAgeMs,
    tail_grace_last_dab_emit_host_gap_us: lastDabEmitHostGapUs,
    tail_grace_window_ms: NATIVE_TAIL_GRACE_WINDOW_MS,
  };
}
