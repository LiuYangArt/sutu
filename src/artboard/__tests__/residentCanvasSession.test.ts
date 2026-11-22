import { beforeEach, describe, expect, it } from 'vitest';
import {
  canReuseResidentCanvasSession,
  establishResidentCanvasSession,
  invalidateResidentCanvasSession,
  resetResidentCanvasSessionForTests,
  setResidentCanvasContentVersion,
  setResidentCanvasSessionState,
} from '@/artboard/residentCanvasSession';

const REF = { boardId: 'board-1', itemId: 'item-1' };

describe('residentCanvasSession', () => {
  beforeEach(() => resetResidentCanvasSessionForTests());

  it('reuses only the ready session for the same board, item and content version', () => {
    establishResidentCanvasSession({ ...REF, documentRevision: 'r1', contentVersion: 3 });
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: 3 })).toBe(true);
    expect(canReuseResidentCanvasSession({ ...REF, itemId: 'item-2', contentVersion: 3 })).toBe(
      false
    );
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: 4 })).toBe(false);
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: null })).toBe(false);
    setResidentCanvasSessionState('board-1', 'item-1', 'leased-for-return');
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: 3 })).toBe(false);
  });

  it('follows the content version a capture committed', () => {
    establishResidentCanvasSession({ ...REF, documentRevision: 'r1', contentVersion: 3 });
    setResidentCanvasContentVersion('board-1', 'item-1', 9);
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: 9 })).toBe(true);
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: 3 })).toBe(false);
  });

  it('invalidates after renderer loss or workspace replacement', () => {
    establishResidentCanvasSession({ ...REF, documentRevision: 'r1', contentVersion: 3 });
    invalidateResidentCanvasSession();
    expect(canReuseResidentCanvasSession({ ...REF, contentVersion: 3 })).toBe(false);
  });
});
