import { useRef, type MutableRefObject } from 'react';
import { useSelectionStore, type SelectionPoint, type SelectionSnapshot } from '@/stores/selection';
import type {
  LassoTextureCancelReason,
  LassoTextureLifecycleCallbacks,
  LassoTextureSessionStartedPayload,
} from './selectionHandlerTypes';

interface ActiveLassoTextureLifecycleSession {
  sessionId: number;
  pointerId: number | null;
  layerId: string;
  selectionBefore: SelectionSnapshot;
  lifecycle: LassoTextureLifecycleCallbacks;
}

interface UseLassoTextureLifecycleSessionParams {
  selectionHistoryBeforeRef: MutableRefObject<SelectionSnapshot | null>;
  resetGestureRefs: () => void;
}

interface StartLassoTextureSessionInput {
  pointerId: number | null;
  layerId: string;
  point: SelectionPoint;
  mode: LassoTextureSessionStartedPayload['mode'];
  selectionBefore: SelectionSnapshot;
  lifecycle: LassoTextureLifecycleCallbacks;
}

export function useLassoTextureLifecycleSession({
  selectionHistoryBeforeRef,
  resetGestureRefs,
}: UseLassoTextureLifecycleSessionParams) {
  const nextSessionIdRef = useRef(1);
  const sessionRef = useRef<ActiveLassoTextureLifecycleSession | null>(null);

  const restoreSelection = (selectionBefore: SelectionSnapshot): void => {
    selectionHistoryBeforeRef.current = null;
    useSelectionStore.getState().applySnapshot(selectionBefore);
    resetGestureRefs();
  };

  const start = (input: StartLassoTextureSessionInput): void => {
    const session = {
      sessionId: nextSessionIdRef.current++,
      pointerId: input.pointerId,
      layerId: input.layerId,
      selectionBefore: input.selectionBefore,
      lifecycle: input.lifecycle,
    };
    sessionRef.current = session;
    session.lifecycle.started({
      sessionId: session.sessionId,
      pointerId: session.pointerId,
      layerId: session.layerId,
      point: { ...input.point },
      mode: input.mode,
      selectionBefore: input.selectionBefore,
    });
  };

  const update = (path: readonly SelectionPoint[]): void => {
    const session = sessionRef.current;
    if (!session) return;
    session.lifecycle.updated({
      sessionId: session.sessionId,
      pointerId: session.pointerId,
      layerId: session.layerId,
      path: path.map((point) => ({ ...point })),
    });
  };

  const cancel = (reason: LassoTextureCancelReason, pointerId?: number): boolean => {
    const session = sessionRef.current;
    if (!session || (pointerId !== undefined && session.pointerId !== pointerId)) return false;
    sessionRef.current = null;
    try {
      session.lifecycle.cancelled({
        sessionId: session.sessionId,
        pointerId: session.pointerId,
        layerId: session.layerId,
        reason,
      });
    } finally {
      restoreSelection(session.selectionBefore);
    }
    return true;
  };

  const finish = async (path: readonly SelectionPoint[], pointerId?: number): Promise<boolean> => {
    const session = sessionRef.current;
    if (!session || (pointerId !== undefined && session.pointerId !== pointerId)) return false;
    sessionRef.current = null;
    const pathSnapshot = path.map((point) => ({ ...point }));
    restoreSelection(session.selectionBefore);
    if (pathSnapshot.length < 3) {
      try {
        session.lifecycle.cancelled({
          sessionId: session.sessionId,
          pointerId: session.pointerId,
          layerId: session.layerId,
          reason: 'insufficient-points',
        });
      } catch (error) {
        console.error('[LassoTexture] Cancel failed', error);
      }
      return true;
    }
    try {
      await Promise.resolve(
        session.lifecycle.finished({
          sessionId: session.sessionId,
          pointerId: session.pointerId,
          layerId: session.layerId,
          path: pathSnapshot,
        })
      );
    } catch (error) {
      console.error('[LassoTexture] Finish failed', error);
    }
    return true;
  };

  const isActive = (): boolean => sessionRef.current !== null;
  const matchesPointer = (pointerId: number): boolean => {
    const session = sessionRef.current;
    return !session || session.pointerId === pointerId;
  };

  return { start, update, cancel, finish, isActive, matchesPointer };
}
