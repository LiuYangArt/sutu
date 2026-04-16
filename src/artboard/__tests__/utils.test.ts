import { describe, expect, it } from 'vitest';
import {
  computeViewportForItemBounds,
  resolvePreviewDataUrl,
  syncTransformForResize,
} from '@/artboard/utils';

describe('artboard resize sync', () => {
  it('prefers flattened preview bytes over thumbnail bytes', () => {
    const previewUrl = resolvePreviewDataUrl({
      snapshot: {
        width: 100,
        height: 100,
        dpi: 72,
        layers: [],
        thumbnailPngBytes: [1, 2, 3],
        flattenedPngBytes: [4, 5, 6],
      },
      fallbackTitle: 'Preview',
      width: 100,
      height: 100,
    });

    expect(previewUrl).toBe('data:image/png;base64,BAUG');
  });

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

  it('keeps a small first canvas at 100% and centers it in the workspace', () => {
    const viewport = computeViewportForItemBounds({
      items: [
        {
          documentSize: { width: 400, height: 300, dpi: 72 },
          transform: { x: 0, y: 0, scale: 1 },
        },
      ],
      workspaceWidth: 1200,
      workspaceHeight: 900,
    });

    expect(viewport.scale).toBe(1);
    expect(viewport.offsetX).toBe(400);
    expect(viewport.offsetY).toBe(300);
  });

  it('fits a large first canvas fully into the workspace with padding', () => {
    const viewport = computeViewportForItemBounds({
      items: [
        {
          documentSize: { width: 2000, height: 1000, dpi: 72 },
          transform: { x: 0, y: 0, scale: 1 },
        },
      ],
      workspaceWidth: 1000,
      workspaceHeight: 700,
    });

    expect(viewport.scale).toBeCloseTo(0.46);
    expect(viewport.offsetX).toBeCloseTo(40);
    expect(viewport.offsetY).toBeCloseTo(120);
  });
});
