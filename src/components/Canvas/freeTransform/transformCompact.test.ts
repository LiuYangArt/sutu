import { expect, it, vi } from 'vitest';
import {
  createCompactSelectionMask,
  createLazySelectionImageData,
  hasMaterializedSelectionImageData,
  getCompactSelectionMaskFromImageData,
} from '@/stores/compactSelectionMask';
import { resolveTransformSelectionMask } from './freeTransformSessionUtils';
import {
  computeAlphaBounds,
  splitImageBySelectionMask,
  createLocalFloatingSelectionOwner,
} from './freeTransformImageUtils';
import { buildProjectiveGpuTransformParams } from '../transformGpuBridge';
import { createQuadFromBounds } from '../transformMath';
import { transformSelectionMaskByCells } from '@/gpu/layers/gpuCanvasRendererTransform';
import { buildWarpMesh } from '../warpMesh';
import { createDefaultWarpStateFromQuad } from '../warpSurface';
const bounds = { x: 3, y: 2, width: 4, height: 1 };
const makeMask = () =>
  createLazySelectionImageData(
    createCompactSelectionMask(16, 16, bounds, new Uint8Array([127, 128, 129, 0]))
  );
it('keeps threshold 128 for the rectangle and 127 for binary coverage without RGBA', () => {
  const input = makeMask();
  const output = resolveTransformSelectionMask({
    selectionMask: input,
    selectionPath: [],
    hasSelection: true,
  })!;
  expect(computeAlphaBounds(output)).toEqual({ x: 4, y: 2, width: 2, height: 1 });
  expect(getCompactSelectionMaskFromImageData(output)?.alpha).toEqual(new Uint8Array([255, 255]));
  const image = new ImageData(16, 16);
  image.data.fill(255);
  const { baseImage, floatingImage } = splitImageBySelectionMask(image, input);
  expect(baseImage.data[(2 * 16 + 4) * 4 + 3]).toBe(127);
  expect(floatingImage.data[(2 * 16 + 4) * 4 + 3]).toBe(128);
  const context = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ putImageData: vi.fn() } as never);
  const local = createLocalFloatingSelectionOwner({
    sourceImage: image,
    selectionMask: input,
    sourceBounds: bounds,
  });
  context.mockRestore();
  expect(local.mask.data[7]).toBe(128);
  expect(hasMaterializedSelectionImageData(input)).toBe(false);
  expect(hasMaterializedSelectionImageData(output)).toBe(false);
});
it('clips cell output to its destination and preserves fractional alpha', () => {
  const input = makeMask();
  const sourceBounds = { ...bounds, height: 2 };
  for (const offset of [6, 20]) {
    const transform = buildProjectiveGpuTransformParams({
      sourceBounds,
      layerId: 'a',
      sourceId: 'source',
      sourceCanvas: null,
      quality: 'commit',
      quad: createQuadFromBounds({ ...sourceBounds, x: bounds.x + offset }),
      canvasWidth: 16,
      canvasHeight: 16,
      useSelectionMask: false,
    })!;
    // Isolate rasterization from homography solver rounding at the top boundary.
    transform.cells = [
      { ...transform.cells[0]!, inverseMatrix: [1, 0, -offset, 0, 1, 0, 0, 0, 1] },
    ];
    const output = transformSelectionMaskByCells({ selectionMask: input, transform });
    expect(computeAlphaBounds(output)).toEqual(
      offset === 6 ? { x: 9, y: 2, width: 3, height: 1 } : null
    );
    expect(getCompactSelectionMaskFromImageData(output)?.alpha).toEqual(
      new Uint8Array(offset === 6 ? [127, 128, 129] : [])
    );
    expect(hasMaterializedSelectionImageData(output)).toBe(false);
  }
  expect(hasMaterializedSelectionImageData(input)).toBe(false);
});
it('matches uncached Coons evaluation exactly on a non-square grid', () => {
  const warp = createDefaultWarpStateFromQuad(createQuadFromBounds(bounds));
  warp.corners.tl.anchor.x += 0.32;
  const args = { warp, sourceBounds: bounds, subdivisionsX: 8, subdivisionsY: 6 };
  const mesh = buildWarpMesh({ ...args, verticesOnly: true });
  expect(mesh.vertices).toEqual(buildWarpMesh({ ...args, cacheBoundaries: false }).vertices);
  expect(mesh.triangles).toHaveLength(0);
});
