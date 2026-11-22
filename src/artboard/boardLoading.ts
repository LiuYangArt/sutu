import {
  canvasContentRegistry,
  type LoadedBoardContent,
  type PersistedVersions,
} from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot } from '@/artboard/content/snapshotCodec';
import { cancelPendingWorkspaceSaves, flushWorkspace } from '@/artboard/persist/boardPersistence';
import {
  attachWorkspaceWriter,
  buildLoadedWorkspaceContent,
} from '@/artboard/persist/workspaceTarget';
import { invalidateResidentCanvasSession } from '@/artboard/residentCanvasSession';
import { waitForPendingCapture } from '@/artboard/returnRuntime';
import {
  buildMaterializedRuntimeBoardPatch,
  type MaterializedRuntimeBoardPatch,
} from '@/artboard/storeMaterialize';
import type { ArtboardDocumentV1 } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type { LoadedWorkspaceBoard } from '@/workspace/repo/artboardWorkspaceRepo';

/**
 * Before another board replaces the loaded one: finish captures and write what the
 * workspace is still missing, so nothing of the current board is dropped.
 */
export async function prepareBoardSwitch(): Promise<void> {
  await waitForPendingCapture();
  await flushWorkspace();
  cancelPendingWorkspaceSaves();
}

/**
 * Registry content for a board that did not come from the workspace (`.sutu` import,
 * checkpoint, new board). Every canvas starts at version 1 with the given persisted state.
 */
export function buildFreshBoardContent(args: {
  boardId: string;
  managedSnapshots: Record<string, ProjectDataV2>;
  persisted: PersistedVersions;
}): LoadedBoardContent {
  return {
    boardId: args.boardId,
    boardMeta: { version: 1, persisted: args.persisted },
    items: Object.entries(args.managedSnapshots).map(([itemId, project]) => ({
      itemId,
      snapshot: normalizeSnapshot(project, 'stored'),
      version: 1,
      persisted: args.persisted,
    })),
  };
}

/** Make `content` the loaded board: registry, workspace writer and resident canvas. */
export function activateLoadedBoard(args: {
  content: LoadedBoardContent;
  writerRevision: number;
}): void {
  canvasContentRegistry.loadBoard(args.content);
  attachWorkspaceWriter(args.content.boardId, args.writerRevision);
  // Versions restart per load, so a resident canvas from before can never be reused.
  invalidateResidentCanvasSession();
}

/**
 * Make a board read from the workspace the loaded one (registry, writer, resident canvas)
 * and return the store patch for it.
 */
export function activateWorkspaceBoard(args: {
  loaded: LoadedWorkspaceBoard;
  sutuPath: string | null;
  sutuCommitId: string | null;
}): MaterializedRuntimeBoardPatch & { linkedSession: null } {
  const { loaded, sutuPath } = args;
  activateLoadedBoard({
    content: buildLoadedWorkspaceContent({
      runtimeBoard: loaded.runtimeBoard,
      sync: loaded.sync,
      sutuPath,
    }),
    writerRevision: loaded.writerRevision,
  });
  return {
    ...buildMaterializedRuntimeBoardPatch({ ...loaded.runtimeBoard, boardPath: sutuPath }),
    linkedSession: null,
    currentBoardPath: sutuPath,
    isBoardTempPath: false,
    sutuSession: null,
    sutuCommitId: args.sutuCommitId,
  };
}

/** Keep the workspace object ids of canvases that already exist in the current board. */
export function reuseWorkspaceObjectIds(
  board: ArtboardDocumentV1,
  current: ArtboardDocumentV1 | null
): ArtboardDocumentV1 {
  if (!current || current.boardId !== board.boardId) return board;
  const objectIds = new Map(
    current.items.flatMap((item) =>
      item.source.webObjectId ? [[item.id, item.source.webObjectId] as const] : []
    )
  );
  return {
    ...board,
    items: board.items.map((item) => {
      const webObjectId = objectIds.get(item.id);
      return webObjectId ? { ...item, source: { ...item.source, webObjectId } } : item;
    }),
  };
}
