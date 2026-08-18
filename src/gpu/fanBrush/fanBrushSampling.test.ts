import { describe, expect, it } from 'vitest';
import {
  computeFanBrushSamplingParameters,
  FAN_BRUSH_REFERENCE_DISTORTION,
  FAN_BRUSH_BRISTLE_MIN_ALPHA,
  fanBrushTextureUvRange,
} from './fanBrushSampling';
import { FAN_BRUSH_TEXTURES } from '@/stores/fanBrushTextures';

describe('fan brush sampling', () => {
  it('fades only the charcoal texture toward the cursor', () => {
    expect(FAN_BRUSH_TEXTURES['charcoal-taper'].cursorFadeStrength).toBe(1);
    expect(FAN_BRUSH_TEXTURES['dry-fibers'].cursorFadeStrength).toBe(0);
    expect(FAN_BRUSH_TEXTURES['wide-rake'].cursorFadeStrength).toBe(0);
    expect(FAN_BRUSH_TEXTURES['radial-grain'].cursorFadeStrength).toBe(0);
    expect(
      new Set(Object.values(FAN_BRUSH_TEXTURES).map((texture) => texture.bristleUrl)).size
    ).toBe(4);
  });

  it('keeps the undistorted texture window inside the source image', () => {
    const parameters = computeFanBrushSamplingParameters({
      distortion: 58,
      colorJitter: 22,
      saturation: 0.75,
      textureScaleX: 9.5,
      textureScaleY: 1.9,
    });
    const range = fanBrushTextureUvRange(0.5, parameters.textureScaleY);
    expect(range[0]).toBeGreaterThan(0);
    expect(range[1]).toBeLessThan(1);
  });

  it('keeps faint source bristles at the default density', () => {
    expect(FAN_BRUSH_BRISTLE_MIN_ALPHA).toBeLessThan(0.1);
  });

  it('matches the reference distortion and expands its sampling window', () => {
    const parameters = computeFanBrushSamplingParameters({
      distortion: 58,
      colorJitter: 22,
      saturation: 1,
      textureScaleX: 9.5,
      textureScaleY: 1.9,
    });
    expect(parameters.distortion).toBeCloseTo(FAN_BRUSH_REFERENCE_DISTORTION);
    expect(parameters.textureScaleY).toBeLessThan(1.9);
  });

  it('makes color strength and saturation affect separate shader inputs', () => {
    const quiet = computeFanBrushSamplingParameters({
      distortion: 0,
      colorJitter: 0,
      saturation: 0,
      textureScaleX: 9.5,
      textureScaleY: 1.9,
    });
    const vivid = computeFanBrushSamplingParameters({
      distortion: 0,
      colorJitter: 100,
      saturation: 1,
      textureScaleX: 9.5,
      textureScaleY: 1.9,
    });
    expect(quiet.colorJitter).toBe(0);
    expect(vivid.colorJitter).toBe(0.5);
    expect(quiet.vibrancy).toBe(0);
    expect(vivid.vibrancy).toBe(2);
  });
});
