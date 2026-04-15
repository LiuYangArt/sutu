import type { ArtboardDesktopSnapshotWriteMode } from '@/artboard/types';

const AUTOSAVE_DELAY_MS = 400;

let autosaveTimer: number | null = null;
let pendingAutosaveWriteMode: ArtboardDesktopSnapshotWriteMode = 'none';

export function clearArtboardAutosaveTimer(resetWriteMode = true): void {
  if (autosaveTimer !== null) {
    window.clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }
  if (resetWriteMode) {
    pendingAutosaveWriteMode = 'none';
  }
}

export function scheduleArtboardAutosave(args: {
  get: () => {
    saveCurrentBoard: (
      saveAs?: boolean,
      writeMode?: ArtboardDesktopSnapshotWriteMode
    ) => Promise<boolean>;
  };
  writeMode: ArtboardDesktopSnapshotWriteMode;
}): void {
  const nextWriteMode =
    pendingAutosaveWriteMode === 'all' || args.writeMode === 'all'
      ? 'all'
      : pendingAutosaveWriteMode === 'dirty' || args.writeMode === 'dirty'
        ? 'dirty'
        : 'none';
  clearArtboardAutosaveTimer(false);
  pendingAutosaveWriteMode = nextWriteMode;
  autosaveTimer = window.setTimeout(() => {
    const autosaveWriteMode = pendingAutosaveWriteMode;
    pendingAutosaveWriteMode = 'none';
    void args.get().saveCurrentBoard(false, autosaveWriteMode);
  }, AUTOSAVE_DELAY_MS);
}
