import { useEffect } from 'react';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCanvasSplineSession } from '../splineStroke/useCanvasSplineSession';
import type { BrushRenderConfig } from '../useBrushRenderer';
import type {
  LastStrokeCapture,
  LastStrokeSplineSeed,
  SplinePathModel,
  StrokeCapturePoint,
} from '../splineStroke/types';
import type { ToolType } from '@/stores/tool';

function createStrokePoint(
  x: number,
  y: number,
  timestampMs: number,
  pressure = 0.5
): StrokeCapturePoint {
  return {
    x,
    y,
    pressure,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs,
    source: 'pointerevent',
    phase: 'move',
  };
}

function createBrushSnapshot(overrides: Partial<BrushRenderConfig> = {}): BrushRenderConfig {
  return {
    size: 18,
    flow: 0.42,
    opacity: 0.38,
    hardness: 1,
    maskType: 'gaussian',
    spacing: 0.12,
    roundness: 100,
    angle: 0,
    color: '#000000',
    backgroundColor: '#ffffff',
    pressureSizeEnabled: true,
    pressureFlowEnabled: false,
    pressureOpacityEnabled: false,
    pressureCurve: 'linear',
    shapeDynamicsEnabled: false,
    scatterEnabled: false,
    colorDynamicsEnabled: false,
    wetEdgeEnabled: false,
    wetEdge: 0,
    buildupEnabled: false,
    transferEnabled: false,
    textureEnabled: false,
    noiseEnabled: false,
    dualBrushEnabled: false,
    strokeCompositeMode: 'paint',
    ...overrides,
  };
}

function createCapture(brushSnapshot: BrushRenderConfig): LastStrokeCapture {
  return {
    pointerId: 17,
    layerId: 'layer-1',
    tool: 'brush',
    brushSnapshot,
    points: [
      createStrokePoint(0, 0, 0),
      createStrokePoint(16, 7, 8),
      createStrokePoint(32, 19, 16),
      createStrokePoint(48, 41, 24),
      createStrokePoint(64, 70, 32),
      createStrokePoint(84, 106, 40),
    ],
  };
}

function createNearLoopCapture(brushSnapshot: BrushRenderConfig): LastStrokeCapture {
  const points: StrokeCapturePoint[] = [];
  const count = 140;
  const start = 0.1;
  const end = Math.PI * 2 - 0.1;
  for (let index = 0; index < count; index += 1) {
    const t = start + ((end - start) * index) / (count - 1);
    points.push(createStrokePoint(220 + Math.cos(t) * 84, 180 + Math.sin(t) * 122, index * 8, 0.5));
  }
  return {
    pointerId: 23,
    layerId: 'layer-1',
    tool: 'brush',
    brushSnapshot,
    points,
  };
}

function createSeedPath(): SplinePathModel {
  return {
    closed: true,
    anchors: [
      {
        id: 'seed-0',
        x: 24,
        y: 24,
        handleIn: { x: 8, y: 24 },
        handleOut: { x: 40, y: 24 },
        kind: 'smooth',
        role: 'turn',
      },
      {
        id: 'seed-1',
        x: 112,
        y: 36,
        handleIn: { x: 96, y: 12 },
        handleOut: { x: 128, y: 60 },
        kind: 'corner',
        role: 'turn',
      },
      {
        id: 'seed-2',
        x: 84,
        y: 128,
        handleIn: { x: 92, y: 112 },
        handleOut: { x: 76, y: 144 },
        kind: 'smooth',
        role: 'turn',
      },
    ],
  };
}

function createDeletableSeedPath(): SplinePathModel {
  return {
    closed: true,
    anchors: [
      {
        id: 'seed-0',
        x: 24,
        y: 24,
        handleIn: { x: 24, y: 24 },
        handleOut: { x: 24, y: 24 },
        kind: 'corner',
        role: 'turn',
      },
      {
        id: 'seed-1',
        x: 112,
        y: 24,
        handleIn: { x: 112, y: 24 },
        handleOut: { x: 112, y: 24 },
        kind: 'corner',
        role: 'turn',
      },
      {
        id: 'seed-2',
        x: 112,
        y: 112,
        handleIn: { x: 112, y: 112 },
        handleOut: { x: 112, y: 112 },
        kind: 'corner',
        role: 'turn',
      },
      {
        id: 'seed-3',
        x: 24,
        y: 112,
        handleIn: { x: 24, y: 112 },
        handleOut: { x: 24, y: 112 },
        kind: 'corner',
        role: 'turn',
      },
    ],
  };
}

