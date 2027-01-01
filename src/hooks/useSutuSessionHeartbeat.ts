import { useEffect, useRef } from 'react';
import { closeSutuBoardSession, touchSutuBoardSession } from '@/artboard/persistence';
import type { ArtboardSutuSessionState } from '@/artboard/types';
import { getRuntimeCapabilities } from '@/platform/runtime';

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

function isDatabaseLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes('database is locked');
}

async function runSutuSessionCommand(
  kind: 'touch' | 'close',
  activeSession: ActiveSutuSessionHandle
): Promise<void> {
  try {
    if (kind === 'touch') {
      await touchSutuBoardSession(activeSession.boardPath, activeSession.sessionId);
      return;
    }
    await closeSutuBoardSession(activeSession.boardPath, activeSession.sessionId);
  } catch (error) {
    if (isDatabaseLockedError(error)) {
      console.debug(`[sutu] skipped ${kind} session heartbeat while database is locked`, error);
      return;
    }
    console.warn(`[sutu] failed to ${kind} session heartbeat`, error);
  }
}

function closeActiveSutuSession(activeSession: ActiveSutuSessionHandle | null): void {
  if (!activeSession) {
    return;
  }
  void runSutuSessionCommand('close', activeSession);
}

export function useSutuSessionHeartbeat(
  boardPath: string | null,
  sutuSession: ArtboardSutuSessionState | null
): void {
  const activeSessionRef = useRef<ActiveSutuSessionHandle | null>(null);
  const sessionId = sutuSession?.sessionId ?? null;
  const heartbeatMs = Math.max(1000, sutuSession?.heartbeatIntervalMs ?? 5000);

  useEffect(() => {
    if (!getRuntimeCapabilities().sessionHeartbeat) {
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
    if (!getRuntimeCapabilities().sessionHeartbeat) {
      return;
    }
    const activeSession = resolveActiveSutuSession(boardPath, sessionId);
    if (!activeSession) {
      return;
    }
    const timerId = window.setInterval(() => {
      void runSutuSessionCommand('touch', activeSession);
    }, heartbeatMs);
    return () => {
      window.clearInterval(timerId);
    };
  }, [boardPath, sessionId, heartbeatMs]);

  useEffect(() => {
    return () => {
      if (!getRuntimeCapabilities().sessionHeartbeat) {
        activeSessionRef.current = null;
        return;
      }
      const activeSession = activeSessionRef.current;
      activeSessionRef.current = null;
      if (!activeSession) {
        return;
      }
      void runSutuSessionCommand('close', activeSession);
    };
  }, []);
}
