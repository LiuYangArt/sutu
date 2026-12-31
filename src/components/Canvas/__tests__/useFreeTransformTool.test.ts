import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  useFreeTransformTool,
  type FreeTransformGpuCommitPayload,
  type FreeTransformGpuPreviewPayload,
} from '../useFreeTransformTool';
import { computeQuadBounds, computeQuadCenter, evaluateWarpSurface } from '../transformMath';
import { transformSelectionMaskWarp } from '../warpRasterizer';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import {
  bindFloatingSelectionSession,
  peekFloatingSelectionSession,
  clearFloatingSelectionSession,
  hasFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { FloatingSelectionTransformHandoff } from '../moveTool/floatingSelectionTransformHandoff';
import {
  releaseFloatingSelectionTransformHandoff,
  restoreFloatingSelectionTransformHandoff,
} from '../moveTool/floatingSelectionTransformHandoff';

type MockedCanvasContext = CanvasRenderingContext2D | GPUCanvasContext | null;
type RectBounds = { x: number; y: number; width: number; height: number };

const mockCanvasPixels = new WeakMap<HTMLCanvasElement, ImageData>();

function cloneImageDataForTest(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

function getStoredCanvasImageData(
  canvas: HTMLCanvasElement,
  sx = 0,
  sy = 0,
  sw = Math.max(1, canvas.width),
  sh = Math.max(1, canvas.height)
): ImageData {
  const source =
    mockCanvasPixels.get(canvas) ??
    new ImageData(Math.max(1, canvas.width), Math.max(1, canvas.height));
  const out = new ImageData(Math.max(1, sw), Math.max(1, sh));
  for (let y = 0; y < out.height; y += 1) {
    const sourceY = sy + y;
    if (sourceY < 0 || sourceY >= source.height) continue;
    for (let x = 0; x < out.width; x += 1) {
      const sourceX = sx + x;
      if (sourceX < 0 || sourceX >= source.width) continue;
      const sourceIndex = (sourceY * source.width + sourceX) * 4;
      const outIndex = (y * out.width + x) * 4;
      out.data[outIndex] = source.data[sourceIndex] ?? 0;
      out.data[outIndex + 1] = source.data[sourceIndex + 1] ?? 0;
      out.data[outIndex + 2] = source.data[sourceIndex + 2] ?? 0;
      out.data[outIndex + 3] = source.data[sourceIndex + 3] ?? 0;
    }
  }
  return out;
}

function createImage(): ImageData {
  const image = new ImageData(8, 8);
  const i = (3 * image.width + 3) * 4;
  image.data[i] = 255;
  image.data[i + 1] = 128;
  image.data[i + 2] = 64;
  image.data[i + 3] = 255;
  return image;
}

function createOpaqueRectImage(
  width: number,
  height: number,
  bounds: { x: number; y: number; width: number; height: number }
): ImageData {
  const image = new ImageData(width, height);
  const right = Math.min(width, bounds.x + bounds.width);
  const bottom = Math.min(height, bounds.y + bounds.height);
  for (let y = Math.max(0, bounds.y); y < bottom; y += 1) {
    for (let x = Math.max(0, bounds.x); x < right; x += 1) {
      const index = (y * width + x) * 4;
      image.data[index] = 180;
      image.data[index + 1] = 140;
      image.data[index + 2] = 90;
      image.data[index + 3] = 255;
    }
  }
  return image;
}

function createPatternImage(width: number, height: number): ImageData {
  const image = new ImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      image.data[i] = (x * 31 + y * 13) % 256;
      image.data[i + 1] = (x * 17 + y * 29) % 256;
      image.data[i + 2] = (x * 11 + y * 7) % 256;
      image.data[i + 3] = 255;
    }
  }
  return image;
}

function createSoftRectSelectionMask(width: number, height: number, bounds: RectBounds): ImageData {
  const mask = new ImageData(width, height);
  const right = bounds.x + bounds.width - 1;
  const bottom = bounds.y + bounds.height - 1;
  for (let y = bounds.y; y <= bottom; y += 1) {
    for (let x = bounds.x; x <= right; x += 1) {
      const i = (y * width + x) * 4;
      const onEdge = x === bounds.x || x === right || y === bounds.y || y === bottom;
      const alpha = onEdge ? 128 : 255;
      mask.data[i] = 255;
      mask.data[i + 1] = 255;
      mask.data[i + 2] = 255;
      mask.data[i + 3] = alpha;
    }
  }
  return mask;
}

function createHardRectSelectionMask(width: number, height: number, bounds: RectBounds): ImageData {
  const mask = new ImageData(width, height);
  const right = bounds.x + bounds.width - 1;
  const bottom = bounds.y + bounds.height - 1;
  for (let y = bounds.y; y <= bottom; y += 1) {
    for (let x = bounds.x; x <= right; x += 1) {
      const i = (y * width + x) * 4;
      mask.data[i] = 255;
      mask.data[i + 1] = 255;
      mask.data[i + 2] = 255;
      mask.data[i + 3] = 255;
    }
  }
  return mask;
}

function applyRectSelectionSnapshot(args: {
  width: number;
  height: number;
  bounds: RectBounds;
  softEdge: boolean;
}): void {
  const { width, height, bounds, softEdge } = args;
  const selectionMask = softEdge
    ? createSoftRectSelectionMask(width, height, bounds)
    : createHardRectSelectionMask(width, height, bounds);
  useSelectionStore.getState().applySnapshot({
    hasSelection: true,
    selectionMask,
    selectionMaskPending: false,
    selectionPath: [
      [
        { x: bounds.x, y: bounds.y },
        { x: bounds.x + bounds.width, y: bounds.y },
        { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
        { x: bounds.x, y: bounds.y + bounds.height },
      ],
    ],
    bounds,
    marchingAntsOutline: null,
  });
}

function createSoftDiamondSelectionMask(
  width: number,
  height: number,
  bounds: RectBounds
): ImageData {
  const mask = new ImageData(width, height);
  const centerX = bounds.x + (bounds.width - 1) * 0.5;
  const centerY = bounds.y + (bounds.height - 1) * 0.5;
  const invHalfWidth = 1 / Math.max(1, bounds.width * 0.5);
  const invHalfHeight = 1 / Math.max(1, bounds.height * 0.5);
  for (let y = Math.max(0, bounds.y); y < Math.min(height, bounds.y + bounds.height); y += 1) {
    for (let x = Math.max(0, bounds.x); x < Math.min(width, bounds.x + bounds.width); x += 1) {
      const nx = Math.abs((x - centerX) * invHalfWidth);
      const ny = Math.abs((y - centerY) * invHalfHeight);
      const distance = nx + ny;
      if (distance > 1.08) continue;
      const softAlpha = distance >= 0.92 ? Math.max(0, Math.round((1.08 - distance) * 1600)) : 255;
      if (softAlpha <= 0) continue;
      const i = (y * width + x) * 4;
      mask.data[i] = 255;
      mask.data[i + 1] = 255;
      mask.data[i + 2] = 255;
      mask.data[i + 3] = softAlpha;
    }
  }
  return mask;
}

function applyLassoSelectionSnapshot(args: {
  width: number;
  height: number;
  bounds: RectBounds;
}): ImageData {
  const { width, height, bounds } = args;
  const selectionMask = createSoftDiamondSelectionMask(width, height, bounds);
  const centerX = bounds.x + bounds.width * 0.5;
  const centerY = bounds.y + bounds.height * 0.5;
  useSelectionStore.getState().applySnapshot({
    hasSelection: true,
    selectionMask,
    selectionMaskPending: false,
    selectionPath: [
      [
        { x: centerX, y: bounds.y },
        { x: bounds.x + bounds.width, y: centerY - 2 },
        { x: centerX + 2, y: bounds.y + bounds.height },
        { x: bounds.x, y: centerY + 1 },
      ],
    ],
    bounds,
    marchingAntsOutline: null,
  });
  return selectionMask;
}

function createSolidImage(
  width: number,
  height: number,
  rgba: [number, number, number, number]
): ImageData {
  const image = new ImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      image.data[i] = rgba[0];
      image.data[i + 1] = rgba[1];
      image.data[i + 2] = rgba[2];
      image.data[i + 3] = rgba[3];
    }
  }
  return image;
}

function hasPartialAlpha(image: ImageData): boolean {
  for (let i = 3; i < image.data.length; i += 4) {
    const alpha = image.data[i] ?? 0;
    if (alpha > 0 && alpha < 255) {
      return true;
    }
  }
  return false;
}

function minAlphaOnRow(image: ImageData, y: number, startX: number, endX: number): number {
  const clampedY = Math.max(0, Math.min(image.height - 1, y));
  const fromX = Math.max(0, Math.min(image.width - 1, startX));
  const toX = Math.max(fromX, Math.min(image.width - 1, endX));
  let minAlpha = 255;
  for (let x = fromX; x <= toX; x += 1) {
    const alpha = image.data[(clampedY * image.width + x) * 4 + 3] ?? 0;
    minAlpha = Math.min(minAlpha, alpha);
  }
  return minAlpha;
}

function countDifferentPixels(a: ImageData, b: ImageData): number {
  const length = Math.min(a.data.length, b.data.length);
  let diff = 0;
  for (let i = 0; i < length; i += 4) {
    if (
      (a.data[i] ?? 0) !== (b.data[i] ?? 0) ||
      (a.data[i + 1] ?? 0) !== (b.data[i + 1] ?? 0) ||
      (a.data[i + 2] ?? 0) !== (b.data[i + 2] ?? 0) ||
      (a.data[i + 3] ?? 0) !== (b.data[i + 3] ?? 0)
    ) {
      diff += 1;
    }
  }
  return diff;
}

