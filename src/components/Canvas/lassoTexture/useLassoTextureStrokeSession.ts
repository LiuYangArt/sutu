import { useCallback, useEffect, useRef } from 'react';
import type { SelectionPoint, SelectionSnapshot } from '@/stores/selection';
import type {
  LassoTextureSessionCancelledPayload,
  LassoTextureSessionIdentity,
  LassoTextureSessionPathPayload,
  LassoTextureSessionStartedPayload,
} from '../selectionHandlerTypes';

export type LassoTextureSessionPhase =
  | 'prewarm'
  | 'capture'
  | 'begin'
  | 'render'
  | 'commit'
  | 'save'
  | 'thumbnail'
  | 'composite'
  | 'abort'
  | 'discard';

export interface LassoTextureSessionContext extends LassoTextureSessionIdentity {
  selectionBefore: SelectionSnapshot;
  startedAtMs: number;
}

export interface LassoTextureRenderContext extends LassoTextureSessionContext {
  path: readonly SelectionPoint[];
  frameIndex: number;
}

export interface LassoTextureCommitResult {
  committed: boolean;
}

export interface UseLassoTextureStrokeSessionParams {
  enabled: boolean;
  activeLayerId: string | null;
  prewarm: (context: LassoTextureSessionContext) => void | Promise<void>;
  capture: (context: LassoTextureSessionContext) => void | Promise<void>;
  begin: (context: LassoTextureSessionContext) => void | Promise<void>;
  render: (context: LassoTextureRenderContext) => void;
  renderGpuFrame: (context: LassoTextureRenderContext) => void;
  commit: (
    context: LassoTextureSessionContext
  ) => LassoTextureCommitResult | Promise<LassoTextureCommitResult>;
  abort: (context: LassoTextureSessionContext) => void;
  discard: (context: LassoTextureSessionContext) => void;
  save: (context: LassoTextureSessionContext) => void;
  composite: (context: LassoTextureSessionContext) => void;
  updateThumbnail: (layerId: string) => void;
  onError?: (
    error: unknown,
    phase: LassoTextureSessionPhase,
    context: LassoTextureSessionContext
  ) => void;
}

export interface LassoTextureStrokeSessionCallbacks {
  start: (payload: LassoTextureSessionStartedPayload) => void;
  update: (payload: LassoTextureSessionPathPayload) => void;
  finish: (payload: LassoTextureSessionPathPayload) => Promise<boolean>;
  cancel: (payload: LassoTextureSessionCancelledPayload) => void;
}

type SessionStatus = 'starting' | 'active' | 'finishing' | 'cancelled' | 'finished';

interface LiveSession extends LassoTextureSessionContext {
  token: number;
  status: SessionStatus;
  latestPath: SelectionPoint[];
  latestVersion: number;
  renderedVersion: number;
  frameIndex: number;
  rafId: number | null;
  cleanupDone: boolean;
  readyPromise: Promise<boolean>;
  finishPromise: Promise<boolean> | null;
}

function clonePath(path: readonly SelectionPoint[]): SelectionPoint[] {
  return path.map((point) => ({ ...point }));
}

function pathsEqual(left: readonly SelectionPoint[], right: readonly SelectionPoint[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftPoint = left[index];
    const rightPoint = right[index];
    if (
      !leftPoint ||
      !rightPoint ||
      leftPoint.x !== rightPoint.x ||
      leftPoint.y !== rightPoint.y ||
      leftPoint.type !== rightPoint.type
    ) {
      return false;
    }
  }
  return true;
}

function identityMatches(
  session: LassoTextureSessionIdentity,
  payload: LassoTextureSessionIdentity
): boolean {
  return (
    session.sessionId === payload.sessionId &&
    session.pointerId === payload.pointerId &&
    session.layerId === payload.layerId
  );
}

function createRenderContext(
  session: LiveSession,
  path: readonly SelectionPoint[]
): LassoTextureRenderContext {
  return {
    sessionId: session.sessionId,
    pointerId: session.pointerId,
    layerId: session.layerId,
    selectionBefore: session.selectionBefore,
    startedAtMs: session.startedAtMs,
    path: clonePath(path),
    frameIndex: session.frameIndex,
  };
}

