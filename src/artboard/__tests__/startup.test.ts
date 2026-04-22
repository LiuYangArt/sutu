import { describe, expect, it } from 'vitest';
import {
  hasPersistedArtboardStartupTarget,
  resolveStartupArtboardAppMode,
} from '@/artboard/startup';
import type { PersistedArtboardSessionV1 } from '@/artboard/types';

function createSession(
  overrides?: Partial<PersistedArtboardSessionV1>
): PersistedArtboardSessionV1 {
  return {
    version: 1,
    recentBoardId: null,
    recentDesktopBoardPath: null,
    recentWebBoardId: null,
    linkedSession: null,
    ...overrides,
  };
}

describe('artboard startup helpers', () => {
  it('prefers inline edit when a linked canvas session exists', () => {
    const session = createSession({
      linkedSession: {
        version: 1,
        boardId: 'board-1',
        boardPath: 'C:\\artboards\\board.sutu',
        itemId: 'item-1',
        viewport: { scale: 1, offsetX: 0, offsetY: 0 },
        selectedItemId: 'item-1',
        storageKind: 'desktop-file',
        sourcePath: 'C:\\artboards\\canvas.ora',
        sourceWebObjectId: null,
        sourceFormat: 'ora',
        isBoardTempPath: false,
      },
    });

    expect(hasPersistedArtboardStartupTarget(session)).toBe(true);
    expect(resolveStartupArtboardAppMode(session)).toBe('artboard-inline-edit');
  });

  it('uses artboard-browse when only a recent board is persisted', () => {
    const session = createSession({
      recentDesktopBoardPath: 'C:\\artboards\\board.sutu',
    });

    expect(hasPersistedArtboardStartupTarget(session)).toBe(true);
    expect(resolveStartupArtboardAppMode(session)).toBe('artboard-browse');
  });

  it('falls back to canvas-edit when no artboard startup target exists', () => {
    const session = createSession();

    expect(hasPersistedArtboardStartupTarget(session)).toBe(false);
    expect(resolveStartupArtboardAppMode(session)).toBe('canvas-edit');
  });
});
