import type { MutableRefObject, RefObject } from 'react';
import { useUiInteractionStore } from '@/stores/uiInteraction';

const CANVAS_INPUT_BOUNDARY_SELECTOR = '[data-canvas-input-boundary="true"]';

interface BindNonCanvasPointerLockParams {
  containerRef: RefObject<HTMLDivElement | null>;
  nonCanvasPointerIdsRef: MutableRefObject<Set<number>>;
  markDomPointerActivity: () => void;
  discardBufferedNativePoints: (reason: string) => void;
}

function isCanvasInputBoundaryEvent(event: PointerEvent): boolean {
  return event
    .composedPath()
    .some((target) => target instanceof Element && target.matches(CANVAS_INPUT_BOUNDARY_SELECTOR));
}

export function bindNonCanvasPointerLock({
  containerRef,
  nonCanvasPointerIdsRef,
  markDomPointerActivity,
  discardBufferedNativePoints,
}: BindNonCanvasPointerLockParams): () => void {
  const isCanvasInputTarget = (event: PointerEvent): boolean => {
    if (isCanvasInputBoundaryEvent(event)) return false;
    const container = containerRef.current;
    if (!container) return false;
    return event.target instanceof Node ? container.contains(event.target) : false;
  };

  const acquireNonCanvasLock = (pointerId: number): void => {
    if (nonCanvasPointerIdsRef.current.has(pointerId)) return;
    nonCanvasPointerIdsRef.current.add(pointerId);
    useUiInteractionStore.getState().acquireCanvasInputLock();
  };

  const releaseNonCanvasLock = (pointerId: number): void => {
    if (!nonCanvasPointerIdsRef.current.delete(pointerId)) return;
    useUiInteractionStore.getState().releaseCanvasInputLock();
  };

  const releaseAllNonCanvasLocks = (): void => {
    const lockCount = nonCanvasPointerIdsRef.current.size;
    if (lockCount <= 0) return;
    nonCanvasPointerIdsRef.current.clear();
    const store = useUiInteractionStore.getState();
    for (let i = 0; i < lockCount; i += 1) {
      store.releaseCanvasInputLock();
    }
  };

  const handleGlobalPointerDownCapture = (event: PointerEvent): void => {
    if (isCanvasInputTarget(event)) return;
    acquireNonCanvasLock(event.pointerId);
    markDomPointerActivity();
    discardBufferedNativePoints('global.pointerdown.discard');
  };

  const handleGlobalPointerEndCapture = (event: PointerEvent): void => {
    releaseNonCanvasLock(event.pointerId);
    markDomPointerActivity();
    discardBufferedNativePoints('global.pointerend.discard');
  };

  const handleLostPointerCapture = (event: PointerEvent): void => {
    if (!nonCanvasPointerIdsRef.current.has(event.pointerId) || event.buttons !== 0) return;
    handleGlobalPointerEndCapture(event);
  };

  const handleWindowBlur = (): void => {
    releaseAllNonCanvasLocks();
    markDomPointerActivity();
    discardBufferedNativePoints('global.blur.discard');
  };

  window.addEventListener('pointerdown', handleGlobalPointerDownCapture, {
    capture: true,
    passive: true,
  });
  window.addEventListener('pointerup', handleGlobalPointerEndCapture, {
    capture: true,
    passive: true,
  });
  window.addEventListener('pointercancel', handleGlobalPointerEndCapture, {
    capture: true,
    passive: true,
  });
  window.addEventListener('lostpointercapture', handleLostPointerCapture, {
    capture: true,
    passive: true,
  });
  window.addEventListener('blur', handleWindowBlur);

  return () => {
    window.removeEventListener('pointerdown', handleGlobalPointerDownCapture, {
      capture: true,
    });
    window.removeEventListener('pointerup', handleGlobalPointerEndCapture, {
      capture: true,
    });
    window.removeEventListener('pointercancel', handleGlobalPointerEndCapture, {
      capture: true,
    });
    window.removeEventListener('lostpointercapture', handleLostPointerCapture, {
      capture: true,
    });
    window.removeEventListener('blur', handleWindowBlur);
    releaseAllNonCanvasLocks();
  };
}
