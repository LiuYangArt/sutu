import { describe, expect, it } from 'vitest';
import { evaluateGpuTilingPreviewSupport } from './tilingPreviewLimits';

describe('evaluateGpuTilingPreviewSupport', () => {
  it('returns supported when the expanded presentation surface fits device limits', () => {
    expect(
      evaluateGpuTilingPreviewSupport({
        width: 2048,
        height: 2048,
        maxTextureDimension2D: 8192,
      })
    ).toEqual({
      supported: true,
      requiredWidth: 6144,
      requiredHeight: 6144,
      maxTextureDimension2D: 8192,
      maxCanvasDimension: 2730,
    });
  });

  it('returns unsupported when the expanded width exceeds device limits', () => {
    expect(
      evaluateGpuTilingPreviewSupport({
        width: 3840,
        height: 2160,
        maxTextureDimension2D: 8192,
      })
    ).toEqual({
      supported: false,
      requiredWidth: 11520,
      requiredHeight: 6480,
      maxTextureDimension2D: 8192,
      maxCanvasDimension: 2730,
    });
  });

  it('treats missing limits as unsupported so callers can fail closed on GPU path', () => {
    expect(
      evaluateGpuTilingPreviewSupport({
        width: 1024,
        height: 1024,
        maxTextureDimension2D: null,
      }).supported
    ).toBe(false);
  });

  it('unlocks 6000x6000 and 10000x10000 tiling preview in viewport presentation mode', () => {
    expect(
      evaluateGpuTilingPreviewSupport({
        width: 6000,
        height: 6000,
        maxTextureDimension2D: 8192,
        mode: 'tileXY',
        viewportPresentation: true,
        viewportWidth: 2560,
        viewportHeight: 1440,
      })
    ).toEqual({
      supported: true,
      requiredWidth: 2560,
      requiredHeight: 1440,
      maxTextureDimension2D: 8192,
      maxCanvasDimension: 8192,
    });

    expect(
      evaluateGpuTilingPreviewSupport({
        width: 10000,
        height: 10000,
        maxTextureDimension2D: 16384,
        mode: 'panoramaX',
        viewportPresentation: true,
        viewportWidth: 3840,
        viewportHeight: 2160,
      }).supported
    ).toBe(true);
  });
});
