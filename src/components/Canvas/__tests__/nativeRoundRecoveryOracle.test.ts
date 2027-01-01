import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../../../../crates/sutu-native-engine/tests/fixtures/native-round-recovery.tsv?raw';
import { StrokeAccumulator, type DabParams } from '@/utils/strokeBuffer';
import { useBrushRenderer, type BrushRenderConfig } from '../useBrushRenderer';

// Observe the actual existing Sutu brush renderer after its own sampler,
// low-pressure recovery and shape/transfer math (not a JS reimplementation).
type Phase = 'down' | 'move' | 'up';
type Sample = [Phase, number, number, number, number];
type Case = {
  name: string;
  mode: 'standard' | 'native' | 'guarantee';
  size: number;
  spacing: number;
  flow: number;
  opacity: number;
  sizePressure: boolean;
  flowPressure: boolean;
  opacityPressure: boolean;
  lut?: number[];
  smoothingScale?: number;
  samples: Sample[];
};
const cases: Case[] = [
  {
    name: 'native-tiny-continuation',
    mode: 'native',
    size: 24,
    spacing: 0.25,
    flow: 0.8,
    opacity: 0.6,
    sizePressure: false,
    flowPressure: true,
    opacityPressure: true,
    samples: [
      ['down', 100, 100, 0.15, 1000],
      ['move', 100.1, 100, 0.16, 2000],
      ['move', 100.2, 100, 0.03, 3000],
      ['move', 100.3, 100, 0, 4000],
      ['move', 100.4, 100, 0.201, 5000],
      ['move', 100.5, 100, 0.2, 6000],
      ['move', 115, 100, 0.8, 12000],
      ['up', 116, 100, 0, 14000],
    ],
  },
  {
    name: 'standard-subpixel-starter',
    mode: 'standard',
    size: 2,
    spacing: 0.25,
    flow: 1,
    opacity: 1,
    sizePressure: true,
    flowPressure: false,
    opacityPressure: true,
    samples: [
      ['down', 70, 70, 0.03, 1000],
      ['move', 70.1, 70, 0.04, 2000],
      ['move', 70.15, 70, 0.14, 3000],
      ['move', 71, 70, 0.07, 4000],
      ['up', 71.2, 70, 0, 5000],
    ],
  },
  {
    name: 'guarantee-no-visibility-floor',
    mode: 'guarantee',
    size: 2,
    spacing: 0.25,
    flow: 1,
    opacity: 0.5,
    sizePressure: true,
    flowPressure: false,
    opacityPressure: true,
    samples: [
      ['down', 120, 80, 0.03, 1000],
      ['move', 120.1, 80, 0.04, 2000],
      ['move', 120.15, 80, 0, 3000],
      ['move', 120.2, 80, 0.6, 4000],
      ['up', 120.2, 80, 0, 5000],
    ],
  },
  {
    name: 'native-custom-lut-raw-threshold',
    mode: 'native',
    size: 12,
    spacing: 0.5,
    flow: 0.75,
    opacity: 1,
    sizePressure: true,
    flowPressure: false,
    opacityPressure: true,
    lut: [0, 0, 1],
    samples: [
      ['down', 80, 80, 0.03, 1000],
      ['move', 80.05, 80, 0.15, 2000],
      ['move', 80.1, 80, 0.21, 3000],
      ['move', 80.2, 80, 0.0, 4000],
      ['move', 86, 80, 0.9, 8500],
      ['up', 87, 80, 0, 10000],
    ],
  },
  {
    name: 'native-short-tap-independent-counts',
    mode: 'native',
    size: 20,
    spacing: 0.25,
    flow: 1,
    opacity: 0.5,
    sizePressure: false,
    flowPressure: false,
    opacityPressure: true,
    samples: [
      ['down', 90, 90, 0.15, 1000],
      ['up', 90, 90, 0, 2000],
    ],
  },
  {
    name: 'native-no-pressure-no-injection',
    mode: 'native',
    size: 24,
    spacing: 0.25,
    flow: 1,
    opacity: 1,
    sizePressure: false,
    flowPressure: false,
    opacityPressure: true,
    samples: [
      ['down', 90, 90, 0, 1000],
      ['move', 90.1, 90, 0, 2000],
      ['up', 90.1, 90, 0, 3000],
    ],
  },
  {
    name: 'standard-no-native-injection',
    mode: 'standard',
    size: 24,
    spacing: 0.25,
    flow: 1,
    opacity: 1,
    sizePressure: false,
    flowPressure: false,
    opacityPressure: true,
    samples: [
      ['down', 90, 90, 0.16, 1000],
      ['move', 90.1, 90, 0.17, 2000],
      ['up', 90.1, 90, 0, 3000],
    ],
  },
  {
    name: 'basic-pointer-corner',
    mode: 'standard',
    size: 20,
    spacing: 0.25,
    flow: 0.8,
    opacity: 0.6,
    sizePressure: false,
    flowPressure: false,
    opacityPressure: true,
    smoothingScale: 1,
    samples: [
      ['down', 40, 40, 0.3, 1000],
      ['move', 80, 40, 0.6, 11000],
      ['move', 80, 80, 0.9, 21000],
      ['up', 90, 90, 0, 31000],
    ],
  },
  {
    name: 'basic-raw-spacing-low-pressure',
    mode: 'standard',
    size: 13,
    spacing: 0.4,
    flow: 0.7,
    opacity: 0.5,
    sizePressure: true,
    flowPressure: true,
    opacityPressure: true,
    smoothingScale: 0.5,
    lut: [0, 0.25, 1],
    samples: [
      ['down', 100, 70, 0.15, 1000],
      ['move', 100.1, 70, 0.04, 2000],
      ['move', 106, 72, 0.65, 4000],
      ['move', 115, 80, 0.9, 7000],
      ['move', 121, 81, 0.3, 9000],
      ['up', 123, 83, 0, 10000],
    ],
  },
  {
    name: 'basic-edge-clip',
    mode: 'standard',
    size: 6,
    spacing: 0.2,
    flow: 1,
    opacity: 0.8,
    sizePressure: false,
    flowPressure: false,
    opacityPressure: true,
    smoothingScale: 1,
    samples: [
      ['down', 0.2, 0.2, 0.5, 1000],
      ['move', 20, 0.2, 0.5, 4000],
      ['move', 20, 12, 0.7, 7000],
      ['move', 0.2, 12, 0.8, 10000],
      ['up', 0.2, 20, 0, 13000],
    ],
  },
];

