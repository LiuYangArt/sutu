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

  it('keeps support handles visibly separated from the anchor', () => {
    const anchors = buildSplineAnchorsFromSourcePoints(
      [
        { x: 0, y: 0 },
        { x: 12, y: 2 },
        { x: 24, y: 0 },
      ],
      ['endpoint', 'support', 'endpoint'],
      false
    );

    const supportAnchor = anchors[1]!;
    const handleInLength = Math.hypot(
      supportAnchor.handleIn.x - supportAnchor.x,
      supportAnchor.handleIn.y - supportAnchor.y
    );
    const handleOutLength = Math.hypot(
      supportAnchor.handleOut.x - supportAnchor.x,
      supportAnchor.handleOut.y - supportAnchor.y
    );

    expect(handleInLength).toBeGreaterThanOrEqual(3.4);
    expect(handleOutLength).toBeGreaterThanOrEqual(3.4);
  });

  it('shrinks turn handles when source curvature around the same anchor gets sharper', () => {
    const roles = ['endpoint', 'turn', 'endpoint'] as const;
    const anchorPoints = [
      { x: 0, y: 0 },
      { x: 60, y: 12 },
      { x: 120, y: 0 },
    ];

    const gentleAnchors = buildSplineAnchorsFromSourcePoints(anchorPoints, [...roles], false, {
      sourcePoints: [
        { x: 0, y: 0 },
        { x: 16, y: 3 },
        { x: 30, y: 7 },
        { x: 46, y: 10 },
        { x: 60, y: 12 },
        { x: 74, y: 10 },
        { x: 90, y: 7 },
        { x: 104, y: 3 },
        { x: 120, y: 0 },
      ],
      sourcePointIndices: [0, 4, 8],
    });
    const sharpAnchors = buildSplineAnchorsFromSourcePoints(anchorPoints, [...roles], false, {
      sourcePoints: [
        { x: 0, y: 0 },
        { x: 18, y: 0.5 },
        { x: 36, y: 1.5 },
        { x: 52, y: 5 },
        { x: 60, y: 12 },
        { x: 68, y: 5 },
        { x: 84, y: 1.5 },
        { x: 102, y: 0.5 },
        { x: 120, y: 0 },
      ],
      sourcePointIndices: [0, 4, 8],
    });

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
