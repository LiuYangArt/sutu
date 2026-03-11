import type { MutableRefObject } from 'react';

function resolveCompletionPrefix(
  type: PointerEvent['type']
): 'pointerup' | 'pointercancel' | 'lostpointercapture' {
  if (type === 'pointercancel') {
    return 'pointercancel';
  }
  if (type === 'lostpointercapture') {
    return 'lostpointercapture';
  }
  return 'pointerup';
}

interface HandlePointerUpFocusIsolationParams {
  nativeEvent: PointerEvent;
  usingRawInput: MutableRefObject<boolean>;
  resetNativeWaitRecoveryState: () => void;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
}

export function handlePointerUpFocusIsolation({
  nativeEvent,
  usingRawInput,
  resetNativeWaitRecoveryState,
  teardownUnifiedIngressStroke,
  endPointerSession,
}: HandlePointerUpFocusIsolationParams): void {
  usingRawInput.current = false;
  resetNativeWaitRecoveryState();
  const completionPrefix = resolveCompletionPrefix(nativeEvent.type);
  teardownUnifiedIngressStroke(`${completionPrefix}.focus_isolation`);
  endPointerSession(nativeEvent.pointerId);
}
