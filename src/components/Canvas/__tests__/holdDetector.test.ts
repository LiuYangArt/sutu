import { describe, expect, it } from 'vitest';
import { createHoldDetector } from '../splineStroke/holdDetector';

describe('splineStroke holdDetector', () => {
  it('triggers after staying within stationary radius for 1000ms', () => {
    const detector = createHoldDetector({
      holdDurationMs: 1000,
      stationaryRadiusPx: 0.35,
    });

    const down = detector.push({
      phase: 'down',
      x: 10,
      y: 20,
      timestampMs: 100,
      physicalXPx: 100,
      physicalYPx: 200,
    });
    const move500 = detector.push({
      phase: 'move',
      x: 10.05,
      y: 20.05,
      timestampMs: 600,
      physicalXPx: 100.05,
      physicalYPx: 200.05,
    });
    const move1001 = detector.push({
      phase: 'move',
      x: 10.08,
      y: 20.08,
      timestampMs: 1101,
      physicalXPx: 100.08,
      physicalYPx: 200.08,
    });

    expect(down.triggered).toBe(false);
    expect(move500.triggered).toBe(false);
    expect(move1001.triggered).toBe(true);
  });

  it('resets hold window when movement exits stationary radius', () => {
    const detector = createHoldDetector({
      holdDurationMs: 1000,
      stationaryRadiusPx: 0.35,
    });

    detector.push({
      phase: 'down',
      x: 0,
      y: 0,
      timestampMs: 0,
      physicalXPx: 0,
      physicalYPx: 0,
    });
    const moveWithinRadius = detector.push({
      phase: 'move',
      x: 0.2,
      y: 0.1,
      timestampMs: 500,
      physicalXPx: 0.2,
      physicalYPx: 0.1,
    });
    const moveOutRadius = detector.push({
      phase: 'move',
      x: 4,
      y: 0,
      timestampMs: 700,
      physicalXPx: 4,
      physicalYPx: 0,
    });
    const moveBeforeSecondHold = detector.push({
      phase: 'move',
      x: 4.1,
      y: 0.1,
      timestampMs: 1600,
      physicalXPx: 4.1,
      physicalYPx: 0.1,
    });
    const moveAfterSecondHold = detector.push({
      phase: 'move',
      x: 4.1,
      y: 0.1,
      timestampMs: 1701,
      physicalXPx: 4.1,
      physicalYPx: 0.1,
    });

    expect(moveWithinRadius.triggered).toBe(false);
    expect(moveOutRadius.heldDurationMs).toBe(0);
    expect(moveBeforeSecondHold.triggered).toBe(false);
    expect(moveAfterSecondHold.triggered).toBe(true);
  });
});
