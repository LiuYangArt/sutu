import { describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import {
  createEyedropperSessionController,
  type EyedropperSessionState,
} from './eyedropperSession';
import type { EyedropperSampleSize } from '@/stores/tool';

function ref<T>(value: T): MutableRefObject<T> {
  return { current: value };
}

describe('createEyedropperSessionController', () => {
  it('calls onSessionReset when sampling state is reset', () => {
    const onSessionReset = vi.fn();
    const controller = createEyedropperSessionController({
      sessionRef: ref<EyedropperSessionState>({ active: false, pointerId: null, token: 0 }),
      latestPointRef: ref<{ x: number; y: number; pointerId: number } | null>({
        x: 1,
        y: 2,
        pointerId: 3,
      }),
      rafRef: ref<number | null>(null),
      samplingInFlightRef: ref(false),
      lastPixelRef: ref<{ x: number; y: number; sampleSize: EyedropperSampleSize } | null>({
        x: 1,
        y: 2,
        sampleSize: 1,
      }),
      width: 10,
      height: 10,
      sampleSize: 1,
      readColorAt: vi.fn(async () => null),
      setBrushColor: vi.fn(),
      onSessionReset,
    });

    controller.resetSamplingState();

    expect(onSessionReset).toHaveBeenCalledTimes(1);
  });
});
