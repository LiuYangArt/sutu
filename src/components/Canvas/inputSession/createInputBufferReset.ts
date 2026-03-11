import type { MutableRefObject } from 'react';
import type { QueuedPoint } from './types';

export interface InputBufferResetOptions {
  clearNativePointBuffer?: boolean;
  clearPendingPoints?: boolean;
  clearQueuedPoints?: boolean;
}

export function createInputBufferReset(params: {
  clearNativePointBuffer: () => void;
  pendingPointsRef: MutableRefObject<QueuedPoint[]>;
  inputQueueRef: MutableRefObject<QueuedPoint[]>;
}) {
  return (options?: InputBufferResetOptions): void => {
    if (options?.clearNativePointBuffer) params.clearNativePointBuffer();
    if (options?.clearPendingPoints) params.pendingPointsRef.current = [];
    if (options?.clearQueuedPoints) params.inputQueueRef.current = [];
  };
}
