import type { ArtboardPersistTrigger } from '@/artboard/persistQueue';

type SaveCurrentBoardFn = (
  saveAs?: boolean,
  writeMode?: 'none' | 'dirty' | 'all',
  trigger?: ArtboardPersistTrigger
) => Promise<boolean>;

export async function flushArtboardForExit(args: {
  hasBoard: boolean;
  hasLinkedSession: boolean;
  returnToBoard: () => Promise<boolean>;
  runAutoSaveTick: () => Promise<boolean>;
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

  await args.saveCurrentBoard(false, 'all', 'autosave');
}
