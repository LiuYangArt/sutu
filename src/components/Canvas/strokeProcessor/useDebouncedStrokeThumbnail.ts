import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';

export const STROKE_END_THUMBNAIL_DEBOUNCE_MS = 400;

export function useDebouncedStrokeThumbnail(args: {
  isDrawingRef: MutableRefObject<boolean>;
  updateThumbnail: (layerId: string) => void;
  delayMs?: number;
}): {
  scheduleStrokeEndThumbnailUpdate: (layerId: string) => void;
  cancelPendingThumbnailUpdate: () => void;
} {
  const { isDrawingRef, updateThumbnail, delayMs = STROKE_END_THUMBNAIL_DEBOUNCE_MS } = args;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingLayerIdRef = useRef<string | null>(null);

  const cancelPendingThumbnailUpdate = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingLayerIdRef.current = null;
  }, []);

  const scheduleStrokeEndThumbnailUpdate = useCallback(
    (layerId: string) => {
      cancelPendingThumbnailUpdate();
      pendingLayerIdRef.current = layerId;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const targetId = pendingLayerIdRef.current;
        pendingLayerIdRef.current = null;
        if (!targetId) return;
        if (isDrawingRef.current) {
          scheduleStrokeEndThumbnailUpdate(targetId);
          return;
        }
        updateThumbnail(targetId);
      }, delayMs);
    },
    [cancelPendingThumbnailUpdate, delayMs, isDrawingRef, updateThumbnail]
  );

  useEffect(() => cancelPendingThumbnailUpdate, [cancelPendingThumbnailUpdate]);

  return {
    scheduleStrokeEndThumbnailUpdate,
    cancelPendingThumbnailUpdate,
  };
}
