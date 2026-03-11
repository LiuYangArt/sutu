import type { MutableRefObject, RefObject } from 'react';

interface BindWindowPointerFallbackParams {
  containerRef: RefObject<HTMLDivElement | null>;
  activePointerIdRef: MutableRefObject<number | null>;
  processPointerMoveNative: (event: PointerEvent) => void;
  processPointerUpNative: (event: PointerEvent) => void;
  resetPointerSessionOnBlur: () => void;
}

function isEventInsideContainer(container: HTMLDivElement | null, event: PointerEvent): boolean {
  if (!container) return false;
  const target = event.target;
  return target instanceof Node ? container.contains(target) : false;
}

export function bindWindowPointerFallback({
  containerRef,
  activePointerIdRef,
  processPointerMoveNative,
  processPointerUpNative,
  resetPointerSessionOnBlur,
}: BindWindowPointerFallbackParams): () => void {
  const shouldHandleWindowFallbackEvent = (event: PointerEvent): boolean => {
    const activePointerId = activePointerIdRef.current;
    if (activePointerId === null || event.pointerId !== activePointerId) return false;
    if (isEventInsideContainer(containerRef.current, event)) return false;
    return true;
  };

  const handleWindowPointerMove = (event: PointerEvent): void => {
    if (!shouldHandleWindowFallbackEvent(event)) return;
    processPointerMoveNative(event);
  };

  const handleWindowPointerEnd = (event: PointerEvent): void => {
    if (!shouldHandleWindowFallbackEvent(event)) return;
    processPointerUpNative(event);
  };

  window.addEventListener('pointermove', handleWindowPointerMove, {
    capture: true,
    passive: true,
  });
  window.addEventListener('pointerup', handleWindowPointerEnd, {
    capture: true,
    passive: true,
  });
  window.addEventListener('pointercancel', handleWindowPointerEnd, {
    capture: true,
    passive: true,
  });
  window.addEventListener('lostpointercapture', handleWindowPointerEnd, {
    capture: true,
    passive: true,
  });
  window.addEventListener('blur', resetPointerSessionOnBlur);

  return () => {
    window.removeEventListener('pointermove', handleWindowPointerMove, { capture: true });
    window.removeEventListener('pointerup', handleWindowPointerEnd, { capture: true });
    window.removeEventListener('pointercancel', handleWindowPointerEnd, { capture: true });
    window.removeEventListener('lostpointercapture', handleWindowPointerEnd, {
      capture: true,
    });
    window.removeEventListener('blur', resetPointerSessionOnBlur);
  };
}