function countDifferentPixelsOutsideMask(
  before: ImageData,
  after: ImageData,
  mask: ImageData
): number {
  const width = Math.min(before.width, after.width, mask.width);
  const height = Math.min(before.height, after.height, mask.height);
  let diff = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const beforeIdx = (y * before.width + x) * 4;
      const afterIdx = (y * after.width + x) * 4;
      const maskIdx = (y * mask.width + x) * 4;
      const maskAlpha = mask.data[maskIdx + 3] ?? 0;
      if (maskAlpha > 0) continue;
      if (
        (before.data[beforeIdx] ?? 0) !== (after.data[afterIdx] ?? 0) ||
        (before.data[beforeIdx + 1] ?? 0) !== (after.data[afterIdx + 1] ?? 0) ||
        (before.data[beforeIdx + 2] ?? 0) !== (after.data[afterIdx + 2] ?? 0) ||
        (before.data[beforeIdx + 3] ?? 0) !== (after.data[afterIdx + 3] ?? 0)
      ) {
        diff += 1;
      }
    }
  }
  return diff;
}

function setupToolHarness(args: {
  image: ImageData;
  width: number;
  height: number;
  gpuTransformPipelineV1Enabled?: boolean;
  gpuTransformWarpV1Enabled?: boolean;
  renderGpuTransformPreview?: (payload: FreeTransformGpuPreviewPayload) => boolean;
  commitGpuTransform?: (payload: FreeTransformGpuCommitPayload) => Promise<boolean>;
  clearGpuTransformPreview?: (sourceIds?: readonly string[]) => void;
  onGpuTransformFallback?: (reason: string, error?: unknown) => void;
  onBeforeCanvasMutation?: (reason?: string) => void;
  restoreFloatingSelectionSession?: (
    handoff: import('../moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
  renderFloatingSelectionSession?: (handoff: FloatingSelectionTransformHandoff) => boolean;
  releaseFloatingSelectionSession?: (handoff: FloatingSelectionTransformHandoff) => boolean;
}) {
  let currentImage = args.image;
  const setTool = vi.fn();
  const compositeAndRender = vi.fn();
  const markLayerDirty = vi.fn();
  const updateThumbnail = vi.fn();
  const renderer = {
    getLayerImageData: vi.fn(() => currentImage),
    setLayerImageData: vi.fn((_id: string, nextImage: ImageData) => {
      currentImage = nextImage;
    }),
  };
  const layerRendererRef = { current: renderer as unknown as LayerRenderer };

  useDocumentStore.setState({
    width: args.width,
    height: args.height,
    layers: [
      {
        id: 'layer-1',
        name: 'Layer 1',
        type: 'raster',
        visible: true,
        locked: false,
        opacity: 100,
        blendMode: 'normal',
        isBackground: false,
      },
    ],
    activeLayerId: 'layer-1',
    selectedLayerIds: ['layer-1'],
    layerSelectionAnchorId: 'layer-1',
  });

  const hook = renderHook(() =>
    useFreeTransformTool({
      currentTool: 'brush',
      setTool,
      activeLayerId: 'layer-1',
      selectedLayerIds: ['layer-1'],
      layers: useDocumentStore.getState().layers,
      width: args.width,
      height: args.height,
      scale: 1,
      layerRendererRef,
      gpuDisplayActive: true,
      onBeforeCanvasMutation: args.onBeforeCanvasMutation,
      compositeAndRender,
      markLayerDirty,
      updateThumbnail,
      gpuTransformPipelineV1Enabled: args.gpuTransformPipelineV1Enabled ?? false,
      gpuTransformWarpV1Enabled: args.gpuTransformWarpV1Enabled ?? false,
      renderGpuTransformPreview: args.renderGpuTransformPreview,
      commitGpuTransform: args.commitGpuTransform,
      clearGpuTransformPreview: args.clearGpuTransformPreview,
      onGpuTransformFallback: args.onGpuTransformFallback,
      restoreFloatingSelectionSession: args.restoreFloatingSelectionSession,
      renderFloatingSelectionSession: args.renderFloatingSelectionSession,
      releaseFloatingSelectionSession: args.releaseFloatingSelectionSession,
    })
  );

  return {
    ...hook,
    getCurrentImage: () => currentImage,
    renderer,
  };
}

function getTransformSessionOrThrow(result: ReturnType<typeof setupToolHarness>['result']) {
  const session = result.current.session;
  expect(session).toBeTruthy();
  if (!session) {
    throw new Error('Transform session should be active');
  }
  return session;
}

function openTransformSessionOrThrow(result: ReturnType<typeof setupToolHarness>['result']) {
  act(() => {
    expect(result.current.openSession()).toBe(true);
  });
  return getTransformSessionOrThrow(result);
}

function createMock2dCanvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const putImageData = (imageData: ImageData, dx = 0, dy = 0) => {
    const target =
      mockCanvasPixels.get(canvas) ??
      new ImageData(Math.max(1, canvas.width), Math.max(1, canvas.height));
    const next = cloneImageDataForTest(target);
    const offsetX = Math.trunc(dx);
    const offsetY = Math.trunc(dy);
    for (let y = 0; y < imageData.height; y += 1) {
      const targetY = offsetY + y;
      if (targetY < 0 || targetY >= next.height) continue;
      for (let x = 0; x < imageData.width; x += 1) {
        const targetX = offsetX + x;
        if (targetX < 0 || targetX >= next.width) continue;
        const sourceIndex = (y * imageData.width + x) * 4;
        const targetIndex = (targetY * next.width + targetX) * 4;
        next.data[targetIndex] = imageData.data[sourceIndex] ?? 0;
        next.data[targetIndex + 1] = imageData.data[sourceIndex + 1] ?? 0;
        next.data[targetIndex + 2] = imageData.data[sourceIndex + 2] ?? 0;
        next.data[targetIndex + 3] = imageData.data[sourceIndex + 3] ?? 0;
      }
    }
    mockCanvasPixels.set(canvas, next);
  };
  const clearRect = (x: number, y: number, width: number, height: number) => {
    const current = mockCanvasPixels.get(canvas);
    if (!current) return;
    const next = cloneImageDataForTest(current);
    const left = Math.max(0, Math.trunc(x));
    const top = Math.max(0, Math.trunc(y));
    const right = Math.min(next.width, Math.ceil(x + width));
    const bottom = Math.min(next.height, Math.ceil(y + height));
    for (let py = top; py < bottom; py += 1) {
      for (let px = left; px < right; px += 1) {
        const index = (py * next.width + px) * 4;
        next.data[index] = 0;
        next.data[index + 1] = 0;
        next.data[index + 2] = 0;
        next.data[index + 3] = 0;
      }
    }
    mockCanvasPixels.set(canvas, next);
  };
  const drawImage = (source: CanvasImageSource, dx = 0, dy = 0) => {
    if (!(source instanceof HTMLCanvasElement)) return;
    const sourceImage = mockCanvasPixels.get(source);
    if (!sourceImage) return;
    putImageData(sourceImage, dx, dy);
  };
  return {
    putImageData: vi.fn(putImageData),
    clearRect: vi.fn(clearRect),
    save: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    drawImage: vi.fn(drawImage),
    restore: vi.fn(),
    getImageData: vi.fn((sx = 0, sy = 0, sw = canvas.width, sh = canvas.height) =>
      getStoredCanvasImageData(canvas, sx, sy, sw, sh)
    ),
  } as unknown as CanvasRenderingContext2D;
}

function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: '2d',
  options?: CanvasRenderingContext2DSettings
): CanvasRenderingContext2D | null;
function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: 'webgpu',
  options?: GPUCanvasConfiguration
): GPUCanvasContext | null;
function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: string,
  options?: unknown
): MockedCanvasContext;
function mockCanvasGetContext(
  this: HTMLCanvasElement,
  contextId: string,
  options?: unknown
): MockedCanvasContext {
  void options;
  if (contextId !== '2d') return null;
  return createMock2dCanvasContext(this);
}

