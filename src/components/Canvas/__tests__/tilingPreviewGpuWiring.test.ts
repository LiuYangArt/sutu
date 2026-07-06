import { describe, expect, it } from 'vitest';
import canvasSource from '../index.tsx?raw';
import canvasSurfaceSource from '../canvasUi/CanvasSurface.tsx?raw';
import tilingPreviewRuntimeSource from '../canvasRuntime/useCanvasTilingPreviewRuntime.ts?raw';
import gradientRuntimeSource from '../canvasRuntime/useCanvasGradientRuntime.ts?raw';
import transformPipelineSource from '../canvasRuntime/useCanvasGpuTransformPipeline.ts?raw';
import gpuDisplayHelpersSource from '../canvasRuntime/useCanvasGpuDisplayAndExportHelpers.ts?raw';
import gpuSyncRuntimeSource from '../canvasRuntime/useCanvasGpuSyncRuntime.ts?raw';
import gpuStrokeRuntimeSource from '../canvasRuntime/useCanvasGpuStrokeRuntime.ts?raw';

const canvasRuntimeCompositeSource = [
  canvasSource,
  tilingPreviewRuntimeSource,
  gradientRuntimeSource,
  transformPipelineSource,
  gpuDisplayHelpersSource,
  gpuSyncRuntimeSource,
  gpuStrokeRuntimeSource,
].join('\n');

describe('Canvas tiling preview GPU wiring', () => {
  it('renders GPU tiling preview via composite pass instead of 2D drawImage copy', () => {
    expect(canvasRuntimeCompositeSource).toContain(
      'const shouldRenderGpuPreview = resolveGpuTilingPreviewEnabled(mode);'
    );
    expect(canvasRuntimeCompositeSource).toContain('compositeAndRender({');
    expect(canvasRuntimeCompositeSource).toContain('tilingPreviewMode: mode');
    expect(canvasRuntimeCompositeSource).toContain('skipTilingPreviewRefresh: true');
    expect(canvasSource).not.toContain(
      'sourceCanvas = layerRendererRef.current?.composite() ?? null;'
    );
  });

  it('routes gpu layer stack render calls with tiling preview flags', () => {
    expect(canvasRuntimeCompositeSource).toContain('layout: tilingPreviewLayout');
    expect(canvasRuntimeCompositeSource).toContain('tilingPreviewEnabled: gpuTilingPreviewEnabled');
    expect(canvasRuntimeCompositeSource).toContain(
      'tilingPreviewEnabled: resolveGpuTilingPreviewEnabled()'
    );
    expect(gradientRuntimeSource).toMatch(
      /tilingPreviewEnabled: resolveGpuTilingPreviewEnabled\(\),\s+tilingPreviewLayout,/
    );
  });

  it('recomputes tiling preview support after GPU limits become available', () => {
    expect(canvasSource).toContain(
      'const gpuMaxTextureDimension2D = GPUContext.getInstance().limits?.maxTextureDimension2D;'
    );
    expect(canvasSource).toContain('maxTextureDimension2D: gpuMaxTextureDimension2D');
    expect(canvasSource).toContain(
      '[gpuMaxTextureDimension2D, height, tilingPreviewLayout, width]'
    );
  });

  it('keeps cpu preview canvas as fallback and moves gpu canvas to centered 3x presentation', () => {
    expect(canvasSurfaceSource).toContain(
      "display: tilingPreviewActive && !gpuDisplayActive ? 'block' : 'none'"
    );
    expect(canvasRuntimeCompositeSource).toMatch(
      /const gpuCanvasDisplayWidth = gpuTilingPreviewDisplayActive\s+\? tilingPreviewDisplaySize\.width\s+: width;/
    );
    expect(canvasRuntimeCompositeSource).toMatch(
      /const gpuCanvasDisplayHeight = gpuTilingPreviewDisplayActive\s+\? tilingPreviewDisplaySize\.height\s+: height;/
    );
    expect(canvasSurfaceSource).toContain(
      "tilingPreviewLayout === 'panoramaX' ? -tilingPreviewDisplaySize.sidePreviewWidth : -width"
    );
    expect(canvasSurfaceSource).toContain(
      'left: gpuTilingPreviewDisplayActive ? previewOffsetX : 0'
    );
    expect(canvasSurfaceSource).toContain(
      'top: gpuTilingPreviewDisplayActive ? previewOffsetY : 0'
    );
    expect(canvasSurfaceSource).toContain('transform: gpuTilingPreviewDisplayActive');
  });

  it('forces a GPU preview repaint when tiling preview state or layout changes', () => {
    expect(tilingPreviewRuntimeSource).toContain('if (gpuDisplayActive)');
    expect(tilingPreviewRuntimeSource).toContain("requestTilingPreviewRefresh('force')");
    expect(tilingPreviewRuntimeSource).toContain(
      '[gpuDisplayActive, requestTilingPreviewRefresh, tilingPreviewLayout, tilingPreviewActive]'
    );
  });
});