function createSplineSeed(path = createSeedPath()): LastStrokeSplineSeed {
  return {
    capture: createCapture(createBrushSnapshot()),
    regularSplinePath: path,
    circleSplinePath: null,
    canConvertToCircle: false,
    initialCircleMode: false,
  };
}

describe('useCanvasSplineSession', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(16);
        return 1;
      }
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  it('keeps spline commit brush snapshot stable when tool switch auto-commits', async () => {
    const applySyntheticStroke = vi.fn(
      async (_points: Array<{ x: number; y: number }>, _brushSnapshot: BrushRenderConfig) => {}
    );
    let brushSnapshot = createBrushSnapshot({
      flow: 0.34,
      opacity: 0.29,
    });

    const { result, rerender } = renderHook(
      ({
        currentTool,
        liveBrushSyncToken,
      }: {
        currentTool: ToolType;
        liveBrushSyncToken: string;
      }) =>
        useCanvasSplineSession({
          activeLayerId: 'layer-1',
          currentTool,
          abortCurrentStroke: vi.fn(async () => {}),
          renderSyntheticStrokePreview: vi.fn(async () => {}),
          applySyntheticStroke,
          displayScale: 1,
          offsetX: 0,
          offsetY: 0,
          commitLabel: 'Commit',
          cancelLabel: 'Cancel',
          closedLabel: 'Closed',
          circleLabel: 'Circle',
          polygonLabel: 'Polygon',
          brushConfigCommitRevision: 0,
          liveBrushSyncToken,
          getBrushConfig: () => brushSnapshot,
        }),
      {
        initialProps: {
          currentTool: 'brush' as ToolType,
          liveBrushSyncToken: 'brush',
        },
      }
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture(brushSnapshot));
    });
    expect(result.current.state.status).toBe('editing');

    brushSnapshot = createBrushSnapshot({
      flow: 1,
      opacity: 1,
    });

    await act(async () => {
      rerender({
        currentTool: 'lasso' as ToolType,
        liveBrushSyncToken: 'lasso',
      });
    });

    await waitFor(() => {
      expect(applySyntheticStroke).toHaveBeenCalledTimes(1);
    });

    const committedBrushSnapshot = applySyntheticStroke.mock.calls[0]?.[1] as
      | BrushRenderConfig
      | undefined;
    expect(committedBrushSnapshot).toBeDefined();
    expect(committedBrushSnapshot?.flow).toBeCloseTo(0.34, 5);
    expect(committedBrushSnapshot?.opacity).toBeCloseTo(0.29, 5);
  });

  it('hides circle and polygon actions when stroke does not satisfy conversion preconditions', async () => {
    const Harness = () => {
      const session = useCanvasSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
        displayScale: 1,
        offsetX: 0,
        offsetY: 0,
        commitLabel: 'Commit',
        cancelLabel: 'Cancel',
        closedLabel: 'Closed',
        circleLabel: 'Circle',
        polygonLabel: 'Polygon',
        brushConfigCommitRevision: 0,
        liveBrushSyncToken: 'brush',
        getBrushConfig: () => createBrushSnapshot(),
      });

      useEffect(() => {
        void session.startSessionFromCapture(createCapture(createBrushSnapshot()));
      }, []);

      return <>{session.overlay}</>;
    };

    const { queryByRole } = render(<Harness />);

    await waitFor(() => {
      expect(queryByRole('button', { name: 'Commit' })).toBeInTheDocument();
    });

    expect(queryByRole('button', { name: 'Circle' })).toBeNull();
    expect(queryByRole('button', { name: 'Polygon' })).toBeNull();
  });

  it('shows circle and polygon actions when stroke satisfies conversion preconditions', async () => {
    const brushSnapshot = createBrushSnapshot();

    const Harness = () => {
      const session = useCanvasSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
        displayScale: 1,
        offsetX: 0,
        offsetY: 0,
        commitLabel: 'Commit',
        cancelLabel: 'Cancel',
        closedLabel: 'Closed',
        circleLabel: 'Circle',
        polygonLabel: 'Polygon',
        brushConfigCommitRevision: 0,
        liveBrushSyncToken: 'brush',
        getBrushConfig: () => brushSnapshot,
      });

      useEffect(() => {
        void session.startSessionFromCapture(createNearLoopCapture(brushSnapshot));
      }, []);

      return <>{session.overlay}</>;
    };

    const { queryByRole } = render(<Harness />);

    await waitFor(() => {
      expect(queryByRole('button', { name: 'Commit' })).toBeInTheDocument();
    });

    expect(queryByRole('button', { name: 'Circle' })).not.toBeNull();
    expect(queryByRole('button', { name: 'Polygon' })).not.toBeNull();
  });

  it('applies anchor kind changes from the shared context menu in stroke spline session', async () => {
    const seed = createSplineSeed();

    const Harness = () => {
      const session = useCanvasSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
        displayScale: 1,
        offsetX: 0,
        offsetY: 0,
        commitLabel: 'Commit',
        cancelLabel: 'Cancel',
        closedLabel: 'Closed',
        circleLabel: 'Circle',
        polygonLabel: 'Polygon',
        brushConfigCommitRevision: 0,
        liveBrushSyncToken: 'brush',
        getBrushConfig: () => createBrushSnapshot(),
      });

      useEffect(() => {
        void session.startSessionFromSplineSeed(seed);
      }, []);

      return <>{session.overlay}</>;
    };

    const { container, getByRole } = render(<Harness />);

    await waitFor(() => {
      expect(container.querySelector('svg.stroke-spline-overlay__svg')).toBeInTheDocument();
    });

    expect(container.querySelectorAll('circle.stroke-spline-overlay__handle-point')).toHaveLength(
      4
    );

    const firstAnchor = container.querySelector(
      'rect.stroke-spline-overlay__anchor-point'
    ) as SVGRectElement | null;
    expect(firstAnchor).not.toBeNull();

    fireEvent.contextMenu(firstAnchor!, {
      clientX: 160,
      clientY: 180,
    });

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Convert to Corner' }));
    });

    expect(container.querySelectorAll('circle.stroke-spline-overlay__handle-point')).toHaveLength(
      2
    );
  });

  it('deletes stroke spline anchors via the shared context menu and disables deletion at minimum closed count', async () => {
    const seed = createSplineSeed(createDeletableSeedPath());

    const Harness = () => {
      const session = useCanvasSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
        displayScale: 1,
        offsetX: 0,
        offsetY: 0,
        commitLabel: 'Commit',
        cancelLabel: 'Cancel',
        closedLabel: 'Closed',
        circleLabel: 'Circle',
        polygonLabel: 'Polygon',
        brushConfigCommitRevision: 0,
        liveBrushSyncToken: 'brush',
        getBrushConfig: () => createBrushSnapshot(),
      });

      useEffect(() => {
        void session.startSessionFromSplineSeed(seed);
      }, []);

      return <>{session.overlay}</>;
    };

    const { container, getByRole } = render(<Harness />);

    await waitFor(() => {
      expect(container.querySelectorAll('rect.stroke-spline-overlay__anchor-point')).toHaveLength(
        4
      );
    });

    const firstAnchor = container.querySelector(
      'rect.stroke-spline-overlay__anchor-point'
    ) as SVGRectElement | null;
    expect(firstAnchor).not.toBeNull();

    fireEvent.contextMenu(firstAnchor!, {
      clientX: 160,
      clientY: 180,
    });

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Delete Point' }));
    });

    expect(container.querySelectorAll('rect.stroke-spline-overlay__anchor-point')).toHaveLength(3);

    const nextAnchor = container.querySelector(
      'rect.stroke-spline-overlay__anchor-point'
    ) as SVGRectElement | null;
    fireEvent.contextMenu(nextAnchor!, {
      clientX: 180,
      clientY: 200,
    });

    expect(getByRole('button', { name: 'Delete Point' })).toBeDisabled();
  });
});
