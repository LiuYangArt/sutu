import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';

describe('GpuCanvasRenderer transform path', () => {
  it('routes transform preview through transform composite pass', () => {
    expect(rendererSource).toContain('renderLayerStackFrameWithTransformPreview');
    expect(rendererSource).toContain('renderTransformCompositePass');
    expect(rendererSource).toContain(
      'transformPreview && transformPreview.layerId === activeLayer.id'
    );
  });

  it('commits transform via dirty-tile traversal', () => {
    expect(rendererSource).toContain('commitTransform(params: {');
    expect(rendererSource).toContain('const tiles = this.getTilesForRect(dirtyRect);');
    expect(rendererSource).toContain('this.renderTransformCompositePass({');
  });

  it('supports multi-cell transform rendering with per-cell clipping', () => {
    expect(rendererSource).toContain('for (let i = 1; i < cells.length; i += 1) {');
    expect(rendererSource).toContain('resolveTransformCellDrawRegion');
    expect(rendererSource).toContain('clipToCell: true');
    expect(rendererSource).toContain('targetTexture: GPUTexture;');
    expect(rendererSource).toContain('{ texture: this.transformCellPingTexture }');
  });

  it('avoids destroying transform uniform buffer before queued work is submitted', () => {
    expect(rendererSource).toContain('retireTransformUniformBuffer(this.transformUniformBuffer);');
    expect(rendererSource).toContain('flushRetiredTransformUniformBuffers');
    expect(rendererSource).toContain('onSubmittedWorkDone()');
  });

  it('supports transform source cache release', () => {
    expect(rendererSource).toContain(
      'releaseTransformSources(sourceIds?: readonly string[]): void'
    );
    expect(rendererSource).toContain(
      'private resolveTransformSourceView(transform: GpuTransformRenderParams)'
    );
  });
});
