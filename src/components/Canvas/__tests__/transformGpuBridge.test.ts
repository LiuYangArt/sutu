import { describe, expect, it } from 'vitest';
import { createDefaultWarpStateFromQuad, createQuadFromBounds } from '../transformMath';
import {
  buildProjectiveGpuTransformParams,
  buildTranslationGpuTransformParams,
  buildWarpGpuTransformParams,
} from '../transformGpuBridge';

describe('transformGpuBridge', () => {
  it('builds translation params with inverse translation and move sampling settings', () => {
    const sourceCanvas = document.createElement('canvas');
    const baseLayerCanvas = document.createElement('canvas');
    sourceCanvas.width = baseLayerCanvas.width = 160;
    sourceCanvas.height = baseLayerCanvas.height = 120;

    const params = buildTranslationGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'move-1:layer-1',
      sourceCanvas,
      baseLayerCanvas,
      sourceTextureOrigin: [20, 24],
      sourceBounds: { x: 20, y: 24, width: 30, height: 18 },
      dx: 12,
      dy: -6,
      previousDx: 5,
      previousDy: 3,
      canvasWidth: 160,
      canvasHeight: 120,
    });

    expect(params).toMatchObject({
      layerId: 'layer-1',
      sourceId: 'move-1:layer-1',
      sourceCanvas,
      baseLayerCanvas,
      sourceTextureOrigin: [20, 24],
      useSelectionMask: true,
      sourceEdgePaddingPx: 0,
      clampSourceSamplingToBounds: false,
      moveSourceSelectionAndHole: true,
      sourceBounds: { left: 20, top: 24, right: 50, bottom: 42 },
      sourceBoundsSpace: 'canvas',
      quad: [32, 18, 62, 18, 62, 36, 32, 36],
      quality: 'preview',
    });
    expect(params?.cells).toEqual([
      {
        row: 0,
        col: 0,
        inverseMatrix: [1, 0, -12, 0, 1, 6, 0, 0, 1],
        destinationQuad: [32, 18, 62, 18, 62, 36, 32, 36],
      },
    ]);
  });

  it('covers source, previous destination, and current destination with 4px padding', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 80;

    const params = buildTranslationGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'move-2:layer-1',
      sourceCanvas: canvas,
      baseLayerCanvas: canvas,
      sourceBounds: { x: 30, y: 28, width: 20, height: 16 },
      dx: 24,
      dy: 14,
      previousDx: -12,
      previousDy: -8,
      canvasWidth: 100,
      canvasHeight: 80,
    });

    expect(params?.sourceTextureOrigin).toEqual([0, 0]);
    expect(params?.dirtyRect).toEqual({ left: 14, top: 16, right: 78, bottom: 62 });
  });

  it('keeps document-space source coordinates while locating a bounds-sized source texture', () => {
    const sourceCanvas = document.createElement('canvas');
    const baseLayerCanvas = document.createElement('canvas');
    sourceCanvas.width = 30;
    sourceCanvas.height = 18;
    baseLayerCanvas.width = 160;
    baseLayerCanvas.height = 120;

    const params = buildTranslationGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'move-local:layer-1',
      sourceCanvas,
      baseLayerCanvas,
      sourceTextureOrigin: [20, 24],
      sourceBounds: { x: 20, y: 24, width: 30, height: 18 },
      dx: 12,
      dy: -6,
      previousDx: 0,
      previousDy: 0,
      canvasWidth: 160,
      canvasHeight: 120,
    });

    expect(params?.sourceTextureOrigin).toEqual([20, 24]);
    expect(params?.moveSourceSelectionAndHole).toBe(true);
    expect(params?.sourceBounds).toEqual({ left: 20, top: 24, right: 50, bottom: 42 });
    expect(params?.sourceBoundsSpace).toBe('canvas');
    expect(params?.cells[0]?.inverseMatrix).toEqual([1, 0, -12, 0, 1, 6, 0, 0, 1]);
  });

  it('expands projective dirtyRect to cover source and destination bounds', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const sourceBounds = { x: 16, y: 24, width: 32, height: 28 };
    const quad = [
      { x: 56, y: 24 },
      { x: 88, y: 24 },
      { x: 88, y: 52 },
      { x: 56, y: 52 },
    ] as const;

    const params = buildProjectiveGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-0:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      quad,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });

    expect(params?.dirtyRect).toEqual({
      left: 16,
      top: 24,
      right: 88,
      bottom: 52,
    });
  });

  it('builds projective transform params as a single GPU cell', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 72;
    const sourceBounds = { x: 12, y: 10, width: 28, height: 24 };
    const quad = createQuadFromBounds(sourceBounds);

    const params = buildProjectiveGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-1:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      quad,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });

    expect(params).toBeTruthy();
    expect(params?.cells).toHaveLength(1);
    expect(params?.moveSourceSelectionAndHole).toBeUndefined();
    expect(params?.sourceBoundsSpace).toBe('canvas');
    expect(params?.sourceEdgePaddingPx).toBeCloseTo(0.5, 5);
    expect(params?.clampSourceSamplingToBounds).toBe(true);
  });

  it('builds warp transform params as multi-cell GPU payload', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 96;
    const sourceBounds = { x: 16, y: 14, width: 48, height: 36 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);
    warp.corners.tl.handleOut = {
      x: warp.corners.tl.handleOut.x + 18,
      y: warp.corners.tl.handleOut.y - 12,
    };
    warp.corners.tr.handleIn = {
      x: warp.corners.tr.handleIn.x - 16,
      y: warp.corners.tr.handleIn.y - 10,
    };

    const params = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-2:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      subdivisionsX: 6,
      subdivisionsY: 5,
    });

    expect(params).toBeTruthy();
    expect((params?.cells.length ?? 0) > 1).toBe(true);
    expect((params?.dirtyRect?.left ?? 0) <= sourceBounds.x).toBe(true);
    expect((params?.dirtyRect?.top ?? 0) <= sourceBounds.y).toBe(true);
    expect(params?.sourceEdgePaddingPx).toBeCloseTo(0.75, 5);
    expect(params?.clampSourceSamplingToBounds).toBe(true);
  });

  it('supports disabling source-bounds clamp for soft-irregular selection split', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 96;
    const sourceBounds = { x: 16, y: 14, width: 48, height: 36 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);

    const params = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-2-soft:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      sourceEdgePaddingPx: 0,
      clampSourceSamplingToBounds: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      subdivisionsX: 6,
      subdivisionsY: 5,
    });

    expect(params).toBeTruthy();
    expect(params?.sourceEdgePaddingPx).toBe(0);
    expect(params?.clampSourceSamplingToBounds).toBe(false);
  });

  it('keeps baseline warp preview subdivisions for low-curvature boundaries', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 120;
    const sourceBounds = { x: 20, y: 16, width: 80, height: 56 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);

    const params = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-3:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });

    const expectedPreviewSubdivisions = Math.round(32 / Math.SQRT2);
    expect(params?.cells.length).toBe(
      expectedPreviewSubdivisions * expectedPreviewSubdivisions * 2
    );
    expect(params?.cells.every((cell) => cell.destinationQuad[4] === cell.destinationQuad[6])).toBe(
      true
    );
    expect(params?.cells.every((cell) => cell.destinationQuad[5] === cell.destinationQuad[7])).toBe(
      true
    );
  });

  it('raises preview subdivisions when boundary curvature is high', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 160;
    const sourceBounds = { x: 28, y: 24, width: 96, height: 72 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);
    warp.corners.tr.handleOut = {
      x: warp.corners.tr.handleOut.x + 72,
      y: warp.corners.tr.handleOut.y + 8,
    };
    warp.corners.br.handleIn = {
      x: warp.corners.br.handleIn.x + 72,
      y: warp.corners.br.handleIn.y - 8,
    };

    const params = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-4:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });

    const baselineCells = Math.round(32 / Math.SQRT2) ** 2 * 2;
    const previewCellCap = 28 * 28 * 2;
    expect((params?.cells.length ?? 0) > baselineCells).toBe(true);
    expect((params?.cells.length ?? 0) <= previewCellCap).toBe(true);
  });

  it('supports lower preview subdivision cap for interactive bezier-handle drag', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 160;
    const sourceBounds = { x: 28, y: 24, width: 96, height: 72 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);
    warp.corners.tr.handleOut = {
      x: warp.corners.tr.handleOut.x + 72,
      y: warp.corners.tr.handleOut.y + 8,
    };
    warp.corners.br.handleIn = {
      x: warp.corners.br.handleIn.x + 72,
      y: warp.corners.br.handleIn.y - 8,
    };

    const defaultPreview = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-5-default:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });
    const fastPreview = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-5-fast:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
      previewMaxSubdivisions: 22,
    });

    expect((defaultPreview?.cells.length ?? 0) > 0).toBe(true);
    expect((fastPreview?.cells.length ?? 0) > 0).toBe(true);
    expect((fastPreview?.cells.length ?? 0) < (defaultPreview?.cells.length ?? 0)).toBe(true);
    expect((fastPreview?.cells.length ?? 0) <= 22 * 22 * 2).toBe(true);
  });

  it('keeps commit warp quality above preview cap for high-curvature boundaries', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 160;
    const sourceBounds = { x: 28, y: 24, width: 96, height: 72 };
    const quad = createQuadFromBounds(sourceBounds);
    const warp = createDefaultWarpStateFromQuad(quad);
    warp.corners.tr.handleOut = {
      x: warp.corners.tr.handleOut.x + 72,
      y: warp.corners.tr.handleOut.y + 8,
    };
    warp.corners.br.handleIn = {
      x: warp.corners.br.handleIn.x + 72,
      y: warp.corners.br.handleIn.y - 8,
    };

    const previewParams = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-5-preview:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'preview',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });
    const commitParams = buildWarpGpuTransformParams({
      layerId: 'layer-1',
      sourceId: 'session-5-commit:layer-1',
      sourceCanvas: canvas,
      sourceBounds,
      warp,
      useSelectionMask: false,
      quality: 'commit',
      canvasWidth: canvas.width,
      canvasHeight: canvas.height,
    });

    expect((previewParams?.cells.length ?? 0) > 0).toBe(true);
    expect((commitParams?.cells.length ?? 0) > (previewParams?.cells.length ?? 0)).toBe(true);
  });
});
