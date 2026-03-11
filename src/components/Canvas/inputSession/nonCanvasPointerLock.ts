import type { MutableRefObject, RefObject } from 'react';
import { useUiInteractionStore } from '@/stores/uiInteraction';

interface BindNonCanvasPointerLockParams {
  containerRef: RefObject<HTMLDivElement | null>;
  nonCanvasPointerIdsRef: MutableRefObject<Set<number>>;
  markDomPointerActivity: () => void;
  discardBufferedNativePoints: (reason: string) => void;
}

export function bindNonCanvasPointerLock({
  containerRef,
  nonCanvasPointerIdsRef,
  markDomPointerActivity,
  discardBufferedNativePoints,
}: BindNonCanvasPointerLockParams): () => void {
  const isInsideCanvasContainer = (target: EventTarget | null): boolean => {
    const container = containerRef.current;
    if (!container) return false;
    return target instanceof Node ? container.contains(target) : false;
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
    if (isInsideCanvasContainer(event.target)) return;
    acquireNonCanvasLock(event.pointerId);
    markDomPointerActivity();
    discardBufferedNativePoints('global.pointerdown.discard');
  };

  const handleGlobalPointerEndCapture = (event: PointerEvent): void => {
    releaseNonCanvasLock(event.pointerId);
    markDomPointerActivity();
    discardBufferedNativePoints('global.pointerend.discard');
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
    window.removeEventListener('blur', handleWindowBlur);
    releaseAllNonCanvasLocks();
  };
}
