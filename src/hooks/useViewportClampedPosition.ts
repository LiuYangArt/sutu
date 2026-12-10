import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import {
  resolveClampedContextMenuPosition,
  type ContextMenuPosition,
} from '@/utils/contextMenuPosition';

interface FallbackMenuSize {
  width: number;
  height: number;
  gutter?: number;
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 720 };
  }
  return {
    width: window.innerWidth || document.documentElement.clientWidth || 1280,
    height: window.innerHeight || document.documentElement.clientHeight || 720,
  };
}

export function useViewportClampedPosition(
  menuRef: RefObject<HTMLElement | null>,
  x: number,
  y: number,
  open: boolean,
  fallbackSize: FallbackMenuSize
): ContextMenuPosition {
  const { width: fallbackWidth, height: fallbackHeight, gutter = 8 } = fallbackSize;

  const computePosition = (menuWidth: number, menuHeight: number): ContextMenuPosition => {
    const viewport = getViewportSize();
    return resolveClampedContextMenuPosition({
      x,
      y,
      menuWidth,
      menuHeight,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      gutter,
    });
  };

  const [position, setPosition] = useState<ContextMenuPosition>(() =>
    computePosition(fallbackWidth, fallbackHeight)
  );

  useLayoutEffect(() => {
    if (!open) return;
    const rect = menuRef.current?.getBoundingClientRect();
    const measuredWidth = rect && rect.width > 0 ? rect.width : fallbackWidth;
    const measuredHeight = rect && rect.height > 0 ? rect.height : fallbackHeight;
    setPosition(computePosition(measuredWidth, measuredHeight));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, x, y, fallbackWidth, fallbackHeight, gutter]);

  useEffect(() => {
    if (!open) return;
    const handleResize = () => {
      const rect = menuRef.current?.getBoundingClientRect();
      const measuredWidth = rect && rect.width > 0 ? rect.width : fallbackWidth;
      const measuredHeight = rect && rect.height > 0 ? rect.height : fallbackHeight;
      setPosition(computePosition(measuredWidth, measuredHeight));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, x, y, fallbackWidth, fallbackHeight, gutter]);

  return position;
}
