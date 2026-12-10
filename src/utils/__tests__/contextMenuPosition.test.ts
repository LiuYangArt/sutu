import { describe, expect, it } from 'vitest';
import { resolveClampedContextMenuPosition } from '../contextMenuPosition';

describe('resolveClampedContextMenuPosition', () => {
  it('keeps coordinates unchanged when menu fits within viewport', () => {
    expect(
      resolveClampedContextMenuPosition({
        x: 120,
        y: 160,
        menuWidth: 200,
        menuHeight: 180,
        viewportWidth: 1280,
        viewportHeight: 720,
      })
    ).toEqual({ left: 120, top: 160 });
  });

  it('flips left and up when opened near bottom-right viewport corner', () => {
    expect(
      resolveClampedContextMenuPosition({
        x: 1240,
        y: 690,
        menuWidth: 220,
        menuHeight: 200,
        viewportWidth: 1280,
        viewportHeight: 720,
      })
    ).toEqual({ left: 1020, top: 490 });
  });

  it('clamps to gutter when viewport is smaller than menu', () => {
    expect(
      resolveClampedContextMenuPosition({
        x: 20,
        y: 20,
        menuWidth: 300,
        menuHeight: 300,
        viewportWidth: 260,
        viewportHeight: 260,
        gutter: 8,
      })
    ).toEqual({ left: 8, top: 8 });
  });
});
