import { describe, expect, it, vi } from 'vitest';
import { subscribeWindowMoveIsolation } from '../inputSession/focusIsolationController';
import { preparePointerDownSession } from '../inputSession/pointerDownSessionPrep';

let mapping: (generation?: number) => void;
const unlisten = vi.fn();
vi.mock('@/platform/runtime', async (original) => ({
  ...(await original<typeof import('@/platform/runtime')>()),
  desktopInput: () => ({
    onMoved: (notify: typeof mapping) => {
      mapping = notify;
      return unlisten;
    },
  }),
}));
vi.mock('@/stores/tablet', async (original) => ({
  ...(await original<typeof import('@/stores/tablet')>()),
  useTabletStore: { getState: () => ({ activeBackend: 'macnative', isStreaming: true }) },
}));
describe('desktop native session ownership', () => {
  it('applies a fresh ordered fence even during isolation and rejects stale notifications', () => {
    const enter = vi.fn();
    const stop = subscribeWindowMoveIsolation(() => true, enter);
    mapping();
    mapping(3);
    mapping(3);
    mapping(2);
    mapping(NaN);
    mapping(4);
    expect(enter.mock.calls).toEqual([['desktop_mapping_fence'], ['desktop_mapping_fence']]);
    stop?.();
    expect(unlisten).toHaveBeenCalledOnce();
  });
  it('does not close an active native stroke for a mirrored DOM down', () => {
    const finish = vi.fn();
    const mark = vi.fn();
    const result = preparePointerDownSession({
      pe: { pointerType: 'pen', pointerId: 123, isTrusted: false } as PointerEvent,
      currentTool: 'brush',
      isDrawingRef: { current: true },
      strokeStateRef: { current: 'active' },
      activePointerIdRef: { current: 123 },
      activeSessionBackendRef: { current: 'macnative' },
      sessionStartedWithoutTrustedDownRef: { current: true },
      lastTrustedPointerDownAtMsRef: { current: 0 },
      pendingNativeTailGraceRef: { current: { timeoutId: null, pointerId: null } } as never,
      finishingStrokePromiseRef: { current: null },
      usingRawInput: { current: false },
      markDomPointerActivity: mark,
      leaveFocusIsolation: () => true,
      resetNativeWaitRecoveryState: vi.fn(),
      resolvePendingNativeTailGrace: vi.fn(),
      getNowMs: () => 1000,
      requestFinishCurrentStroke: finish,
      beginPointerSession: vi.fn(),
      resetNativeSessionRouter: vi.fn(),
      endPointerSession: vi.fn(),
      duplicatePointerDownIgnoreWindowMs: 50,
    });
    expect(result).toEqual({ proceed: false });
    expect(finish).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
  });
});
