import type {
  CanvasContentRegistry,
  WrittenVersions,
} from '@/artboard/content/canvasContentRegistry';
import { toProjectData } from '@/artboard/content/snapshotCodec';
import { saveDesktopBoardRuntime } from '@/artboard/persistence';
import type {
  ArtboardCheckpointReason,
  ArtboardDocumentV1,
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardSutuSessionState,
} from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';

/**
 * `.sutu` target for explicit saves (transitional until plan step 4 replaces the payload).
 * Content comes from the registry; dirty canvases are those whose version is newer than
 * the version last written to the file.
 */
export interface SutuWriteResult {
  sutuSession: ArtboardSutuSessionState | null;
  /** Canvas versions now in the file. */
  written: WrittenVersions;
}

export async function writeSutu(args: {
  registry: CanvasContentRegistry;
  board: ArtboardDocumentV1;
  previewUrls: Record<string, string>;
  sutuSession: ArtboardSutuSessionState | null;
  targetPath: string;
  writeMode: 'all' | 'dirty';
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  checkpointReason?: ArtboardCheckpointReason;
  keepCheckpointCount?: number;
}): Promise<SutuWriteResult> {
  const { registry } = args;
  const dirty = registry.collectDirty('sutu');
  if (dirty.boardId !== args.board.boardId) {
    throw new Error(
      `[artboard] .sutu save for board ${args.board.boardId} found board ${dirty.boardId} in the registry`
    );
  }
  const entries = registry.listEntries();
  const written: WrittenVersions =
    args.writeMode === 'all'
      ? {
          epoch: dirty.epoch,
          boardVersion: registry.getBoardMeta().version,
          items: entries.map((entry) => ({ itemId: entry.itemId, version: entry.version })),
          tombstones: [],
        }
      : {
          epoch: dirty.epoch,
          boardVersion: dirty.boardVersion,
          items: dirty.items.map((item) => ({ itemId: item.itemId, version: item.version })),
          tombstones: [],
        };

  const managedSnapshots: Record<string, ProjectDataV2> = {};
  for (const entry of entries) {
    if (!entry.snapshot) {
      throw new Error(`[artboard] Canvas ${entry.itemId} is not loaded for the .sutu save`);
    }
    managedSnapshots[entry.itemId] = toProjectData(entry.snapshot);
  }
  const writtenItemIds = written.items.map((item) => item.itemId);

  const result = await saveDesktopBoardRuntime(
    {
      board: args.board,
      boardPath: args.targetPath,
      isBoardTempPath: false,
      previews: Object.fromEntries(
        Object.entries(args.previewUrls).map(([itemId, dataUrl]) => [itemId, { itemId, dataUrl }])
      ),
      managedSnapshots,
      sutuSession: args.sutuSession,
    },
    args.targetPath,
    false,
    {
      managedSnapshotWriteMode: args.writeMode,
      previewWriteMode: args.writeMode,
      dirtyItemIds: writtenItemIds,
      dirtyPreviewItemIds: writtenItemIds,
      dirtyTilesByItem: args.pendingDirtyTilesByItem,
      dirtyTilePayloadsByItem: args.pendingDirtyTilePayloadsByItem,
      checkpointReason: args.checkpointReason,
      keepCheckpointCount: args.keepCheckpointCount,
    }
  );
  registry.markPersisted('sutu', written);
  return { sutuSession: result.sutuSession, written };
}
