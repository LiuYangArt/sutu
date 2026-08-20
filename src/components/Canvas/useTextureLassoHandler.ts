import { useCallback, useEffect, useRef } from 'react';
import type { SelectionPoint } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';
import type {
  LassoTextureLifecycleCallbacks,
  SelectionPointerEndReason,
} from './selectionHandlerTypes';

interface UseTextureLassoHandlerParams {
  currentTool: ToolType;
  activeLayerId: string | null;
  canDrawOnActiveLayer: boolean;
  lifecycle: LassoTextureLifecycleCallbacks;
}

interface TextureLassoSession {
  sessionId: number;
  pointerId: number;
  layerId: string;
  path: SelectionPoint[];
}

function clonePath(path: readonly SelectionPoint[]): SelectionPoint[] {
  return path.map((point) => ({ ...point }));
}

export function useTextureLassoHandler({
  currentTool,
  activeLayerId,
  canDrawOnActiveLayer,
  lifecycle,
}: UseTextureLassoHandlerParams) {
  const lifecycleRef = useRef(lifecycle);
  lifecycleRef.current = lifecycle;
  const nextSessionIdRef = useRef(1);
  const sessionRef = useRef<TextureLassoSession | null>(null);

  const cancelSession = useCallback(
    (reason: Exclude<SelectionPointerEndReason, 'pointerup'> | 'tool-change'): void => {
      const session = sessionRef.current;
      if (!session) return;
      sessionRef.current = null;
      lifecycleRef.current.cancelled({
        sessionId: session.sessionId,
        pointerId: session.pointerId,
        layerId: session.layerId,
        reason,
      });
    },
    []
  );

  const handlePointerDown = useCallback(
    (canvasX: number, canvasY: number, event: PointerEvent | React.PointerEvent): boolean => {
      if (
        currentTool !== 'texture-lasso' ||
        event.button !== 0 ||
        !activeLayerId ||
        !canDrawOnActiveLayer ||
        lifecycleRef.current.isBusy?.()
      ) {
        return false;
      }
      cancelSession('tool-change');
      const point: SelectionPoint = { x: canvasX, y: canvasY, type: 'freehand' };
      const session: TextureLassoSession = {
        sessionId: nextSessionIdRef.current++,
        pointerId: event.pointerId,
        layerId: activeLayerId,
        path: [point],
      };
      sessionRef.current = session;
      lifecycleRef.current.started({
        sessionId: session.sessionId,
        pointerId: session.pointerId,
        layerId: session.layerId,
        point: { ...point },
      });
      return true;
    },
    [activeLayerId, canDrawOnActiveLayer, cancelSession, currentTool]
  );

  const handlePointerMove = useCallback(
    (canvasX: number, canvasY: number, event: PointerEvent | React.PointerEvent): void => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      session.path.push({ x: canvasX, y: canvasY, type: 'freehand' });
      lifecycleRef.current.updated({
        sessionId: session.sessionId,
        pointerId: session.pointerId,
        layerId: session.layerId,
        path: session.path,
      });
    },
    []
  );

  const handlePointerUp = useCallback(
    (
      canvasX: number,
      canvasY: number,
      completion?: { reason: SelectionPointerEndReason; pointerId: number }
    ): void => {
      const session = sessionRef.current;
      if (!session || (completion && session.pointerId !== completion.pointerId)) return;
      if (!completion) return;
      if (completion.reason !== 'pointerup') {
        cancelSession(completion.reason);
        return;
      }
      session.path.push({ x: canvasX, y: canvasY, type: 'freehand' });
      sessionRef.current = null;
      if (session.path.length < 3) {
        lifecycleRef.current.cancelled({
          sessionId: session.sessionId,
          pointerId: session.pointerId,
          layerId: session.layerId,
          reason: 'insufficient-points',
        });
        return;
      }
      void Promise.resolve(
        lifecycleRef.current.finished({
          sessionId: session.sessionId,
          pointerId: session.pointerId,
          layerId: session.layerId,
          path: clonePath(session.path),
        })
      );
    },
    [cancelSession]
  );

  useEffect(() => {
    if (currentTool === 'texture-lasso') return;
    cancelSession('tool-change');
  }, [cancelSession, currentTool]);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || session.layerId === activeLayerId) return;
    cancelSession('tool-change');
  }, [activeLayerId, cancelSession]);

  useEffect(() => () => cancelSession('tool-change'), [cancelSession]);

  return {
    isTextureLassoToolActive: currentTool === 'texture-lasso',
    handleTextureLassoPointerDown: handlePointerDown,
    handleTextureLassoPointerMove: handlePointerMove,
    handleTextureLassoPointerUp: handlePointerUp,
  };
}
