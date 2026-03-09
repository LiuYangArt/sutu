import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type React from 'react';
import { useViewportStore } from '@/stores/viewport';

export interface TouchGesturePoint {
  pointerId: number;
  clientX: number;
  clientY: number;
}

interface GestureSessionState {
  pointerIds: readonly [number, number];
  lastMidpoint: {
    clientX: number;
    clientY: number;
  };
  lastDistance: number;
}

interface UseCanvasTouchGesturesParams {
  containerRef: RefObject<HTMLDivElement | null>;
  pan: (deltaX: number, deltaY: number) => void;
  setScale: (scale: number, centerX?: number, centerY?: number) => void;
  cancelMainPointerSession: (point: TouchGesturePoint) => void;
}

type CanvasPointerEvent = React.PointerEvent<HTMLDivElement>;

function buildTouchPoint(event: CanvasPointerEvent): TouchGesturePoint {
  return {
    pointerId: event.pointerId,
    clientX: event.clientX,
    clientY: event.clientY,
  };
}

function getDistance(left: TouchGesturePoint, right: TouchGesturePoint): number {
  return Math.hypot(right.clientX - left.clientX, right.clientY - left.clientY);
}

function getMidpoint(
  left: TouchGesturePoint,
  right: TouchGesturePoint
): { clientX: number; clientY: number } {
  return {
    clientX: (left.clientX + right.clientX) / 2,
    clientY: (left.clientY + right.clientY) / 2,
  };
}

function toLocalPoint(
  container: HTMLDivElement,
  point: { clientX: number; clientY: number }
): { x: number; y: number } {
  const rect = container.getBoundingClientRect();
  return {
    x: point.clientX - rect.left,
    y: point.clientY - rect.top,
  };
}

function trySetPointerCapture(target: HTMLDivElement | null, pointerId: number): void {
  if (!target) return;
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // Ignore browser edge cases where touch capture is unavailable.
  }
}

function tryReleasePointerCapture(target: HTMLDivElement | null, pointerId: number): void {
  if (!target) return;
  try {
    target.releasePointerCapture(pointerId);
  } catch {
    // Ignore browser edge cases where touch capture is unavailable.
  }
}

