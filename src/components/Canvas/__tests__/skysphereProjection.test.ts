import { describe, expect, it } from 'vitest';
import {
  createSkysphereUnwrapState,
  projectClientPointToSkysphereDoc,
  projectDirectionToSkysphereDoc,
  projectScreenToSkysphereDoc,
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

  it('unwraps seam-crossing x samples without a full-width jump', () => {
    const state = createSkysphereUnwrapState();
    const first = unwrapSkysphereProjectedX({ u: 4090 / 4096, width: 4096, state });
    const second = unwrapSkysphereProjectedX({ u: 4 / 4096, width: 4096, state });

    expect(first).toBeCloseTo(4090, 6);
    expect(second).toBeCloseTo(4100, 6);
    expect(second - first).toBeCloseTo(10, 6);
  });
});
