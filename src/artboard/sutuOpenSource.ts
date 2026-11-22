import {
  idbArtboardWorkspaceRepo,
  type LoadedWorkspaceBoard,
  type WorkspaceBoardHead,
} from '@/workspace/repo/artboardWorkspaceRepo';

/**
 * Which content to use when opening a `.sutu` file whose board may also be in the
 * workspace (plan §5.9). Decided by the program, never by asking the user:
 * - `file`: the workspace does not have this board.
 * - `workspace`: the file is still at the commit the workspace last synced with, so the
 *   workspace holds the file content plus edits not yet saved to it.
 * - `file-after-backup`: anything else (the file was changed elsewhere, or a `.sutu` save
 *   succeeded but its sync record was not written). The file wins; the workspace copy is
 *   backed up first.
 */
export type SutuOpenSource = 'file' | 'workspace' | 'file-after-backup';

export function chooseSutuOpenSource(args: {
  fileCommitId: string | null;
  workspace: WorkspaceBoardHead | null;
}): SutuOpenSource {
  if (!args.workspace) return 'file';
  const syncedCommitId = args.workspace.sync?.sutuCommitId ?? null;
  // Unknown on either side is never a match.
  if (syncedCommitId !== null && args.fileCommitId !== null) {
    if (syncedCommitId === args.fileCommitId) return 'workspace';
  }
  return 'file-after-backup';
}

export type ResolvedSutuOpen =
  | { source: 'workspace'; workspace: LoadedWorkspaceBoard }
  | { source: 'file' | 'file-after-backup'; writerRevision: number };

/**
 * Apply the open rules for a board read from a `.sutu` file. Call it after the current
 * board was flushed, so the workspace record read here is final. Writes the backup for
 * `file-after-backup` before returning.
 */
export async function resolveSutuOpen(args: {
  boardId: string;
  path: string;
  fileCommitId: string | null;
}): Promise<ResolvedSutuOpen> {
  const head = await idbArtboardWorkspaceRepo.readBoardHead(args.boardId);
  const source = chooseSutuOpenSource({ fileCommitId: args.fileCommitId, workspace: head });
  if (source === 'workspace') {
    return {
      source,
      workspace: await idbArtboardWorkspaceRepo.loadWorkspaceBoard(args.boardId),
    };
  }
  if (source === 'file-after-backup') {
    if (!(await idbArtboardWorkspaceRepo.backupBoard(args.boardId))) {
      throw new Error(`[artboard] Workspace board ${args.boardId} vanished during its backup`);
    }
    console.warn(
      `[artboard] ${args.path} differs from the workspace copy of board ${args.boardId}; ` +
        'opened the file and kept the workspace copy as a backup'
    );
  }
  return { source, writerRevision: head?.writerRevision ?? 0 };
}
