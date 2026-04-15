import type { ArtboardPersistTrigger } from '@/artboard/persistQueue';

type ReturnCommitStateGetter = () => { returnCommitState: string };

type SaveCurrentBoardFn = (
  saveAs?: boolean,
  writeMode?: 'none' | 'dirty' | 'all',
  trigger?: ArtboardPersistTrigger
) => Promise<boolean>;

export async function waitForArtboardReturnCommit(
  getState: ReturnCommitStateGetter,
  timeoutMs = 5000
): Promise<boolean> {
  const timeoutAt = Date.now() + timeoutMs;
  while (getState().returnCommitState !== 'idle') {
    if (Date.now() >= timeoutAt) {
      return false;
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
  }
  return true;
}

export async function flushArtboardForExit(args: {
  hasBoard: boolean;
  hasLinkedSession: boolean;
  returnToBoard: () => Promise<boolean>;
  runAutoSaveTick: () => Promise<boolean>;
  waitForReturnCommit: () => Promise<boolean>;
  saveCurrentBoard: SaveCurrentBoardFn;
}): Promise<void> {
  if (!args.hasBoard) {
    await args.runAutoSaveTick();
    return;
  }

  if (args.hasLinkedSession) {
    const returned = await args.returnToBoard();
    if (!returned) {
      console.warn('[App] Failed to return to artboard before exit autosave');
      await args.runAutoSaveTick();
      return;
    }
  }

  const settled = await args.waitForReturnCommit();
  if (!settled) {
    console.warn('[App] Timed out while waiting for active return commit before exit');
  }
  await args.saveCurrentBoard(false, 'all', 'autosave');
}
