import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';
import helperSource from './gpuCanvasRendererUtils.ts?raw';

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
    expect(rendererSource).toContain('const cellRenderQueue: Array<{');
    expect(rendererSource).toContain('for (const cell of cells) {');
    expect(rendererSource).toContain('if (cellRenderQueue.length <= 0) return false;');
    expect(rendererSource).toContain('for (let i = 1; i < cellRenderQueue.length; i += 1) {');
    expect(rendererSource).toContain('resolveTransformCellDrawRegion');
    expect(rendererSource).toContain('clipToCell: true');
    expect(rendererSource).toContain('targetTexture: GPUTexture;');
    expect(rendererSource).toContain('{ texture: this.transformCellPingTexture }');
    expect(rendererSource).toContain('Math.floor(minX - TRANSFORM_CELL_EPSILON)');
    expect(rendererSource).toContain('Math.ceil(maxX + TRANSFORM_CELL_EPSILON)');
  });

  it('primes transform targets before clipped cell draws to avoid checkerboard holes', () => {
    expect(rendererSource).toContain('// Prime the target with the current tile content');
    expect(rendererSource).toContain('{ texture: activeSource.texture }');
    expect(rendererSource).toContain('{ texture: existingTile.texture }');
    expect(rendererSource).toContain('loadExistingTarget: true');
  });

  it('buckets transform cells per tile before preview/commit traversal', () => {
    expect(rendererSource).toContain(
      'const transformCellBuckets = this.bucketTransformCellsByTiles'
    );
    expect(rendererSource).toContain('const transformCellsForTile = transformCellBuckets.get');
    expect(rendererSource).toContain('private bucketTransformCellsByTiles(');
    expect(rendererSource).toContain('candidateCells?: readonly GpuTransformRenderParams');
    expect(rendererSource).toContain('Math.floor((minX - TRANSFORM_CELL_EPSILON) / this.tileSize)');
    expect(rendererSource).toContain('Math.ceil((maxX + TRANSFORM_CELL_EPSILON) / this.tileSize)');
  });

  it('keeps quad clipping diagonal aligned with warp mesh triangulation', () => {
    expect(rendererSource).toContain("from './gpuCanvasRendererUtils'");
    expect(helperSource).toContain('pointInTriangle(px, py, x0, y0, x1, y1, x3, y3)');
    expect(helperSource).toContain('pointInTriangle(px, py, x1, y1, x2, y2, x3, y3)');
    expect(helperSource).not.toContain('pointInTriangle(px, py, x0, y0, x1, y1, x2, y2)');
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
