import { useCallback, useEffect, useRef } from 'react';

const FALLBACK_SCROLLBAR_HIT_WIDTH = 18;

type ScrollContainer = HTMLElement;

interface ScrollbarDragSession {
  container: ScrollContainer;
  pointerId: number;
  startY: number;
  startScrollTop: number;
  scrollScaleY: number;
}

function parsePixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isPointerOnVerticalScrollbar(
  element: ScrollContainer,
  clientX: number,
  clientY: number
): boolean {
  const rect = element.getBoundingClientRect();
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return false;
  }

  const hasVerticalOverflow = element.scrollHeight > element.clientHeight;
  if (!hasVerticalOverflow) return false;

  const style = window.getComputedStyle(element);
  const borderLeft = parsePixels(style.borderLeftWidth);
  const borderRight = parsePixels(style.borderRightWidth);
  const scrollbarWidth = Math.max(
    0,
    element.offsetWidth - element.clientWidth - borderLeft - borderRight
  );
  const hitWidth = scrollbarWidth > 0 ? scrollbarWidth : FALLBACK_SCROLLBAR_HIT_WIDTH;
  const scrollbarLeft = rect.right - borderRight - hitWidth;
  const scrollbarRight = rect.right - borderRight;
  return clientX >= scrollbarLeft && clientX <= scrollbarRight;
}

function getVerticalScrollDragScale(element: ScrollContainer): number {
  const scrollRange = element.scrollHeight - element.clientHeight;
  if (scrollRange <= 0) return 1;

  const trackSize = element.clientHeight;
  if (trackSize <= 0) return 1;

  const estimatedThumbSize = Math.max(24, (trackSize * trackSize) / element.scrollHeight);
  const thumbTravelRange = Math.max(1, trackSize - estimatedThumbSize);
  return scrollRange / thumbTravelRange;
}

function releasePointerCaptureSafely(container: ScrollContainer, pointerId: number): void {
  try {
    container.releasePointerCapture(pointerId);
  } catch {
    // Ignore invalid release attempts on platform/browser edge cases.
  }
}

export function useStableScrollbarDrag<T extends ScrollContainer = HTMLDivElement>(): {
  containerRef: React.MutableRefObject<T | null>;
  events: {
    onPointerDown: (event: React.PointerEvent<T>) => void;
    onPointerMove: (event: React.PointerEvent<T>) => void;
    onPointerUp: (event: React.PointerEvent<T>) => void;
    onPointerCancel: (event: React.PointerEvent<T>) => void;
    onLostPointerCapture: (event: React.PointerEvent<T>) => void;
  };
} {
  const containerRef = useRef<T>(null);
  const dragRef = useRef<ScrollbarDragSession | null>(null);

  const updateDrag = useCallback((event: Pick<PointerEvent, 'pointerId' | 'clientY'>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaY = event.clientY - drag.startY;
    drag.container.scrollTop = drag.startScrollTop + deltaY * drag.scrollScaleY;
  }, []);

  const clearDrag = useCallback((pointerId?: number): boolean => {
    const drag = dragRef.current;
    if (!drag) return false;
    if (typeof pointerId === 'number' && drag.pointerId !== pointerId) return false;
    releasePointerCaptureSafely(drag.container, drag.pointerId);
    dragRef.current = null;
    return true;
  }, []);

  useEffect(() => {
    const handleWindowPointerMove = (event: PointerEvent): void => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      updateDrag(event);
    };

    const handleWindowPointerRawUpdate = (event: Event): void => {
      handleWindowPointerMove(event as PointerEvent);
    };

    const handleWindowPointerEnd = (event: PointerEvent): void => {
      clearDrag(event.pointerId);
    };

    const handleWindowBlur = (): void => {
      clearDrag();
    };

    window.addEventListener('pointermove', handleWindowPointerMove, { capture: true });
    window.addEventListener('pointerrawupdate', handleWindowPointerRawUpdate, { capture: true });
    window.addEventListener('pointerup', handleWindowPointerEnd, { capture: true });
    window.addEventListener('pointercancel', handleWindowPointerEnd, { capture: true });
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      clearDrag();
      window.removeEventListener('pointermove', handleWindowPointerMove, { capture: true });
      window.removeEventListener('pointerrawupdate', handleWindowPointerRawUpdate, {
        capture: true,
      });
      window.removeEventListener('pointerup', handleWindowPointerEnd, { capture: true });
      window.removeEventListener('pointercancel', handleWindowPointerEnd, { capture: true });
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [clearDrag, updateDrag]);

  const handlePointerDown = useCallback((event: React.PointerEvent<T>) => {
    const container = containerRef.current;
    if (!container) return;
    if (event.button !== 0) return;
    if (!isPointerOnVerticalScrollbar(container, event.clientX, event.clientY)) return;

    event.preventDefault();
    event.stopPropagation();
    dragRef.current = {
      container,
      pointerId: event.pointerId,
      startY: event.clientY,
      startScrollTop: container.scrollTop,
      scrollScaleY: getVerticalScrollDragScale(container),
    };

    try {
      container.setPointerCapture(event.pointerId);
    } catch {
      // Ignore capture failures to avoid breaking scrollbar drag.
    }
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<ScrollContainer>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      updateDrag({ pointerId: event.pointerId, clientY: event.clientY });
    },
    [updateDrag]
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<ScrollContainer>) => {
      clearDrag(event.pointerId);
    },
    [clearDrag]
  );

  const handlePointerCancel = useCallback(
    (event: React.PointerEvent<ScrollContainer>) => {
      clearDrag(event.pointerId);
    },
    [clearDrag]
  );

  const handleLostPointerCapture = useCallback(
    (event: React.PointerEvent<ScrollContainer>) => {
      clearDrag(event.pointerId);
    },
    [clearDrag]
  );

  return {
    containerRef,
    events: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerCancel,
      onLostPointerCapture: handleLostPointerCapture,
    },
  };
}
