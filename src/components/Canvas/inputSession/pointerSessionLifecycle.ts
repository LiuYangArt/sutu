import type { MutableRefObject, RefObject } from 'react';
import { useTabletStore } from '@/stores/tablet';
import { resolveStreamingBackendName } from '../inputUtils';
import type { PendingNativeTailGraceState } from './nativeTailController';

interface CreatePointerSessionLifecycleParams {
  containerRef: RefObject<HTMLDivElement | null>;
  activePointerIdRef: MutableRefObject<number | null>;
  pendingNativeTailGraceRef: MutableRefObject<PendingNativeTailGraceState>;
  createDefaultPendingNativeTailGraceState: () => PendingNativeTailGraceState;
  onSessionBegin: (pointerId: number, isTrusted: boolean, activeBackendKey: string) => void;
  onSessionEnd: () => void;
  resetNativeWaitRecoveryState: () => void;
  resetNativeTailEvidence: () => void;
}

function normalizeBackendSessionKey(backendName: string | null): string {
  if (typeof backendName !== 'string' || backendName.length <= 0) {
    return 'none';
  }
  return backendName.toLowerCase();
}

export function createPointerSessionLifecycle({
  containerRef,
  activePointerIdRef,
  pendingNativeTailGraceRef,
  createDefaultPendingNativeTailGraceState,
  onSessionBegin,
  onSessionEnd,
  resetNativeWaitRecoveryState,
  resetNativeTailEvidence,
}: CreatePointerSessionLifecycleParams) {
  const trySetPointerCapture = (pointerId: number, isTrusted: boolean): void => {
    if (!isTrusted) return;
    const container = containerRef.current;
    if (!container) return;
    try {
      container.setPointerCapture(pointerId);
    } catch {
      // Ignore invalid pointer capture on platform/browser edge cases.
    }
  };

  const tryReleasePointerCapture = (pointerId: number | null): void => {
    const container = containerRef.current;
    if (!container || pointerId === null) return;
    try {
      container.releasePointerCapture(pointerId);
    } catch {
      // Ignore invalid pointer release on platform/browser edge cases.
    }
  };

  const beginPointerSession = (pointerId: number, isTrusted: boolean): void => {
    const tabletState = useTabletStore.getState();
    const activeBackendKey = normalizeBackendSessionKey(
      resolveStreamingBackendName(tabletState.activeBackend, tabletState.backend)
    );
    onSessionBegin(pointerId, isTrusted, activeBackendKey);
    activePointerIdRef.current = pointerId;
    trySetPointerCapture(pointerId, isTrusted);
    resetNativeWaitRecoveryState();
    resetNativeTailEvidence();
  };

  const endPointerSession = (pointerId?: number): void => {
    const pendingTailGrace = pendingNativeTailGraceRef.current;
    if (pendingTailGrace.timeoutId !== null) {
      clearTimeout(pendingTailGrace.timeoutId);
      pendingNativeTailGraceRef.current = createDefaultPendingNativeTailGraceState();
    }
    const releaseId =
      typeof pointerId === 'number' ? pointerId : (activePointerIdRef.current ?? null);
    tryReleasePointerCapture(releaseId);
    if (typeof pointerId === 'number' && activePointerIdRef.current !== pointerId) {
      return;
    }
    activePointerIdRef.current = null;
    onSessionEnd();
    resetNativeWaitRecoveryState();
    resetNativeTailEvidence();
  };

  return {
    beginPointerSession,
    endPointerSession,
  };
}
