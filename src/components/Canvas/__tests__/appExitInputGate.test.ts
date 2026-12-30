import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAppExitBlockingInput, useAppExitStore } from '@/stores/appExit';
import { useUiInteractionStore } from '@/stores/uiInteraction';
import { preparePointerDownSession } from '../inputSession/pointerDownSessionPrep';

const readPointBufferSinceMock = vi.fn();

vi.mock('@/stores/tablet', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/tablet')>();
  return {
    ...actual,
    readPointBufferSince: (...args: unknown[]) => readPointBufferSinceMock(...args),
  };
});

import {
  createIngressGateStateV3,
  useUnifiedInputIngress,
  type UnifiedIngressPointV3,
} from '../useUnifiedInputIngress';

function makeNativePoint(overrides: Partial<UnifiedIngressPointV3>): UnifiedIngressPointV3 {
  return {
    seq: overrides.seq ?? 1,
    stroke_id: overrides.stroke_id ?? 1,
    pointer_id: overrides.pointer_id ?? 11,
    source: overrides.source ?? 'wintab',
    phase: overrides.phase ?? 'down',
    x_px: overrides.x_px ?? 100,
    y_px: overrides.y_px ?? 200,
    pressure_0_1: overrides.pressure_0_1 ?? 0.6,
    tilt_x_deg: overrides.tilt_x_deg ?? 0,
    tilt_y_deg: overrides.tilt_y_deg ?? 0,
    rotation_deg: overrides.rotation_deg ?? 0,
    host_time_us: overrides.host_time_us ?? 1000,
    device_time_us: overrides.device_time_us ?? 900,
  };
}

describe('app exit canvas input ingress gate', () => {
  beforeEach(() => {
    readPointBufferSinceMock.mockReset();
    useAppExitStore.getState().reset();
    useUiInteractionStore.setState({ isCanvasInputLocked: false });
  });

  afterEach(() => {
    useAppExitStore.getState().reset();
    useUiInteractionStore.setState({ isCanvasInputLocked: false });
  });

  it('locks IngressGateStateV3 during app exit saving/error and restores on idle', () => {
    readPointBufferSinceMock.mockImplementation((cursor: number) => {
      if (cursor === 0) {
        return {
          points: [
            {
              ...makeNativePoint({ seq: 1, stroke_id: 1, source: 'wintab', phase: 'down' }),
              device_id: 'pen-1',
              x: 100,
              y: 200,
              pressure: 0.6,
              tilt_x: 0,
              tilt_y: 0,
              rotation: 0,
              timestamp_ms: 1,
            },
          ],
          nextSeq: 1,
          bufferEpoch: 0,
        };
      }
      if (cursor === 2) {
        return {
          points: [
            {
              ...makeNativePoint({
                seq: 3,
                stroke_id: 3,
                pointer_id: 12,
                source: 'macnative',
                phase: 'down',
              }),
              device_id: 'pen-1',
              x: 120,
              y: 220,
              pressure: 0.7,
              tilt_x: 0,
              tilt_y: 0,
              rotation: 0,
              timestamp_ms: 3,
            },
          ],
          nextSeq: 3,
          bufferEpoch: 0,
        };
      }
      return { points: [], nextSeq: cursor, bufferEpoch: 0 };
    });

    const { result } = renderHook(() =>
      useUnifiedInputIngress({
        getGateState: () =>
          createIngressGateStateV3({
            isCanvasInputLocked:
              useUiInteractionStore.getState().isCanvasInputLocked || isAppExitBlockingInput(),
          }),
      })
    );

    useAppExitStore.getState().setSaving();
    const blockedWhileSaving = result.current.consumeNativeRoutedPoints('test.exit_saving');
    expect(blockedWhileSaving.events).toHaveLength(0);
    expect(blockedWhileSaving.cursor.seq).toBe(1);

    // Still locked during error phase before user cancels exit.
    useAppExitStore.getState().setError('save failed');
    const blockedWhileError = result.current.routePointerIngressPoints('test.exit_error', [
      makeNativePoint({
        seq: 2,
        stroke_id: 2,
        pointer_id: 11,
        source: 'pointerevent',
        phase: 'down',
      }),
    ]);
    expect(blockedWhileError.events).toHaveLength(0);

    // Cancel exit -> resets back to idle and allows new native points immediately.
    useAppExitStore.getState().reset();
    const allowedAfterCancel = result.current.consumeNativeRoutedPoints('test.exit_cancelled');
    expect(allowedAfterCancel.events).toHaveLength(1);
    expect(allowedAfterCancel.events[0]?.source).toBe('macnative');
    expect(allowedAfterCancel.events[0]?.phase).toBe('down');
  });

  it('blocks DOM pointerdown session preparation while appExit phase is non-idle and allows it after reset', () => {
    const pointerEvent = {
      pointerId: 5,
      clientX: 40,
      clientY: 50,
      isTrusted: true,
    } as PointerEvent;

    const baseParams = {
      pe: pointerEvent,
      currentTool: 'brush' as const,
      isDrawingRef: { current: false },
      strokeStateRef: { current: 'idle' },
      activePointerIdRef: { current: null },
      activeSessionBackendRef: { current: null },
      sessionStartedWithoutTrustedDownRef: { current: false },
      lastTrustedPointerDownAtMsRef: { current: 0 },
      pendingNativeTailGraceRef: { current: { timeoutId: null, pointerId: null } } as never,
      finishingStrokePromiseRef: { current: null },
      usingRawInput: { current: false },
      markDomPointerActivity: vi.fn(),
      leaveFocusIsolation: vi.fn(() => true),
      resetNativeWaitRecoveryState: vi.fn(),
      resolvePendingNativeTailGrace: vi.fn(() => false),
      getNowMs: () => 1000,
      requestFinishCurrentStroke: vi.fn(async () => undefined),
      beginPointerSession: vi.fn(),
      resetNativeSessionRouter: vi.fn(),
      endPointerSession: vi.fn(),
      duplicatePointerDownIgnoreWindowMs: 50,
    };

    useAppExitStore.getState().setSaving();
    expect(preparePointerDownSession(baseParams)).toEqual({ proceed: false });

    useAppExitStore.getState().reset();
    const afterReset = preparePointerDownSession(baseParams);
    expect(afterReset).toMatchObject({ proceed: true });
  });
});
