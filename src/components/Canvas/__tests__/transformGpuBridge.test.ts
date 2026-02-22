import { describe, expect, it } from 'vitest';
import { buildProjectiveGpuTransformParams } from '../transformGpuBridge';

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

describe('transformGpuBridge', () => {
  it('expands dirtyRect to cover source and destination bounds', () => {
    const canvas = createCanvas(128, 128);
    const transform = buildProjectiveGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session:layer-1',
      sourceCanvas: canvas,
      sourceBounds: { x: 16, y: 24, width: 32, height: 28 },
      quad: [
        { x: 56, y: 24 },
        { x: 88, y: 24 },
        { x: 88, y: 52 },
        { x: 56, y: 52 },
      ],
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: 128,
      canvasHeight: 128,
    });

    expect(transform).toBeTruthy();
    expect(transform?.dirtyRect).toEqual({
      left: 16,
      top: 24,
      right: 88,
      bottom: 52,
    });
  });
});
