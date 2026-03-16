import { describe, expect, it } from 'vitest';
import canvasSource from '../index.tsx?raw';
import transformPipelineSource from '../canvasRuntime/useCanvasGpuTransformPipeline.ts?raw';
import gradientRuntimeSource from '../canvasRuntime/useCanvasGradientRuntime.ts?raw';
import curvesRuntimeSource from '../canvasRuntime/useCanvasCurvesRuntime.ts?raw';

describe('Canvas transform GPU sync', () => {
  it('uses dirty-tile sync for active transform layer in preview and commit', () => {
    expect(transformPipelineSource).toContain('const resolveTransformDirtyTiles = useCallback(');
    expect(transformPipelineSource).toMatch(
      /resolveTransformDirtyTiles\(\s*transform\.dirtyRect(?:\s*,\s*transform\.sourceEdgePaddingPx)?\s*\)/
    );
    expect(transformPipelineSource).toMatch(
      /resolveTransformDirtyTiles\(\s*params\.transform\.dirtyRect(?:\s*,\s*params\.transform\.sourceEdgePaddingPx)?\s*\)/
    );
  });

  it('reuses active transform preview payload during regular composite render', () => {
    expect(canvasSource).toContain('activeGpuTransformPreviewRef');
    expect(canvasSource).toContain('renderLayerStackFrameWithTransformPreview({');
    expect(canvasSource).toContain('activeTransformPreview.transforms');
  });

  it('avoids forcing plain gpu frame during gradient/curves preview clear', () => {
    expect(gradientRuntimeSource).toContain('const clearGpuGradientPreview = useCallback(() => {');
    expect(curvesRuntimeSource).toContain('const clearCurvesPreviewVisual = useCallback(() => {');
    expect(gradientRuntimeSource).not.toContain(
      'const clearGpuGradientPreview = useCallback(() => {\n    if (!gpuDisplayActive) return;\n    renderGpuFrame(false);'
    );
  });
});
