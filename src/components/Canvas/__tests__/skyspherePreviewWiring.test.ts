import { describe, expect, it } from 'vitest';
import canvasSurfaceSource from '../canvasUi/CanvasSurface.tsx?raw';
import skysphereSurfaceSource from '../canvasUi/SkyspherePreviewSurface.tsx?raw';
import skysphereMeshPreviewSource from '../canvasUi/skysphereMeshPreview.ts?raw';

describe('skysphere preview wiring', () => {
  it('routes sphere mode through the GPU mesh preview surface', () => {
    expect(canvasSurfaceSource).toContain('import { SkyspherePreviewSurface }');
    expect(canvasSurfaceSource).toContain('<SkyspherePreviewSurface');
    expect(canvasSurfaceSource).not.toContain('renderSkyspherePreview({');
  });

  it('keeps CPU skysphere rendering as fallback only', () => {
    expect(skysphereSurfaceSource).toContain('SkysphereMeshPreviewRenderer.create');
    expect(skysphereSurfaceSource).toContain('renderer.render({');
    expect(skysphereSurfaceSource).toContain('drawFallbackPreview(source);');
    expect(skysphereSurfaceSource).toContain('renderSkyspherePreview({');
  });

  it('uploads the source canvas into a full-resolution GPU texture', () => {
    expect(skysphereMeshPreviewSource).toContain('copyExternalImageToTexture(');
    expect(skysphereMeshPreviewSource).toContain('size: { width, height }');
    expect(skysphereMeshPreviewSource).toContain('usage: SKYSPHERE_SOURCE_TEXTURE_USAGE');
    expect(skysphereMeshPreviewSource).not.toContain('CPU_FALLBACK_SOURCE_MAX_WIDTH');
    expect(skysphereMeshPreviewSource).not.toContain('CPU_FALLBACK_TARGET_MAX_WIDTH');
  });

  it('decouples GPU skysphere preview from the 2D viewport swapchain via offscreen panorama texture', () => {
    expect(canvasSurfaceSource).toContain('getGpuPanoramaTexture={getSkysphereGpuPanoramaTexture}');
    expect(skysphereSurfaceSource).toContain('getGpuPanoramaTexture?.()');
    expect(skysphereSurfaceSource).toContain('sourceTexture: panoramaTexture');
    expect(skysphereMeshPreviewSource).toContain('if (params.sourceTexture)');
  });
});
