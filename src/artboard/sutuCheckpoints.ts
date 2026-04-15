import { invoke } from '@/platform/adapter';
import { cloneProjectSnapshot } from '@/artboard/projectBridge';
import type {
  ArtboardDocumentV1,
  ArtboardRuntimeBoardState,
  ArtboardSutuSessionState,
  ArtboardCheckpointReason,
} from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';
import { bytesToDataUrl, resolvePreviewDataUrl } from '@/artboard/utils';

interface SutuPreviewPayload {
  mimeType: string;
  bytes: number[];
  bytesBase64?: string | null;
  byteLength?: number | null;
}

interface SutuBoardRuntimePayload {
  board: ArtboardDocumentV1;
  previews: Record<string, SutuPreviewPayload>;
  managedSnapshots: Record<string, ProjectDataV2>;
  session: ArtboardSutuSessionState | null;
}

interface SutuCheckpointSaveRequestPayload {
  path: string;
  reason: ArtboardCheckpointReason;
  keepCount?: number;
}

interface SutuCheckpointSaveResultPayload {
  checkpointId: string;
}

export interface SutuCheckpointSummary {
  checkpointId: string;
  reason: ArtboardCheckpointReason;
  createdAtMs: number;
  sourceFilePath: string | null;
  isActiveHead: boolean;
  isLastManualSyncHead: boolean;
}

function resolveSutuRuntimePreviews(
  board: ArtboardDocumentV1,
  previews: Record<string, SutuPreviewPayload>
): Record<string, ArtboardRuntimeBoardState['previews'][string]> {
  return Object.fromEntries(
    board.items.map((item) => {
      const payload = previews[item.id];
      return [
        item.id,
        {
          itemId: item.id,
          dataUrl:
            bytesToDataUrl(payload?.bytes, payload?.mimeType ?? 'application/octet-stream') ??
            resolvePreviewDataUrl({
              fallbackTitle: item.name,
              width: item.documentSize.width,
              height: item.documentSize.height,
            }),
        },
      ] as const;
    })
  );
}

export async function saveSutuCheckpoint(
  path: string,
  reason: ArtboardCheckpointReason,
  keepCount?: number
): Promise<SutuCheckpointSaveResultPayload> {
  return await invoke<SutuCheckpointSaveResultPayload>('save_sutu_checkpoint', {
    request: {
      path,
      reason,
      keepCount,
    } satisfies SutuCheckpointSaveRequestPayload,
  });
}

export async function listSutuCheckpoints(path: string): Promise<SutuCheckpointSummary[]> {
  return await invoke<SutuCheckpointSummary[]>('list_sutu_checkpoints', { path });
}

export async function loadSutuCheckpointRuntime(args: {
  boardPath: string;
  checkpointId: string;
  session: ArtboardSutuSessionState | null;
  isBoardTempPath: boolean;
}): Promise<ArtboardRuntimeBoardState | null> {
  const payload = await invoke<SutuBoardRuntimePayload | null>('load_sutu_checkpoint', {
    path: args.boardPath,
    checkpointId: args.checkpointId,
  });
  if (!payload) {
    return null;
  }

  const board: ArtboardDocumentV1 = {
    ...payload.board,
    storageKind: 'desktop-file',
    managedCanvasRoot: undefined,
    previewRoot: undefined,
  };

  return {
    board,
    boardPath: args.boardPath,
    isBoardTempPath: args.isBoardTempPath,
    previews: resolveSutuRuntimePreviews(board, payload.previews),
    managedSnapshots: Object.fromEntries(
      Object.entries(payload.managedSnapshots).map(([itemId, snapshot]) => [
        itemId,
        cloneProjectSnapshot(snapshot),
      ])
    ),
    sutuSession: args.session,
  };
}
