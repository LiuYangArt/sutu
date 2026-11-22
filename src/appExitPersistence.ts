/**
 * Write everything that must survive the app exit. Throws when it could not, so the caller
 * cancels the exit instead of destroying the window.
 *
 * - Plain canvas mode: the canvas autosave writes the recovery copy.
 * - Artboard modes: `flushBoard` captures the open canvas (if any), waits for captures in
 *   flight and writes the workspace (plan §5.7). The canvas stays open: the window is
 *   destroyed next, so there is no return to the board.
 */
export async function flushArtboardForExit(args: {
  hasBoard: boolean;
  flushBoard: () => Promise<void>;
  runAutoSaveTick: () => Promise<boolean>;
}): Promise<void> {
  if (!args.hasBoard) {
    const saved = await args.runAutoSaveTick();
    if (!saved) throw new Error('[App] Canvas autosave on exit did not produce recovery');
    return;
  }
  await args.flushBoard();
}
