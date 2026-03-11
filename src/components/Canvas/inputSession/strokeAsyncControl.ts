import type { MutableRefObject } from 'react';

interface CreateStrokeAsyncControlParams {
  finishingStrokePromiseRef: MutableRefObject<Promise<void> | null>;
  strokeBootstrapPromiseRef: MutableRefObject<Promise<void> | null>;
  finishCurrentStroke: () => Promise<void>;
}

interface StrokeAsyncControl {
  requestFinishCurrentStroke: () => Promise<void>;
  runStrokeBootstrap: (task: () => Promise<void>) => Promise<void>;
}

export function getNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function createStrokeAsyncControl({
  finishingStrokePromiseRef,
  strokeBootstrapPromiseRef,
  finishCurrentStroke,
}: CreateStrokeAsyncControlParams): StrokeAsyncControl {
  const requestFinishCurrentStroke = (): Promise<void> => {
    if (finishingStrokePromiseRef.current) {
      return finishingStrokePromiseRef.current;
    }
    const pending = (async () => {
      try {
        await finishCurrentStroke();
        const bootstrapPromise = strokeBootstrapPromiseRef.current;
        if (bootstrapPromise) {
          await bootstrapPromise;
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('[Pointer] finishCurrentStroke failed', error);
      }
    })().finally(() => {
      if (finishingStrokePromiseRef.current === pending) {
        finishingStrokePromiseRef.current = null;
      }
    });
    finishingStrokePromiseRef.current = pending;
    return pending;
  };

  const runStrokeBootstrap = (task: () => Promise<void>): Promise<void> => {
    const pending = (async () => {
      await task();
    })().finally(() => {
      if (strokeBootstrapPromiseRef.current === pending) {
        strokeBootstrapPromiseRef.current = null;
      }
    });
    strokeBootstrapPromiseRef.current = pending;
    return pending;
  };

  return {
    requestFinishCurrentStroke,
    runStrokeBootstrap,
  };
}
