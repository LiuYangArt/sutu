import { beforeEach, describe, expect, it } from 'vitest';
import {
  canReuseResidentCanvasSession,
  establishResidentCanvasSession,
  invalidateResidentCanvasSession,
  resetResidentCanvasSessionForTests,
  setResidentCanvasSessionState,
} from '@/artboard/residentCanvasSession';

describe('residentCanvasSession', () => {
  beforeEach(() => resetResidentCanvasSessionForTests());

  it('reuses only the ready session for the same board and item', () => {
    establishResidentCanvasSession({
      boardId: 'board-1',
      itemId: 'item-1',
      documentRevision: 'r1',
    });
    expect(canReuseResidentCanvasSession({ boardId: 'board-1', itemId: 'item-1' })).toBe(true);
    expect(canReuseResidentCanvasSession({ boardId: 'board-1', itemId: 'item-2' })).toBe(false);
    setResidentCanvasSessionState('board-1', 'item-1', 'leased-for-return');
    expect(canReuseResidentCanvasSession({ boardId: 'board-1', itemId: 'item-1' })).toBe(false);
  });

  it('invalidates after renderer loss or workspace replacement', () => {
    establishResidentCanvasSession({
      boardId: 'board-1',
      itemId: 'item-1',
      documentRevision: 'r1',
    });
    invalidateResidentCanvasSession();
    expect(canReuseResidentCanvasSession({ boardId: 'board-1', itemId: 'item-1' })).toBe(false);
  });
});
