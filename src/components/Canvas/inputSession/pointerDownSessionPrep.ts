import type { MutableRefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import { isStrokeTool, type ToolType } from '@/stores/tool';
import { isAppExitBlockingInput } from '@/stores/appExit';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { isNativeTabletStreamingState, resolveStreamingBackendName } from '../inputUtils';
import { logTabletTrace } from '@/utils/tabletTrace';
import type { PendingNativeTailGraceState } from './nativeTailController';

interface PreparePointerDownSessionParams {
  pe: PointerEvent;
  currentTool: ToolType;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  activePointerIdRef: MutableRefObject<number | null>;
  activeSessionBackendRef: MutableRefObject<string | null>;
  sessionStartedWithoutTrustedDownRef: MutableRefObject<boolean>;
  lastTrustedPointerDownAtMsRef: MutableRefObject<number>;
  pendingNativeTailGraceRef: MutableRefObject<PendingNativeTailGraceState>;
  finishingStrokePromiseRef: MutableRefObject<Promise<void> | null>;
  usingRawInput: MutableRefObject<boolean>;
  markDomPointerActivity: () => void;
  leaveFocusIsolation: (event: PointerEvent) => boolean;
  resetNativeWaitRecoveryState: () => void;
  resolvePendingNativeTailGrace: (params: {
    resolution: 'timeout' | 'pointerdown_restart';
    stage: string;
    pointerId?: number;
  }) => boolean;
  getNowMs: () => number;
  requestFinishCurrentStroke: () => Promise<void>;
  beginPointerSession: (pointerId: number, isTrusted: boolean) => void;
  resetNativeSessionRouter: () => void;
  endPointerSession: (pointerId?: number) => void;
  duplicatePointerDownIgnoreWindowMs: number;
}

type PreparePointerDownSessionResult =
  | { proceed: false }
  | { proceed: true; tabletStateSnapshot: ReturnType<typeof useTabletStore.getState> };

function normalizeBackendSessionKey(backendName: string | null): string {
  if (typeof backendName !== 'string' || backendName.length <= 0) {
    return 'none';
  }
  return backendName.toLowerCase();
}

function finalizePointerDownSessionState(
  params: PreparePointerDownSessionParams
): PreparePointerDownSessionResult {
  const {
    pe,
    isDrawingRef,
    strokeStateRef,
    activePointerIdRef,
    activeSessionBackendRef,
    sessionStartedWithoutTrustedDownRef,
    usingRawInput,
    resetNativeWaitRecoveryState,
    resetNativeSessionRouter,
    endPointerSession,
  } = params;
  const tabletStateSnapshot = useTabletStore.getState();
  const currentBackendSessionKey = normalizeBackendSessionKey(
    resolveStreamingBackendName(tabletStateSnapshot.activeBackend, tabletStateSnapshot.backend)
  );
  const activeSessionBackend = activeSessionBackendRef.current;

  const activePointerId = activePointerIdRef.current;
  if (activePointerId !== null && activePointerId !== pe.pointerId) {
    const shouldResetSessionForBackendSwitch =
      activeSessionBackend !== null && activeSessionBackend !== currentBackendSessionKey;
    if (!shouldResetSessionForBackendSwitch) {
      logTabletTrace('frontend.pointerdown.blocked_active_pointer_mismatch', {
        pointer_id: pe.pointerId,
        active_pointer_id: activePointerId,
        previous_backend: activeSessionBackend,
        current_backend: currentBackendSessionKey,
        stroke_state: strokeStateRef.current,
        is_drawing: isDrawingRef.current,
      });
      return { proceed: false };
    }
    logTabletTrace('frontend.pointerdown.backend_switch_session_reset', {
      stale_pointer_id: activePointerId,
      incoming_pointer_id: pe.pointerId,
      previous_backend: activeSessionBackend,
      current_backend: currentBackendSessionKey,
    });
    usingRawInput.current = false;
    resetNativeWaitRecoveryState();
    sessionStartedWithoutTrustedDownRef.current = false;
    resetNativeSessionRouter();
    endPointerSession(activePointerId);
  }

  return {
    proceed: true,
    tabletStateSnapshot,
  };
}

export function preparePointerDownSession(
  params: PreparePointerDownSessionParams
): PreparePointerDownSessionResult | Promise<PreparePointerDownSessionResult> {
  const {
    pe,
    currentTool,
    isDrawingRef,
    strokeStateRef,
    activePointerIdRef,
    activeSessionBackendRef,
    sessionStartedWithoutTrustedDownRef,
    lastTrustedPointerDownAtMsRef,
    pendingNativeTailGraceRef,
    finishingStrokePromiseRef,
    markDomPointerActivity,
    leaveFocusIsolation,
    resetNativeWaitRecoveryState,
    resolvePendingNativeTailGrace,
    getNowMs,
    requestFinishCurrentStroke,
    beginPointerSession,
    duplicatePointerDownIgnoreWindowMs,
  } = params;

  // A mirrored script event cannot take ownership from a live native stroke.
  // Trusted late DOM arrivals still follow the normal adoption path below.
  if (
    !pe.isTrusted &&
    pe.pointerType === 'pen' &&
    isStrokeTool(currentTool) &&
    sessionStartedWithoutTrustedDownRef.current &&
    isDrawingRef.current &&
    activePointerIdRef.current !== null &&
    isNativeTabletStreamingState(useTabletStore.getState())
  ) {
    return { proceed: false };
  }
  markDomPointerActivity();
  if (useUiInteractionStore.getState().isCanvasInputLocked || isAppExitBlockingInput()) {
    logTabletTrace('frontend.pointerdown.blocked_input_lock', {
      pointer_id: pe.pointerId,
      client_x: pe.clientX,
      client_y: pe.clientY,
      is_trusted: pe.isTrusted,
      stroke_state: strokeStateRef.current,
      is_drawing: isDrawingRef.current,
    });
    return { proceed: false };
  }
  if (!leaveFocusIsolation(pe)) {
    return { proceed: false };
  }
  resetNativeWaitRecoveryState();

  const wantsStrokeInput = isStrokeTool(currentTool);
  if (wantsStrokeInput && pendingNativeTailGraceRef.current.timeoutId !== null) {
    resolvePendingNativeTailGrace({
      resolution: 'pointerdown_restart',
      stage: 'pointerdown.restart_previous_tail_grace',
      pointerId: pe.pointerId,
    });
  }

  const tabletStateSnapshot = useTabletStore.getState();
  const currentBackendSessionKey = normalizeBackendSessionKey(
    resolveStreamingBackendName(tabletStateSnapshot.activeBackend, tabletStateSnapshot.backend)
  );
  const activeSessionBackend = activeSessionBackendRef.current;
  const sameBackendDuplicateSession =
    activeSessionBackend !== null && activeSessionBackend === currentBackendSessionKey;
  const duplicatePointerDownAgeMs = getNowMs() - lastTrustedPointerDownAtMsRef.current;
  const isActiveDuplicatePointerDown =
    wantsStrokeInput &&
    pe.isTrusted &&
    isDrawingRef.current &&
    activePointerIdRef.current === pe.pointerId &&
    isNativeTabletStreamingState(tabletStateSnapshot);
  const shouldAdoptLateTrustedPointerDown =
    isActiveDuplicatePointerDown &&
    sameBackendDuplicateSession &&
    sessionStartedWithoutTrustedDownRef.current;
  const shouldIgnoreDuplicatePointerDown =
    sameBackendDuplicateSession && duplicatePointerDownAgeMs <= duplicatePointerDownIgnoreWindowMs;

  if (isActiveDuplicatePointerDown) {
    if (shouldAdoptLateTrustedPointerDown) {
      logTabletTrace('frontend.pointerdown.duplicate_adopted', {
        pointer_id: pe.pointerId,
        stroke_state: strokeStateRef.current,
        duplicate_age_ms: duplicatePointerDownAgeMs,
        duplicate_ignore_window_ms: duplicatePointerDownIgnoreWindowMs,
        session_backend: activeSessionBackend,
        current_backend: currentBackendSessionKey,
      });
      beginPointerSession(pe.pointerId, true);
      return { proceed: false };
    }
    if (shouldIgnoreDuplicatePointerDown) {
      logTabletTrace('frontend.pointerdown.duplicate_ignored', {
        pointer_id: pe.pointerId,
        stroke_state: strokeStateRef.current,
        duplicate_age_ms: duplicatePointerDownAgeMs,
        duplicate_ignore_window_ms: duplicatePointerDownIgnoreWindowMs,
        session_backend: activeSessionBackend,
        current_backend: currentBackendSessionKey,
        session_started_without_trusted_down: sessionStartedWithoutTrustedDownRef.current,
      });
      return { proceed: false };
    }
    logTabletTrace('frontend.pointerdown.duplicate_force_restart', {
      pointer_id: pe.pointerId,
      stroke_state: strokeStateRef.current,
      duplicate_age_ms: duplicatePointerDownAgeMs,
      duplicate_ignore_window_ms: duplicatePointerDownIgnoreWindowMs,
      session_backend: activeSessionBackend,
      current_backend: currentBackendSessionKey,
      session_started_without_trusted_down: sessionStartedWithoutTrustedDownRef.current,
    });
  }

  if (wantsStrokeInput) {
    const shouldFinishCurrentStroke =
      isDrawingRef.current || strokeStateRef.current === 'finishing';
    if (finishingStrokePromiseRef.current || shouldFinishCurrentStroke) {
      const finishingStrokePromise = finishingStrokePromiseRef.current;
      return (async () => {
        if (finishingStrokePromise) {
          await finishingStrokePromise;
        }
        if (shouldFinishCurrentStroke) {
          await requestFinishCurrentStroke();
        }
        return finalizePointerDownSessionState(params);
      })();
    }
  }

  return finalizePointerDownSessionState(params);
}