describe('native brush renderer recovery oracle', () => {
  it('observes actual Sutu round stamp parameters for recovery and opacity floor', async () => {
    const ctx = {
      createImageData: (width: number, height: number) => new ImageData(width, height),
      clearRect: vi.fn(),
    };
    const contextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(ctx as unknown as GPUCanvasContext);
    const stamp = vi.spyOn(StrokeAccumulator.prototype, 'stampDab').mockImplementation(() => {});
    const lines = [
      '# Existing Sutu useBrushRenderer actual stampDab outputs: low-pressure recovery',
    ];
    try {
      for (const c of cases) {
        const hook = renderHook(() =>
          useBrushRenderer({ width: 256, height: 256, renderMode: 'cpu' })
        );
        try {
          const config: BrushRenderConfig = {
            size: c.size,
            spacing: c.spacing,
            flow: c.flow,
            opacity: c.opacity,
            hardness: 100,
            maskType: 'gaussian',
            roundness: 100,
            angle: 0,
            color: '#000000',
            backgroundColor: '#ffffff',
            pressureSizeEnabled: c.sizePressure,
            pressureFlowEnabled: c.flowPressure,
            pressureOpacityEnabled: c.opacityPressure,
            pressureCurve: 'linear',
            globalPressureLut: c.lut ? Float32Array.from(c.lut) : undefined,
            pressureInputGuaranteesDab: c.mode === 'guarantee',
            toolSmoothingMode: c.smoothingScale ? 'basic' : 'none',
            toolSmoothingCanvasUnitsPerScreenPx: c.smoothingScale,
            texture: null,
            shapeDynamicsEnabled: false,
            scatterEnabled: false,
            colorDynamicsEnabled: false,
            wetEdgeEnabled: false,
            wetEdge: 0,
            buildupEnabled: false,
            transferEnabled: false,
            textureEnabled: false,
            noiseEnabled: false,
            dualBrushEnabled: false,
            strokeCompositeMode: 'paint',
          };
          await act(async () => {
            await hook.result.current.beginStroke(100, 0);
          });
          lines.push(
            [
              'C',
              c.name,
              c.mode,
              c.size,
              c.spacing,
              c.flow,
              c.opacity,
              Number(c.sizePressure),
              Number(c.flowPressure),
              Number(c.opacityPressure),
              c.lut?.join(',') ?? 'linear',
              ...(c.smoothingScale ? [c.smoothingScale] : []),
            ].join('\t')
          );
          for (const [index, [phase, x, y, pressure, time]] of c.samples.entries()) {
            stamp.mockClear();
            act(() =>
              hook.result.current.processPoint(x, y, pressure, config, index, undefined, {
                timestampMs: time / 1000,
                hostTimeUs: time,
                deviceTimeUs: time,
                source: c.smoothingScale ? 'pointerevent' : 'wintab',
                phase,
                sessionOwner: c.mode === 'native' ? 'native_fallback' : 'dom_seeded',
                ingressPath: c.mode === 'native' ? 'native_tick' : 'pointerdown_seed',
                seedState: 'seed_bound',
              })
            );
            const dabs = stamp.mock.calls
              .map(([d]: [DabParams]) => [d.x, d.y, d.size, d.flow, d.dabOpacity ?? 1].join(','))
              .join(';');
            lines.push(['S', phase, x, y, pressure, time, dabs || '-'].join('\t'));
          }
        } finally {
          hook.unmount();
        }
      }
      const output = lines.join('\n') + '\n';
      expect(fixture.replace(/\r\n/g, '\n')).toBe(output);
    } finally {
      stamp.mockRestore();
      contextSpy.mockRestore();
    }
  });
});