export function useLassoTextureStrokeSession(
  params: UseLassoTextureStrokeSessionParams
): LassoTextureStrokeSessionCallbacks {
  const callbacksRef = useRef(params);
  callbacksRef.current = params;
  const { enabled, activeLayerId } = params;

  const sessionRef = useRef<LiveSession | null>(null);
  const tokenRef = useRef(0);
  const startupTailRef = useRef<Promise<void>>(Promise.resolve());

  const reportError = useCallback(
    (error: unknown, phase: LassoTextureSessionPhase, session: LiveSession): void => {
      try {
        callbacksRef.current.onError?.(error, phase, session);
      } catch (reportingError) {
        console.error('[LassoTextureSession] Error reporter failed', reportingError);
      }
    },
    []
  );

  const callSafely = useCallback(
    (
      phase: Extract<LassoTextureSessionPhase, 'abort' | 'discard' | 'composite'>,
      session: LiveSession,
      callback: (context: LassoTextureSessionContext) => void
    ): void => {
      try {
        callback(session);
      } catch (error) {
        reportError(error, phase, session);
      }
    },
    [reportError]
  );

  const isCurrent = useCallback((session: LiveSession): boolean => {
    return (
      sessionRef.current === session &&
      session.token === tokenRef.current &&
      session.status !== 'cancelled' &&
      session.status !== 'finished'
    );
  }, []);

  const cancelFrame = useCallback((session: LiveSession): void => {
    if (session.rafId === null) return;
    cancelAnimationFrame(session.rafId);
    session.rafId = null;
  }, []);

  const cleanupSession = useCallback(
    (session: LiveSession, present: boolean): void => {
      cancelFrame(session);
      if (!session.cleanupDone) {
        session.cleanupDone = true;
        callSafely('abort', session, callbacksRef.current.abort);
        callSafely('discard', session, callbacksRef.current.discard);
      }
      if (present) {
        callSafely('composite', session, callbacksRef.current.composite);
      }
    },
    [callSafely, cancelFrame]
  );

  const terminateSession = useCallback(
    (session: LiveSession, present: boolean): void => {
      if (session.status === 'cancelled' || session.status === 'finished') return;
      session.status = 'cancelled';
      if (sessionRef.current === session) {
        sessionRef.current = null;
        tokenRef.current += 1;
      }
      cleanupSession(session, present);
    },
    [cleanupSession]
  );

  const setLatestPath = useCallback(
    (session: LiveSession, path: readonly SelectionPoint[]): void => {
      if (pathsEqual(session.latestPath, path)) return;
      session.latestPath = clonePath(path);
      session.latestVersion += 1;
    },
    []
  );

  const renderLatest = useCallback(
    (session: LiveSession): boolean => {
      if (!isCurrent(session) || session.latestPath.length < 3) return false;
      if (session.renderedVersion === session.latestVersion) return false;

      const context = createRenderContext(session, session.latestPath);
      try {
        callbacksRef.current.render(context);
        callbacksRef.current.renderGpuFrame(context);
      } catch (error) {
        reportError(error, 'render', session);
        terminateSession(session, true);
        return false;
      }
      session.renderedVersion = session.latestVersion;
      session.frameIndex += 1;
      return true;
    },
    [isCurrent, reportError, terminateSession]
  );

  const scheduleLatest = useCallback(
    (session: LiveSession): void => {
      if (!isCurrent(session) || session.status !== 'active' || session.latestPath.length < 3)
        return;
      if (session.renderedVersion === session.latestVersion || session.rafId !== null) return;
      session.rafId = requestAnimationFrame(() => {
        session.rafId = null;
        renderLatest(session);
        if (
          isCurrent(session) &&
          session.status === 'active' &&
          session.renderedVersion !== session.latestVersion
        ) {
          scheduleLatest(session);
        }
      });
    },
    [isCurrent, renderLatest]
  );

  const initializeSession = useCallback(
    async (session: LiveSession): Promise<boolean> => {
      if (!isCurrent(session)) return false;
      try {
        await callbacksRef.current.prewarm(session);
      } catch (error) {
        reportError(error, 'prewarm', session);
        if (isCurrent(session)) terminateSession(session, true);
        return false;
      }
      if (!isCurrent(session)) return false;

      try {
        await callbacksRef.current.capture(session);
      } catch (error) {
        reportError(error, 'capture', session);
        if (isCurrent(session)) terminateSession(session, true);
        return false;
      }
      if (!isCurrent(session)) {
        callSafely('discard', session, callbacksRef.current.discard);
        return false;
      }

      try {
        await callbacksRef.current.begin(session);
      } catch (error) {
        reportError(error, 'begin', session);
        if (isCurrent(session)) terminateSession(session, true);
        return false;
      }
      if (!isCurrent(session)) {
        callSafely('abort', session, callbacksRef.current.abort);
        return false;
      }

      if (session.status === 'starting') {
        session.status = 'active';
        scheduleLatest(session);
      }
      return true;
    },
    [callSafely, isCurrent, reportError, scheduleLatest, terminateSession]
  );

  const start = useCallback(
    (payload: LassoTextureSessionStartedPayload): void => {
      if (!callbacksRef.current.enabled || callbacksRef.current.activeLayerId !== payload.layerId) {
        return;
      }

      const existing = sessionRef.current;
      if (existing) {
        if (identityMatches(existing, payload)) return;
        terminateSession(existing, true);
      }

      const token = tokenRef.current + 1;
      tokenRef.current = token;
      const session: LiveSession = {
        sessionId: payload.sessionId,
        pointerId: payload.pointerId,
        layerId: payload.layerId,
        selectionBefore: payload.selectionBefore,
        startedAtMs: performance.now(),
        token,
        status: 'starting',
        latestPath: [{ ...payload.point }],
        latestVersion: 1,
        renderedVersion: 0,
        frameIndex: 0,
        rafId: null,
        cleanupDone: false,
        readyPromise: Promise.resolve(false),
        finishPromise: null,
      };
      sessionRef.current = session;

      const startup = startupTailRef.current
        .catch(() => undefined)
        .then(() => initializeSession(session));
      session.readyPromise = startup;
      startupTailRef.current = startup.then(
        () => undefined,
        () => undefined
      );
    },
    [initializeSession, terminateSession]
  );

  const update = useCallback(
    (payload: LassoTextureSessionPathPayload): void => {
      const session = sessionRef.current;
      if (!session || !identityMatches(session, payload)) return;
      if (
        session.status === 'finishing' ||
        session.status === 'cancelled' ||
        session.status === 'finished'
      ) {
        return;
      }
      setLatestPath(session, payload.path);
      scheduleLatest(session);
    },
    [scheduleLatest, setLatestPath]
  );

  const finish = useCallback(
    (payload: LassoTextureSessionPathPayload): Promise<boolean> => {
      const session = sessionRef.current;
      if (!session || !identityMatches(session, payload)) return Promise.resolve(false);
      if (session.finishPromise) return session.finishPromise;

      setLatestPath(session, payload.path);
      cancelFrame(session);
      session.status = 'finishing';
      const finishing = (async (): Promise<boolean> => {
        const ready = await session.readyPromise;
        if (!ready || !isCurrent(session)) return false;
        if (session.latestPath.length < 3) {
          terminateSession(session, true);
          return false;
        }

        if (session.renderedVersion !== session.latestVersion && !renderLatest(session)) {
          return false;
        }
        if (!isCurrent(session)) return false;

        let result: LassoTextureCommitResult;
        try {
          result = await callbacksRef.current.commit(session);
        } catch (error) {
          reportError(error, 'commit', session);
          terminateSession(session, true);
          return false;
        }
        if (!isCurrent(session)) {
          callSafely('abort', session, callbacksRef.current.abort);
          callSafely('discard', session, callbacksRef.current.discard);
          return false;
        }
        if (!result.committed) {
          terminateSession(session, true);
          return false;
        }

        try {
          callbacksRef.current.save(session);
        } catch (error) {
          reportError(error, 'save', session);
          terminateSession(session, true);
          return false;
        }
        try {
          callbacksRef.current.updateThumbnail(session.layerId);
        } catch (error) {
          reportError(error, 'thumbnail', session);
        }
        callSafely('composite', session, callbacksRef.current.composite);
        session.status = 'finished';
        sessionRef.current = null;
        return true;
      })();
      session.finishPromise = finishing;
      return finishing;
    },
    [callSafely, cancelFrame, isCurrent, renderLatest, reportError, setLatestPath, terminateSession]
  );

  const cancel = useCallback(
    (payload: LassoTextureSessionCancelledPayload): void => {
      const session = sessionRef.current;
      if (!session || !identityMatches(session, payload)) return;
      terminateSession(session, true);
    },
    [terminateSession]
  );

  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (!enabled || activeLayerId !== session.layerId) {
      terminateSession(session, true);
    }
  }, [activeLayerId, enabled, terminateSession]);

  useEffect(
    () => () => {
      const session = sessionRef.current;
      if (session) terminateSession(session, false);
    },
    [terminateSession]
  );

  return { start, update, finish, cancel };
}
