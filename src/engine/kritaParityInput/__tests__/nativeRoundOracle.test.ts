import fixture from '../../../../crates/sutu-native-engine/tests/fixtures/native-round-v1.tsv?raw';
import { describe, expect, it } from 'vitest';
import { computeSpacingBasePx } from '@/components/Canvas/brushRenderer/helpers';
import { DEFAULT_SHAPE_DYNAMICS } from '@/stores/tool';
import { computeControlledSize } from '@/utils/shapeDynamics';
import {
  createDefaultGlobalPressureLut,
  sampleGlobalPressureCurve,
} from '../core/globalPressureCurve';
import { KritaSegmentSampler } from '../core/segmentSampler';
import type { NormalizedInputPhase } from '../core/types';
import { KritaPressurePipeline } from '../pipeline/kritaPressurePipeline';

// The fixture is produced by the actual existing Sutu algorithms, not a JS
// copy of the Rust port. Regenerate only for intentional behavior changes.
type Entry = [NormalizedInputPhase, number, number, number, number];
type Case = {
  name: string;
  size: number;
  spacing: number;
  sizePressure: boolean;
  buildup: boolean;
  lut: number[] | null;
  points: Entry[];
};
const cases: Case[] = [
  {
    name: 'default-cross-tile',
    size: 20,
    spacing: 0.25,
    sizePressure: false,
    buildup: false,
    lut: null,
    points: [
      ['down', 245.25, 125.5, 0.3, 1000],
      ['move', 251.25, 125.5, 0.6, 8000],
      ['move', 263.25, 129.5, 0.8, 15000],
      ['up', 270.5, 130.0, 0, 20000],
    ],
  },
  {
    name: 'tap',
    size: 20,
    spacing: 0.25,
    sizePressure: false,
    buildup: false,
    lut: null,
    points: [
      ['down', 20.25, 21.75, 0.6, 1000],
      ['up', 20.25, 21.75, 0, 2000],
    ],
  },
  {
    name: 'low-pressure-starter',
    size: 10,
    spacing: 0.25,
    sizePressure: true,
    buildup: false,
    lut: null,
    points: [
      ['down', 10, 10, 0.03, 1000],
      ['move', 10.35, 10.25, 0.04, 4000],
      ['move', 14, 15, 0.6, 16000],
      ['up', 16, 15, 0, 18000],
    ],
  },
  {
    name: 'custom-pressure-and-changing-spacing',
    size: 32,
    spacing: 0.4,
    sizePressure: true,
    buildup: false,
    lut: [0, 0.25, 1],
    points: [
      ['down', 3.25, 4.5, 0.2, 1000],
      ['move', 18.25, 4.5, 0.9, 8000],
      ['move', 18.75, 4.75, 0.11, 9000],
      ['move', 24.25, 7.25, 0.5, 11000],
      ['up', 26, 8, 0, 16000],
    ],
  },
  {
    name: 'buildup-distance-time-dedup',
    size: 20,
    spacing: 0.25,
    sizePressure: false,
    buildup: true,
    lut: null,
    points: [
      ['down', 40, 50, 0.8, 1000],
      ['move', 40, 50, 0.8, 401000],
      ['move', 45, 50, 0.6, 601000],
      ['up', 46, 50, 0, 620000],
    ],
  },
  {
    name: 'stationary-no-buildup',
    size: 20,
    spacing: 0.25,
    sizePressure: false,
    buildup: false,
    lut: null,
    points: [
      ['down', 40, 50, 0.8, 1000],
      ['move', 40, 50, 0.5, 401000],
      ['up', 40, 50, 0, 402000],
    ],
  },
  {
    name: 'zero-pressure',
    size: 20,
    spacing: 0.25,
    sizePressure: false,
    buildup: false,
    lut: null,
    points: [
      ['down', 40, 50, 0, 1000],
      ['move', 50, 50, 0, 4000],
      ['up', 52, 50, 0, 5000],
    ],
  },
];

function generate(): string {
  const lines = ['# Existing Sutu direct pressure pipeline (no smoothing), round tip v1'];
  for (const c of cases) {
    const lut = c.lut ? Float32Array.from(c.lut) : createDefaultGlobalPressureLut();
    const pipeline = new KritaPressurePipeline({
      pressure_enabled: true,
      global_pressure_lut: lut,
      use_device_time_for_speed: false,
      max_allowed_speed_px_per_ms: 30,
      speed_smoothing_samples: 3,
      spacing_px: 0.5,
      max_interval_us: 200000,
      timed_spacing_enabled: c.buildup,
      tool_smoothing_mode: 'none',
    });
    lines.push(
      [
        'C',
        c.name,
        c.size,
        c.spacing,
        Number(c.sizePressure),
        Number(c.buildup),
        c.lut?.join(',') ?? 'linear',
      ].join('\t')
    );
    for (const [phase, x, y, pressure, time] of c.points) {
      const mapped = sampleGlobalPressureCurve(lut, pressure);
      const controlled = c.sizePressure
        ? computeControlledSize(
            c.size,
            { ...DEFAULT_SHAPE_DYNAMICS, sizeControl: 'penPressure', minimumDiameter: 0 },
            {
              pressure: mapped,
              tiltX: 0,
              tiltY: 0,
              rotation: 0,
              direction: 0,
              initialDirection: 0,
              fadeProgress: 0,
            }
          )
        : c.size;
      pipeline.updateConfig({
        spacing_px: Math.max(0.5, computeSpacingBasePx(controlled, 1, null) * c.spacing),
      });
      const result = pipeline.processSample({
        x_px: x,
        y_px: y,
        pressure_01: pressure,
        tilt_x_deg: 22,
        tilt_y_deg: -14,
        rotation_deg: 270,
        host_time_us: time,
        device_time_us: time,
        source: 'wintab',
        phase,
      });
      const dabs = result.paint_infos
        .map((p) => [p.x_px, p.y_px, p.pressure_01, p.time_us].join(','))
        .join(';');
      lines.push(['S', phase, x, y, pressure, time, dabs || '-'].join('\t'));
    }
    expect(pipeline.finalize()).toEqual([]);
  }
  lines.push('# Existing Sutu segment sampler with dynamic spacing/time carry');
  const segment = new KritaSegmentSampler();
  for (const [distance, duration, spacing, interval, timed] of [
    [1.25, 1000, 5, 200000, 0],
    [3.75, 1000, 5, 200000, 0],
    [8.5, 5000, 5, 200000, 0],
    [0, 400000, 2.5, 200000, 1],
    [10, 400000, 2.5, 200000, 1],
    [1.1, 500, 0.5, 200000, 0],
    [0, 0, 0.5, 200000, 0],
    [3.4, 240000, 3.1, 200000, 1],
  ] as const) {
    const out = segment.sampleSegment({
      distance_px: distance,
      duration_us: duration,
      spacing_px: spacing,
      max_interval_us: interval,
      timed_spacing_enabled: !!timed,
    });
    const carry = segment.getCarryState();
    lines.push(
      [
        'G',
        distance,
        duration,
        spacing,
        interval,
        timed,
        out.join(','),
        carry.distance_carry_px,
        carry.time_carry_us,
      ].join('\t')
    );
  }
  return lines.join('\n') + '\n';
}

describe('native round v1 shared oracle', () => {
  it('keeps the independent native fixture in agreement with current Sutu', () => {
    const expected = generate();
    expect(fixture.replace(/\r\n/g, '\n')).toBe(expected);
  });
});
