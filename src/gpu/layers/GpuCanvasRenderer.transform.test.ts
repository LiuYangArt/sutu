import { describe, expect, it } from 'vitest';
import rendererSource from './GpuCanvasRenderer.ts?raw';
import helperSource from './gpuCanvasRendererUtils.ts?raw';
import transformHelperSource from './gpuCanvasRendererTransform.ts?raw';
import transformUniformSource from './gpuCanvasRendererUniforms.ts?raw';
import selectionMaskSource from './SelectionMaskGpu.ts?raw';
import transformShaderSource from '../shaders/tileTransformComposite.wgsl?raw';

type Rgba = readonly [number, number, number, number];

interface BoundsRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function setPixel(image: ImageData, x: number, y: number, rgba: Rgba): void {
  const index = (y * image.width + x) * 4;
  image.data[index] = rgba[0];
  image.data[index + 1] = rgba[1];
  image.data[index + 2] = rgba[2];
  image.data[index + 3] = rgba[3];
}

function alphaAt(image: ImageData, x: number, y: number): number {
  return image.data[(y * image.width + x) * 4 + 3] ?? 0;
}

function createBaseImage(width: number, height: number, sourceBounds: BoundsRect): ImageData {
  const image = new ImageData(width, height);
  for (let y = sourceBounds.top; y < sourceBounds.bottom; y += 1) {
    for (let x = sourceBounds.left; x < sourceBounds.right; x += 1) {
      setPixel(image, x, y, [220, 40, 10, 255]);
    }
  }
  return image;
}

function createDocumentMask(
  width: number,
  height: number,
  selectedPixels: readonly (readonly [number, number])[]
): ImageData {
  const mask = new ImageData(width, height);
  for (const [x, y] of selectedPixels) {
    setPixel(mask, x, y, [0, 0, 0, 255]);
  }
  return mask;
}

