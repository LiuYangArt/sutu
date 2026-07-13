import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { SelectionOverlay } from '../SelectionOverlay';
import { useSelectionStore } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';

type MockCanvasContext = {
  fillStyle: string;
  clearRect: ReturnType<typeof vi.fn>;
  setTransform: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  translate: ReturnType<typeof vi.fn>;
  scale: ReturnType<typeof vi.fn>;
  beginPath: ReturnType<typeof vi.fn>;
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  closePath: ReturnType<typeof vi.fn>;
  fill: ReturnType<typeof vi.fn>;
  stroke: ReturnType<typeof vi.fn>;
  setLineDash: ReturnType<typeof vi.fn>;
  lineDashOffset: number;
  strokeStyle: string;
  lineWidth: number;
};

function createMockContext(): MockCanvasContext {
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

function setCreatingTriangle(): void {
  useSelectionStore.getState().deselectAll();
  useSelectionStore.setState({
    isCreating: true,
    creationPoints: [
      { x: 10, y: 10, type: 'freehand' },
      { x: 60, y: 10, type: 'freehand' },
      { x: 30, y: 50, type: 'freehand' },
    ],
    previewPoint: null,
  });
}

describe('SelectionOverlay', () => {
  let ctx: MockCanvasContext;

  beforeEach(() => {
    ctx = createMockContext();

    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        selectionAutoFillEnabled: false,
        selectionAutoFillOpacity: 1,
      },
    }));
    useToolStore.setState({ brushColor: '#00AA33' });
    setCreatingTriangle();
    useSelectionMovePreviewStore.getState().clearPreview();

    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe = vi.fn();
        disconnect = vi.fn();
      }
    );
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn(() => 1)
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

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
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not fill preview when selection auto fill is disabled', async () => {
    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    await waitFor(() => {
      expect(ctx.fill).not.toHaveBeenCalled();
    });
  });

  it('uses full preview alpha when auto fill opacity is 1', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        selectionAutoFillEnabled: true,
      },
    }));

    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    await waitFor(() => {
      expect(ctx.fill).toHaveBeenCalled();
      expect(ctx.fillStyle).toBe('rgba(0, 170, 51, 1)');
    });
  });

  it('keeps preview alpha consistent at full opacity', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        selectionAutoFillEnabled: true,
      },
    }));

    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    await waitFor(() => {
      expect(ctx.fill).toHaveBeenCalled();
      expect(ctx.fillStyle).toBe('rgba(0, 170, 51, 1)');
    });
  });

  it('applies auto fill opacity to preview alpha', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        selectionAutoFillEnabled: true,
        selectionAutoFillOpacity: 0.4,
      },
    }));

    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    await waitFor(() => {
      expect(ctx.fill).toHaveBeenCalled();
      expect(ctx.fillStyle).toBe('rgba(0, 170, 51, 0.4)');
    });
  });

  it('renders latched fill preview with the configured auto fill opacity', async () => {
    const latchedPath = [
      { x: 16, y: 16, type: 'freehand' as const },
      { x: 80, y: 16, type: 'freehand' as const },
      { x: 48, y: 72, type: 'freehand' as const },
    ];

    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        selectionAutoFillEnabled: true,
      },
    }));
    useSelectionStore.setState({
      isCreating: false,
      creationPoints: [],
      previewPoint: null,
      hasSelection: true,
      selectionPath: [latchedPath],
    });

    render(
      <SelectionOverlay
        scale={1}
        offsetX={0}
        offsetY={0}
        latchedFillPreview={{
          path: latchedPath,
          color: '#112233',
          startedAt: 1,
        }}
      />
    );

    await waitFor(() => {
      expect(ctx.fill).toHaveBeenCalled();
      expect(ctx.fillStyle).toBe('rgba(17, 34, 51, 1)');
    });
  });
  it('hides existing marching ants while keeping the active lasso preview', async () => {
    useSelectionStore.setState({
      isCreating: true,
      creationPoints: [
        { x: 10, y: 10, type: 'freehand' },
        { x: 60, y: 10, type: 'freehand' },
        { x: 30, y: 50, type: 'freehand' },
      ],
      previewPoint: null,
      hasSelection: true,
      showMarchingAnts: true,
      selectionPath: [
        [
          { x: 120, y: 120, type: 'freehand' },
          { x: 160, y: 120, type: 'freehand' },
          { x: 160, y: 160, type: 'freehand' },
        ],
      ],
    });

    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} hideExistingPaths />);

    await waitFor(() => {
      expect(ctx.stroke).toHaveBeenCalled();
      expect(ctx.moveTo).toHaveBeenCalledWith(10, 10);
      expect(ctx.moveTo).not.toHaveBeenCalledWith(120, 120);
    });
  });

  it('applies only the active gesture delta while stored selection already carries prior offset', async () => {
    const selectionPath = [
      [
        { x: 120, y: 90, type: 'polygonal' as const },
        { x: 180, y: 90, type: 'polygonal' as const },
        { x: 180, y: 150, type: 'polygonal' as const },
      ],
    ];
    useSelectionStore.setState({
      isCreating: false,
      creationPoints: [],
      previewPoint: null,
      hasSelection: true,
      showMarchingAnts: true,
      selectionPath,
    });
    const preview = useSelectionMovePreviewStore.getState();
    preview.beginPreview('move-3', 100, 60);
    preview.updatePreview('move-3', 12, -7);

    render(<SelectionOverlay scale={1} offsetX={0} offsetY={0} />);

    await waitFor(() => {
      expect(ctx.translate).toHaveBeenCalledWith(12, -7);
      expect(ctx.translate).not.toHaveBeenCalledWith(112, 53);
      expect(useSelectionStore.getState().selectionPath).toBe(selectionPath);
    });
  });
  it('renders projected marching ants in skysphere mode even when flat paths are hidden', async () => {
    useSelectionStore.setState({
      isCreating: false,
      creationPoints: [],
      previewPoint: null,
      hasSelection: true,
      showMarchingAnts: true,
      selectionPath: [
        [
          { x: 50, y: 25, type: 'freehand' },
          { x: 52, y: 25, type: 'freehand' },
          { x: 52, y: 27, type: 'freehand' },
        ],
      ],
    });

    render(
      <SelectionOverlay
        scale={1}
        offsetX={0}
        offsetY={0}
        hideExistingPaths
        skysphereProjection={{
          angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
          documentWidth: 100,
          documentHeight: 50,
        }}
      />
    );

    await waitFor(() => {
      expect(ctx.stroke).toHaveBeenCalled();
      const firstMove = ctx.moveTo.mock.calls[0];
      expect(firstMove?.[0]).toBeCloseTo(50, 6);
      expect(firstMove?.[1]).toBeCloseTo(25, 6);
    });
  });
});
