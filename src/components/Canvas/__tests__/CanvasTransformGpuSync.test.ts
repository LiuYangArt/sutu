import { describe, expect, it } from 'vitest';
import canvasSource from '../index.tsx?raw';
import gpuSyncRuntimeSource from '../canvasRuntime/useCanvasGpuSyncRuntime.ts?raw';
import transformPipelineSource from '../canvasRuntime/useCanvasGpuTransformPipeline.ts?raw';
import gradientRuntimeSource from '../canvasRuntime/useCanvasGradientRuntime.ts?raw';
import curvesRuntimeSource from '../canvasRuntime/useCanvasCurvesRuntime.ts?raw';
import gpuStrokeRuntimeSource from '../canvasRuntime/useCanvasGpuStrokeRuntime.ts?raw';

const transformCompositeSource = [canvasSource, gpuSyncRuntimeSource].join('\n');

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
    expect(transformCompositeSource).toContain('activeGpuTransformPreviewRef');
    expect(transformCompositeSource).toContain('renderLayerStackFrameWithTransformPreview({');
    expect(transformCompositeSource).toContain('activeTransformPreview?.transforms');
    expect(gpuSyncRuntimeSource).toContain("currentPresentation?.kind !== 'transform'");
    expect(gpuSyncRuntimeSource).toMatch(
      /if \(activeGpuTransformPreviewRef\.current\)[\s\S]*else if \(movePreview\)/
    );
  });
  it('keeps idle floating move overlay when generic GPU redraw runs', () => {
    expect(gpuStrokeRuntimeSource).toContain('floatingEditSessionStore.peek');
    expect(gpuStrokeRuntimeSource).toContain("floatingSession?.ownerTool === 'move'");
    expect(gpuStrokeRuntimeSource).toContain("floatingSession.status === 'active'");
    expect(gpuStrokeRuntimeSource).toContain('renderGpuFrame:redirect-composite-idle-move-preview');
  });

  it('avoids forcing plain gpu frame during gradient/curves preview clear', () => {
    expect(gradientRuntimeSource).toContain('const clearGpuGradientPreview = useCallback(() => {');
    expect(curvesRuntimeSource).toContain('const clearCurvesPreviewVisual = useCallback(() => {');
    expect(gradientRuntimeSource).not.toContain(
      'const clearGpuGradientPreview = useCallback(() => {\n    if (!gpuDisplayActive) return;\n    renderGpuFrame(false);'
    );
  });
});
