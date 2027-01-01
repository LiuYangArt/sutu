import fixture from '../../../../crates/sutu-native-engine/tests/fixtures/native-static-tip.tsv?raw';
import { describe, expect, it } from 'vitest';
import { computeSpacingBasePx } from '@/components/Canvas/brushRenderer/helpers';
import { computeTextureDabHalfDims, computeTextureMipLod } from '@/gpu/pipeline/textureDabPacker';
import { computePolyphase1DWeights } from '@/gpu/resources/brushMipmapGenerator';
import type { BrushTexture } from '@/stores/tool';

describe('native static tip geometry matches current Sutu', () => {
  it('preserves rectangular tips, compressed roundness and NPOT mip weights', () => {
    for (const line of fixture.trim().split(/\r?\n/)) {
      const [tag, ...v] = line.split('\t');
      const n = v.map(Number);
      if (tag === 'G') {
        const [width, height, size, roundness, spacing, w, h, radius, lod, step] = n as [
          number,
          number,
          number,
          number,
          number,
          number,
          number,
          number,
          number,
          number,
        ];
        const dims = computeTextureDabHalfDims(size, roundness, width, height);
        expect(dims.halfWidth).toBeCloseTo(w, 8);
        expect(dims.halfHeight).toBeCloseTo(h, 8);
        expect(dims.effectiveRadius).toBeCloseTo(radius, 8);
        expect(computeTextureMipLod(width, height, dims.halfWidth, dims.halfHeight)).toBeCloseTo(
          lod,
          8
        );
        expect(
          Math.max(
            0.5,
            computeSpacingBasePx(size, roundness, { width, height } as BrushTexture) * spacing
          )
        ).toBeCloseTo(step, 8);
      } else {
        const [src, index, a, b, c] = n as [number, number, number, number, number];
        const actual = computePolyphase1DWeights(src, index);
        [a, b, c].forEach((expected, i) => expect(actual[i]).toBeCloseTo(expected, 8));
      }
    }
  });
});
