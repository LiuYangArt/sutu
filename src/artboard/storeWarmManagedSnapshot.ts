import { getCurrentRuntimeKind } from '@/artboard/persistence';
import { cloneProjectSnapshot } from '@/artboard/projectBridge';
import {
  prefetchDesktopManagedSnapshot,
  primeDesktopManagedSnapshotCache,
} from '@/artboard/snapshotCache';
import type { ArtboardDocumentV1 } from '@/artboard/types';
import type { ProjectDataV2 } from '@/platform/formats/types';

export type ManagedSnapshotPrefetchSchedule = 'background' | 'immediate';

export interface WarmManagedSnapshotStoreState {
  currentBoard: ArtboardDocumentV1 | null;
  currentBoardPath: string | null;
  managedSnapshots: Record<string, ProjectDataV2>;
}

export function warmManagedSnapshot<State extends WarmManagedSnapshotStoreState>(args: {
  get: () => State;
  set: (partial: Partial<State>) => void;
  boardPath: string | null;
  itemId: string | null;
  schedule?: ManagedSnapshotPrefetchSchedule;
}): void {
  if (getCurrentRuntimeKind() !== 'tauri' || !args.boardPath || !args.itemId) {
    return;
  }
  const state = args.get();
  const board = state.currentBoard;
  if (!board || state.currentBoardPath !== args.boardPath) {
    return;
  }
  const item = board.items.find((candidate) => candidate.id === args.itemId);
  if (!item || item.source.ownership !== 'managed') {
    return;
  }
  const cachedSnapshot = state.managedSnapshots[item.id];
  if (cachedSnapshot) {
    primeDesktopManagedSnapshotCache(args.boardPath, item.id, cachedSnapshot);
    return;
  }

  void prefetchDesktopManagedSnapshot({
    boardPath: args.boardPath,
    item,
    schedule: args.schedule,
  })
    .then((snapshot) => {
      if (!snapshot) {
        return;
      }
      const latestState = args.get();
      const latestBoard = latestState.currentBoard;
      if (
        !latestBoard ||
        latestState.currentBoardPath !== args.boardPath ||
        latestState.managedSnapshots[item.id]
      ) {
        return;
      }
      if (!latestBoard.items.some((candidate) => candidate.id === item.id)) {
        return;
      }
      args.set({
        managedSnapshots: {
          ...latestState.managedSnapshots,
          [item.id]: cloneProjectSnapshot(snapshot),
        },
      } as Partial<State>);
    })
    .catch((error) => {
      console.warn('[artboard] background snapshot warmup failed', error);
    });
}
