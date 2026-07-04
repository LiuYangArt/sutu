import { useCallback, useEffect, type RefObject } from 'react';

interface UseCanvasWheelZoomParams {
  containerRef: RefObject<HTMLDivElement | null>;
  zoomIn: (centerX?: number, centerY?: number) => void;
  zoomOut: (centerX?: number, centerY?: number) => void;
  zoomSkysphereFov: (wheelDeltaY: number) => void;
  isSkysphereSphereView: boolean;
}

export function useCanvasWheelZoom({
  containerRef,
  zoomIn,
  zoomOut,
  zoomSkysphereFov,
  isSkysphereSphereView,
}: UseCanvasWheelZoomParams): void {
  const handleWheel = useCallback(
    (event: WheelEvent) => {
      event.preventDefault();
      const container = containerRef.current;
      if (!container) return;
      if (isSkysphereSphereView) {
        zoomSkysphereFov(event.deltaY);
        return;
      }
      const rect = container.getBoundingClientRect();
      const centerX = event.clientX - rect.left;
      const centerY = event.clientY - rect.top;
      if (event.deltaY < 0) {
        zoomIn(centerX, centerY);
      } else {
        zoomOut(centerX, centerY);
      }
    },
    [containerRef, isSkysphereSphereView, zoomIn, zoomOut, zoomSkysphereFov]
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [containerRef, handleWheel]);
}
