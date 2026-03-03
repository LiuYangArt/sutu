import { describe, expect, it } from 'vitest';
import canvasSource from '../index.tsx?raw';

describe('Canvas transform GPU sync', () => {
  it('uses dirty-tile sync for active transform layer in preview and commit', () => {
    expect(canvasSource).toContain('const resolveTransformDirtyTiles = useCallback(');
    expect(canvasSource).toMatch(
      /resolveTransformDirtyTiles\(\s*transform\.dirtyRect(?:\s*,\s*transform\.sourceEdgePaddingPx)?\s*\)/
    );
    expect(canvasSource).toMatch(
      /resolveTransformDirtyTiles\(\s*params\.transform\.dirtyRect(?:\s*,\s*params\.transform\.sourceEdgePaddingPx)?\s*\)/
    );
  });

  it('reuses active transform preview payload during regular composite render', () => {
    expect(canvasSource).toContain('activeGpuTransformPreviewRef');
    expect(canvasSource).toContain('renderLayerStackFrameWithTransformPreview({');
    expect(canvasSource).toContain('activeTransformPreview.transforms');
  });

  it('avoids forcing plain gpu frame during gradient/curves preview clear', () => {
    expect(canvasSource).toContain('const clearGpuGradientPreview = useCallback(() => {');
    expect(canvasSource).toContain('const clearCurvesPreviewVisual = useCallback(() => {');
    expect(canvasSource).not.toContain(
      'const clearGpuGradientPreview = useCallback(() => {\n    if (!gpuDisplayActive) return;\n    renderGpuFrame(false);'
    );
  });
});
