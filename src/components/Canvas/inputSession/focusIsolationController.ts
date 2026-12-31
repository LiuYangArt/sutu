import type { MutableRefObject } from 'react';
import { desktopInput, getRuntimeCapabilities } from '@/platform/runtime';
import { getCurrentWindow } from '@/platform/adapter';
import { logTabletTrace } from '@/utils/tabletTrace';

interface DiscardedNativePointsSnapshot {
  rawPoints: Array<unknown>;
  cursor: { seq: number };
  bufferEpoch: number;
}

interface CreateFocusIsolationControllerParams {
  focusIsolationRef: MutableRefObject<boolean>;
  isPanningRef: MutableRefObject<boolean>;
  setIsPanning: (isPanning: boolean) => void;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  usingRawInput: MutableRefObject<boolean>;
  nativeMissingInputStreakRef: MutableRefObject<number>;
  nativeWaitInputStreakRef: MutableRefObject<number>;
  nativeWaitRebaseCooldownUntilMsRef: MutableRefObject<number>;
  nativeWaitRebaseCooldownMs: number;
  getNowMs: () => number;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  discardBufferedNativePoints: (reason: string) => DiscardedNativePointsSnapshot;
  resetNativeIngressState: () => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
  resetNativeWaitRecoveryState: () => void;
}

interface RecoverFromNativeWaitStallParams {
  reason: 'native_empty';
  nativeEvent: PointerEvent;
  mappedCanvas: { x: number; y: number };
  readCursorSeq: number;
  latestNativeSeq: number | null;
  waitStreak: number;
  missingStreak: number;
}

interface FocusIsolationController {
  recoverFromNativeWaitStall: (params: RecoverFromNativeWaitStallParams) => boolean;
  enterFocusIsolation: (reason: string) => void;
  leaveFocusIsolation: (nativeEvent: PointerEvent) => boolean;
}

