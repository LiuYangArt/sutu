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
    const saved = await args.runAutoSaveTick();
    if (!saved) throw new Error('[App] Canvas autosave on exit did not produce recovery');
    return;
  }

  if (args.hasLinkedSession) {
    const returned = await args.returnToBoard();
    if (!returned) {
      console.warn('[App] Failed to return to artboard before exit autosave');
      const saved = await args.runAutoSaveTick();
      if (!saved)
        throw new Error('[App] Canvas autosave fallback on exit did not produce recovery');
      return;
    }
  }

  const savedBoard = await args.saveCurrentBoard(false, 'all', 'autosave');
  if (!savedBoard) throw new Error('[App] Artboard autosave on exit failed');
}