function renderIntegerMoveSelectionAndHole(args: {
  base: ImageData;
  selectionMask: ImageData;
  sourceBounds: BoundsRect;
  dx: number;
  dy: number;
}): ImageData {
  const output = new ImageData(
    new Uint8ClampedArray(args.base.data),
    args.base.width,
    args.base.height
  );
  const { base, selectionMask, sourceBounds, dx, dy } = args;

  for (let y = 0; y < base.height; y += 1) {
    for (let x = 0; x < base.width; x += 1) {
      const outIndex = (y * base.width + x) * 4;
      if (
        x >= sourceBounds.left &&
        x < sourceBounds.right &&
        y >= sourceBounds.top &&
        y < sourceBounds.bottom
      ) {
        const remaining = 1 - alphaAt(selectionMask, x, y) / 255;
        output.data[outIndex + 3] = Math.round((output.data[outIndex + 3] ?? 0) * remaining);
      }

      const srcX = x - dx;
      const srcY = y - dy;
      if (
        srcX < sourceBounds.left ||
        srcX >= sourceBounds.right ||
        srcY < sourceBounds.top ||
        srcY >= sourceBounds.bottom
      ) {
        continue;
      }
      const selectionAlpha = alphaAt(selectionMask, srcX, srcY) / 255;
      if (selectionAlpha <= 0) continue;

      const srcIndex = (srcY * base.width + srcX) * 4;
      const srcAlpha = ((base.data[srcIndex + 3] ?? 0) / 255) * selectionAlpha;
      if (srcAlpha <= 0) continue;
      const dstAlpha = (output.data[outIndex + 3] ?? 0) / 255;
      const outAlpha = srcAlpha + dstAlpha * (1 - srcAlpha);
      output.data[outIndex] = base.data[srcIndex] ?? 0;
      output.data[outIndex + 1] = base.data[srcIndex + 1] ?? 0;
      output.data[outIndex + 2] = base.data[srcIndex + 2] ?? 0;
      output.data[outIndex + 3] = Math.round(outAlpha * 255);
    }
  }

  return output;
}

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

  it('supports batched multi-cell transform rendering with per-cell clipping', () => {
    expect(rendererSource).toContain("from './gpuCanvasRendererTransform'");
    expect(rendererSource).toContain('renderTransformCompositePass({');
    expect(rendererSource).toContain(
      'transformCellSamplePipeline: this.transformPipelines.cellSample'
    );
    expect(rendererSource).toContain(
      'transformCellCompositePipeline: this.transformPipelines.cellComposite'
    );
    expect(transformHelperSource).toContain('const cellRenderQueue: Array<{');
    expect(transformHelperSource).toContain('for (const cell of getTransformCells');
    expect(transformHelperSource).toContain('if (cellRenderQueue.length <= 0)');
    expect(transformHelperSource).toContain('cellRenderQueue.map(({ cell }) => ({');
    expect(transformHelperSource).toContain('samplePass.setPipeline(transformCellSamplePipeline)');
    expect(transformHelperSource).toContain(
      'compositePass.setPipeline(transformCellCompositePipeline)'
    );
    expect(transformHelperSource).toContain('resolveTransformCellDrawRegion');
    expect(transformHelperSource).toContain('clipToCell: true');
    expect(transformHelperSource).not.toContain('{ texture: transformCellPingTexture }');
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

  it('defers transform source and selection mask texture destruction until queued work completes', () => {
    expect(transformHelperSource).toContain(
      "import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';"
    );
    expect(transformHelperSource).toContain('deferGpuResourceDestroy(device, cached.texture);');
    expect(transformHelperSource).toContain(
      'deferGpuResourceDestroy(device, ...texturesToRelease);'
    );
    expect(selectionMaskSource).toContain(
      "import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';"
    );
    expect(selectionMaskSource).toContain('deferGpuResourceDestroy(this.device, this.texture);');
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
      'view.setFloat32(byteOffset + 28, data.sourceTextureOrigin[0], true);'
    );
    expect(transformUniformSource).toContain(
      'view.setFloat32(byteOffset + 44, data.sourceTextureOrigin[1], true);'
    );
    expect(transformShaderSource).toContain(
      'let sampled_src_xy = sampled_document_xy - source_texture_origin;'
    );
    expect(transformShaderSource).toContain('sample_preview(sampled_src_xy)');
    expect(transformShaderSource).toContain('sample_commit(sampled_src_xy)');
  });
  it('keeps local selected-content source alpha independent from the selection texture', () => {
    function resolveSourceSelectionAlpha(
      useSelectionMask: boolean,
      selectionAlpha: number
    ): number {
      return useSelectionMask ? selectionAlpha : 1;
    }

    const sourceAlpha = 0.75;
    const sourceTextureOrigin = [1213, 71] as const;
    const outputAlpha = sourceAlpha * resolveSourceSelectionAlpha(false, 0);

    expect(sourceTextureOrigin).not.toEqual([0, 0]);
    expect(outputAlpha).toBe(sourceAlpha);
    expect(transformHelperSource).toContain('useSelectionMask: transform.useSelectionMask,');
    expect(transformUniformSource).toContain('(toUintFlag(data.useSelectionMask) << 4)');
    expect(transformShaderSource).toContain('const USE_SELECTION_MASK_FLAG = 16u;');
    expect(transformShaderSource).toContain('if (!has_sampling_flag(USE_SELECTION_MASK_FLAG)) {');
    expect(transformShaderSource).toContain('return 1.0;');
  });
  it('encodes move source selection, source-hole, and bounded selection origin/mode in uniforms', () => {
    expect(rendererSource).toContain('const TRANSFORM_UNIFORM_BYTES = 144;');
    expect(transformHelperSource).toContain(
      'moveSourceSelectionAndHole: transform.moveSourceSelectionAndHole ?? false'
    );
    expect(transformUniformSource).toContain('(toUintFlag(data.moveSourceSelectionAndHole) << 1)');
    expect(transformUniformSource).toContain('(toUintFlag(data.sampleSelectionMaskAtSource) << 2)');
    expect(transformUniformSource).toContain('(toUintFlag(data.skipDestinationPaste) << 3)');
    expect(transformUniformSource).toContain('(toUintFlag(data.useSelectionMask) << 4)');
    expect(transformUniformSource).toContain(
      'view.setUint32(byteOffset + 124, samplingFlags, true);'
    );
    expect(transformShaderSource).toContain('const MOVE_SOURCE_SELECTION_AND_HOLE_FLAG = 2u;');
    expect(transformShaderSource).toContain('const SAMPLE_SELECTION_MASK_AT_SOURCE_FLAG = 4u;');
    expect(transformShaderSource).toContain('const SKIP_DESTINATION_PASTE_FLAG = 8u;');
    expect(transformShaderSource).toContain('const USE_SELECTION_MASK_FLAG = 16u;');
    expect(transformShaderSource).toContain(
      'return destination_out(base, sample_selection_alpha(canvas_xy));'
    );
    expect(transformShaderSource).toContain('sample_selection_alpha(src_xy)');
    expect(transformShaderSource).toContain(
      'has_sampling_flag(SAMPLE_SELECTION_MASK_AT_SOURCE_FLAG)'
    );
    expect(transformShaderSource).toContain(
      'return source_over_premul(compositing_base, src_premul);'
    );
    expect(transformHelperSource).toContain(
      'transform.moveSourceSelectionAndHole && transform.sourceBounds'
    );
    expect(transformHelperSource).toContain('requireCanvasSourceBoundsForHole(transform)');
    expect(transformHelperSource).toContain(
      'moveSourceSelectionAndHole requires canvas-space sourceBounds'
    );
    expect(rendererSource).toContain('callers must upload the mask needed by each consuming pass');
  });

  it('uploads selection masks into bounded local textures with origin metadata', () => {
    expect(selectionMaskSource).toContain('normalizeUploadRect(mask, bounds)');
    expect(selectionMaskSource).toContain('size: [targetW, targetH]');
    expect(selectionMaskSource).toContain('origin: { x: 0, y: 0 }');
    expect(selectionMaskSource).toContain('const uploadWidth = uploadRect.right - uploadRect.left');
    expect(rendererSource).toContain('this.selectionMask.update(mask, bounds, gpuMaskR8);');
  });

  it('documents that moveSourceSelectionAndHole depends on the active session mask shape', () => {
    const sourceBounds = { left: 2, top: 2, right: 5, bottom: 5 };
    const sessionMask = createDocumentMask(8, 8, [
      [2, 2],
      [3, 2],
      [4, 2],
      [2, 3],
      [2, 4],
    ]);
    const staleMask = createDocumentMask(8, 8, [
      [3, 3],
      [4, 3],
      [3, 4],
      [4, 4],
    ]);
    const base = createBaseImage(8, 8, sourceBounds);

    const expected = renderIntegerMoveSelectionAndHole({
      base,
      selectionMask: sessionMask,
      sourceBounds,
      dx: 2,
      dy: 1,
    });
    const staleResult = renderIntegerMoveSelectionAndHole({
      base,
      selectionMask: staleMask,
      sourceBounds,
      dx: 2,
      dy: 1,
    });

    expect(alphaAt(expected, 2, 2)).toBe(0);
    expect(alphaAt(expected, 3, 3)).toBe(255);
    expect(alphaAt(expected, 4, 4)).toBe(255);
    expect(alphaAt(expected, 6, 3)).toBe(255);
    expect(alphaAt(expected, 5, 5)).toBe(0);

    expect(alphaAt(staleResult, 2, 2)).toBe(255);
    expect(alphaAt(staleResult, 3, 3)).toBe(0);
    expect(alphaAt(staleResult, 4, 4)).toBe(0);
    expect(alphaAt(staleResult, 6, 3)).toBe(0);
    expect(Array.from(staleResult.data)).not.toStrictEqual(Array.from(expected.data));
  });
  it('supports transform source cache release', () => {
    expect(rendererSource).toContain(
      'releaseTransformSources(sourceIds?: readonly string[]): void'
    );
    expect(transformHelperSource).toContain('export function resolveTransformSourceView');
  });
});
