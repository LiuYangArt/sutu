import type { MutableRefObject } from 'react';
import { logTabletTrace } from '@/utils/tabletTrace';
import { teardownSessionWithFinish } from './nativeTeardown';
import {
  buildNativeTailTraceFields,
  NATIVE_TAIL_GRACE_WINDOW_MS,
  shouldHoldNativeTailGrace,
  type NativeTailEvidenceSnapshot,
  type NativeTailGracePhase,
  type NativeTailGraceSource,
  type NativeTailGraceTrigger,
  type NativeTailMovementEvidence,
  type NativeTailPointEvidence,
} from './nativeTailGrace';

export interface PendingNativeTailGraceState {
  timeoutId: ReturnType<typeof setTimeout> | null;
  pointerId: number | null;
  stage: string;
  trigger: NativeTailGraceTrigger;
  scheduledAtMs: number;
  deadlineAtMs: number;
}

export interface NativeTailEvidenceState {
  lastNativeConsume: NativeTailPointEvidence | null;
  lastPositivePressure: NativeTailPointEvidence | null;
  lastMovement: NativeTailMovementEvidence | null;
}

interface AcceptedNativeTailEvidenceInput {
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'down' | 'move' | 'up' | 'hover';
  pressure: number;
  hostTimeUs: number;
  deviceTimeUs: number;
  physicalXPx?: number;
  physicalYPx?: number;
  mappedCanvasX: number;
  mappedCanvasY: number;
  pointerId: number;
  strokeId: number;
  fallbackXPx: number;
  fallbackYPx: number;
}

export function createDefaultPendingNativeTailGraceState(): PendingNativeTailGraceState {
  return {
    timeoutId: null,
    pointerId: null,
    stage: '',
    trigger: 'dom_pointerup',
    scheduledAtMs: 0,
    deadlineAtMs: 0,
  };
}

interface CreateNativeTailControllerParams {
  pendingNativeTailGraceRef: MutableRefObject<PendingNativeTailGraceState>;
  activePointerIdRef: MutableRefObject<number | null>;
  nativeTailEvidenceRef: MutableRefObject<NativeTailEvidenceState>;
  getNowMs: () => number;
  getNativeTailEvidenceSnapshot: () => NativeTailEvidenceSnapshot;
  armStaleTailIsolation: (stage: string) => void;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
}

