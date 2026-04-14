import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ArtboardSutuSessionState } from '@/artboard/types';

const { closeSutuBoardSession, touchSutuBoardSession } = vi.hoisted(() => ({
  closeSutuBoardSession: vi.fn(async () => true),
  touchSutuBoardSession: vi.fn(async () => true),
}));

vi.mock('@/artboard/persistence', () => ({
  closeSutuBoardSession,
  touchSutuBoardSession,
}));

vi.mock('@/platform/adapter', () => ({
  isTauriRuntime: vi.fn(() => true),
}));

import { useSutuSessionHeartbeat } from './useSutuSessionHeartbeat';

function createSession(
  overrides: Partial<ArtboardSutuSessionState> = {}
): ArtboardSutuSessionState {
  return {
    sessionId: 'session_a',
    accessMode: 'read-write',
    conflictSessionIds: [],
    crashedSessionIds: [],
    hasRecoveryCandidate: false,
    activeCommitId: 'commit_1',
    recoveryCommitId: null,
    heartbeatIntervalMs: 5000,
    staleTimeoutMs: 20000,
    ...overrides,
  };
}

describe('useSutuSessionHeartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    closeSutuBoardSession.mockClear();
    touchSutuBoardSession.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('does not close the current session when the session object refreshes in place', () => {
    const boardPath = 'C:\\boards\\demo.sutu';
    const { rerender, unmount } = renderHook(
      ({ path, session }: { path: string | null; session: ArtboardSutuSessionState | null }) =>
        useSutuSessionHeartbeat(path, session),
      {
        initialProps: {
          path: boardPath,
          session: createSession({ sessionId: 'session_a', activeCommitId: 'commit_1' }),
        },
      }
    );

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(touchSutuBoardSession).toHaveBeenCalledWith(boardPath, 'session_a');

    rerender({
      path: boardPath,
      session: createSession({ sessionId: 'session_a', activeCommitId: 'commit_2' }),
    });

    expect(closeSutuBoardSession).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(touchSutuBoardSession).toHaveBeenLastCalledWith(boardPath, 'session_a');

    unmount();
    expect(closeSutuBoardSession).toHaveBeenCalledTimes(1);
    expect(closeSutuBoardSession).toHaveBeenLastCalledWith(boardPath, 'session_a');
  });

  it('closes the previous session when the session id changes', () => {
    const boardPath = 'C:\\boards\\demo.sutu';
    const { rerender } = renderHook(
      ({ path, session }: { path: string | null; session: ArtboardSutuSessionState | null }) =>
        useSutuSessionHeartbeat(path, session),
      {
        initialProps: {
          path: boardPath,
          session: createSession({ sessionId: 'session_a' }),
        },
      }
    );

    rerender({
      path: boardPath,
      session: createSession({ sessionId: 'session_b' }),
    });

    expect(closeSutuBoardSession).toHaveBeenCalledTimes(1);
    expect(closeSutuBoardSession).toHaveBeenCalledWith(boardPath, 'session_a');

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(touchSutuBoardSession).toHaveBeenLastCalledWith(boardPath, 'session_b');
  });
});
