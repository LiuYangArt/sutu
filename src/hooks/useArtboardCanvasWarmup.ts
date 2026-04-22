import { useEffect, useState } from 'react';
import { preloadLazyCanvas } from '@/appLazyComponents';
import type { ArtboardDocumentV1 } from '@/artboard/types';

export function useArtboardCanvasWarmup(args: {
  appMode: 'canvas-edit' | 'artboard-browse' | 'artboard-inline-edit';
  isReady: boolean;
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  selectedItemId: string | null;
}): boolean {
  const [keepWarmCanvasMounted, setKeepWarmCanvasMounted] = useState(false);

  useEffect(() => {
    if (!args.isReady || args.appMode !== 'artboard-browse') {
      return;
    }

    let timeoutHandle: number | null = null;
    let idleHandle: number | null = null;
    let cancelled = false;
    const idleWindow = window as Window & {
      cancelIdleCallback?: (handle: number) => void;
      requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
    };
    const warmCanvasModule = () => {
      if (cancelled) {
        return;
      }
      void preloadLazyCanvas()
        .then(() => {
          if (!cancelled) {
            setKeepWarmCanvasMounted(true);
          }
        })
        .catch((error) => {
          console.warn('[App] Failed to preload canvas module', error);
        });
    };

    if (typeof idleWindow.requestIdleCallback === 'function') {
      idleHandle = idleWindow.requestIdleCallback(() => warmCanvasModule(), { timeout: 400 });
    } else {
      timeoutHandle = window.setTimeout(() => warmCanvasModule(), 16);
    }

    return () => {
      cancelled = true;
      if (idleHandle !== null) {
        idleWindow.cancelIdleCallback?.(idleHandle);
      }
      if (timeoutHandle !== null) {
        window.clearTimeout(timeoutHandle);
      }
    };
  }, [args.appMode, args.isReady]);

  return keepWarmCanvasMounted;
}
