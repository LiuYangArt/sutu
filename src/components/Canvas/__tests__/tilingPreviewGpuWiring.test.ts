import { describe, expect, it } from 'vitest';
import canvasSource from '../index.tsx?raw';
import canvasSurfaceSource from '../canvasUi/CanvasSurface.tsx?raw';

describe('Canvas tiling preview GPU wiring', () => {
  it('renders GPU tiling preview via composite pass instead of 2D drawImage copy', () => {
    expect(canvasSource).toContain(
      'const shouldRenderGpuPreview = resolveGpuTilingPreviewEnabled(mode);'
    );
    expect(canvasSource).toContain('compositeAndRender({');
    expect(canvasSource).toContain('tilingPreviewMode: mode');
    expect(canvasSource).toContain('skipTilingPreviewRefresh: true');
    expect(canvasSource).not.toContain(
      'sourceCanvas = layerRendererRef.current?.composite() ?? null;'
    );
  });

  it('routes gpu layer stack render calls with tiling preview flags', () => {
    expect(canvasSource).toContain(
      'tilingPreview: gpuTilingPreviewEnabled ? { enabled: true } : null'
    );
    expect(canvasSource).toContain('tilingPreviewEnabled: gpuTilingPreviewEnabled');
    expect(canvasSource).toContain('tilingPreviewEnabled: resolveGpuTilingPreviewEnabled()');
  });

  it('recomputes tiling preview support after GPU limits become available', () => {
    expect(canvasSource).toContain(
      'const gpuMaxTextureDimension2D = GPUContext.getInstance().limits?.maxTextureDimension2D;'
    );
    expect(canvasSource).toContain('maxTextureDimension2D: gpuMaxTextureDimension2D');
    expect(canvasSource).toContain('[gpuMaxTextureDimension2D, height, width]');
  });

  it('keeps cpu preview canvas as fallback and moves gpu canvas to centered 3x presentation', () => {
    expect(canvasSurfaceSource).toContain(
      "display: tilingPreviewActive && !gpuDisplayActive ? 'block' : 'none'"
    );
    expect(canvasSource).toContain(
      'const gpuCanvasDisplayWidth = gpuTilingPreviewDisplayActive ? Math.max(1, width * 3) : width;'
    );
    expect(canvasSource).toContain(
      'const gpuCanvasDisplayHeight = gpuTilingPreviewDisplayActive ? Math.max(1, height * 3) : height;'
    );
    expect(canvasSurfaceSource).toContain('left: gpuTilingPreviewDisplayActive ? -width : 0');
    expect(canvasSurfaceSource).toContain('top: gpuTilingPreviewDisplayActive ? -height : 0');
  });
});
