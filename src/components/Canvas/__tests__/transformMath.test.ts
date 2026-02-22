import { describe, expect, it } from 'vitest';
import {
  createDefaultWarpStateFromQuad,
  resolveAutoGestureMode,
  resolveAspectLocked,
  resolveGestureMode,
  solveHomography,
  projectPointByHomography,
  createQuadFromBounds,
  evaluateWarpSurface,
  evaluateWarpBoundary,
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

  it('creates default warp state whose knots match evaluated surface', () => {
    const quad = createQuadFromBounds({ x: 10, y: 20, width: 80, height: 60 });
    const warp = createDefaultWarpStateFromQuad(quad);
    expect(warp.anchors).toHaveLength(16);
    for (let row = 0; row < 4; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        const u = col / 3;
        const v = row / 3;
        const surface = evaluateWarpSurface(warp, u, v);
        const anchor = warp.anchors[row * 4 + col];
        expect(anchor).toBeTruthy();
        if (!anchor) continue;
        expect(surface.x).toBeCloseTo(anchor.x, 4);
        expect(surface.y).toBeCloseTo(anchor.y, 4);
      }
    }
  });

  it('keeps boundary curve independent from non-corner boundary knots', () => {
    const quad = createQuadFromBounds({ x: 0, y: 0, width: 100, height: 100 });
    const warp = createDefaultWarpStateFromQuad(quad);
    warp.corners.tl.handleOut = { x: 30, y: -28 };
    warp.corners.tr.handleIn = { x: 70, y: -24 };

    const surfaceAtTopThird = evaluateWarpSurface(warp, 1 / 3, 0);
    const boundaryAtTopThird = evaluateWarpBoundary(warp, 'top', 1 / 3);

    expect(surfaceAtTopThird.x).toBeCloseTo(boundaryAtTopThird.x, 4);
    expect(surfaceAtTopThird.y).toBeCloseTo(boundaryAtTopThird.y, 4);
  });
});
