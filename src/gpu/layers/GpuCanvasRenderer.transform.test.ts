import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';
import helperSource from './gpuCanvasRendererUtils.ts?raw';
import transformHelperSource from './gpuCanvasRendererTransform.ts?raw';
import transformUniformSource from './gpuCanvasRendererUniforms.ts?raw';
import transformShaderSource from '../shaders/tileTransformComposite.wgsl?raw';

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
    expect(rendererSource).toContain('renderTransformCompositePass({');
  });

  it('supports multi-cell transform rendering with per-cell clipping', () => {
    expect(rendererSource).toContain("from './gpuCanvasRendererTransform'");
    expect(rendererSource).toContain('renderTransformCompositePass({');
    expect(transformHelperSource).toContain('const cellRenderQueue: Array<{');
    expect(transformHelperSource).toContain('for (const cell of getTransformCells');
    expect(transformHelperSource).toContain('if (cellRenderQueue.length <= 0)');
    expect(transformHelperSource).toContain(
      'for (let i = 1; i < cellRenderQueue.length; i += 1) {'
    );
    expect(transformHelperSource).toContain('resolveTransformCellDrawRegion');
    expect(transformHelperSource).toContain('clipToCell: true');
    expect(transformHelperSource).toContain('targetTexture: GPUTexture;');
    expect(transformHelperSource).toContain('{ texture: transformCellPingTexture }');
    expect(transformHelperSource).toContain('Math.floor(minX - TRANSFORM_CELL_EPSILON)');
    expect(transformHelperSource).toContain('Math.ceil(maxX + TRANSFORM_CELL_EPSILON)');
  });

  it('primes transform targets before clipped cell draws to avoid checkerboard holes', () => {
    expect(rendererSource).toContain('// Prime the target with the current tile content');
    expect(rendererSource).toContain('{ texture: activeSource.texture }');
    expect(rendererSource).toContain('{ texture: existingTile.texture }');
    expect(rendererSource).toContain('loadExistingTarget: true');
  });

  it('buckets transform cells per tile before preview/commit traversal', () => {
    expect(rendererSource).toContain('const transformCellBuckets = bucketTransformCellsByTiles');
    expect(rendererSource).toContain('const transformCellsForTile = transformCellBuckets.get');
    expect(transformHelperSource).toContain('export function bucketTransformCellsByTiles');
    expect(transformHelperSource).toContain('candidateCells?: readonly GpuTransformCell[];');
    expect(transformHelperSource).toContain(
      'Math.floor((minX - TRANSFORM_CELL_EPSILON) / tileSize)'
    );
    expect(transformHelperSource).toContain(
      'Math.ceil((maxX + TRANSFORM_CELL_EPSILON) / tileSize)'
    );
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

  it('maps document-space source coordinates into source-texture coordinates', () => {
    expect(transformHelperSource).toContain(
      'sourceTextureOrigin: transform.sourceTextureOrigin ?? [0, 0]'
    );
    expect(transformUniformSource).toContain(
      'view.setFloat32(28, data.sourceTextureOrigin[0], true);'
    );
    expect(transformUniformSource).toContain(
      'view.setFloat32(44, data.sourceTextureOrigin[1], true);'
    );
    expect(transformShaderSource).toContain(
      'let sampled_src_xy = sampled_document_xy - source_texture_origin;'
    );
    expect(transformShaderSource).toContain('sample_preview(sampled_src_xy)');
    expect(transformShaderSource).toContain('sample_commit(sampled_src_xy)');
  });
  it('encodes move source selection and authoritative source-hole without growing uniforms', () => {
    expect(rendererSource).toContain('const TRANSFORM_UNIFORM_BYTES = 128;');
    expect(transformHelperSource).toContain(
      'moveSourceSelectionAndHole: transform.moveSourceSelectionAndHole ?? false'
    );
    expect(transformUniformSource).toContain('(toUintFlag(data.moveSourceSelectionAndHole) << 1)');
    expect(transformUniformSource).toContain('view.setUint32(124, samplingFlags, true);');
    expect(transformShaderSource).toContain('const MOVE_SOURCE_SELECTION_AND_HOLE_FLAG = 2u;');
    expect(transformShaderSource).toContain(
      'compositing_base = destination_out(base, sample_selection_alpha(canvas_xy));'
    );
    expect(transformShaderSource).toContain('sample_selection_alpha(src_xy)');
    expect(transformShaderSource).toContain(
      'return source_over_premul(compositing_base, src_premul);'
    );
    expect(transformHelperSource).toContain(
      'transform.moveSourceSelectionAndHole && transform.sourceBounds'
    );
  });

  it('supports transform source cache release', () => {
    expect(rendererSource).toContain(
      'releaseTransformSources(sourceIds?: readonly string[]): void'
    );
    expect(transformHelperSource).toContain('export function resolveTransformSourceView');
  });
});
