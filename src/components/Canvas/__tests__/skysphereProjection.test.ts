import { describe, expect, it } from 'vitest';
import {
  computeSkysphereProjectiveBoundingBox,
  computeSkysphereProjectiveDirtyRect,
  computeSkysphereProjectiveTextureBoundingBox,
} from '@/gpu/skysphereProjectiveBounds';
import {
  createSkysphereUnwrapState,
  projectClientPointToSkysphereDoc,
  projectDirectionToSkysphereDoc,
  computeSkysphereImageCircleDocBounds,
  projectScreenToSkysphereDoc,
  projectSkysphereDocToImagePlane,
  projectSkysphereUvToDirection,
  unwrapSkysphereProjectedX,
} from '../canvasUi/skysphereProjection';

describe('skysphere projection', () => {
  it('maps the screen center to the equirectangular document center at neutral camera', () => {
    const projected = projectScreenToSkysphereDoc({
      ndcX: 0,
      ndcY: 0,
      angles: { yaw: 0, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(projected.u).toBeCloseTo(0.5, 6);
    expect(projected.v).toBeCloseTo(0.5, 6);
    expect(projected.x).toBeCloseTo(1024, 6);
    expect(projected.y).toBeCloseTo(512, 6);
  });

  it('moves document x with yaw and document y with pitch', () => {
    const yawed = projectScreenToSkysphereDoc({
      ndcX: 0,
      ndcY: 0,
      angles: { yaw: Math.PI / 2, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });
    const pitched = projectScreenToSkysphereDoc({
      ndcX: 0,
      ndcY: 0,
      angles: { yaw: 0, pitch: Math.PI / 4 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(yawed.u).toBeCloseTo(0.75, 6);
    expect(yawed.x).toBeCloseTo(1536, 6);
    expect(pitched.v).toBeGreaterThan(0.5);
    expect(pitched.y).toBeGreaterThan(512);
  });

  it('uses camera FOV for screen projection scale', () => {
    const narrow = projectScreenToSkysphereDoc({
      ndcX: 1,
      ndcY: 0,
      angles: { yaw: 0, pitch: 0, fovDegrees: 30 },
      documentWidth: 2048,
      documentHeight: 1024,
    });
    const wide = projectScreenToSkysphereDoc({
      ndcX: 1,
      ndcY: 0,
      angles: { yaw: 0, pitch: 0, fovDegrees: 90 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(wide.x - 1024).toBeGreaterThan(narrow.x - 1024);
  });

  it('keeps projected uv inside document bounds', () => {
    const samples = [
      { ndcX: -1, ndcY: -1 },
      { ndcX: 1, ndcY: -1 },
      { ndcX: -1, ndcY: 1 },
      { ndcX: 1, ndcY: 1 },
    ];

    for (const sample of samples) {
      const projected = projectScreenToSkysphereDoc({
        ...sample,
        angles: { yaw: Math.PI * 1.7, pitch: Math.PI / 3 },
        documentWidth: 4096,
        documentHeight: 2048,
      });
      expect(projected.u).toBeGreaterThanOrEqual(0);
      expect(projected.u).toBeLessThan(1);
      expect(projected.v).toBeGreaterThan(0);
      expect(projected.v).toBeLessThan(1);
      expect(projected.x).toBeGreaterThanOrEqual(0);
      expect(projected.x).toBeLessThan(4096);
      expect(projected.y).toBeGreaterThan(0);
      expect(projected.y).toBeLessThan(2048);
    }
  });

  it('roundtrips uv through direction conversion', () => {
    const source = { u: 0.125, v: 0.35 };
    const direction = projectSkysphereUvToDirection(source.u, source.v);
    const projected = projectDirectionToSkysphereDoc({
      direction,
      documentWidth: 4096,
      documentHeight: 2048,
    });

    expect(projected.u).toBeCloseTo(source.u, 6);
    expect(projected.v).toBeCloseTo(source.v, 6);
  });

  it('projects client coordinates through a DOM rect', () => {
    const projected = projectClientPointToSkysphereDoc({
      rect: { left: 100, top: 50, width: 400, height: 200 } as DOMRectReadOnly,
      clientX: 300,
      clientY: 150,
      angles: { yaw: 0, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(projected?.x).toBeCloseTo(1024, 6);
    expect(projected?.y).toBeCloseTo(512, 6);
  });

  it('roundtrips doc texels through image-plane projection', () => {
    const source = { x: 1192, y: 472 };
    const forward = projectSkysphereDocToImagePlane({
      ...source,
      angles: { yaw: Math.PI / 8, pitch: -Math.PI / 12 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(forward.visible).toBe(true);

    const inverse = projectScreenToSkysphereDoc({
      ndcX: forward.ndcX,
      ndcY: forward.ndcY,
      angles: { yaw: Math.PI / 8, pitch: -Math.PI / 12 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(inverse.x).toBeCloseTo(source.x, 0);
    expect(inverse.y).toBeCloseTo(source.y, 0);
  });

  it('maps the front document center to image-plane center at neutral camera', () => {
    const projected = projectSkysphereDocToImagePlane({
      x: 1024,
      y: 512,
      angles: { yaw: 0, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(projected.visible).toBe(true);
    expect(projected.x).toBeCloseTo(1024, 6);
    expect(projected.y).toBeCloseTo(512, 6);
  });

  it('computes conservative doc bounds for a front image-plane circle', () => {
    const bounds = computeSkysphereImageCircleDocBounds({
      centerX: 1024,
      centerY: 512,
      radius: 32,
      angles: { yaw: 0, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(bounds.width).toBeGreaterThan(32);
    expect(bounds.width).toBeLessThan(220);
    expect(bounds.height).toBeGreaterThan(20);
    expect(bounds.height).toBeLessThan(220);
    expect(bounds.wrapsSeam).toBe(false);
    expect(bounds.coversPole).toBe(false);
  });

  it('marks seam-wrapping bounds for a circle near the left image-plane edge', () => {
    const bounds = computeSkysphereImageCircleDocBounds({
      centerX: 1024,
      centerY: 448,
      radius: 96,
      angles: { yaw: Math.PI, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(bounds.wrapsSeam).toBe(true);
    expect(bounds.width).toBeGreaterThan(0);
  });
  it('keeps seam-wrapping projective bounds full-width for writeback', () => {
    const bounds = computeSkysphereImageCircleDocBounds({
      centerX: 1024,
      centerY: 448,
      radius: 96,
      angles: { yaw: Math.PI, pitch: 0 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(bounds.wrapsSeam).toBe(true);
    expect(bounds.x).toBe(0);
    expect(bounds.width).toBe(2048);
  });

  it('marks pole-covering bounds as full-width', () => {
    const bounds = computeSkysphereImageCircleDocBounds({
      centerX: 1024,
      centerY: 448,
      radius: 128,
      angles: { yaw: 0, pitch: Math.PI / 2 - 0.02 },
      documentWidth: 2048,
      documentHeight: 1024,
    });

    expect(bounds.coversPole).toBe(true);
    expect(bounds.x).toBe(0);
    expect(bounds.width).toBe(2048);
  });

  it('keeps parametric and texture projective bounds equivalent for matching circular dabs', () => {
    const context = {
      angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
      documentWidth: 2048,
      documentHeight: 1024,
      surfaceWidth: 2048,
      surfaceHeight: 1024,
    };
    const parametric = computeSkysphereProjectiveBoundingBox(
      [
        {
          x: 1024,
          y: 512,
          size: 21.213203,
          hardness: 0.5,
          r: 0,
          g: 0,
          b: 0,
          dabOpacity: 1,
          flow: 1,
          roundness: 1,
          angleCos: 1,
          angleSin: 0,
        },
      ],
      context,
      2048,
      1024
    );
    const texture = computeSkysphereProjectiveTextureBoundingBox(
      [
        {
          x: 1024,
          y: 512,
          size: 64,
          roundness: 1,
          angle: 0,
          r: 0,
          g: 0,
          b: 0,
          dabOpacity: 1,
          flow: 1,
          texWidth: 64,
          texHeight: 64,
        },
      ],
      context,
      2048,
      1024
    );

    expect(Math.abs(texture.x - parametric.x)).toBeLessThanOrEqual(4);
    expect(Math.abs(texture.y - parametric.y)).toBeLessThanOrEqual(4);
    expect(Math.abs(texture.width - parametric.width)).toBeLessThanOrEqual(6);
    expect(Math.abs(texture.height - parametric.height)).toBeLessThanOrEqual(6);
  });

  it('keeps projective dirty rect aligned with single-dab projective bounds', () => {
    const context = {
      angles: { yaw: Math.PI / 6, pitch: -Math.PI / 10, fovDegrees: 55 },
      documentWidth: 2048,
      documentHeight: 1024,
      surfaceWidth: 2048,
      surfaceHeight: 1024,
    };
    const bounds = computeSkysphereProjectiveBoundingBox(
      [
        {
          x: 960,
          y: 500,
          size: 24,
          hardness: 0.8,
          r: 0,
          g: 0,
          b: 0,
          dabOpacity: 1,
          flow: 1,
          roundness: 1,
          angleCos: 1,
          angleSin: 0,
        },
      ],
      context,
      2048,
      1024
    );
    const dirty = computeSkysphereProjectiveDirtyRect(960, 500, 24, 0.8, context, 2048, 1024);

    expect(dirty).toEqual({
      left: bounds.x,
      top: bounds.y,
      right: bounds.x + bounds.width,
      bottom: bounds.y + bounds.height,
    });
  });

  it('unwraps seam-crossing x samples without a full-width jump', () => {
    const state = createSkysphereUnwrapState();
    const first = unwrapSkysphereProjectedX({ u: 4090 / 4096, width: 4096, state });
    const second = unwrapSkysphereProjectedX({ u: 4 / 4096, width: 4096, state });

    expect(first).toBeCloseTo(4090, 6);
    expect(second).toBeCloseTo(4100, 6);
    expect(second - first).toBeCloseTo(10, 6);
  });
});
