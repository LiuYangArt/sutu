import { describe, expect, it } from 'vitest';
import { usesArtboardWorkspace, usesCanvasAutosave } from './appPersistMode';

describe('appPersistMode', () => {
  it('writes the canvas autosave and web draft only in plain canvas mode', () => {
    expect(usesCanvasAutosave('canvas-edit')).toBe(true);
    expect(usesCanvasAutosave('artboard-browse')).toBe(false);
    // #12: a draft written while editing a board canvas is never read back.
    expect(usesCanvasAutosave('artboard-inline-edit')).toBe(false);
  });

  it('writes the artboard workspace in both artboard modes', () => {
    expect(usesArtboardWorkspace('canvas-edit')).toBe(false);
    expect(usesArtboardWorkspace('artboard-browse')).toBe(true);
    expect(usesArtboardWorkspace('artboard-inline-edit')).toBe(true);
  });
});
