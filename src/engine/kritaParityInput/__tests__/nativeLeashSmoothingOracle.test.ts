import { describe, expect, it } from 'vitest';
import fixture from '../../../../crates/sutu-native-engine/tests/fixtures/native-leash-smoothing.tsv?raw';
import { ToolSmoothingSession } from '../toolSmoothing/ToolSmoothingSession';
import type { RawInputSample } from '../core/types';

type Entry = ['down' | 'move' | 'up', number, number, number, number];
type Case = {
  name: string;
  brush: number;
  scale: number;
  amount: number;
  expression: number;
  stabilization: number;
  samples: Entry[];
};
const cases: Case[] = [
  {
    name: 'fast-corner',
    brush: 10,
    scale: 1,
    amount: 0.01,
    expression: 0.003,
    stabilization: 0,
    samples: [
      ['down', 40, 40, 0.35, 1000],
      ['move', 80, 40, 0.7, 11000],
      ['move', 80, 80, 0.5, 21000],
      ['up', 90, 90, 0, 31000],
    ],
  },
  {
    name: 'dwell-pin',
    brush: 20,
    scale: 1,
    amount: 0.6,
    expression: 0.2,
    stabilization: 0,
    samples: [
      ['down', 30, 30, 0.2, 1000],
      ['move', 60, 30, 0.7, 10001],
      ['move', 80, 30, 0.65, 20000],
      ...Array.from({ length: 10 }, (_, i): Entry => ['move', 80, 30, 0.65, 80000 + i * 60000]),
      ['move', 80, 70, 0.9, 690000],
      ['up', 80, 73, 0, 700000],
    ],
  },
  {
    name: 'scaled-stabilized',
    brush: 25,
    scale: 0.5,
    amount: 0.5,
    expression: 0.6,
    stabilization: 0.8,
    samples: [
      ['down', 100, 100, 0.15, 1000],
      ['move', 102, 105, 0.5, 3000],
      ['move', 106, 111, 0.8, 7000],
      ['move', 118, 112, 1, 17000],
      ['move', 140, 102, 0.6, 27000],
      ['move', 142, 80, 0.5, 37000],
      ['up', 150, 75, 0, 45000],
    ],
  },
  {
    name: 'zero-leash',
    brush: 9,
    scale: 1.5,
    amount: 0,
    expression: 0,
    stabilization: 0,
    samples: [
      ['down', 30, 50, 0.6, 1000],
      ['move', 32, 50, 0.7, 2000],
      ['move', 40, 50, 0.8, 3000],
      ['move', 42, 55, 0.5, 4000],
      ['up', 42, 60, 0, 5000],
    ],
  },
  {
    name: 'tiny-tap',
    brush: 40,
    scale: 2,
    amount: 0.01,
    expression: 0.003,
    stabilization: 0,
    samples: [
      ['down', 80, 80, 0.03, 1000],
      ['up', 80, 80, 0, 2500],
    ],
  },
  {
    name: 'retained-anchor-and-carry',
    brush: 2,
    scale: 0.25,
    amount: 0.01,
    expression: 0.003,
    stabilization: 0,
    samples: [
      ['down', 40, 40, 0.2, 1000],
      ...Array.from(
        { length: 35 },
        (_, i): Entry => [
          'move',
          41 + i * 2,
          40 + (i % 4) * 0.7,
          0.4 + (i % 5) * 0.1,
          (i + 2) * 1000,
        ]
      ),
      ['up', 113, 42, 0, 40000],
    ],
  },
];

function generate(): string {
  const lines = ['# Existing Sutu ToolSmoothingSession committed PointerEvent samples; no tail'];
  for (const c of cases) {
    const session = new ToolSmoothingSession({
      mode: 'basic',
      brushSizeCanvasPx: c.brush,
      canvasUnitsPerScreenPx: c.scale,
      motionFilteringAmount: c.amount,
      motionFilteringExpression: c.expression,
      stabilizationAmount: c.stabilization,
    });
    lines.push(['C', c.name, c.brush, c.scale, c.amount, c.expression, c.stabilization].join('\t'));
    for (const [phase, x, y, p, time] of c.samples) {
      const raw: RawInputSample = {
        phase,
        x_px: x,
        y_px: y,
        pressure_01: p,
        host_time_us: time,
        device_time_us: time,
        source: 'pointerevent',
        tilt_x_deg: 11,
        tilt_y_deg: -9,
        rotation_deg: 50,
      };
      const committed = session
        .processSample(raw)
        .map((v) => [v.phase, v.x_px, v.y_px, v.pressure_01, v.host_time_us].join(','))
        .join(';');
      lines.push(['S', phase, x, y, p, time, committed || '-'].join('\t'));
    }
    expect(session.finalize()).toEqual([]);
  }
  return lines.join('\n') + '\n';
}
describe('native leash smoothing independent oracle', () => {
  it('keeps actual prior Sutu committed samples and terminal Up in the fixture', () => {
    const generated = generate();
    expect(fixture.replace(/\r\n/g, '\n')).toBe(generated);
  });
});
