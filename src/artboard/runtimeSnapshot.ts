import type { ArtboardDocumentV1, ArtboardItemV1, ArtboardResizeSyncState } from '@/artboard/types';
import { getSnapshotDimensions } from '@/artboard/projectBridge';
import {
  createId,
  replaceItem,
  resolvePreviewDataUrl,
  syncTransformForResize,
} from '@/artboard/utils';
import type { ProjectDataV2 } from '@/platform/formats/types';

function resolveNextTransform(args: {
  item: ArtboardItemV1;
  width: number;
  height: number;
  pendingResizeSync: ArtboardResizeSyncState | null;
}): ArtboardItemV1['transform'] {
  if (args.pendingResizeSync && args.pendingResizeSync.itemId === args.item.id) {
    return syncTransformForResize({
      transform: args.item.transform,
      previousSize: {
        width: args.pendingResizeSync.previousWidth,
        height: args.pendingResizeSync.previousHeight,
      },
      nextSize: { width: args.width, height: args.height },
      anchor: args.pendingResizeSync.anchor,
    });
  }

  if (
    args.item.documentSize.width !== args.width ||
    args.item.documentSize.height !== args.height
  ) {
    return syncTransformForResize({
      transform: args.item.transform,
      previousSize: {
        width: args.item.documentSize.width,
        height: args.item.documentSize.height,
      },
      nextSize: { width: args.width, height: args.height },
      anchor: 'center',
    });
  }

  return args.item.transform;
}

export function applySnapshotToBoard(args: {
  board: ArtboardDocumentV1;
  item: ArtboardItemV1;
  snapshot: ProjectDataV2;
  pendingResizeSync: ArtboardResizeSyncState | null;
}): { nextBoard: ArtboardDocumentV1; nextItem: ArtboardItemV1; previewUrl: string } {
  const { width, height, dpi } = getSnapshotDimensions(args.snapshot);
  const nextTransform = resolveNextTransform({
    item: args.item,
    width,
    height,
    pendingResizeSync: args.pendingResizeSync,
  });

  const nextItem: ArtboardItemV1 = {
    ...args.item,
    documentSize: { width, height, dpi },
    transform: nextTransform,
    preview: {
      ...args.item.preview,
      width,
      height,
      updatedAtMs: Date.now(),
      cacheKey: createId('preview'),
    },
  };

  return {
    nextItem,
    nextBoard: {
      ...args.board,
      lastOpenedItemId: args.item.id,
      items: replaceItem(args.board.items, nextItem),
    },
    previewUrl: resolvePreviewDataUrl({
      snapshot: args.snapshot,
      fallbackTitle: args.item.name,
      width,
      height,
    }),
  };
}
