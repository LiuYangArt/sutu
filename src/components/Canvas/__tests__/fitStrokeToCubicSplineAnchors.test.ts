import { describe, expect, it } from 'vitest';
import { buildSplineAnchorsFromSourcePoints } from '../splineStroke/fitStrokeToCubicSplineAnchors';

describe('fitStrokeToCubicSplineAnchors', () => {
  it('assigns shorter turn handles for higher local curvature', () => {
    const roles = ['endpoint', 'turn', 'endpoint'] as const;

    const gentleAnchors = buildSplineAnchorsFromSourcePoints(
      [
        { x: 0, y: 0 },
        { x: 60, y: 14 },
        { x: 120, y: 0 },
      ],
      [...roles],
      false
    );
    const sharpAnchors = buildSplineAnchorsFromSourcePoints(
      [
        { x: 0, y: 0 },
        { x: 60, y: 62 },
        { x: 120, y: 0 },
      ],
      [...roles],
      false
    );

    const gentleTurn = gentleAnchors[1]!;
    const sharpTurn = sharpAnchors[1]!;
    const gentleHandleLength = Math.hypot(
      gentleTurn.handleOut.x - gentleTurn.x,
      gentleTurn.handleOut.y - gentleTurn.y
    );
    const sharpHandleLength = Math.hypot(
      sharpTurn.handleOut.x - sharpTurn.x,
      sharpTurn.handleOut.y - sharpTurn.y
    );

    expect(gentleHandleLength).toBeGreaterThan(sharpHandleLength);
  });
});
