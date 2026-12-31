import { it, vi } from 'vitest';
import {
  createCompactSelectionMask,
  createLazySelectionImageData,
} from '@/stores/compactSelectionMask';
import { resolveTransformSelectionMask } from './freeTransformSessionUtils';
import { computeAlphaBounds } from './freeTransformImageUtils';
import { buildWarpMesh } from '../warpMesh';
import { createDefaultWarpStateFromQuad } from '../warpSurface';
import { createQuadFromBounds } from '../transformMath';

it.runIf(import.meta.env.SUTU_TRANSFORM_BENCH === '1')(
  'measures 6k transform kernels',
  () => {
    if (!globalThis.ImageData)
      vi.stubGlobal(
        'ImageData',
        class {
          data: Uint8ClampedArray;
          constructor(
            public width: number,
            public height: number
          ) {
            this.data = new Uint8ClampedArray(width * height * 4);
          }
        }
      );
    const sourceBounds = { x: 501, y: 501, width: 1000, height: 1000 };
    const warp = createDefaultWarpStateFromQuad(createQuadFromBounds(sourceBounds));
    const compact = createCompactSelectionMask(
      6000,
      6000,
      sourceBounds,
      new Uint8Array(1e6).fill(255)
    );
    try {
      for (const kernel of ['mask', 'mesh']) {
        const samples = [];
        for (let i = 0; i < 21; i++) {
          const selectionMask = createLazySelectionImageData(compact);
          const start = performance.now();
          if (kernel === 'mask')
            computeAlphaBounds(
              resolveTransformSelectionMask({
                selectionMask,
                hasSelection: true,
                selectionPath: [],
              })!
            );
          else buildWarpMesh({ warp, sourceBounds, subdivisionsX: 48, subdivisionsY: 48 });
          samples.push(performance.now() - start);
        }
        const cold = samples.shift();
        samples.sort((a, b) => a - b);
        console.info(kernel, {
          cold,
          median: (samples[9]! + samples[10]!) / 2,
          p95: samples[18],
          max: samples[19],
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },
  60000
);
