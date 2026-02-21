import { describe, expect, it } from 'vitest';
import {
  resolveAutoGestureMode,
  resolveAspectLocked,
  resolveGestureMode,
  solveHomography,
  projectPointByHomography,
  createQuadFromBounds,
} from '../transformMath';

describe('transformMath', () => {
  it('applies auto gesture priority in expected order', () => {
    expect(
      resolveAutoGestureMode('corner-tl', {
        ctrlKey: true,
        metaKey: false,
        altKey: true,
        shiftKey: true,
      })
    ).toBe('perspective');

    expect(
      resolveAutoGestureMode('edge-top', {
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      })
    ).toBe('skew');

    expect(
      resolveAutoGestureMode('corner-br', {
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      })
    ).toBe('distort');

    expect(
      resolveAutoGestureMode('corner-br', {
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      })
    ).toBe('scale');
  });

  it('uses mode lock before auto gesture inference', () => {
    expect(
      resolveGestureMode({
        modeLock: 'rotate',
        handle: 'corner-tl',
        modifiers: {
          ctrlKey: true,
          metaKey: false,
          altKey: true,
          shiftKey: true,
        },
      })
    ).toBe('rotate');
  });

  it('toggles aspect lock with shift key', () => {
    expect(resolveAspectLocked(true, false)).toBe(true);
    expect(resolveAspectLocked(true, true)).toBe(false);
    expect(resolveAspectLocked(false, false)).toBe(false);
    expect(resolveAspectLocked(false, true)).toBe(true);
  });

  it('projects points with solved homography for axis-aligned quad', () => {
    const source = createQuadFromBounds({ x: 0, y: 0, width: 10, height: 10 });
    const destination = createQuadFromBounds({ x: 100, y: 50, width: 20, height: 40 });
    const matrix = solveHomography(source, destination);
    expect(matrix).not.toBeNull();
    if (!matrix) return;

    const projected = projectPointByHomography(matrix, { x: 5, y: 5 });
    expect(projected).not.toBeNull();
    if (!projected) return;

    expect(projected.x).toBeCloseTo(110, 3);
    expect(projected.y).toBeCloseTo(70, 3);
  });
});
