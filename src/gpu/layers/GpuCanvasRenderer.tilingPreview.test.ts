import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';
import compositeSource from './gpuCanvasRendererComposite.ts?raw';

describe('GpuCanvasRenderer tiling preview pass', () => {
  it('supports explicit tiling preview frame API', () => {
    expect(rendererSource).toContain('renderLayerStackFrameWithTilingPreview(');
    expect(rendererSource).toContain("params: Omit<RenderLayerStackFrameParams, 'tilingPreview'>");
    expect(rendererSource).toContain('tilingPreview: { enabled: true }');
  });

  it('enables nine-cell display instancing when tiling preview is enabled', () => {
    expect(rendererSource).toContain('const TILING_PREVIEW_CELL_OFFSETS');
    expect(rendererSource).toContain('const displayInstanceCount = tilingPreviewEnabled ?');
    expect(rendererSource).toContain('drawDisplayTileInstances');
    expect(compositeSource).toContain('for (const offset of tilingPreviewCellOffsets) {');
    expect(compositeSource).toContain('const drawOffsetX = (offset.x + 1) * ctx.width;');
    expect(compositeSource).toContain('const drawOffsetY = (offset.y + 1) * ctx.height;');
  });

  it('keeps display uniform canvas size aligned with presentation surface', () => {
    expect(compositeSource).toContain('canvasWidth: ctx.presentationWidth');
    expect(compositeSource).toContain('canvasHeight: ctx.presentationHeight');
    expect(rendererSource).toContain('setPresentationSize(width: number, height: number): void');
    expect(rendererSource).toContain('this.presentationWidth = nextWidth;');
    expect(rendererSource).toContain('this.presentationHeight = nextHeight;');
  });
});
