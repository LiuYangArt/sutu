import { beforeEach, describe, expect, it } from 'vitest';
import {
  beginReturnTransition,
  getArtboardReturnRuntimeState,
  releaseReturnCaptureLease,
  resetReturnRuntimeForTests,
  setReturnPhase,
  settleReturnCommit,
  waitForReturnCaptureLease,
} from '@/artboard/returnRuntime';

describe('returnRuntime', () => {
  beforeEach(() => resetReturnRuntimeForTests());

  it('rejects duplicate capture ownership for the same session', () => {
    const first = beginReturnTransition('board-1', 'item-1');
    expect(first).not.toBeNull();
    expect(beginReturnTransition('board-1', 'item-1')).toBeNull();
  });

  it('holds enter until immutable capture releases the renderer lease', async () => {
    const token = beginReturnTransition('board-1', 'item-1');
    if (!token) throw new Error('Missing return token');
    setReturnPhase(token, 'capturing');
    let settled = false;
    const waiting = waitForReturnCaptureLease().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseReturnCaptureLease(token);
    await waiting;
    expect(settled).toBe(true);
  });

  it('does not settle a newer generation with a stale token', () => {
    const stale = beginReturnTransition('board-1', 'item-1');
    if (!stale) throw new Error('Missing return token');
    releaseReturnCaptureLease(stale);
    settleReturnCommit(stale);
    const current = beginReturnTransition('board-1', 'item-1');
    if (!current) throw new Error('Missing current token');
    settleReturnCommit(stale);
    expect(getArtboardReturnRuntimeState()?.generation).toBe(current.generation);
  });
});