function consumeEvent(event: CanvasPointerEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function resolveGesturePair(
  activeTouches: Map<number, TouchGesturePoint>,
  preferredPointerIds: readonly [number, number] | null
): readonly [TouchGesturePoint, TouchGesturePoint] | null {
  if (preferredPointerIds) {
    const preferredLeft = activeTouches.get(preferredPointerIds[0]);
    const preferredRight = activeTouches.get(preferredPointerIds[1]);
    if (preferredLeft && preferredRight) {
      return [preferredLeft, preferredRight] as const;
    }
  }

  const touches = Array.from(activeTouches.values()).sort(
    (left, right) => left.pointerId - right.pointerId
  );
  if (touches.length < 2) {
    return null;
  }

  return [touches[0]!, touches[1]!] as const;
}

export function useCanvasTouchGestures({
  containerRef,
  pan,
  setScale,
  cancelMainPointerSession,
}: UseCanvasTouchGesturesParams) {
  const activeTouchesRef = useRef<Map<number, TouchGesturePoint>>(new Map());
  const suppressedPointerIdsRef = useRef<Set<number>>(new Set());
  const gestureSessionRef = useRef<GestureSessionState | null>(null);

  const resetGestureState = useCallback(() => {
    const container = containerRef.current;
    activeTouchesRef.current.forEach((touch) => {
      tryReleasePointerCapture(container, touch.pointerId);
    });
    activeTouchesRef.current.clear();
    suppressedPointerIdsRef.current.clear();
    gestureSessionRef.current = null;
  }, [containerRef]);

  useEffect(() => {
    const handleWindowBlur = (): void => {
      resetGestureState();
    };

    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [resetGestureState]);

  const refreshGestureSession = useCallback(() => {
    const pair = resolveGesturePair(
      activeTouchesRef.current,
      gestureSessionRef.current?.pointerIds ?? null
    );

    if (!pair) {
      gestureSessionRef.current = null;
      return false;
    }

    const [left, right] = pair;
    gestureSessionRef.current = {
      pointerIds: [left.pointerId, right.pointerId],
      lastMidpoint: getMidpoint(left, right),
      lastDistance: Math.max(getDistance(left, right), 1),
    };
    return true;
  }, []);

  const handlePointerDown = useCallback(
    (event: CanvasPointerEvent): boolean => {
      if (event.pointerType !== 'touch') {
        return false;
      }

      activeTouchesRef.current.set(event.pointerId, buildTouchPoint(event));
      trySetPointerCapture(event.currentTarget, event.pointerId);

      if (activeTouchesRef.current.size < 2) {
        return suppressedPointerIdsRef.current.has(event.pointerId);
      }

      const shouldCancelExistingTouchSession = gestureSessionRef.current === null;
      if (shouldCancelExistingTouchSession) {
        activeTouchesRef.current.forEach((touch) => {
          if (touch.pointerId !== event.pointerId) {
            cancelMainPointerSession(touch);
          }
        });
      }

      activeTouchesRef.current.forEach((_touch, pointerId) => {
        suppressedPointerIdsRef.current.add(pointerId);
      });
      refreshGestureSession();
      consumeEvent(event);
      return true;
    },
    [cancelMainPointerSession, refreshGestureSession]
  );

  const handlePointerMove = useCallback(
    (event: CanvasPointerEvent): boolean => {
      if (event.pointerType !== 'touch') {
        return false;
      }

      if (activeTouchesRef.current.has(event.pointerId)) {
        activeTouchesRef.current.set(event.pointerId, buildTouchPoint(event));
      }

      const isSuppressed = suppressedPointerIdsRef.current.has(event.pointerId);
      const gestureSession = gestureSessionRef.current;
      if (!gestureSession || !isSuppressed) {
        return isSuppressed;
      }

      const pair = resolveGesturePair(activeTouchesRef.current, gestureSession.pointerIds);
      const container = containerRef.current;
      if (!pair || !container) {
        return true;
      }

      const [left, right] = pair;
      const midpoint = getMidpoint(left, right);
      const distance = Math.max(getDistance(left, right), 1);
      const deltaX = midpoint.clientX - gestureSession.lastMidpoint.clientX;
      const deltaY = midpoint.clientY - gestureSession.lastMidpoint.clientY;

      if (deltaX !== 0 || deltaY !== 0) {
        pan(deltaX, deltaY);
      }

      if (distance > 0 && gestureSession.lastDistance > 0) {
        const scaleFactor = distance / gestureSession.lastDistance;
        if (Number.isFinite(scaleFactor) && scaleFactor > 0 && scaleFactor !== 1) {
          const viewport = useViewportStore.getState();
          const localMidpoint = toLocalPoint(container, midpoint);
          setScale(viewport.scale * scaleFactor, localMidpoint.x, localMidpoint.y);
        }
      }

      gestureSessionRef.current = {
        pointerIds: [left.pointerId, right.pointerId],
        lastMidpoint: midpoint,
        lastDistance: distance,
      };
      consumeEvent(event);
      return true;
    },
    [containerRef, pan, setScale]
  );

  const releasePointer = useCallback(
    (event: CanvasPointerEvent): boolean => {
      if (event.pointerType !== 'touch') {
        return false;
      }

      const wasSuppressed = suppressedPointerIdsRef.current.delete(event.pointerId);
      activeTouchesRef.current.delete(event.pointerId);
      tryReleasePointerCapture(event.currentTarget, event.pointerId);

      if (activeTouchesRef.current.size >= 2) {
        refreshGestureSession();
      } else {
        gestureSessionRef.current = null;
      }

      if (activeTouchesRef.current.size === 0) {
        suppressedPointerIdsRef.current.clear();
      }

      if (wasSuppressed) {
        consumeEvent(event);
      }
      return wasSuppressed;
    },
    [refreshGestureSession]
  );

  return {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp: releasePointer,
    handlePointerCancel: releasePointer,
    handleLostPointerCapture: releasePointer,
  };
}
