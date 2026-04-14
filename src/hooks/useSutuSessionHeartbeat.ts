import { useEffect, useRef } from 'react';
import { closeSutuBoardSession, touchSutuBoardSession } from '@/artboard/persistence';
import type { ArtboardSutuSessionState } from '@/artboard/types';
import { isTauriRuntime } from '@/platform/adapter';

interface ActiveSutuSessionHandle {
  boardPath: string;
  sessionId: string;
}

function resolveActiveSutuSession(
  boardPath: string | null,
  sessionId: string | null
): ActiveSutuSessionHandle | null {
  if (!boardPath || !boardPath.toLowerCase().endsWith('.sutu') || !sessionId) {
    return null;
  }
  return { boardPath, sessionId };
}

function isSameActiveSession(
  previous: ActiveSutuSessionHandle | null,
  next: ActiveSutuSessionHandle | null
): boolean {
  return previous?.boardPath === next?.boardPath && previous?.sessionId === next?.sessionId;
}

function closeActiveSutuSession(activeSession: ActiveSutuSessionHandle | null): void {
  if (!activeSession) {
    return;
  }
  void closeSutuBoardSession(activeSession.boardPath, activeSession.sessionId);
}

export function useSutuSessionHeartbeat(
  boardPath: string | null,
  sutuSession: ArtboardSutuSessionState | null
): void {
  const activeSessionRef = useRef<ActiveSutuSessionHandle | null>(null);
  const sessionId = sutuSession?.sessionId ?? null;
  const heartbeatMs = Math.max(1000, sutuSession?.heartbeatIntervalMs ?? 5000);

  useEffect(() => {
    if (!isTauriRuntime()) {
      activeSessionRef.current = null;
      return;
    }
    const nextActiveSession = resolveActiveSutuSession(boardPath, sessionId);
    const previousActiveSession = activeSessionRef.current;
    if (previousActiveSession && !isSameActiveSession(previousActiveSession, nextActiveSession)) {
      closeActiveSutuSession(previousActiveSession);
    }
    activeSessionRef.current = nextActiveSession;
  }, [boardPath, sessionId]);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    const activeSession = resolveActiveSutuSession(boardPath, sessionId);
    if (!activeSession) {
      return;
    }
    const timerId = window.setInterval(() => {
      void touchSutuBoardSession(activeSession.boardPath, activeSession.sessionId);
    }, heartbeatMs);
    return () => {
      window.clearInterval(timerId);
    };
  }, [boardPath, sessionId, heartbeatMs]);

  useEffect(() => {
    return () => {
      if (!isTauriRuntime()) {
        activeSessionRef.current = null;
        return;
      }
      const activeSession = activeSessionRef.current;
      activeSessionRef.current = null;
      if (!activeSession) {
        return;
      }
      void closeSutuBoardSession(activeSession.boardPath, activeSession.sessionId);
    };
  }, []);
}
