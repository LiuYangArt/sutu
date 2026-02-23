import { describe, expect, it } from 'vitest';
import {
  appendWarpSoftDeformation,
  createDefaultWarpStateFromQuad,
  evaluateWarpResidualContinuous,
  resolveAutoGestureMode,
  resolveAspectLocked,
  resolveGestureMode,
  solveHomography,
  projectPointByHomography,
  projectPointToWarpUv,
  createQuadFromBounds,
  evaluateWarpSurface,
  evaluateWarpBoundary,
  isWarpDefaultForQuad,
  mapWarpByHomography,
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

  it('continuous residual keeps warp boundary unchanged', () => {
    const quad = createQuadFromBounds({ x: 0, y: 0, width: 120, height: 90 });
    const warp = createDefaultWarpStateFromQuad(quad);
    appendWarpSoftDeformation(warp, {
      centerUv: { x: 0.5, y: 0.5 },
      deltaCanvas: { x: 22, y: -16 },
      radiusUv: 0.3,
      falloff: 'gaussian',
      strength: 1,
    });

    const surfaceTop = evaluateWarpSurface(warp, 0.42, 0);
    const boundaryTop = evaluateWarpBoundary(warp, 'top', 0.42);

    expect(surfaceTop.x).toBeCloseTo(boundaryTop.x, 4);
    expect(surfaceTop.y).toBeCloseTo(boundaryTop.y, 4);
  });

  it('global envelope decays smoothly near edges', () => {
    const quad = createQuadFromBounds({ x: 0, y: 0, width: 120, height: 90 });
    const warp = createDefaultWarpStateFromQuad(quad);
    appendWarpSoftDeformation(warp, {
      centerUv: { x: 0.5, y: 0.5 },
      deltaCanvas: { x: 0, y: 18 },
      radiusUv: 0.25,
      falloff: 'gaussian',
      strength: 1,
    });

    const center = evaluateWarpResidualContinuous(warp, 0.5, 0.5);
    const nearEdge = evaluateWarpResidualContinuous(warp, 0.5, 0.08);
    const edge = evaluateWarpResidualContinuous(warp, 0.5, 0);

    expect(Math.abs(center.y)).toBeGreaterThan(Math.abs(nearEdge.y));
    expect(Math.abs(nearEdge.y)).toBeGreaterThan(Math.abs(edge.y));
    expect(edge.x).toBeCloseTo(0, 6);
    expect(edge.y).toBeCloseTo(0, 6);
  });

  it('gaussian falloff decreases monotonically with distance', () => {
    const quad = createQuadFromBounds({ x: 0, y: 0, width: 100, height: 100 });
    const warp = createDefaultWarpStateFromQuad(quad);
    appendWarpSoftDeformation(warp, {
      centerUv: { x: 0.5, y: 0.5 },
      deltaCanvas: { x: 16, y: 0 },
      radiusUv: 0.22,
      falloff: 'gaussian',
      strength: 1,
    });

    const near = evaluateWarpResidualContinuous(warp, 0.55, 0.5);
    const mid = evaluateWarpResidualContinuous(warp, 0.68, 0.5);
    const far = evaluateWarpResidualContinuous(warp, 0.9, 0.5);

    expect(Math.abs(near.x)).toBeGreaterThan(Math.abs(mid.x));
    expect(Math.abs(mid.x)).toBeGreaterThan(Math.abs(far.x));
  });

  it('projectPointToWarpUv resolves stable uv for center hit', () => {
    const sourceBounds = { x: 10, y: 20, width: 160, height: 120 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);
    const centerPoint = evaluateWarpSurface(warp, 0.5, 0.5);

    const uv = projectPointToWarpUv(centerPoint, warp, sourceBounds, 24);
    expect(uv).not.toBeNull();
    if (!uv) return;
    expect(uv.x).toBeCloseTo(0.5, 2);
    expect(uv.y).toBeCloseTo(0.5, 2);
  });

  it('deformation merge keeps bounded count under maxDeformations', () => {
    const quad = createQuadFromBounds({ x: 0, y: 0, width: 100, height: 100 });
    const warp = createDefaultWarpStateFromQuad(quad);
    warp.softField = {
      ...warp.softField!,
      maxDeformations: 4,
    };

    for (let i = 0; i < 12; i += 1) {
      appendWarpSoftDeformation(warp, {
        centerUv: { x: (i % 4) / 3, y: ((i + 1) % 4) / 3 },
        deltaCanvas: { x: i, y: -i * 0.5 },
      });
    }

    expect(warp.softField?.deformations.length ?? 0).toBeLessThanOrEqual(4);
  });

  it('keeps mapped default warp recognizable as projective quad transform', () => {
    const sourceQuad = createQuadFromBounds({ x: 20, y: 20, width: 80, height: 60 });
    const defaultWarp = createDefaultWarpStateFromQuad(sourceQuad);
    const destinationQuad = [
      { x: 38, y: 20 },
      { x: 104, y: 27 },
      { x: 96, y: 86 },
      { x: 22, y: 80 },
    ];
    const mappedWarp = mapWarpByHomography({
      warp: defaultWarp,
      sourceQuad,
      destinationQuad,
    });

    expect(isWarpDefaultForQuad(mappedWarp, destinationQuad)).toBe(true);
  });
});
