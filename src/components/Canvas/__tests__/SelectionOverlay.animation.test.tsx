import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { SelectionOverlay } from '../SelectionOverlay';
import { resetSelectionOverlayDiag, selectionOverlayDiag } from '../selectionOverlayDiag';
import { useSelectionStore } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import { useSettingsStore } from '@/stores/settings';
import type { MarchingAntsOutline } from '@/utils/marchingAntsLod';

const rectPath = [
  [
    { x: 10, y: 10, type: 'polygonal' as const },
    { x: 100, y: 10, type: 'polygonal' as const },
    { x: 100, y: 80, type: 'polygonal' as const },
    { x: 10, y: 80, type: 'polygonal' as const },
    { x: 10, y: 10, type: 'polygonal' as const },
  ],
];

function makeOutline(): MarchingAntsOutline {
  return {
    lods: [
      {
        id: 'fine',
        step: 1,
        tolerance: 0.75,
        contours: rectPath,
        contourCount: 1,
        pointCount: 5,
        droppedContourCount: 0,
      },
      {
        id: 'medium',
        step: 2,
        tolerance: 1,
        contours: rectPath,
        contourCount: 1,
        pointCount: 5,
        droppedContourCount: 0,
      },
      {
        id: 'coarse',
        step: 4,
        tolerance: 1.5,
        contours: rectPath,
        contourCount: 1,
        pointCount: 5,
        droppedContourCount: 0,
      },
    ],
    thresholdPixelCount: 100,
    generationMs: 1,
  };
}

function createMockContext() {
  return {
    fillStyle: '',
    clearRect: vi.fn(),
    setTransform: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    lineDashOffset: 0,
    strokeStyle: '',
    lineWidth: 1,
  };
}

describe('SelectionOverlay animation', () => {
  let ctx: ReturnType<typeof createMockContext>;
  let now: number;
  let rafQueue: FrameRequestCallback[];
  let hidden: boolean;

  function runRafFor(durationMs: number, frameMs: number): void {
    const steps = Math.floor(durationMs / frameMs);
    for (let i = 0; i < steps; i += 1) {
      now += frameMs;
      const queue = rafQueue;
      rafQueue = [];
      for (const cb of queue) cb(now);
    }
  }

  beforeEach(() => {
    ctx = createMockContext();
    now = 10_000;
    rafQueue = [];
    hidden = false;
    resetSelectionOverlayDiag();

    useSettingsStore.setState((state) => ({
      ...state,
      general: { ...state.general, selectionAutoFillEnabled: false },
    }));
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: null,
      selectionMaskPending: false,
      selectionPath: rectPath,
      bounds: { x: 10, y: 10, width: 90, height: 70 },
      marchingAntsOutline: null,
      isCreating: false,
      creationPoints: [],
      previewPoint: null,
      showMarchingAnts: true,
      moveOffset: null,
    });
    useSelectionMovePreviewStore.getState().clearPreview();

    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe = vi.fn();
        disconnect = vi.fn();
      }
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal(
      'Path2D',
      class Path2D {
        moveTo = vi.fn();
        lineTo = vi.fn();
        closePath = vi.fn();
      }
    );
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((contextId: string) => {
      if (contextId === '2d') {
        return ctx as unknown as CanvasRenderingContext2D;
      }
      return null;
    }) as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      top: 0,
      left: 0,
      right: 320,
      bottom: 240,
      toJSON: () => ({}),
    } as DOMRect);
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('gates marching ants draws to ~15 FPS regardless of rAF rate (60Hz)', () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    const drawsAfterMount = selectionOverlayDiag.draws;

    runRafFor(1000, 1000 / 60);
    const drawn = selectionOverlayDiag.draws - drawsAfterMount;
    expect(drawn).toBeGreaterThanOrEqual(13);
    expect(drawn).toBeLessThanOrEqual(17);
  });

  it('gates marching ants draws to ~15 FPS at 120Hz rAF rate', () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    const drawsAfterMount = selectionOverlayDiag.draws;

    runRafFor(1000, 1000 / 120);
    const drawn = selectionOverlayDiag.draws - drawsAfterMount;
    expect(drawn).toBeGreaterThanOrEqual(13);
    expect(drawn).toBeLessThanOrEqual(17);
  });

  it('advances the dash phase with real time, not frame count', () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    const offsets: number[] = [];
    const originalStroke = ctx.stroke;
    ctx.stroke = vi.fn((...args: unknown[]) => {
      offsets.push(ctx.lineDashOffset);
      return originalStroke(...args);
    });

    runRafFor(1000, 1000 / 60);
    // Black pass offsets are negative and advance over time; within one 8px
    // period over 1s at 9px/s the last offset magnitude exceeds the first.
    const blackOffsets = offsets.filter((value) => value < 0);
    expect(blackOffsets.length).toBeGreaterThan(10);
    expect(Math.abs(blackOffsets[blackOffsets.length - 1]!)).toBeGreaterThan(
      Math.abs(blackOffsets[0]!)
    );
  });

  it('does not draw while the document is hidden', () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    const drawsAfterMount = selectionOverlayDiag.draws;

    hidden = true;
    runRafFor(500, 1000 / 60);
    expect(selectionOverlayDiag.draws - drawsAfterMount).toBe(0);
  });

  it('never mutates the selection store from the animation loop', () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    let mutations = 0;
    const unsubscribe = useSelectionStore.subscribe(() => {
      mutations += 1;
    });

    runRafFor(1000, 1000 / 60);
    unsubscribe();
    expect(mutations).toBe(0);
  });

  it('builds the cached Path2D once per contour source and does not rebuild on phase ticks', () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    const buildsAfterMount = selectionOverlayDiag.pathBuilds;
    expect(buildsAfterMount).toBe(1);

    runRafFor(1000, 1000 / 60);
    expect(selectionOverlayDiag.pathBuilds).toBe(buildsAfterMount);
  });

  it('uses the display LOD contours for mask-origin selections', () => {
    const outline = makeOutline();
    useSelectionStore.setState({
      selectionPath: [],
      marchingAntsOutline: outline,
    });
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    expect(selectionOverlayDiag.lodId).toBe('fine');
    expect(selectionOverlayDiag.contourCount).toBe(1);
    expect(selectionOverlayDiag.pointCount).toBe(5);
  });

  it('switches LOD with hysteresis when zooming out far enough', () => {
    const outline = makeOutline();
    useSelectionStore.setState({
      selectionPath: [],
      marchingAntsOutline: outline,
    });
    const { rerender } = render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);
    expect(selectionOverlayDiag.lodId).toBe('fine');

    // Inside the hysteresis band the tier holds.
    rerender(<SelectionOverlay scale={0.55} offsetX={0} offsetY={0} />);
    expect(selectionOverlayDiag.lodId).toBe('fine');
    // Clearly past the edge the tier switches.
    rerender(<SelectionOverlay scale={0.4} offsetX={0} offsetY={0} />);
    expect(selectionOverlayDiag.lodId).toBe('medium');
    rerender(<SelectionOverlay scale={0.1} offsetX={0} offsetY={0} />);
    expect(selectionOverlayDiag.lodId).toBe('coarse');
  });

  it('shifts cached ants by moveOffset during mask-origin move drags', () => {
    const outline = makeOutline();
    useSelectionStore.setState({
      selectionPath: [],
      marchingAntsOutline: outline,
      moveOffset: { x: 7, y: -3 },
    });
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    expect(ctx.translate).toHaveBeenCalledWith(7, -3);
    // Same cached path; only the transform shifts.
    expect(selectionOverlayDiag.pathBuilds).toBe(1);
  });
});
