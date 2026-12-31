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

it.each(['up', 'cancel', 'superseded', 'stale'])(
  'guards delayed first sample on %s',
  async (mode) => {
    const initial: EyedropperSessionState = { active: true, pointerId: 3, token: 7 };
    const sessionRef = ref(initial);
    const setBrushColor = vi.fn();
    const controller = createEyedropperSessionController({
      sessionRef,
      latestPointRef: ref({ x: 2, y: 2, pointerId: 3 }),
      rafRef: ref(null),
      samplingInFlightRef: ref(false),
      lastPixelRef: ref(null),
      width: 4,
      height: 4,
      sampleSize: 1,
      readColorAt: async () => '#ff0000',
      setBrushColor,
      guardRelease: () => () => mode !== 'stale',
    });
    const pending = controller.sampleLatestPoint();
    initial.released = mode !== 'cancel';
    controller.invalidateSession();
    if (mode === 'superseded') sessionRef.current = { active: true, pointerId: 3, token: 9 };
    await pending;
    expect(setBrushColor).toHaveBeenCalledTimes(mode === 'up' ? 1 : 0);
  }
);
