import type {
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  SaveDesktopBoardRuntimeOptions,
} from '@/artboard/types';

interface DirtyDesktopSaveState {
  dirtyManagedItemIds: Record<string, true>;
  dirtyPreviewItemIds: Record<string, true>;
  pendingDirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  pendingDirtyTilePayloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
}

export function getDirtySaveDesktopBoardRuntimeOptions(
  state: DirtyDesktopSaveState
): Pick<
  SaveDesktopBoardRuntimeOptions,
  'dirtyItemIds' | 'dirtyPreviewItemIds' | 'dirtyTilesByItem' | 'dirtyTilePayloadsByItem'
> {
  return {
    dirtyItemIds: Object.keys(state.dirtyManagedItemIds),
    dirtyPreviewItemIds: Object.keys(state.dirtyPreviewItemIds),
    dirtyTilesByItem: state.pendingDirtyTilesByItem,
    dirtyTilePayloadsByItem: state.pendingDirtyTilePayloadsByItem,
  };
}
