import { describe, expect, it } from 'vitest';
import { compressLz4PrependSize, decompressLz4PrependSize } from '@/utils/lz4';

describe('lz4 prepend-size helpers', () => {
  it('roundtrips compressible rgba payloads', () => {
    const input = new Uint8Array(256 * 256 * 4);
    for (let index = 0; index < input.length; index += 4) {
      input[index] = 17;
      input[index + 1] = 34;
      input[index + 2] = 51;
      input[index + 3] = 255;
    }

    const compressed = compressLz4PrependSize(input);

    expect(compressed).not.toBeNull();
    expect(compressed!.length).toBeLessThan(input.length);
    expect(decompressLz4PrependSize(compressed!)).toEqual(input);
  });

  it('skips payloads when block compression would not be smaller', () => {
    const input = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

    expect(compressLz4PrependSize(input)).toBeNull();
  });
});
