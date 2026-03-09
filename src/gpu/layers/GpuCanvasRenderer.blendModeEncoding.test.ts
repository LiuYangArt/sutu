import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';

const EXPECTED_BLEND_MODE_ENCODINGS = [
  ['normal', 0],
  ['dissolve', 1],
  ['darken', 2],
  ['multiply', 3],
  ['color-burn', 4],
  ['linear-burn', 5],
  ['darker-color', 6],
  ['lighten', 7],
  ['screen', 8],
  ['color-dodge', 9],
  ['linear-dodge', 10],
  ['lighter-color', 11],
  ['overlay', 12],
  ['soft-light', 13],
  ['hard-light', 14],
  ['vivid-light', 15],
  ['linear-light', 16],
  ['pin-light', 17],
  ['hard-mix', 18],
  ['difference', 19],
  ['exclusion', 20],
  ['subtract', 21],
  ['divide', 22],
  ['hue', 23],
  ['saturation', 24],
  ['color', 25],
  ['luminosity', 26],
] as const;

const normalizedRendererSource = rendererSource.replace(/\r\n/g, '\n');

describe('GpuCanvasRenderer blend mode encoding', () => {
  it('keeps the expected blend mode to numeric protocol mapping', () => {
    expect(normalizedRendererSource).toContain(
      "private encodeBlendMode(blendMode: GpuRenderableLayer['blendMode']): number {"
    );

    for (const [mode, code] of EXPECTED_BLEND_MODE_ENCODINGS) {
      expect(normalizedRendererSource).toContain(`case '${mode}':\n        return ${code};`);
    }
  });

  it('keeps normal as the default fallback encoding', () => {
    expect(normalizedRendererSource).toContain('default:\n        return 0;');
  });
});
