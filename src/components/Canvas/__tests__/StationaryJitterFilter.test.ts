import { describe, expect, it } from 'vitest';
import {
  StationaryJitterFilter,
  STATIONARY_JITTER_ENTER_RADIUS_PHYSICAL_PX,
  STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX,
} from '../inputSession/StationaryJitterFilter';

describe('StationaryJitterFilter', () => {
  it('always accepts down and up phases', () => {
    const filter = new StationaryJitterFilter();

    const down = filter.evaluate({
      phase: 'down',
      source: 'pointerevent',
      pressure: 0.5,
      physicalXPx: 100,
      physicalYPx: 80,
    });
    const up = filter.evaluate({
      phase: 'up',
      source: 'pointerevent',
      pressure: 0,
      physicalXPx: 100,
      physicalYPx: 80,
    });

    expect(down.accepted).toBe(true);
    expect(up.accepted).toBe(true);
  });

  it('drops small stationary move once displacement enters suppression band', () => {
    const filter = new StationaryJitterFilter();
    filter.evaluate({
      phase: 'down',
      source: 'pointerevent',
      pressure: 0.3,
      physicalXPx: 20,
      physicalYPx: 30,
    });

    const move = filter.evaluate({
      phase: 'move',
      source: 'pointerevent',
      pressure: 0.3,
      physicalXPx: 20 + STATIONARY_JITTER_ENTER_RADIUS_PHYSICAL_PX * 0.5,
      physicalYPx: 30,
    });

    expect(move.accepted).toBe(false);
    expect(move.event).toMatchObject({
      type: 'drop',
      threshold: STATIONARY_JITTER_ENTER_RADIUS_PHYSICAL_PX,
    });
  });

  it('keeps suppressing until displacement reaches exit threshold', () => {
    const filter = new StationaryJitterFilter();
    filter.evaluate({
      phase: 'down',
      source: 'wintab',
      pressure: 0.12,
      physicalXPx: 50,
      physicalYPx: 60,
    });
    filter.evaluate({
      phase: 'move',
      source: 'wintab',
      pressure: 0.12,
      physicalXPx: 50.1,
      physicalYPx: 60,
    });

    const held = filter.evaluate({
      phase: 'move',
      source: 'wintab',
      pressure: 0.12,
      physicalXPx: 50 + STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX * 0.8,
      physicalYPx: 60,
    });
    const released = filter.evaluate({
      phase: 'move',
      source: 'wintab',
      pressure: 0.12,
      physicalXPx: 50 + STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX,
      physicalYPx: 60,
    });

    expect(held.accepted).toBe(false);
    expect(held.event?.type).toBe('drop');
    expect(released.accepted).toBe(true);
    expect(released.event).toMatchObject({
      type: 'release',
      threshold: STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX,
    });
  });

  it('passes move through when physical coordinates are unavailable', () => {
    const filter = new StationaryJitterFilter();
    filter.evaluate({
      phase: 'down',
      source: 'macnative',
      pressure: 0.4,
      physicalXPx: 10,
      physicalYPx: 10,
    });

    const move = filter.evaluate({
      phase: 'move',
      source: 'macnative',
      pressure: 0.4,
    });

    expect(move.accepted).toBe(true);
    expect(move.event).toBeNull();
  });
});
