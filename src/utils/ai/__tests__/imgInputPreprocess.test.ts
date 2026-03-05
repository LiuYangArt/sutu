import { describe, expect, it } from 'vitest';
import {
  buildQualityCandidates,
  estimateDataUrlBytes,
  resolveConstrainedSize,
} from '@/utils/ai/imgInputPreprocess';

describe('imgInputPreprocess helpers', () => {
  it('constrains long edge to maxSize while keeping aspect ratio', () => {
    const resized = resolveConstrainedSize(4000, 2000, 2048);
    expect(resized.width).toBe(2048);
    expect(resized.height).toBe(1024);
  });

  it('returns original size when long edge is already within maxSize', () => {
    const resized = resolveConstrainedSize(1200, 900, 2048);
    expect(resized).toEqual({ width: 1200, height: 900 });
  });

  it('builds quality candidates with dedupe and descending safety chain', () => {
    expect(buildQualityCandidates(80)).toEqual([80, 70, 60]);
    expect(buildQualityCandidates(74)).toEqual([74, 80, 70, 60]);
  });

  it('estimates base64 payload bytes from data url', () => {
    const size = estimateDataUrlBytes('data:image/webp;base64,QUJDRA==');
    expect(size).toBe(4);
  });
});
