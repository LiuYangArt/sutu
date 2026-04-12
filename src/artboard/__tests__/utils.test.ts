import { describe, expect, it } from 'vitest';
import { syncTransformForResize } from '@/artboard/utils';

describe('artboard resize sync', () => {
  it('keeps the top-left anchor fixed when document size changes', () => {
    const transform = syncTransformForResize({
      transform: { x: 120, y: 80, scale: 1.5 },
      previousSize: { width: 400, height: 300 },
      nextSize: { width: 640, height: 480 },
      anchor: 'top-left',
    });

    expect(transform).toEqual({
      x: 120,
      y: 80,
      scale: 1.5,
    });
  });

  it('keeps the center anchor fixed when document size changes', () => {
    const transform = syncTransformForResize({
      transform: { x: 100, y: 50, scale: 2 },
      previousSize: { width: 200, height: 100 },
      nextSize: { width: 300, height: 140 },
      anchor: 'center',
    });

    expect(transform).toEqual({
      x: 0,
      y: 10,
      scale: 2,
    });
  });
});
