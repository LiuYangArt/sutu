import { describe, expect, it } from 'vitest';
import { createToneStroke, tonePixel } from './toneStroke';
import { compositeStrokePixel } from './strokeBufferHelpers';
import { packTileCompositeUniform } from '@/gpu/layers/gpuCanvasRendererUniforms';

describe('Dodge and Burn RGB/8 reference', () => {
  it.each([
    ['dodge', 'highlights', 96, 2],
    ['dodge', 'midtones', 106, 0],
    ['dodge', 'shadows', 102, 1],
    ['burn', 'highlights', 79, 2],
    ['burn', 'midtones', 62, 0],
    ['burn', 'shadows', 48, 1],
  ] as const)('matches %s / %s at 50 percent', (tool, range, expected, code) => {
    const mode = createToneStroke(tool, { range, protectTones: true, exposure: 50 });
    const pixel = compositeStrokePixel({
      dstR: 84,
      dstG: 84,
      dstB: 84,
      dstAlpha: 0.6,
      srcR: 255,
      srcG: 1,
      srcB: 2,
      srcAlpha: 1,
      mode,
    });
    expect([pixel.r, pixel.g, pixel.b].map(Math.round)).toEqual([expected, expected, expected]);
    expect(pixel.alpha).toBe(0.6);
    expect(tonePixel(84, 84, 84, 1, 0.5, mode).r).toBeCloseTo((84 + expected) / 2);
    expect(tonePixel(84, 84, 84, 0, 1, mode).r).toBe(84);
    const view = new DataView(new ArrayBuffer(80));
    packTileCompositeUniform(view, 0, {
      canvasWidth: 1,
      canvasHeight: 1,
      tileOriginX: 0,
      tileOriginY: 0,
      positionOriginX: 0,
      positionOriginY: 0,
      renderScale: 1,
      applyDither: false,
      ditherStrength: 0,
      strokeOpacity: 1,
      compositeMode: mode,
    });
    expect(view.getUint32(40, true)).toBe(2);
    expect(view.getFloat32(60, true)).toBeCloseTo(mode.gain);
    expect(view.getUint32(72, true)).toBe(code);
    const again = tonePixel(expected, expected, expected, 1, 1, mode);
    expect(Math.sign(again.r - expected)).toBe(Math.sign(expected - 84));
    const unprotected = { ...mode, protectTones: false };
    expect(tonePixel(200, 90, 45, 1, 1, unprotected)).not.toEqual(
      tonePixel(200, 90, 45, 1, 1, mode)
    );
    for (const exposure of [1, 25, 50, 100]) {
      const stroke = createToneStroke(tool, { range, protectTones: true, exposure });
      let last = -1;
      for (let n = 0; n < 256; n++) {
        const out = tonePixel(n, n, n, 1, 1, stroke).r;
        expect(out).toBeGreaterThanOrEqual(last);
        expect(out).toBeLessThanOrEqual(255);
        last = out;
      }
    }
  });
});
