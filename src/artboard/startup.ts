import type { AppMode, PersistedArtboardSessionV1 } from '@/artboard/types';

export function hasPersistedArtboardStartupTarget(session: PersistedArtboardSessionV1): boolean {
  return (
    !!session.linkedSession ||
    !!session.recentBoardId ||
    !!session.recentDesktopBoardPath ||
    !!session.recentWebBoardId
  );
}

export function resolveStartupArtboardAppMode(session: PersistedArtboardSessionV1): AppMode {
  if (session.linkedSession) {
    return 'artboard-inline-edit';
  }
  if (session.recentBoardId || session.recentDesktopBoardPath || session.recentWebBoardId) {
    return 'artboard-browse';
  }
  return 'canvas-edit';
}
