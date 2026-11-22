import type { AppMode } from '@/artboard/types';

/**
 * Which recovery store the current mode writes. Plain canvas mode uses the canvas autosave
 * (desktop) and the web draft (Web). Artboard modes, canvas editing inside a board
 * included, write the artboard workspace only: startup restores the board and never reads
 * the web draft once a board was restored, so a draft written there would be lost.
 */
export function usesCanvasAutosave(appMode: AppMode): boolean {
  return appMode === 'canvas-edit';
}

export function usesArtboardWorkspace(appMode: AppMode): boolean {
  return appMode === 'artboard-browse' || appMode === 'artboard-inline-edit';
}
