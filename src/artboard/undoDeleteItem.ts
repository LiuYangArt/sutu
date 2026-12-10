import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot, type CanvasSnapshot } from '@/artboard/content/snapshotCodec';
import { loadWebManagedObjectSnapshot } from '@/artboard/persistence';
import type { ArtboardDocumentV1, ArtboardItemV1 } from '@/artboard/types';

export interface DeletedArtboardItemBackup {
  boardId: string;
  item: ArtboardItemV1;
  index: number;
  previewUrl: string | undefined;
  displayPreviewCanvas: HTMLCanvasElement | undefined;
  snapshot: CanvasSnapshot | null;
}

export async function captureDeletedArtboardItemBackup(args: {
  boardId: string;
  items: ArtboardItemV1[];
  item: ArtboardItemV1;
  previewUrl: string | undefined;
  displayPreviewCanvas: HTMLCanvasElement | undefined;
}): Promise<DeletedArtboardItemBackup> {
  const index = args.items.findIndex((candidate) => candidate.id === args.item.id);
  let snapshot = canvasContentRegistry.get(args.item.id)?.snapshot ?? null;

  if (!snapshot && args.item.source.webObjectId) {
    try {
      const stored = await loadWebManagedObjectSnapshot(args.item.source.webObjectId);
      if (stored) {
        snapshot = normalizeSnapshot(stored, 'stored');
      }
    } catch {
      snapshot = null;
    }
  }

  return {
    boardId: args.boardId,
    item: {
      ...args.item,
      transform: { ...args.item.transform },
      source: { ...args.item.source },
    },
    index: index >= 0 ? index : args.items.length,
    previewUrl: args.previewUrl,
    displayPreviewCanvas: args.displayPreviewCanvas,
    snapshot,
  };
}

export function buildRestoreDeletedItemPatch(args: {
  board: ArtboardDocumentV1 | null;
  previewUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
  backup: DeletedArtboardItemBackup;
}): {
  currentBoard: ArtboardDocumentV1;
  selectedItemId: string;
  previewUrls: Record<string, string>;
  displayPreviewCanvases: Record<string, HTMLCanvasElement>;
} | null {
  const { board, backup } = args;
  if (!board || board.boardId !== backup.boardId) return null;
  if (board.items.some((candidate) => candidate.id === backup.item.id)) return null;

  const nextItems = [...board.items];
  const insertIndex = Math.max(0, Math.min(nextItems.length, backup.index));
  nextItems.splice(insertIndex, 0, backup.item);

  if (backup.snapshot) {
    canvasContentRegistry.commitSnapshot(backup.item.id, backup.snapshot);
  }

  return {
    currentBoard: { ...board, items: nextItems, lastOpenedItemId: backup.item.id },
    selectedItemId: backup.item.id,
    previewUrls:
      backup.previewUrl !== undefined
        ? { ...args.previewUrls, [backup.item.id]: backup.previewUrl }
        : args.previewUrls,
    displayPreviewCanvases:
      backup.displayPreviewCanvas !== undefined
        ? { ...args.displayPreviewCanvases, [backup.item.id]: backup.displayPreviewCanvas }
        : args.displayPreviewCanvases,
  };
}
