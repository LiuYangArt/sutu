import { describe, expect, it } from 'vitest';
import { ToolSmoothingSession } from '../toolSmoothing/ToolSmoothingSession';
import type { RawInputSample } from '../core/types';

function makeSample(partial: Partial<RawInputSample>): RawInputSample {
  return {
    x_px: partial.x_px ?? 0,
    y_px: partial.y_px ?? 0,
    pressure_01: partial.pressure_01 ?? 0.5,
    tilt_x_deg: partial.tilt_x_deg ?? 0,
    tilt_y_deg: partial.tilt_y_deg ?? 0,
    rotation_deg: partial.rotation_deg ?? 0,
    device_time_us: partial.device_time_us ?? partial.host_time_us ?? 0,
    host_time_us: partial.host_time_us ?? 0,
    source: partial.source ?? 'pointerevent',
    phase: partial.phase ?? 'move',
    seq: partial.seq,
  };
}

describe('ToolSmoothingSession', () => {
  it('passes non-pointerevent samples through without delay', () => {
    const session = new ToolSmoothingSession({ mode: 'basic' });
    const first = session.processSample(
      makeSample({ x_px: 0, y_px: 0, host_time_us: 0, phase: 'down', source: 'macnative' })
    );
    const second = session.processSample(
      makeSample({ x_px: 10, y_px: 0, host_time_us: 10_000, phase: 'move', source: 'macnative' })
    );

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]?.x_px).toBe(10);
  });

  it('emits leash-spline samples for pointerevent basic smoothing', () => {
    const session = new ToolSmoothingSession({ mode: 'basic' });
    session.processSample(makeSample({ x_px: 0, y_px: 0, host_time_us: 0, phase: 'down' }));
    const second = session.processSample(
      makeSample({ x_px: 40, y_px: 0, host_time_us: 10_000, phase: 'move' })
    );
    const third = session.processSample(
      makeSample({ x_px: 40, y_px: 40, host_time_us: 20_000, phase: 'move' })
    );

    expect(second.length).toBeGreaterThan(1);
    expect(second.every((sample) => Math.abs(sample.y_px) < 0.001)).toBe(true);
    expect(third.length).toBeGreaterThan(1);
    expect(third.some((sample) => sample.y_px > 0 && sample.x_px > 0)).toBe(true);
  });

  it('flushes a final up sample with up phase', () => {
    const session = new ToolSmoothingSession({ mode: 'basic' });
    session.processSample(makeSample({ x_px: 0, y_px: 0, host_time_us: 0, phase: 'down' }));
    session.processSample(makeSample({ x_px: 40, y_px: 0, host_time_us: 10_000, phase: 'move' }));
    const up = session.processSample(
      makeSample({ x_px: 40, y_px: 40, host_time_us: 20_000, phase: 'up', pressure_01: 0 })
    );

    expect(up.length).toBeGreaterThan(0);
    expect(up[up.length - 1]?.phase).toBe('up');
    expect(up[up.length - 1]?.pressure_01).toBe(0);
  });
});
