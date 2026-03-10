import { useCallback } from 'react';
import { clearPointBuffer } from '@/stores/tablet';
import type { UnifiedNativeDiscardBatch } from '../useUnifiedInputIngress';

interface NativeBufferControlParams {
  discardNativeRoutedPoints: (stage: string) => UnifiedNativeDiscardBatch;
  resetUnifiedIngress: () => void;
}

export function useNativeBufferControl({
  discardNativeRoutedPoints,
  resetUnifiedIngress,
}: NativeBufferControlParams) {
  const discardBufferedNativePoints = useCallback(
    (stage: string = 'discard') => {
      return discardNativeRoutedPoints(stage);
    },
    [discardNativeRoutedPoints]
  );

  const resetNativeIngressState = useCallback(() => {
    clearPointBuffer();
    resetUnifiedIngress();
  }, [resetUnifiedIngress]);

  return {
    discardBufferedNativePoints,
    resetNativeIngressState,
  };
}
