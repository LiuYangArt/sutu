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
});
