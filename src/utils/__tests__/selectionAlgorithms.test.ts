import { describe, expect, it } from 'vitest';
import { combineMasks } from '../selectionAlgorithms';

function createAlphaMask(...alphas: number[]): ImageData {
  const mask = new ImageData(alphas.length, 1);
  for (let x = 0; x < alphas.length; x += 1) {
    const alpha = alphas[x] ?? 0;
    const index = x * 4;
    mask.data[index] = 255;
    mask.data[index + 1] = 255;
    mask.data[index + 2] = 255;
    mask.data[index + 3] = alpha;
  }
  return mask;
}

describe('combineMasks', () => {
  it('adds overlapping soft selection coverage without a max-alpha seam', () => {
    const base = createAlphaMask(64, 128, 192);
    const added = createAlphaMask(64, 128, 192);

    const result = combineMasks(base, added, 'add');

    expect(Array.from(result.data.filter((_, index) => index % 4 === 3))).toEqual([128, 255, 255]);
  });
});