describe('useFreeTransformTool', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      mockCanvasGetContext as typeof HTMLCanvasElement.prototype.getContext
    );

    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
    useSelectionStore.getState().deselectAll();
    useDocumentStore.setState({
      width: 8,
      height: 8,
      layers: [
        {
          id: 'layer-1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          isBackground: false,
        },
      ],
      activeLayerId: 'layer-1',
      selectedLayerIds: ['layer-1'],
      layerSelectionAnchorId: 'layer-1',
    });
  });

  afterEach(() => {
    clearFloatingSelectionSession();
    vi.restoreAllMocks();
  });

  it('maintains local undo/redo without polluting document history before commit', async () => {
    const image = createImage();
    const { result } = setupToolHarness({ image, width: 8, height: 8 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 2, y: 2 });
      result.current.handleLocalUndo();
      result.current.handleLocalRedo();
    });

    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(result.current.isActive).toBe(true);

    let committed = false;

    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });

    expect(committed).toBe(true);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useHistoryStore.getState().undoStack[0]?.type).toBe('transform');
  });

  it('applies rotate 180 command around current pivot', () => {
    const image = createPatternImage(16, 16);
    const { result } = setupToolHarness({ image, width: 16, height: 16 });
    const start = openTransformSessionOrThrow(result);

    act(() => {
      result.current.rotateByDegrees(180);
    });

    const next = getTransformSessionOrThrow(result);

    start.quad.forEach((point, index) => {
      const rotated = next.quad[index];
      expect(rotated?.x).toBeCloseTo(start.pivot.x * 2 - point.x, 5);
      expect(rotated?.y).toBeCloseTo(start.pivot.y * 2 - point.y, 5);
    });
  });

  it('applies flip horizontal command around current pivot', () => {
    const image = createPatternImage(16, 16);
    const { result } = setupToolHarness({ image, width: 16, height: 16 });
    const start = openTransformSessionOrThrow(result);

    act(() => {
      result.current.flipHorizontal();
    });

    const next = getTransformSessionOrThrow(result);

    start.quad.forEach((point, index) => {
      const flipped = next.quad[index];
      expect(flipped?.x).toBeCloseTo(start.pivot.x * 2 - point.x, 5);
      expect(flipped?.y).toBeCloseTo(point.y, 5);
    });
  });

  it('applies flip vertical command around current pivot', () => {
    const image = createPatternImage(16, 16);
    const { result } = setupToolHarness({ image, width: 16, height: 16 });
    const start = openTransformSessionOrThrow(result);

    act(() => {
      result.current.flipVertical();
    });

    const next = getTransformSessionOrThrow(result);

    start.quad.forEach((point, index) => {
      const flipped = next.quad[index];
      expect(flipped?.x).toBeCloseTo(point.x, 5);
      expect(flipped?.y).toBeCloseTo(start.pivot.y * 2 - point.y, 5);
    });
  });

  it('uses GPU projective preview path when pipeline is enabled', () => {
    const image = createPatternImage(32, 32);
    const renderGpuTransformPreview = vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true);
    const { result, renderer } = setupToolHarness({
      image,
      width: 32,
      height: 32,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview,
      clearGpuTransformPreview: vi.fn(),
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    expect(renderGpuTransformPreview).toHaveBeenCalled();
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();

    const bounds = result.current.displayBounds;
    expect(bounds).toBeTruthy();
    if (!bounds) return;

    act(() => {
      result.current.updateProperties({ x: bounds.x + 1.25 });
    });

    expect(renderGpuTransformPreview).toHaveBeenCalledTimes(2);
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
  });

  it('uses GPU warp preview/commit path and keeps preview active until commit', async () => {
    const image = createPatternImage(72, 72);
    const renderGpuTransformPreview = vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true);
    const commitGpuTransform = vi.fn<[FreeTransformGpuCommitPayload], Promise<boolean>>(
      async () => {
        return true;
      }
    );
    const clearGpuTransformPreview = vi.fn();
    const { result } = setupToolHarness({
      image,
      width: 72,
      height: 72,
      gpuTransformPipelineV1Enabled: true,
      gpuTransformWarpV1Enabled: true,
      renderGpuTransformPreview,
      commitGpuTransform,
      clearGpuTransformPreview,
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const handle = result.current.session?.warp.corners.tl.handleOut;
    expect(handle).toBeTruthy();
    if (!handle) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 91,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: handle.x + 18, y: handle.y - 14 });
      result.current.handlePointerUp(91);
    });

    expect(renderGpuTransformPreview).toHaveBeenCalled();
    const hasWarpPreviewPayload = renderGpuTransformPreview.mock.calls.some((call) => {
      const transform = call[0]?.transforms[0];
      return (transform?.cells.length ?? 0) > 1;
    });
    expect(hasWarpPreviewPayload).toBe(true);
    expect(clearGpuTransformPreview).not.toHaveBeenCalled();

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });
    expect(committed).toBe(true);
    expect(commitGpuTransform).toHaveBeenCalled();
    const commitPayload = commitGpuTransform.mock.calls[0]?.[0];
    expect((commitPayload?.transform.cells.length ?? 0) > 1).toBe(true);
    expect(clearGpuTransformPreview).toHaveBeenCalled();
  });

  it('uses GPU preview for selected content with a local source canvas', () => {
    const width = 48;
    const height = 48;
    const selectionBounds = { x: 8, y: 10, width: 24, height: 22 };
    applyRectSelectionSnapshot({
      width,
      height,
      bounds: selectionBounds,
      softEdge: true,
    });
    const image = createPatternImage(width, height);
    const renderGpuTransformPreview = vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true);
    const { result, renderer } = setupToolHarness({
      image,
      width,
      height,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview,
      clearGpuTransformPreview: vi.fn(),
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    expect(renderGpuTransformPreview).toHaveBeenCalled();
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    const transform = renderGpuTransformPreview.mock.calls[0]?.[0].transforms[0];
    expect(transform?.useSelectionMask).toBe(false);
    expect(transform?.sourceTextureOrigin).toEqual([selectionBounds.x, selectionBounds.y]);
    expect(transform?.sourceCanvas?.width).toBe(selectionBounds.width);
    expect(transform?.sourceCanvas?.height).toBe(selectionBounds.height);
  });

  it('keeps selected pixels visible when CPU transform preview moves a selection', () => {
    const width = 64;
    const height = 64;
    applyLassoSelectionSnapshot({
      width,
      height,
      bounds: { x: 14, y: 10, width: 30, height: 34 },
    });
    const image = createPatternImage(width, height);
    const renderGpuTransformPreview = vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true);
    const { result, getCurrentImage } = setupToolHarness({
      image,
      width,
      height,
      gpuTransformPipelineV1Enabled: false,
      renderGpuTransformPreview,
      clearGpuTransformPreview: vi.fn(),
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });
    const bounds = result.current.displayBounds;
    expect(bounds).toBeTruthy();
    if (!bounds) return;

    act(() => {
      result.current.updateProperties({ x: bounds.x + 6, y: bounds.y + 4 });
    });

    expect(renderGpuTransformPreview).not.toHaveBeenCalled();
    expect(countDifferentPixels(getCurrentImage(), image)).toBeGreaterThan(0);
    expect(getCurrentImage().data.some((value, index) => index % 4 === 3 && value > 0)).toBe(true);
  });

  it('falls back to CPU preview when GPU projective preview fails', () => {
    const image = createPatternImage(24, 24);
    const fallbackSpy = vi.fn();
    const { result, renderer } = setupToolHarness({
      image,
      width: 24,
      height: 24,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => false),
      clearGpuTransformPreview: vi.fn(),
      onGpuTransformFallback: fallbackSpy,
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    expect(renderer.setLayerImageData).toHaveBeenCalled();
    expect(fallbackSpy).toHaveBeenCalled();
  });

  it('falls back to CPU commit when GPU commit reports success but pixels remain unchanged', async () => {
    const image = createPatternImage(48, 48);
    const original = new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
    const fallbackSpy = vi.fn();
    const renderGpuTransformPreview = vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true);
    const commitGpuTransform = vi.fn<[FreeTransformGpuCommitPayload], Promise<boolean>>(
      async () => true
    );
    const { result, renderer, getCurrentImage } = setupToolHarness({
      image,
      width: 48,
      height: 48,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview,
      commitGpuTransform,
      clearGpuTransformPreview: vi.fn(),
      onGpuTransformFallback: fallbackSpy,
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });
    const bounds = result.current.displayBounds;
    expect(bounds).toBeTruthy();
    if (!bounds) return;

    act(() => {
      result.current.updateProperties({
        x: bounds.x + 6.5,
        y: bounds.y + 3.25,
      });
    });
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });
    expect(committed).toBe(true);
    expect(commitGpuTransform).toHaveBeenCalledTimes(1);
    expect(renderer.setLayerImageData).toHaveBeenCalled();
    expect(countDifferentPixels(getCurrentImage(), original)).toBeGreaterThan(0);
    expect(
      fallbackSpy.mock.calls.some((call) => call[0] === 'gpu-transform-commit-noop-fallback')
    ).toBe(true);
  });

  it('keeps lasso no-op apply byte-identical and skips GPU commit path', async () => {
    const width = 64;
    const height = 64;
    const image = createPatternImage(width, height);
    applyLassoSelectionSnapshot({
      width,
      height,
      bounds: { x: 15, y: 12, width: 28, height: 32 },
    });
    const expectedImage = new ImageData(new Uint8ClampedArray(image.data), width, height);
    const expectedSelectionMask = useSelectionStore.getState().selectionMask;
    expect(expectedSelectionMask).toBeTruthy();
    if (!expectedSelectionMask) return;
    const expectedSelectionMaskData = new Uint8ClampedArray(expectedSelectionMask.data);
    const renderGpuTransformPreview = vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true);
    const commitGpuTransform = vi.fn<[FreeTransformGpuCommitPayload], Promise<boolean>>(
      async () => true
    );
    const { result, getCurrentImage } = setupToolHarness({
      image,
      width,
      height,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview,
      commitGpuTransform,
      clearGpuTransformPreview: vi.fn(),
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });

    expect(committed).toBe(true);
    expect(commitGpuTransform).not.toHaveBeenCalled();
    expect(getCurrentImage().data).toEqual(expectedImage.data);
    const nextSelectionMask = useSelectionStore.getState().selectionMask;
    expect(nextSelectionMask).toBeTruthy();
    if (!nextSelectionMask) return;
    expect(nextSelectionMask.data).toEqual(expectedSelectionMaskData);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it('does not anchor existing floating move before free transform takes selection ownership', () => {
    const image = createOpaqueRectImage(16, 16, { x: 2, y: 2, width: 6, height: 6 });
    applyRectSelectionSnapshot({
      width: 16,
      height: 16,
      bounds: { x: 2, y: 2, width: 6, height: 6 },
      softEdge: false,
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 6;
    floatingCanvas.height = 6;
    upsertFloatingSelectionSession({
      sessionId: 'floating-before-transform',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 2, y: 2, width: 6, height: 6 },
      mask: new ImageData(6, 6),
      floatingCanvas,
      offsetX: 3,
      offsetY: 1,
      canvasWidth: 16,
      canvasHeight: 16,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'move-entry',
    });
    const onBeforeCanvasMutation = vi.fn(() => clearFloatingSelectionSession());
    const { result } = setupToolHarness({
      image,
      width: 16,
      height: 16,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      onBeforeCanvasMutation,
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    expect(onBeforeCanvasMutation).not.toHaveBeenCalled();
  });

  it('restores the same pending move transaction when transform is cancelled', () => {
    const image = createOpaqueRectImage(16, 16, { x: 2, y: 2, width: 6, height: 6 });
    applyRectSelectionSnapshot({
      width: 16,
      height: 16,
      bounds: { x: 2, y: 2, width: 6, height: 6 },
      softEdge: false,
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 6;
    floatingCanvas.height = 6;
    upsertFloatingSelectionSession({
      sessionId: 'handoff-cancel',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 2, y: 2, width: 6, height: 6 },
      mask: new ImageData(6, 6),
      floatingCanvas,
      offsetX: 3,
      offsetY: 1,
      canvasWidth: 16,
      canvasHeight: 16,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'move-history-cancel',
    });
    const restore = vi.fn(() => true);
    const render = vi.fn(() => true);
    const release = vi.fn(
      (
        handoff: import('../moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
      ) => releaseFloatingSelectionTransformHandoff(handoff)
    );
    const { result } = setupToolHarness({
      image,
      width: 16,
      height: 16,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      restoreFloatingSelectionSession: restore,
      renderFloatingSelectionSession: render,
      releaseFloatingSelectionSession: release,
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });
    expect(result.current.displayBounds).toMatchObject({ x: 5, y: 3, width: 6, height: 6 });

    act(() => {
      expect(result.current.cancelSession({ restorePreviousTool: false })).toBe(true);
    });

    expect(restore).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'handoff-cancel',
        sourceId: null,
        offsetX: 3,
        offsetY: 1,
      })
    );
    expect(release).not.toHaveBeenCalled();
    expect(peekFloatingSelectionSession()?.sessionId).toBe('handoff-cancel');
    expect(peekFloatingSelectionSession()?.historyEntryId).toBe('move-history-cancel');
  });

  it('restores a handed-off move when the transform hook unmounts', () => {
    const image = createPatternImage(32, 32);
    applyLassoSelectionSnapshot({
      width: 32,
      height: 32,
      bounds: { x: 6, y: 7, width: 12, height: 10 },
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 12;
    floatingCanvas.height = 10;
    upsertFloatingSelectionSession({
      sessionId: 'handoff-unmount',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 6, y: 7, width: 12, height: 10 },
      mask: new ImageData(12, 10),
      floatingCanvas,
      offsetX: 4,
      offsetY: 3,
      canvasWidth: 32,
      canvasHeight: 32,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'unmount-history',
    });
    const restore = vi.fn((handoff: FloatingSelectionTransformHandoff) =>
      restoreFloatingSelectionTransformHandoff(handoff)
    );
    const { result, unmount } = setupToolHarness({
      image,
      width: 32,
      height: 32,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      restoreFloatingSelectionSession: restore,
      renderFloatingSelectionSession: vi.fn(() => true),
    });
    act(() => expect(result.current.openSession()).toBe(true));
    unmount();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(peekFloatingSelectionSession()).toMatchObject({
      sessionId: 'handoff-unmount',
      historyEntryId: 'unmount-history',
      offsetX: 4,
      offsetY: 3,
    });
  });

  it('commits a handed-off move as one transform history entry and releases ownership', async () => {
    const image = createOpaqueRectImage(16, 16, { x: 2, y: 2, width: 6, height: 6 });
    const beforeMoveImage = createOpaqueRectImage(16, 16, { x: 1, y: 1, width: 4, height: 4 });
    applyRectSelectionSnapshot({
      width: 16,
      height: 16,
      bounds: { x: 2, y: 2, width: 6, height: 6 },
      softEdge: false,
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 6;
    floatingCanvas.height = 6;
    upsertFloatingSelectionSession({
      sessionId: 'handoff-apply',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 2, y: 2, width: 6, height: 6 },
      mask: new ImageData(6, 6),
      floatingCanvas,
      sourceId: 'move-source-apply',
      offsetX: 3,
      offsetY: 1,
      canvasWidth: 16,
      canvasHeight: 16,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'move-history-apply',
      historySnapshotMode: 'gpu',
    });
    const commitGpuTransform = vi.fn(async () => true);
    const selectionMaskAtEntry = useSelectionStore.getState().selectionMask;
    const release = vi.fn((handoff: FloatingSelectionTransformHandoff) =>
      releaseFloatingSelectionTransformHandoff(handoff)
    );
    const { result } = setupToolHarness({
      image,
      width: 16,
      height: 16,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      commitGpuTransform,
      clearGpuTransformPreview: vi.fn(),
      releaseFloatingSelectionSession: release,
    });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 6 });
    });
    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });

    expect(committed).toBe(true);
    expect(commitGpuTransform).toHaveBeenCalledWith(
      expect.objectContaining({
        historyEntryId: 'move-history-apply',
        borrowedSourceId: 'move-source-apply',
        selectionMask: selectionMaskAtEntry,
        finalizeHistoryEntry: true,
      })
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(peekFloatingSelectionSession()).toBeNull();
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useHistoryStore.getState().undoStack[0]?.type).toBe('transform');
    expect(useHistoryStore.getState().undoStack[0]).toMatchObject({
      entryId: 'move-history-apply',
      snapshotMode: 'gpu',
    });
    const historyEntry = useHistoryStore.getState().undoStack[0];
    expect(historyEntry?.type).toBe('transform');
    if (historyEntry?.type === 'transform') {
      expect(historyEntry.layers[0]?.beforeImage).toBeDefined();
      expect(historyEntry.layers[0]?.beforeImage!.data).not.toEqual(beforeMoveImage.data);
    }
  });

  it('restores a sourceId-null handoff when GPU commit fails without CPU splitting', async () => {
    const width = 64;
    const height = 64;
    const image = createPatternImage(width, height);
    applyLassoSelectionSnapshot({
      width,
      height,
      bounds: { x: 12, y: 10, width: 28, height: 30 },
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 28;
    floatingCanvas.height = 30;
    upsertFloatingSelectionSession({
      sessionId: 'handoff-null-source',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 12, y: 10, width: 28, height: 30 },
      mask: new ImageData(28, 30),
      floatingCanvas,
      sourceId: null,
      offsetX: 8,
      offsetY: 5,
      canvasWidth: width,
      canvasHeight: height,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'null-source-history',
    });
    const restore = vi.fn((handoff: FloatingSelectionTransformHandoff) =>
      restoreFloatingSelectionTransformHandoff(handoff)
    );
    const { result, renderer } = setupToolHarness({
      image,
      width,
      height,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      commitGpuTransform: vi.fn(async () => false),
      clearGpuTransformPreview: vi.fn(),
      restoreFloatingSelectionSession: restore,
      renderFloatingSelectionSession: vi.fn(() => true),
    });
    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 30 });
    });
    await act(async () => {
      await expect(result.current.commitSession({ restorePreviousTool: false })).resolves.toBe(
        false
      );
    });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(renderer.setLayerImageData).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(peekFloatingSelectionSession()).toMatchObject({
      sessionId: 'handoff-null-source',
      sourceId: null,
      historyEntryId: 'null-source-history',
      offsetX: 8,
      offsetY: 5,
    });
  });

  it('coalesces concurrent apply calls into one GPU commit', async () => {
    const image = createPatternImage(32, 32);
    let finishCommit: ((value: boolean) => void) | null = null;
    const commitGpuTransform = vi.fn(
      () => new Promise<boolean>((resolve) => (finishCommit = resolve))
    );
    const { result } = setupToolHarness({
      image,
      width: 32,
      height: 32,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      commitGpuTransform,
      clearGpuTransformPreview: vi.fn(),
    });
    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 2 });
    });
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.commitSession({ restorePreviousTool: false });
      second = result.current.commitSession({ restorePreviousTool: false });
    });
    expect(second).toBe(first);
    expect(result.current.cancelSession({ restorePreviousTool: false })).toBe(false);
    await act(async () => finishCommit?.(true));
    await expect(first).resolves.toBe(true);
    expect(commitGpuTransform).toHaveBeenCalledTimes(1);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it('contains GPU commit exceptions without rejecting the caller', async () => {
    const image = createPatternImage(32, 32);
    const fallback = vi.fn();
    const commitGpuTransform = vi.fn(async () => {
      throw new Error('device lost');
    });
    const { result } = setupToolHarness({
      image,
      width: 32,
      height: 32,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      commitGpuTransform,
      clearGpuTransformPreview: vi.fn(),
      onGpuTransformFallback: fallback,
    });
    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 2 });
    });
    await expect(result.current.commitSession({ restorePreviousTool: false })).resolves.toBe(false);
    expect(fallback).toHaveBeenCalledWith('gpu-transform-commit-exception', expect.any(Error));
    expect(result.current.isActive).toBe(true);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
  });

  it('does not restore or retry after cleanup fails beyond the commit point', async () => {
    const image = createOpaqueRectImage(16, 16, { x: 2, y: 2, width: 6, height: 6 });
    applyRectSelectionSnapshot({
      width: 16,
      height: 16,
      bounds: { x: 2, y: 2, width: 6, height: 6 },
      softEdge: false,
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 6;
    floatingCanvas.height = 6;
    upsertFloatingSelectionSession({
      sessionId: 'post-commit-cleanup',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 2, y: 2, width: 6, height: 6 },
      mask: new ImageData(6, 6),
      floatingCanvas,
      offsetX: 3,
      offsetY: 1,
      canvasWidth: 16,
      canvasHeight: 16,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'post-commit-history',
    });
    const restore = vi.fn(() => true);
    const release = vi.fn(() => {
      throw new Error('cleanup failed');
    });
    const fallback = vi.fn();
    const { result } = setupToolHarness({
      image,
      width: 16,
      height: 16,
      gpuTransformPipelineV1Enabled: true,
      renderGpuTransformPreview: vi.fn(() => true),
      commitGpuTransform: vi.fn(async () => true),
      clearGpuTransformPreview: vi.fn(),
      restoreFloatingSelectionSession: restore,
      renderFloatingSelectionSession: vi.fn(() => true),
      releaseFloatingSelectionSession: release,
      onGpuTransformFallback: fallback,
    });
    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 6 });
    });
    await act(async () => {
      await expect(result.current.commitSession({ restorePreviousTool: false })).resolves.toBe(
        true
      );
    });
    expect(restore).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(result.current.isActive).toBe(false);
    expect(fallback).toHaveBeenCalledWith('gpu-transform-commit-exception', expect.any(Error));
  });

  it('writes shared floating session after transform commit with selection', async () => {
    const width = 24;
    const height = 24;
    const image = createPatternImage(width, height);
    const selectionBounds = { x: 6, y: 5, width: 10, height: 11 };
    const selectionMask = createSoftRectSelectionMask(width, height, selectionBounds);

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: selectionBounds.x, y: selectionBounds.y },
          { x: selectionBounds.x + selectionBounds.width, y: selectionBounds.y },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y + selectionBounds.height,
          },
          { x: selectionBounds.x, y: selectionBounds.y + selectionBounds.height },
        ],
      ],
      bounds: selectionBounds,
      marchingAntsOutline: null,
    });

    const { result } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.updateProperties({ x: 6 });
    });

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });
    expect(committed).toBe(true);
    expect(hasFloatingSelectionSession()).toBe(true);

    const currentMask = useSelectionStore.getState().selectionMask;
    expect(currentMask).toBeTruthy();
    if (!currentMask) return;
    const handle = peekFloatingSelectionSession();
    expect(handle).toBeTruthy();
    if (!handle) return;
    const sharedSession = bindFloatingSelectionSession({
      sessionId: handle.sessionId,
      layerId: 'layer-1',
      revision: useSelectionStore.getState().selectionMaskBuildId,
    });
    expect(sharedSession).toBeTruthy();
  });

  it('keeps transform shared session pixel-equivalent to committed layer output', async () => {
    const width = 64;
    const height = 64;
    const image = createPatternImage(width, height);
    const selectionBounds = { x: 10, y: 12, width: 24, height: 20 };
    const selectionMask = createSoftRectSelectionMask(width, height, selectionBounds);

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: selectionBounds.x, y: selectionBounds.y },
          { x: selectionBounds.x + selectionBounds.width, y: selectionBounds.y },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y + selectionBounds.height,
          },
          { x: selectionBounds.x, y: selectionBounds.y + selectionBounds.height },
        ],
      ],
      bounds: selectionBounds,
      marchingAntsOutline: null,
    });

    const { result, getCurrentImage } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });
    const currentBounds = result.current.displayBounds;
    expect(currentBounds).toBeTruthy();
    if (!currentBounds) return;

    act(() => {
      result.current.updateProperties({
        x: currentBounds.x + 1.25,
        y: currentBounds.y + 0.35,
      });
    });

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });
    expect(committed).toBe(true);

    const committedImage = getCurrentImage();
    const committedMask = useSelectionStore.getState().selectionMask;
    expect(committedMask).toBeTruthy();
    if (!committedMask) return;
    const handle = peekFloatingSelectionSession();
    expect(handle).toBeTruthy();
    if (!handle) return;
    const sharedSession = bindFloatingSelectionSession({
      sessionId: handle.sessionId,
      layerId: 'layer-1',
      revision: useSelectionStore.getState().selectionMaskBuildId,
    });
    expect(sharedSession).toBeTruthy();
    if (!sharedSession) return;
    expect(sharedSession.sourceBounds).toEqual(useSelectionStore.getState().bounds);
    expect(sharedSession.mask.width).toBe(Math.ceil(sharedSession.sourceBounds.width));
    expect(sharedSession.mask.height).toBe(Math.ceil(sharedSession.sourceBounds.height));
    expect(sharedSession.floatingCanvas.width).toBe(sharedSession.mask.width);
    expect(sharedSession.floatingCanvas.height).toBe(sharedSession.mask.height);
    expect(sharedSession.canvasWidth).toBe(committedImage.width);
    expect(sharedSession.canvasHeight).toBe(committedImage.height);
  });

  it('auto-commits on active-layer change even when render callbacks rebind', async () => {
    const width = 48;
    const height = 48;
    const original = createPatternImage(width, height);
    const originalSnapshot = new ImageData(new Uint8ClampedArray(original.data), width, height);
    let currentImage = original;

    const setTool = vi.fn();
    const compositeAndRenderA = vi.fn();
    const compositeAndRenderB = vi.fn();
    const markLayerDirtyA = vi.fn();
    const markLayerDirtyB = vi.fn();
    const updateThumbnail = vi.fn();
    const renderer = {
      getLayerImageData: vi.fn(() => currentImage),
      setLayerImageData: vi.fn((_id: string, nextImage: ImageData) => {
        currentImage = nextImage;
      }),
    };
    const layerRendererRef = { current: renderer as unknown as LayerRenderer };

    const layers = [
      {
        id: 'layer-1',
        name: 'Layer 1',
        type: 'raster' as const,
        visible: true,
        locked: false,
        opacity: 100,
        blendMode: 'normal' as const,
        isBackground: false,
      },
      {
        id: 'layer-2',
        name: 'Layer 2',
        type: 'raster' as const,
        visible: true,
        locked: false,
        opacity: 100,
        blendMode: 'normal' as const,
        isBackground: false,
      },
    ];

    type HarnessProps = {
      currentTool: 'brush' | 'transform';
      activeLayerId: string;
      selectedLayerIds: string[];
      compositeAndRender: () => void;
      markLayerDirty: (layerIds?: string | string[]) => void;
    };

    const initialProps: HarnessProps = {
      currentTool: 'brush',
      activeLayerId: 'layer-1',
      selectedLayerIds: ['layer-1'],
      compositeAndRender: compositeAndRenderA,
      markLayerDirty: markLayerDirtyA,
    };

    const { result, rerender } = renderHook(
      (props: HarnessProps) =>
        useFreeTransformTool({
          currentTool: props.currentTool,
          setTool,
          activeLayerId: props.activeLayerId,
          selectedLayerIds: props.selectedLayerIds,
          layers,
          width,
          height,
          scale: 1,
          layerRendererRef,
          gpuDisplayActive: true,
          compositeAndRender: props.compositeAndRender,
          markLayerDirty: props.markLayerDirty,
          updateThumbnail,
        }),
      {
        initialProps,
      }
    );

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });
    expect(setTool).toHaveBeenCalledWith('transform');

    rerender({
      currentTool: 'transform',
      activeLayerId: 'layer-1',
      selectedLayerIds: ['layer-1'],
      compositeAndRender: compositeAndRenderA,
      markLayerDirty: markLayerDirtyA,
    });

    const currentBounds = result.current.displayBounds;
    expect(currentBounds).toBeTruthy();
    if (!currentBounds) return;

    act(() => {
      result.current.updateProperties({ x: currentBounds.x + 3.25, y: currentBounds.y + 1.1 });
    });
    expect(countDifferentPixels(currentImage, originalSnapshot)).toBeGreaterThan(0);

    await act(async () => {
      rerender({
        currentTool: 'transform',
        activeLayerId: 'layer-2',
        selectedLayerIds: ['layer-2'],
        compositeAndRender: compositeAndRenderB,
        markLayerDirty: markLayerDirtyB,
      });
      await Promise.resolve();
    });

    expect(result.current.isActive).toBe(false);
    expect(countDifferentPixels(currentImage, originalSnapshot)).toBeGreaterThan(0);
  });

  it('keeps pixels unchanged when opening transform session with existing soft-edge selection', () => {
    const width = 24;
    const height = 24;
    const image = createPatternImage(width, height);
    const before = new Uint8ClampedArray(image.data);
    const selectionBounds = { x: 6, y: 5, width: 10, height: 11 };
    const selectionMask = createSoftRectSelectionMask(width, height, selectionBounds);

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: selectionBounds.x, y: selectionBounds.y },
          { x: selectionBounds.x + selectionBounds.width, y: selectionBounds.y },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y + selectionBounds.height,
          },
          { x: selectionBounds.x, y: selectionBounds.y + selectionBounds.height },
        ],
      ],
      bounds: selectionBounds,
      marchingAntsOutline: null,
    });

    const { result, getCurrentImage } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    expect(Array.from(getCurrentImage().data)).toEqual(Array.from(before));
  });

  it('source-over composites transformed floating selection over base without hollow seam', () => {
    const width = 40;
    const height = 40;
    const image = createSolidImage(width, height, [90, 160, 80, 255]);
    const selectionBounds = { x: 10, y: 10, width: 12, height: 12 };
    const selectionMask = createSoftRectSelectionMask(width, height, selectionBounds);

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: selectionBounds.x, y: selectionBounds.y },
          { x: selectionBounds.x + selectionBounds.width, y: selectionBounds.y },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y + selectionBounds.height,
          },
          { x: selectionBounds.x, y: selectionBounds.y + selectionBounds.height },
        ],
      ],
      bounds: selectionBounds,
      marchingAntsOutline: null,
    });

    const { result, getCurrentImage } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const currentBounds = result.current.displayBounds;
    expect(currentBounds).toBeTruthy();
    if (!currentBounds) return;

    act(() => {
      result.current.updateProperties({ x: currentBounds.x + 0.1 });
    });

    const probeX = selectionBounds.x + 2;
    const probeY = selectionBounds.y;
    const probeIndex = (probeY * width + probeX) * 4 + 3;
    const probeAlpha = getCurrentImage().data[probeIndex] ?? 0;
    expect(probeAlpha).toBeGreaterThanOrEqual(150);
  });

  it('keeps bottom edge opaque when only top edge is skewed for hard-rect selection', () => {
    const width = 120;
    const height = 100;
    const image = createSolidImage(width, height, [230, 230, 230, 255]);
    const selectionBounds = { x: 24, y: 20, width: 48, height: 36 };
    const selectionMask = createHardRectSelectionMask(width, height, selectionBounds);

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: selectionBounds.x, y: selectionBounds.y },
          { x: selectionBounds.x + selectionBounds.width, y: selectionBounds.y },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y + selectionBounds.height,
          },
          { x: selectionBounds.x, y: selectionBounds.y + selectionBounds.height },
        ],
      ],
      bounds: selectionBounds,
      marchingAntsOutline: null,
    });

    const { result, getCurrentImage } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    expect(startQuad).toBeTruthy();
    if (!startQuad) return;
    const topMid = {
      x: (startQuad[0]!.x + startQuad[1]!.x) * 0.5,
      y: (startQuad[0]!.y + startQuad[1]!.y) * 0.5,
    };

    act(() => {
      expect(
        result.current.handlePointerDown(topMid, {
          pointerId: 4,
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: topMid.x + 18, y: topMid.y });
      result.current.handlePointerUp(4);
    });

    const after = getCurrentImage();
    const probeY = selectionBounds.y + selectionBounds.height - 1;
    const probeX = selectionBounds.x + Math.floor(selectionBounds.width * 0.5);
    const probeIndex = (probeY * width + probeX) * 4 + 3;
    const probeAlpha = after.data[probeIndex] ?? 0;

    expect(probeAlpha).toBeGreaterThanOrEqual(250);
  });

  it('normalizes axis-aligned rect selection mask to avoid bottom seam during skew', () => {
    const width = 120;
    const height = 100;
    const image = createSolidImage(width, height, [230, 230, 230, 255]);
    const selectionBounds = { x: 24, y: 20, width: 48, height: 36 };
    const selectionMask = createSoftRectSelectionMask(width, height, selectionBounds);

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: selectionBounds.x, y: selectionBounds.y, type: 'polygonal' },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y,
            type: 'polygonal',
          },
          {
            x: selectionBounds.x + selectionBounds.width,
            y: selectionBounds.y + selectionBounds.height,
            type: 'polygonal',
          },
          {
            x: selectionBounds.x,
            y: selectionBounds.y + selectionBounds.height,
            type: 'polygonal',
          },
          { x: selectionBounds.x, y: selectionBounds.y, type: 'polygonal' },
        ],
      ],
      bounds: selectionBounds,
      marchingAntsOutline: null,
    });

    const { result, getCurrentImage } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    expect(startQuad).toBeTruthy();
    if (!startQuad) return;
    const topMid = {
      x: (startQuad[0]!.x + startQuad[1]!.x) * 0.5,
      y: (startQuad[0]!.y + startQuad[1]!.y) * 0.5,
    };

    act(() => {
      expect(
        result.current.handlePointerDown(topMid, {
          pointerId: 9,
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: topMid.x + 18, y: topMid.y });
      result.current.handlePointerUp(9);
    });

    const after = getCurrentImage();
    const probeY = selectionBounds.y + selectionBounds.height - 1;
    const probeX = selectionBounds.x + Math.floor(selectionBounds.width * 0.5);
    const probeIndex = (probeY * width + probeX) * 4 + 3;
    const probeAlpha = after.data[probeIndex] ?? 0;
    expect(probeAlpha).toBeGreaterThanOrEqual(250);
  });

  it('derives source bounds from selection mask coverage instead of path bounds', () => {
    const width = 32;
    const height = 24;
    const image = createSolidImage(width, height, [200, 200, 200, 255]);
    const selectionMask = new ImageData(width, height);
    for (let y = 6; y <= 16; y += 1) {
      for (let x = 8; x <= 18; x += 1) {
        const i = (y * width + x) * 4;
        selectionMask.data[i] = 255;
        selectionMask.data[i + 1] = 255;
        selectionMask.data[i + 2] = 255;
        selectionMask.data[i + 3] = 255;
      }
    }

    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 8, y: 6 },
          { x: 18, y: 6 },
          { x: 18, y: 16 },
          { x: 8, y: 16 },
        ],
      ],
      bounds: { x: 8, y: 6, width: 10, height: 10 },
      marchingAntsOutline: null,
    });

    const { result } = setupToolHarness({ image, width, height });
    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    expect(result.current.session?.sourceBounds).toEqual({
      x: 8,
      y: 6,
      width: 11,
      height: 11,
    });
  });

  it('allows free skew for ctrl/cmd + edge midpoint drag', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    expect(startQuad).toBeTruthy();
    if (!startQuad) return;
    const topMid = {
      x: (startQuad[0]!.x + startQuad[1]!.x) * 0.5,
      y: (startQuad[0]!.y + startQuad[1]!.y) * 0.5,
    };

    act(() => {
      expect(
        result.current.handlePointerDown(topMid, {
          pointerId: 1,
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: topMid.x + 12, y: topMid.y + 7 });
      result.current.handlePointerUp(1);
    });

    const quad = result.current.session?.quad;
    expect(quad).toBeTruthy();
    if (!quad) return;

    expect(quad[0]?.x).toBeCloseTo((startQuad[0]?.x ?? 0) + 12, 4);
    expect(quad[0]?.y).toBeCloseTo((startQuad[0]?.y ?? 0) + 7, 4);
    expect(quad[1]?.x).toBeCloseTo((startQuad[1]?.x ?? 0) + 12, 4);
    expect(quad[1]?.y).toBeCloseTo((startQuad[1]?.y ?? 0) + 7, 4);
    expect(quad[2]?.x).toBeCloseTo(startQuad[2]?.x ?? 0, 4);
    expect(quad[2]?.y).toBeCloseTo(startQuad[2]?.y ?? 0, 4);
    expect(quad[3]?.x).toBeCloseTo(startQuad[3]?.x ?? 0, 4);
    expect(quad[3]?.y).toBeCloseTo(startQuad[3]?.y ?? 0, 4);
  });

  it('keeps constrained skew for ctrl/cmd+shift + edge midpoint drag', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    expect(startQuad).toBeTruthy();
    if (!startQuad) return;
    const topMid = {
      x: (startQuad[0]!.x + startQuad[1]!.x) * 0.5,
      y: (startQuad[0]!.y + startQuad[1]!.y) * 0.5,
    };

    act(() => {
      expect(
        result.current.handlePointerDown(topMid, {
          pointerId: 2,
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: topMid.x + 12, y: topMid.y + 7 });
      result.current.handlePointerUp(2);
    });

    const quad = result.current.session?.quad;
    expect(quad).toBeTruthy();
    if (!quad) return;

    expect(quad[0]?.x).toBeCloseTo((startQuad[0]?.x ?? 0) + 12, 4);
    expect(quad[0]?.y).toBeCloseTo(startQuad[0]?.y ?? 0, 4);
    expect(quad[1]?.x).toBeCloseTo((startQuad[1]?.x ?? 0) + 12, 4);
    expect(quad[1]?.y).toBeCloseTo(startQuad[1]?.y ?? 0, 4);
  });

  it('keeps proportional scale anchor stable after axis is chosen on first move', () => {
    const image = createOpaqueRectImage(180, 120, { x: 20, y: 20, width: 90, height: 50 });
    const { result } = setupToolHarness({ image, width: 180, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    expect(startQuad).toBeTruthy();
    if (!startQuad) return;

    const baseBounds = computeQuadBounds(startQuad);
    const cornerBr = startQuad[2];
    expect(cornerBr).toBeTruthy();
    if (!cornerBr) return;

    const move1 = { x: cornerBr.x + 18, y: cornerBr.y + 8 };
    const move2 = { x: cornerBr.x + 19, y: cornerBr.y + 46 };

    act(() => {
      expect(
        result.current.handlePointerDown(cornerBr, {
          pointerId: 28,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove(move1);
      result.current.handlePointerMove(move2);
      result.current.handlePointerUp(28);
    });

    const nextQuad = result.current.session?.quad;
    expect(nextQuad).toBeTruthy();
    if (!nextQuad) return;
    const nextBounds = computeQuadBounds(nextQuad);
    const expectedWidth = Math.max(1, move2.x - baseBounds.x);
    expect(nextBounds.width).toBeCloseTo(expectedWidth, 3);
    expect(nextBounds.width / nextBounds.height).toBeCloseTo(
      baseBounds.width / baseBounds.height,
      4
    );
  });

  it('remaps pivot with scale and keeps relative offset to transform bounds center', () => {
    const image = createOpaqueRectImage(140, 140, { x: 20, y: 20, width: 80, height: 60 });
    const { result } = setupToolHarness({ image, width: 140, height: 140 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    const startPivot = result.current.session?.pivot;
    expect(startQuad).toBeTruthy();
    expect(startPivot).toBeTruthy();
    if (!startQuad || !startPivot) return;

    const cornerBr = startQuad[2];
    expect(cornerBr).toBeTruthy();
    if (!cornerBr) return;

    act(() => {
      expect(
        result.current.handlePointerDown(cornerBr, {
          pointerId: 30,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: cornerBr.x + 24, y: cornerBr.y + 14 });
      result.current.handlePointerUp(30);
    });

    const nextQuad = result.current.session?.quad;
    const nextPivot = result.current.session?.pivot;
    expect(nextQuad).toBeTruthy();
    expect(nextPivot).toBeTruthy();
    if (!nextQuad || !nextPivot) return;
    const nextCenter = computeQuadCenter(nextQuad);
    expect(nextPivot.x).toBeCloseTo(nextCenter.x, 4);
    expect(nextPivot.y).toBeCloseTo(nextCenter.y, 4);
  });

  it('snaps dragged pivot to transform center and edge control points', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const quad = result.current.session?.quad;
    const startPivot = result.current.session?.pivot;
    expect(quad).toBeTruthy();
    expect(startPivot).toBeTruthy();
    if (!quad || !startPivot) return;

    const center = computeQuadCenter(quad);
    const topMid = {
      x: (quad[0]!.x + quad[1]!.x) * 0.5,
      y: (quad[0]!.y + quad[1]!.y) * 0.5,
    };

    act(() => {
      expect(
        result.current.handlePointerDown(startPivot, {
          pointerId: 31,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: topMid.x + 4, y: topMid.y + 3 });
    });
    expect(result.current.session?.pivot.x).toBeCloseTo(topMid.x, 4);
    expect(result.current.session?.pivot.y).toBeCloseTo(topMid.y, 4);

    act(() => {
      result.current.handlePointerMove({ x: center.x + 3, y: center.y - 2 });
      result.current.handlePointerUp(31);
    });
    expect(result.current.session?.pivot.x).toBeCloseTo(center.x, 4);
    expect(result.current.session?.pivot.y).toBeCloseTo(center.y, 4);
  });

  it('starts rotate drag when pointer-down happens outside non-warp bounds', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const quadBefore = result.current.session?.quad.map((point) => ({ ...point }));
    expect(quadBefore).toBeTruthy();
    if (!quadBefore) return;

    const topMid = {
      x: (quadBefore[0]!.x + quadBefore[1]!.x) * 0.5,
      y: (quadBefore[0]!.y + quadBefore[1]!.y) * 0.5,
    };
    const outsideStart = { x: topMid.x, y: topMid.y - 20 };

    act(() => {
      expect(
        result.current.handlePointerDown(outsideStart, {
          pointerId: 29,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
    });

    expect(result.current.dragState?.handle).toBe('outside-rotate');
    expect(result.current.dragState?.mode).toBe('rotate');

    act(() => {
      result.current.handlePointerMove({ x: outsideStart.x + 24, y: outsideStart.y + 8 });
      result.current.handlePointerUp(29);
    });

    const quadAfter = result.current.session?.quad;
    expect(quadAfter).toBeTruthy();
    if (!quadAfter) return;
    expect(result.current.displayAngleDeg).not.toBeCloseTo(0, 3);
  });

  it('updates hover handle for body, edge, and outside rotate zone in non-warp mode', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const quad = result.current.session?.quad;
    expect(quad).toBeTruthy();
    if (!quad) return;

    const center = {
      x: (quad[0]!.x + quad[2]!.x) * 0.5 + 14,
      y: (quad[0]!.y + quad[2]!.y) * 0.5 + 10,
    };
    const topMid = {
      x: (quad[0]!.x + quad[1]!.x) * 0.5,
      y: (quad[0]!.y + quad[1]!.y) * 0.5,
    };
    const outside = { x: topMid.x, y: topMid.y - 18 };

    act(() => {
      result.current.handlePointerMove(center);
    });
    expect(result.current.hoverHandle).toBe('body');

    act(() => {
      result.current.handlePointerMove(topMid);
    });
    expect(result.current.hoverHandle).toBe('edge-top');

    act(() => {
      result.current.handlePointerMove(outside);
    });
    expect(result.current.hoverHandle).toBe('outside-rotate');
  });

  it('keeps selection preview at original path during drag, then updates on pointer up', () => {
    const width = 120;
    const height = 120;
    const image = createOpaqueRectImage(width, height, { x: 20, y: 20, width: 80, height: 80 });
    const selectionBounds = { x: 32, y: 34, width: 36, height: 30 };
    applyRectSelectionSnapshot({
      width,
      height,
      bounds: selectionBounds,
      softEdge: false,
    });

    const { result } = setupToolHarness({ image, width, height });
    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const beforeDragPaths = result.current.previewSelectionPaths;
    const cornerBr = result.current.session?.quad[2];
    expect(beforeDragPaths).toBeTruthy();
    expect(cornerBr).toBeTruthy();
    if (!beforeDragPaths || !cornerBr) return;

    act(() => {
      expect(
        result.current.handlePointerDown(cornerBr, {
          pointerId: 46,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: cornerBr.x + 16, y: cornerBr.y + 10 });
    });

    expect(result.current.previewSelectionPaths).toEqual(beforeDragPaths);

    act(() => {
      result.current.handlePointerUp(46);
    });

    expect(result.current.previewSelectionPaths).not.toEqual(beforeDragPaths);
  });

  it('uses latest released selection preview as baseline for the next drag', () => {
    const width = 120;
    const height = 120;
    const image = createOpaqueRectImage(width, height, { x: 20, y: 20, width: 80, height: 80 });
    const selectionBounds = { x: 32, y: 34, width: 36, height: 30 };
    applyRectSelectionSnapshot({
      width,
      height,
      bounds: selectionBounds,
      softEdge: false,
    });

    const { result } = setupToolHarness({ image, width, height });
    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const initialPaths = result.current.previewSelectionPaths;
    const firstCorner = result.current.session?.quad[2];
    expect(initialPaths).toBeTruthy();
    expect(firstCorner).toBeTruthy();
    if (!initialPaths || !firstCorner) return;

    act(() => {
      expect(
        result.current.handlePointerDown(firstCorner, {
          pointerId: 47,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: firstCorner.x + 16, y: firstCorner.y + 10 });
      result.current.handlePointerUp(47);
    });

    const releasedPaths = result.current.previewSelectionPaths;
    expect(releasedPaths).toBeTruthy();
    expect(releasedPaths).not.toEqual(initialPaths);
    const secondCorner = result.current.session?.quad[2];
    expect(secondCorner).toBeTruthy();
    if (!releasedPaths || !secondCorner) return;

    act(() => {
      expect(
        result.current.handlePointerDown(secondCorner, {
          pointerId: 48,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: secondCorner.x + 8, y: secondCorner.y + 6 });
    });

    expect(result.current.previewSelectionPaths).toEqual(releasedPaths);
    expect(result.current.previewSelectionPaths).not.toEqual(initialPaths);

    act(() => {
      result.current.handlePointerUp(48);
    });
  });

  it('keeps pointer-up preview selection consistent with committed selection', async () => {
    const width = 120;
    const height = 120;
    const image = createOpaqueRectImage(width, height, { x: 20, y: 20, width: 80, height: 80 });
    const selectionBounds = { x: 32, y: 34, width: 36, height: 30 };
    applyRectSelectionSnapshot({
      width,
      height,
      bounds: selectionBounds,
      softEdge: true,
    });

    const { result } = setupToolHarness({ image, width, height });
    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const cornerBr = result.current.session?.quad[2];
    expect(cornerBr).toBeTruthy();
    if (!cornerBr) return;

    act(() => {
      expect(
        result.current.handlePointerDown(cornerBr, {
          pointerId: 49,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: cornerBr.x + 14, y: cornerBr.y + 11 });
      result.current.handlePointerUp(49);
    });

    const previewAfterPointerUp = result.current.previewSelectionPaths?.map((path) =>
      path.map((point) => ({ x: point.x, y: point.y }))
    );
    expect(previewAfterPointerUp).toBeTruthy();
    if (!previewAfterPointerUp) return;

    let committed = false;
    await act(async () => {
      committed = await result.current.commitSession({ restorePreviousTool: false });
    });
    expect(committed).toBe(true);

    // New display contract: the committed selection is mask-origin (empty
    // semantic path); the display outline is rebuilt asynchronously from the
    // exact transformed mask and must cover the same region as the preview.
    expect(useSelectionStore.getState().selectionPath).toEqual([]);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const outline = useSelectionStore.getState().marchingAntsOutline;
    expect(outline).not.toBeNull();
    const fineLod = outline?.lods.find((lod) => lod.id === 'fine');
    expect(fineLod && fineLod.contours.length > 0).toBe(true);

    const bboxOf = (paths: Array<Array<{ x: number; y: number }>>) => {
      const xs = paths.flat().map((point) => point.x);
      const ys = paths.flat().map((point) => point.y);
      return {
        minX: Math.min(...xs),
        minY: Math.min(...ys),
        maxX: Math.max(...xs),
        maxY: Math.max(...ys),
      };
    };
    const previewBBox = bboxOf(previewAfterPointerUp);
    const outlineBBox = bboxOf(fineLod?.contours ?? []);
    for (const key of ['minX', 'minY', 'maxX', 'maxY'] as const) {
      expect(Math.abs(outlineBBox[key] - previewBBox[key])).toBeLessThanOrEqual(2);
    }
  });

  it('adds anti-aliased alpha transition on transformed edges', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result, getCurrentImage } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
    });

    const startQuad = result.current.session?.quad.map((point) => ({ ...point }));
    expect(startQuad).toBeTruthy();
    if (!startQuad) return;
    const topMid = {
      x: (startQuad[0]!.x + startQuad[1]!.x) * 0.5,
      y: (startQuad[0]!.y + startQuad[1]!.y) * 0.5,
    };

    act(() => {
      expect(
        result.current.handlePointerDown(topMid, {
          pointerId: 3,
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: true,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: topMid.x + 17.5, y: topMid.y });
      result.current.handlePointerUp(3);
    });

    expect(hasPartialAlpha(getCurrentImage())).toBe(true);
  });

  it('adds anti-aliased alpha transition on warp edges', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result, getCurrentImage } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const handle = result.current.session?.warp.corners.tl.handleOut;
    expect(handle).toBeTruthy();
    if (!handle) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 31,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: handle.x + 22.5, y: handle.y - 18.25 });
      result.current.handlePointerUp(31);
    });

    expect(hasPartialAlpha(getCurrentImage())).toBe(true);
  });

  it('keeps warp edge partial-alpha pixels tinted instead of dark fringe', () => {
    const sourceColor = { r: 180, g: 140, b: 90 };
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result, getCurrentImage } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const handle = result.current.session?.warp.corners.tl.handleOut;
    expect(handle).toBeTruthy();
    if (!handle) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 311,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: handle.x + 22.5, y: handle.y - 18.25 });
      result.current.handlePointerUp(311);
    });

    const after = getCurrentImage();
    let partialCount = 0;
    let minPartialR = 255;
    let minPartialG = 255;
    let minPartialB = 255;
    for (let i = 0; i < after.data.length; i += 4) {
      const alpha = after.data[i + 3] ?? 0;
      if (alpha < 16 || alpha >= 255) continue;
      partialCount += 1;
      minPartialR = Math.min(minPartialR, after.data[i] ?? 0);
      minPartialG = Math.min(minPartialG, after.data[i + 1] ?? 0);
      minPartialB = Math.min(minPartialB, after.data[i + 2] ?? 0);
    }

    expect(partialCount).toBeGreaterThan(0);
    expect(minPartialR).toBeGreaterThanOrEqual(sourceColor.r - 32);
    expect(minPartialG).toBeGreaterThanOrEqual(sourceColor.g - 32);
    expect(minPartialB).toBeGreaterThanOrEqual(sourceColor.b - 32);
  });

  it('keeps unchanged bottom span opaque after warp top-handle drag', () => {
    const sourceBounds = { x: 20, y: 20, width: 80, height: 80 };
    const image = createOpaqueRectImage(120, 120, sourceBounds);
    const { result, getCurrentImage } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const handle = result.current.session?.warp.corners.tl.handleOut;
    expect(handle).toBeTruthy();
    if (!handle) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 32,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: handle.x + 24.5, y: handle.y - 18.5 });
      result.current.handlePointerUp(32);
    });

    const bottomY = sourceBounds.y + sourceBounds.height - 1;
    const minAlpha = minAlphaOnRow(
      getCurrentImage(),
      bottomY,
      sourceBounds.x + 8,
      sourceBounds.x + sourceBounds.width - 12
    );
    expect(minAlpha).toBeGreaterThanOrEqual(250);
  });

  it('keeps pixels outside lasso support unchanged after warp deformation', () => {
    const width = 120;
    const height = 120;
    const image = createPatternImage(width, height);
    const selectionMask = applyLassoSelectionSnapshot({
      width,
      height,
      bounds: { x: 26, y: 22, width: 56, height: 52 },
    });
    const { result, getCurrentImage } = setupToolHarness({ image, width, height });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });
    const beforeWarp = new ImageData(new Uint8ClampedArray(getCurrentImage().data), width, height);

    const handle = result.current.session?.warp.corners.tl.handleOut;
    expect(handle).toBeTruthy();
    if (!handle) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 53,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: handle.x + 28, y: handle.y - 21 });
      result.current.handlePointerUp(53);
    });

    const activeSession = result.current.session;
    expect(activeSession).toBeTruthy();
    if (!activeSession) return;
    const transformedMask = transformSelectionMaskWarp({
      selectionMask,
      sourceBounds: activeSession.sourceBounds,
      warp: activeSession.warp,
      subdivisionsX: 48,
      subdivisionsY: 48,
    });
    const supportUnionMask = new ImageData(width, height);
    for (let i = 0; i < supportUnionMask.data.length; i += 4) {
      supportUnionMask.data[i + 3] = Math.max(
        selectionMask.data[i + 3] ?? 0,
        transformedMask.data[i + 3] ?? 0
      );
    }

    const afterWarp = getCurrentImage();
    const outsideDiff = countDifferentPixelsOutsideMask(beforeWarp, afterWarp, supportUnionMask);
    expect(outsideDiff).toBe(0);
  });

  it('warps corner handle and changes pixels while quad remains unchanged', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result, getCurrentImage } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const before = new ImageData(new Uint8ClampedArray(getCurrentImage().data), 120, 120);
    const startQuad = result.current.session?.quad.map((point) => ({ ...point })) ?? [];
    const handle = result.current.session?.warp.corners.tl.handleOut;
    const oppositeHandleBefore = result.current.session?.warp.corners.tl.handleIn;
    expect(handle).toBeTruthy();
    expect(oppositeHandleBefore).toBeTruthy();
    if (!handle || !oppositeHandleBefore) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 21,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: handle.x + 12, y: handle.y - 8 });
      result.current.handlePointerUp(21);
    });

    const after = getCurrentImage();
    expect(countDifferentPixels(before, after)).toBeGreaterThan(40);
    expect(result.current.session?.quad).toEqual(startQuad);
    const oppositeHandleAfter = result.current.session?.warp.corners.tl.handleIn;
    expect(oppositeHandleAfter?.x).toBeCloseTo(oppositeHandleBefore.x, 4);
    expect(oppositeHandleAfter?.y).toBeCloseTo(oppositeHandleBefore.y, 4);
  });

  it('warp body drag applies localized deformation with falloff', () => {
    const image = createOpaqueRectImage(160, 120, { x: 20, y: 20, width: 120, height: 80 });
    const { result } = setupToolHarness({ image, width: 160, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const startWarp = result.current.session?.warp;
    const center = result.current.session?.pivot;
    expect(startWarp).toBeTruthy();
    expect(center).toBeTruthy();
    if (!startWarp || !center) return;

    act(() => {
      expect(
        result.current.handlePointerDown(center, {
          pointerId: 41,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: center.x + 18, y: center.y });
      result.current.handlePointerUp(41);
    });

    const nextWarp = result.current.session?.warp;
    expect(nextWarp?.softField?.deformations.length ?? 0).toBeGreaterThan(0);
    if (!nextWarp) return;

    const centerBefore = evaluateWarpSurface(startWarp, 0.5, 0.5);
    const centerAfter = evaluateWarpSurface(nextWarp, 0.5, 0.5);
    const edgeBefore = evaluateWarpSurface(startWarp, 0.08, 0.5);
    const edgeAfter = evaluateWarpSurface(nextWarp, 0.08, 0.5);
    const centerDelta = Math.hypot(centerAfter.x - centerBefore.x, centerAfter.y - centerBefore.y);
    const edgeDelta = Math.hypot(edgeAfter.x - edgeBefore.x, edgeAfter.y - edgeBefore.y);

    expect(centerDelta).toBeGreaterThan(edgeDelta);
  });

  it('warp corner handles have higher hit priority than soft body', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const handle = result.current.session?.warp.corners.tl.handleOut;
    expect(handle).toBeTruthy();
    if (!handle) return;

    act(() => {
      expect(
        result.current.handlePointerDown(handle, {
          pointerId: 42,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
    });

    expect(result.current.dragState?.handle).toBe('warp-handle-tl-out');

    act(() => {
      result.current.handlePointerUp(42);
    });
  });

  it('warp soft drag keeps a stable uv center across pointer moves', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const center = result.current.session?.pivot;
    expect(center).toBeTruthy();
    if (!center) return;

    act(() => {
      expect(
        result.current.handlePointerDown(center, {
          pointerId: 43,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
    });

    const softIndex = result.current.dragState?.softWarpDeformationIndex ?? -1;
    const startCenterUv =
      softIndex >= 0
        ? result.current.dragState?.startWarp.softField?.deformations[softIndex]?.centerUv
        : null;
    expect(result.current.dragState?.handle).toBe('warp-soft-body');
    expect(startCenterUv).toBeTruthy();
    if (!startCenterUv) return;

    act(() => {
      result.current.handlePointerMove({ x: center.x + 6, y: center.y + 2 });
      result.current.handlePointerMove({ x: center.x + 14, y: center.y + 5 });
      result.current.handlePointerMove({ x: center.x + 20, y: center.y + 7 });
      result.current.handlePointerUp(43);
    });

    const deformations = result.current.session?.warp.softField?.deformations ?? [];
    expect(deformations).toHaveLength(1);
    expect(deformations[0]?.centerUv.x).toBeCloseTo(startCenterUv.x, 4);
    expect(deformations[0]?.centerUv.y).toBeCloseTo(startCenterUv.y, 4);
  });

  it('mode switch preserves soft deformations', () => {
    const image = createOpaqueRectImage(140, 140, { x: 20, y: 20, width: 100, height: 100 });
    const { result } = setupToolHarness({ image, width: 140, height: 140 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const center = result.current.session?.pivot;
    expect(center).toBeTruthy();
    if (!center) return;

    act(() => {
      expect(
        result.current.handlePointerDown(center, {
          pointerId: 44,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: center.x + 14, y: center.y + 2 });
      result.current.handlePointerUp(44);
    });

    const beforeDelta = result.current.session?.warp.softField?.deformations[0]?.deltaCanvas;
    expect(beforeDelta).toBeTruthy();
    if (!beforeDelta) return;

    act(() => {
      result.current.setModeLock('scale');
    });

    const cornerBr = result.current.session?.quad[2];
    expect(cornerBr).toBeTruthy();
    if (!cornerBr) return;

    act(() => {
      expect(
        result.current.handlePointerDown(cornerBr, {
          pointerId: 45,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
        })
      ).toBe(true);
      result.current.handlePointerMove({ x: cornerBr.x + 10, y: cornerBr.y + 10 });
      result.current.handlePointerUp(45);
      result.current.setModeLock('warp');
    });

    const afterDeformation = result.current.session?.warp.softField?.deformations[0];
    expect(result.current.session?.warp.softField?.deformations.length ?? 0).toBeGreaterThan(0);
    expect(afterDeformation).toBeTruthy();
    if (!afterDeformation) return;
    expect(
      Math.hypot(afterDeformation.deltaCanvas.x, afterDeformation.deltaCanvas.y)
    ).toBeGreaterThan(0);
  });

  it('toggles corner smooth mode on warp anchor double click', () => {
    const image = createOpaqueRectImage(120, 120, { x: 20, y: 20, width: 80, height: 80 });
    const { result } = setupToolHarness({ image, width: 120, height: 120 });

    act(() => {
      expect(result.current.openSession()).toBe(true);
      result.current.setModeLock('warp');
    });

    const anchor = result.current.session?.warp.corners.tl.anchor;
    const beforeSmooth = result.current.session?.warp.corners.tl.smooth;
    expect(anchor).toBeTruthy();
    if (!anchor || typeof beforeSmooth !== 'boolean') return;

    act(() => {
      expect(
        result.current.handlePointerDown(anchor, {
          pointerId: 22,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          detail: 2,
        })
      ).toBe(true);
    });

    expect(result.current.session?.warp.corners.tl.smooth).toBe(!beforeSmooth);
  });
});