export function createNativeTailController({
  pendingNativeTailGraceRef,
  activePointerIdRef,
  nativeTailEvidenceRef,
  getNowMs,
  getNativeTailEvidenceSnapshot,
  armStaleTailIsolation,
  teardownUnifiedIngressStroke,
  endPointerSession,
  requestFinishCurrentStroke,
}: CreateNativeTailControllerParams) {
  const resetEvidence = (): void => {
    nativeTailEvidenceRef.current = {
      lastNativeConsume: null,
      lastPositivePressure: null,
      lastMovement: null,
    };
  };

  const buildTeardownTracePayload = (
    teardownReason: string,
    teardownTrigger: string
  ): Record<string, unknown> => {
    const nowMs = getNowMs();
    return {
      teardown_reason: teardownReason,
      teardown_trigger: teardownTrigger,
      ...buildNativeTailTraceFields(nowMs, getNativeTailEvidenceSnapshot()),
    };
  };

  const cancelPendingGrace = (reason: string): boolean => {
    const pending = pendingNativeTailGraceRef.current;
    if (pending.timeoutId === null) {
      return false;
    }
    clearTimeout(pending.timeoutId);
    const nowMs = getNowMs();
    logTabletTrace('frontend.ingress.native_tail_grace_cancel', {
      reason,
      stage: pending.stage,
      pointer_id: pending.pointerId,
      trigger: pending.trigger,
      remaining_ms: Math.max(0, pending.deadlineAtMs - nowMs),
      ...buildNativeTailTraceFields(nowMs, getNativeTailEvidenceSnapshot()),
    });
    pendingNativeTailGraceRef.current = createDefaultPendingNativeTailGraceState();
    return true;
  };

  const resolvePendingGrace = (params: {
    resolution: 'timeout' | 'pointerdown_restart';
    stage: string;
    pointerId?: number;
  }): boolean => {
    const pending = pendingNativeTailGraceRef.current;
    if (pending.timeoutId === null) {
      return false;
    }
    clearTimeout(pending.timeoutId);
    pendingNativeTailGraceRef.current = createDefaultPendingNativeTailGraceState();
    const nowMs = getNowMs();
    const tracePayload = buildTeardownTracePayload(
      `tail_grace_${params.resolution}`,
      pending.trigger
    );
    logTabletTrace(
      params.resolution === 'timeout'
        ? 'frontend.ingress.native_tail_grace_timeout'
        : 'frontend.ingress.native_tail_grace_flush',
      {
        stage: params.stage,
        pointer_id: params.pointerId ?? pending.pointerId,
        trigger: pending.trigger,
        scheduled_stage: pending.stage,
        held_for_ms: Math.max(0, nowMs - pending.scheduledAtMs),
        ...tracePayload,
      }
    );
    if (params.resolution === 'timeout') {
      armStaleTailIsolation(`${params.stage}.tail_grace_timeout`);
    }
    teardownSessionWithFinish({
      stage: params.stage,
      pointerId: params.pointerId ?? pending.pointerId ?? undefined,
      teardownPayload: tracePayload,
      teardownUnifiedIngressStroke,
      endPointerSession,
      requestFinishCurrentStroke,
    });
    return true;
  };

  const scheduleGraceTeardown = (params: {
    stage: string;
    pointerId?: number;
    trigger: NativeTailGraceTrigger;
    reason: string;
  }): void => {
    cancelPendingGrace('rearm');
    const nowMs = getNowMs();
    const deadlineAtMs = nowMs + NATIVE_TAIL_GRACE_WINDOW_MS;
    logTabletTrace('frontend.ingress.native_tail_grace_arm', {
      stage: params.stage,
      pointer_id: params.pointerId ?? activePointerIdRef.current,
      trigger: params.trigger,
      hold_reason: params.reason,
      ...buildNativeTailTraceFields(nowMs, getNativeTailEvidenceSnapshot()),
    });
    const timeoutId = setTimeout(() => {
      resolvePendingGrace({
        resolution: 'timeout',
        stage: `${params.stage}.tail_grace_timeout`,
        pointerId: params.pointerId,
      });
    }, NATIVE_TAIL_GRACE_WINDOW_MS);
    pendingNativeTailGraceRef.current = {
      timeoutId,
      pointerId: params.pointerId ?? activePointerIdRef.current,
      stage: params.stage,
      trigger: params.trigger,
      scheduledAtMs: nowMs,
      deadlineAtMs,
    };
  };

  const maybeHoldTeardown = (params: {
    trigger: NativeTailGraceTrigger;
    stage: string;
    pointerId?: number;
  }): boolean => {
    const nowMs = getNowMs();
    const evidence = getNativeTailEvidenceSnapshot();
    const decision = shouldHoldNativeTailGrace(params.trigger, nowMs, evidence);
    const fallbackRecentNativeContact =
      params.trigger === 'dom_pointerup' &&
      evidence.lastNativeConsume !== null &&
      nowMs - evidence.lastNativeConsume.observedAtMs <= NATIVE_TAIL_GRACE_WINDOW_MS &&
      evidence.lastNativeConsume.phase !== 'up';
    if (!decision.hold && !fallbackRecentNativeContact) {
      return false;
    }
    scheduleGraceTeardown({
      stage: params.stage,
      pointerId: params.pointerId,
      trigger: params.trigger,
      reason: decision.hold ? decision.reason : 'recent_native_contact_after_dom_pointerup',
    });
    return true;
  };

  const noteAcceptedEvidence = (input: AcceptedNativeTailEvidenceInput): void => {
    if (input.source !== 'wintab' && input.source !== 'macnative') {
      return;
    }
    if (input.phase !== 'down' && input.phase !== 'move' && input.phase !== 'up') {
      return;
    }

    const observedAtMs = getNowMs();
    const physicalXPx =
      typeof input.physicalXPx === 'number' && Number.isFinite(input.physicalXPx)
        ? input.physicalXPx
        : input.fallbackXPx;
    const physicalYPx =
      typeof input.physicalYPx === 'number' && Number.isFinite(input.physicalYPx)
        ? input.physicalYPx
        : input.fallbackYPx;
    const nextEvidence: NativeTailPointEvidence = {
      source: input.source as NativeTailGraceSource,
      pointerId: input.pointerId,
      strokeId: input.strokeId,
      phase: input.phase as NativeTailGracePhase,
      pressure: input.pressure,
      hostTimeUs: input.hostTimeUs,
      deviceTimeUs: input.deviceTimeUs,
      observedAtMs,
      physicalXPx,
      physicalYPx,
      mappedCanvasX: input.mappedCanvasX,
      mappedCanvasY: input.mappedCanvasY,
    };

    const previousEvidence = nativeTailEvidenceRef.current.lastNativeConsume;
    if (
      previousEvidence &&
      previousEvidence.pointerId === nextEvidence.pointerId &&
      previousEvidence.strokeId === nextEvidence.strokeId &&
      nextEvidence.phase !== 'up'
    ) {
      const dx = nextEvidence.physicalXPx - previousEvidence.physicalXPx;
      const dy = nextEvidence.physicalYPx - previousEvidence.physicalYPx;
      const displacementPhysicalPx = Math.hypot(dx, dy);
      if (Number.isFinite(displacementPhysicalPx) && displacementPhysicalPx > 0) {
        nativeTailEvidenceRef.current.lastMovement = {
          pointerId: nextEvidence.pointerId,
          strokeId: nextEvidence.strokeId,
          hostTimeUs: nextEvidence.hostTimeUs,
          observedAtMs,
          displacementPhysicalPx,
        };
      }
    }

    nativeTailEvidenceRef.current.lastNativeConsume = nextEvidence;
    if (nextEvidence.phase !== 'up' && nextEvidence.pressure > 0) {
      nativeTailEvidenceRef.current.lastPositivePressure = nextEvidence;
    }
  };

  const maybeCancelPendingGraceFromNativeEvidence = (input: {
    source: 'wintab' | 'macnative' | 'pointerevent';
    phase: 'down' | 'move' | 'up' | 'hover';
    pressure: number;
  }): boolean => {
    if (pendingNativeTailGraceRef.current.timeoutId === null) {
      return false;
    }
    if (input.source !== 'wintab' && input.source !== 'macnative') {
      return false;
    }
    if ((input.phase !== 'down' && input.phase !== 'move') || input.pressure <= 0) {
      return false;
    }
    return cancelPendingGrace('native_continuation');
  };

  const recordAcceptedEvidence = (input: AcceptedNativeTailEvidenceInput): void => {
    noteAcceptedEvidence(input);
    maybeCancelPendingGraceFromNativeEvidence({
      source: input.source,
      phase: input.phase,
      pressure: input.pressure,
    });
  };

  return {
    buildTeardownTracePayload,
    cancelPendingGrace,
    maybeHoldTeardown,
    recordAcceptedEvidence,
    resetEvidence,
    resolvePendingGrace,
  };
}
