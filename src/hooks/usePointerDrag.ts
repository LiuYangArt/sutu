import { useRef, useCallback } from 'react';

export type PointerOutput = { x: number; y: number; width: number; height: number };

/**
 * Hook to handle pointer drag comparisons for custom sliders/pickers
 * @param onChange Callback with position details
 * @param options Configuration options
 */
export function usePointerDrag(
  onChange: (output: PointerOutput) => void,
  options?: {
    onDragStart?: () => void;
    onDragEnd?: () => void;
    hideCursor?: boolean;
  }
): {
  containerRef: React.RefObject<HTMLDivElement>;
  events: {
    onPointerDown: (e: React.PointerEvent) => void;
    onPointerMove: (e: React.PointerEvent) => void;
    onPointerUp: (e: React.PointerEvent) => void;
    onPointerCancel: (e: React.PointerEvent) => void;
    onLostPointerCapture: (e: React.PointerEvent) => void;
  };
} {
  const containerRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const rectRef = useRef<DOMRect | null>(null);

  const finishDrag = useCallback(
    (pointerId?: number) => {
      const activePointerId = activePointerIdRef.current;
      if (!isDragging.current || !containerRef.current || activePointerId === null) return;
      if (typeof pointerId === 'number' && activePointerId !== pointerId) return;

      isDragging.current = false;
      activePointerIdRef.current = null;

      try {
        containerRef.current.releasePointerCapture(activePointerId);
      } catch {
        // Ignore pointer release failures on platform/browser edge cases.
      }

      rectRef.current = null;

      if (options?.hideCursor) {
        containerRef.current.style.cursor = '';
      }

      options?.onDragEnd?.();
    },
    [options]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!isDragging.current || !containerRef.current) return;
      if (activePointerIdRef.current !== e.pointerId) return;

      e.preventDefault();

      // Use cached rect if available, otherwise get fresh (fallback)
      const rect = rectRef.current || containerRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      onChange({ x, y, width: rect.width, height: rect.height });
    },
    [onChange]
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      if (isDragging.current) return;

      // Prevent defaults to avoid text selection/scrolling
      e.preventDefault();
      e.stopPropagation();

      if (!containerRef.current) return;

      isDragging.current = true;
      activePointerIdRef.current = e.pointerId;

      try {
        containerRef.current.setPointerCapture(e.pointerId);
      } catch {
        // Ignore pointer capture failures on platform/browser edge cases.
      }

      // Cache the rect to avoid reflows during drag
      rectRef.current = containerRef.current.getBoundingClientRect();

      if (options?.hideCursor) {
        containerRef.current.style.cursor = 'none';
      }

      options?.onDragStart?.();

      // Trigger initial move on down
      handlePointerMove(e);
    },
    [handlePointerMove, options]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      finishDrag(e.pointerId);
    },
    [finishDrag]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent) => {
      finishDrag(e.pointerId);
    },
    [finishDrag]
  );

  const handleLostPointerCapture = useCallback(
    (e: React.PointerEvent) => {
      finishDrag(e.pointerId);
    },
    [finishDrag]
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
