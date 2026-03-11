import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';

const DEBUG_PANEL_MIN_WIDTH = 320;
const DEBUG_PANEL_MIN_HEIGHT = 300;
const DEBUG_PANEL_DEFAULT_WIDTH = 680;
const DEBUG_PANEL_DEFAULT_HEIGHT = 820;

type ResizePointerLikeEvent = {
  clientX?: number;
  clientY?: number;
  pageX?: number;
  pageY?: number;
  screenX?: number;
  screenY?: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function readResizeEventPosition(event: ResizePointerLikeEvent): { x: number; y: number } | null {
  const pickFinite = (values: Array<number | undefined>): number | null => {
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
      }
    }
    return null;
  };

  const x = pickFinite([event.clientX, event.pageX, event.screenX]);
  const y = pickFinite([event.clientY, event.pageY, event.screenY]);
  if (x === null || y === null) return null;
  return { x, y };
}

export function useDraggable(initialPosition: { x: number; y: number } | null = null) {
  const [position, setPosition] = useState(initialPosition);
  const isDraggingRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number; panelX: number; panelY: number } | null>(
    null
  );

  const handleDragStart = (e: React.PointerEvent, element: HTMLElement | null) => {
    if (!element) return;
    e.preventDefault();
    isDraggingRef.current = true;
    const rect = element.getBoundingClientRect();
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      panelX: rect.left,
      panelY: rect.top,
    };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handleDragMove = (e: React.PointerEvent) => {
    if (!isDraggingRef.current || !dragStartRef.current) return;
    const deltaX = e.clientX - dragStartRef.current.x;
    const deltaY = e.clientY - dragStartRef.current.y;
    setPosition({
      x: dragStartRef.current.panelX + deltaX,
      y: dragStartRef.current.panelY + deltaY,
    });
  };

  const handleDragEnd = (e: React.PointerEvent) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    (e.target as HTMLElement).releasePointerCapture(e.pointerId);
  };

  return { position, handleDragStart, handleDragMove, handleDragEnd };
}

export function useResizable(initialSize: { width: number; height: number }) {
  const [size, setSize] = useState(initialSize);
  const isResizingRef = useRef(false);
  const resizeStartRef = useRef<{ x: number; y: number; width: number; height: number } | null>(
    null
  );
  const activePointerIdRef = useRef<number | null>(null);
  const resizeTargetRef = useRef<HTMLElement | null>(null);
  const detachListenersRef = useRef<(() => void) | null>(null);

  const detachResizeListeners = useCallback(() => {
    detachListenersRef.current?.();
    detachListenersRef.current = null;
  }, []);

  const applyResizeByPosition = useCallback((movePosition: { x: number; y: number }) => {
    if (!isResizingRef.current || !resizeStartRef.current) return;

    const deltaX = movePosition.x - resizeStartRef.current.x;
    const deltaY = movePosition.y - resizeStartRef.current.y;
    const viewportWidth =
      typeof window.innerWidth === 'number' && Number.isFinite(window.innerWidth)
        ? window.innerWidth
        : (document.documentElement?.clientWidth ?? DEBUG_PANEL_DEFAULT_WIDTH);
    const viewportHeight =
      typeof window.innerHeight === 'number' && Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : (document.documentElement?.clientHeight ?? DEBUG_PANEL_DEFAULT_HEIGHT);
    const maxWidth = Math.max(DEBUG_PANEL_MIN_WIDTH, viewportWidth - 16);
    const maxHeight = Math.max(DEBUG_PANEL_MIN_HEIGHT, viewportHeight - 16);
    const nextWidth = clamp(resizeStartRef.current.width + deltaX, DEBUG_PANEL_MIN_WIDTH, maxWidth);
    const nextHeight = clamp(
      resizeStartRef.current.height + deltaY,
      DEBUG_PANEL_MIN_HEIGHT,
      maxHeight
    );
    setSize({ width: nextWidth, height: nextHeight });
  }, []);

  const stopResize = useCallback(
    (pointerId?: number) => {
      if (!isResizingRef.current) return;
      isResizingRef.current = false;
      detachResizeListeners();

      const target = resizeTargetRef.current;
      if (target && pointerId !== undefined && pointerId !== null) {
        const maybeTarget = target as HTMLElement & {
          releasePointerCapture?: (id: number) => void;
        };
        if (typeof maybeTarget.releasePointerCapture === 'function') {
          try {
            maybeTarget.releasePointerCapture(pointerId);
          } catch {
            // Ignore release errors from environments without active capture state.
          }
        }
      }
      resizeTargetRef.current = null;
      activePointerIdRef.current = null;
    },
    [detachResizeListeners]
  );

  const handleResizeStart = (e: React.PointerEvent, element: HTMLElement | null) => {
    if (!element) return;
    e.preventDefault();
    e.stopPropagation();
    const startPosition = readResizeEventPosition(e);
    if (!startPosition) return;
    detachResizeListeners();
    isResizingRef.current = true;
    const rect = element.getBoundingClientRect();
    resizeStartRef.current = {
      x: startPosition.x,
      y: startPosition.y,
      width: rect.width,
      height: rect.height,
    };
    const resizeTarget = e.target as HTMLElement;
    const pointerId =
      typeof e.pointerId === 'number' && Number.isFinite(e.pointerId) ? e.pointerId : null;
    resizeTargetRef.current = resizeTarget;
    activePointerIdRef.current = pointerId;
    const maybeTarget = resizeTarget as HTMLElement & { setPointerCapture?: (id: number) => void };
    if (pointerId !== null && typeof maybeTarget.setPointerCapture === 'function') {
      maybeTarget.setPointerCapture(pointerId);
    }

    const onMove = (event: PointerEvent | MouseEvent) => {
      const movePosition = readResizeEventPosition(event);
      if (!movePosition) return;
      applyResizeByPosition(movePosition);
    };
    const onPointerUp = (event: PointerEvent) => stopResize(event.pointerId);
    const onMouseUp = () => stopResize(activePointerIdRef.current ?? undefined);

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onMouseUp);

    detachListenersRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  };

  const handleResizeMove = (e: React.PointerEvent) => {
    const movePosition = readResizeEventPosition(e);
    if (!movePosition) return;
    applyResizeByPosition(movePosition);
  };

  const handleResizeEnd = (e: React.PointerEvent) => {
    stopResize(e.pointerId);
  };

  useEffect(() => {
    return () => {
      stopResize(activePointerIdRef.current ?? undefined);
    };
  }, [stopResize]);

  return { size, handleResizeStart, handleResizeMove, handleResizeEnd };
}

export const DEFAULT_DEBUG_PANEL_SIZE = {
  width: DEBUG_PANEL_DEFAULT_WIDTH,
  height: DEBUG_PANEL_DEFAULT_HEIGHT,
};