export function createFocusIsolationController({
  focusIsolationRef,
  isPanningRef,
  setIsPanning,
  panStartRef,
  isZoomingRef,
  zoomStartRef,
  usingRawInput,
  nativeMissingInputStreakRef,
  nativeWaitInputStreakRef,
  nativeWaitRebaseCooldownUntilMsRef,
  nativeWaitRebaseCooldownMs,
  getNowMs,
  teardownUnifiedIngressStroke,
  discardBufferedNativePoints,
  resetNativeIngressState,
  endPointerSession,
  requestFinishCurrentStroke,
  resetNativeWaitRecoveryState,
}: CreateFocusIsolationControllerParams): FocusIsolationController {
  function resetGestureOwnership(): void {
    if (isPanningRef.current) {
      isPanningRef.current = false;
      setIsPanning(false);
      panStartRef.current = null;
    }

    if (isZoomingRef.current) {
      isZoomingRef.current = false;
      zoomStartRef.current = null;
    }
  }

  const recoverFromNativeWaitStall = ({
    reason,
    nativeEvent,
    mappedCanvas,
    readCursorSeq,
    latestNativeSeq,
    waitStreak,
    missingStreak,
  }: RecoverFromNativeWaitStallParams): boolean => {
    const nowMs = getNowMs();
    if (nowMs < nativeWaitRebaseCooldownUntilMsRef.current) {
      return false;
    }
    const cooldownUntilMs = nowMs + nativeWaitRebaseCooldownMs;
    nativeWaitRebaseCooldownUntilMsRef.current = cooldownUntilMs;

    usingRawInput.current = false;
    nativeMissingInputStreakRef.current = 0;
    nativeWaitInputStreakRef.current = 0;

    teardownUnifiedIngressStroke(`pointermove.${reason}.rebase`);
    const dropped = discardBufferedNativePoints(`pointermove.${reason}.rebase_discard`);
    resetNativeIngressState();
    endPointerSession(nativeEvent.pointerId);
    nativeWaitRebaseCooldownUntilMsRef.current = cooldownUntilMs;
    void requestFinishCurrentStroke();

    logTabletTrace('frontend.pointermove.native_wait_rebase', {
      reason,
      pointer_id: nativeEvent.pointerId,
      mapped_canvas_x: mappedCanvas.x,
      mapped_canvas_y: mappedCanvas.y,
      read_cursor_seq: readCursorSeq,
      latest_native_seq: latestNativeSeq,
      wait_streak: waitStreak,
      missing_streak: missingStreak,
      dropped_raw_points: dropped.rawPoints.length,
      dropped_read_cursor_seq: dropped.cursor.seq,
      dropped_buffer_epoch: dropped.bufferEpoch,
      cooldown_ms: nativeWaitRebaseCooldownMs,
    });
    return true;
  };

  const enterFocusIsolation = (reason: string): void => {
    // Ordered desktop resets have already discarded all earlier generations.
    focusIsolationRef.current = reason !== 'desktop_mapping_fence' || !document.hasFocus();
    resetGestureOwnership();
    usingRawInput.current = false;
    resetNativeWaitRecoveryState();
    teardownUnifiedIngressStroke(`focus_isolation.${reason}`);
    const dropped = discardBufferedNativePoints('focus_isolation.discard');
    resetNativeIngressState();
    endPointerSession();
    void requestFinishCurrentStroke();

    logTabletTrace('frontend.focus_isolation.enter', {
      reason,
      dropped_raw_points: dropped.rawPoints.length,
      read_cursor_seq: dropped.cursor.seq,
      buffer_epoch: dropped.bufferEpoch,
    });
  };

  const leaveFocusIsolation = (nativeEvent: PointerEvent): boolean => {
    if (!focusIsolationRef.current) {
      return true;
    }
    if (!nativeEvent.isTrusted) {
      logTabletTrace('frontend.focus_isolation.block_untrusted_pointerdown', {
        pointer_id: nativeEvent.pointerId,
        client_x: nativeEvent.clientX,
        client_y: nativeEvent.clientY,
        event_type: nativeEvent.type,
      });
      return false;
    }

    focusIsolationRef.current = false;
    resetNativeIngressState();
    logTabletTrace('frontend.focus_isolation.exit', {
      pointer_id: nativeEvent.pointerId,
      client_x: nativeEvent.clientX,
      client_y: nativeEvent.clientY,
    });
    return true;
  };

  return {
    recoverFromNativeWaitStall,
    enterFocusIsolation,
    leaveFocusIsolation,
  };
}

export function subscribeWindowMoveIsolation(
  isFocusIsolationActive: () => boolean,
  enterFocusIsolation: (reason: string) => void
): (() => void) | void {
  const input = desktopInput();
  if (input) {
    let lastGeneration = 0;
    return input.onMoved((generation) => {
      if (generation !== undefined) {
        if (!Number.isSafeInteger(generation) || generation <= lastGeneration) return;
        lastGeneration = generation;
        enterFocusIsolation('desktop_mapping_fence');
      } else if (!isFocusIsolationActive()) enterFocusIsolation('window_moved');
    });
  }
  if (!getRuntimeCapabilities().windowMovement) {
    return;
  }

  let disposed = false;
  let unlisten: (() => void) | null = null;

  const registerWindowMoveIsolation = async () => {
    try {
      const appWindow = getCurrentWindow();
      const teardown = await appWindow.onMoved(() => {
        if (disposed) {
          return;
        }
        if (isFocusIsolationActive()) {
          return;
        }
        enterFocusIsolation('window_moved');
      });

      if (disposed) {
        teardown();
        return;
      }

      unlisten = teardown;
    } catch (error) {
      console.warn('[Pointer] Failed to register window move isolation', error);
    }
  };

  void registerWindowMoveIsolation();

  return () => {
    disposed = true;
    if (unlisten) {
      unlisten();
    }
  };
}
