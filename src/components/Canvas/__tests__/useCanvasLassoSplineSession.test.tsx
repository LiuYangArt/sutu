import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { forwardRef, useImperativeHandle } from 'react';
import { useSelectionStore } from '@/stores/selection';
import { useCanvasLassoSplineSession } from '../splineStroke/useCanvasLassoSplineSession';
import type { SelectionPoint } from '@/stores/selection';
import type { BrushRenderConfig } from '../useBrushRenderer';
import type { LastStrokeSplineSeed } from '../splineStroke/types';

const OPEN_LASSO_PATH: SelectionPoint[] = [
  { x: 24, y: 28, type: 'freehand' },
  { x: 88, y: 20, type: 'freehand' },
  { x: 118, y: 74, type: 'freehand' },
  { x: 40, y: 112, type: 'freehand' },
];

const POLYGON_SQUARE_PATH: SelectionPoint[] = [
  { x: 24, y: 24, type: 'polygonal' },
  { x: 104, y: 24, type: 'polygonal' },
  { x: 104, y: 96, type: 'polygonal' },
  { x: 24, y: 96, type: 'polygonal' },
  { x: 24, y: 24, type: 'polygonal' },
];

const BRUSH_CONFIG: BrushRenderConfig = {
  size: 10,
  flow: 1,
  opacity: 1,
  hardness: 100,
  maskType: 'gaussian',
  spacing: 0.2,
  roundness: 100,
  angle: 0,
  color: '#000000',
  backgroundColor: '#ffffff',
  pressureSizeEnabled: false,
  pressureFlowEnabled: false,
  pressureOpacityEnabled: false,
  pressureCurve: 'linear',
  texture: null,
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
};

interface LassoSessionHarnessHandle {
  startSessionFromCreation: (path: SelectionPoint[]) => Promise<boolean>;
  isEditingActive: () => boolean;
}

interface LassoSessionHarnessProps {
  commitSelectionPath?: (path: SelectionPoint[]) => Promise<boolean> | boolean;
  cancelCreationPath?: () => void;
  switchToBrushTool?: () => void;
  startStrokeSplineSessionFromSeed?: (seed: LastStrokeSplineSeed) => Promise<boolean> | boolean;
}

const LassoSessionHarness = forwardRef<LassoSessionHarnessHandle, LassoSessionHarnessProps>(
  function LassoSessionHarness(
    {
      commitSelectionPath,
      cancelCreationPath,
      switchToBrushTool,
      startStrokeSplineSessionFromSeed,
    },
    ref
  ) {
    const session = useCanvasLassoSplineSession({
      activeLayerId: 'layer-1',
      currentTool: 'lasso',
      displayScale: 1,
      offsetX: 0,
      offsetY: 0,
      commitLabel: 'Commit',
      cancelLabel: 'Cancel',
      circleLabel: 'Circle',
      polygonLabel: 'Polygon',
      toStrokeLabel: 'To Stroke',
      getBrushConfig: () => BRUSH_CONFIG,
      commitSelectionPath: commitSelectionPath ?? (async () => true),
      restoreCreationPath: vi.fn(),
      cancelCreationPath: cancelCreationPath ?? vi.fn(),
      switchToBrushTool: switchToBrushTool ?? vi.fn(),
      startStrokeSplineSessionFromSeed,
    });

    useImperativeHandle(
      ref,
      () => ({
        startSessionFromCreation: session.startSessionFromCreation,
        isEditingActive: session.isEditingActive,
      }),
      [session]
    );

    return <>{session.overlay}</>;
  }
);

function dispatchPointerEvent(
  target: Element,
  type: 'pointermove' | 'pointerdown' | 'pointerup',
  params: {
    pointerId: number;
    clientX: number;
    clientY: number;
    shiftKey?: boolean;
    button?: number;
    buttons?: number;
  }
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: params.button ?? 0,
    clientX: params.clientX,
    clientY: params.clientY,
    shiftKey: params.shiftKey ?? false,
  });
  Object.defineProperty(event, 'pointerId', { value: params.pointerId });
  Object.defineProperty(event, 'buttons', { value: params.buttons ?? 0 });
  target.dispatchEvent(event);
}

function getOverlayAnchorCenters(container: HTMLElement): Array<{ x: number; y: number }> {
  return Array.from(
    container.querySelectorAll<SVGRectElement>('rect.stroke-spline-overlay__anchor-point')
  ).map((anchor) => ({
    x: Number(anchor.getAttribute('x') ?? '0') + 7,
    y: Number(anchor.getAttribute('y') ?? '0') + 7,
  }));
}

function getMaxRadius(points: Array<{ x: number; y: number }>): number {
  const center = points.reduce(
    (acc, point) => ({
      x: acc.x + point.x / points.length,
      y: acc.y + point.y / points.length,
    }),
    { x: 0, y: 0 }
  );
  return Math.max(...points.map((point) => Math.hypot(point.x - center.x, point.y - center.y)));
}

function getRadiusSpreadRatio(points: Array<{ x: number; y: number }>): number {
  const center = points.reduce(
    (acc, point) => ({
      x: acc.x + point.x / points.length,
      y: acc.y + point.y / points.length,
    }),
    { x: 0, y: 0 }
  );
  const radii = points.map((point) => Math.hypot(point.x - center.x, point.y - center.y));
  const maxRadius = Math.max(...radii);
  const minRadius = Math.min(...radii);
  return (maxRadius - minRadius) / Math.max(1, maxRadius);
}

function pointLiesOnSquareEdge(point: SelectionPoint): boolean {
  const onHorizontal = Math.abs(point.y - 24) < 0.01 || Math.abs(point.y - 96) < 0.01;
  const onVertical = Math.abs(point.x - 24) < 0.01 || Math.abs(point.x - 104) < 0.01;
  const withinX = point.x >= 24 - 0.01 && point.x <= 104 + 0.01;
  const withinY = point.y >= 24 - 0.01 && point.y <= 96 + 0.01;
  return (onHorizontal && withinX) || (onVertical && withinY);
}

describe('useCanvasLassoSplineSession', () => {
  beforeAll(() => {
    if (!Element.prototype.setPointerCapture) {
      Object.defineProperty(Element.prototype, 'setPointerCapture', {
        value: () => {},
        configurable: true,
      });
    }
    if (!Element.prototype.releasePointerCapture) {
      Object.defineProperty(Element.prototype, 'releasePointerCapture', {
        value: () => {},
        configurable: true,
      });
    }
    if (!Element.prototype.hasPointerCapture) {
      Object.defineProperty(Element.prototype, 'hasPointerCapture', {
        value: () => false,
        configurable: true,
      });
    }
  });

  beforeEach(() => {
    useSelectionStore.getState().deselectAll();
    useSelectionStore.setState((state) => ({
      ...state,
      isCreating: true,
      creationPoints: OPEN_LASSO_PATH.map((point) => ({ ...point })),
      creationStart: { ...OPEN_LASSO_PATH[0]! },
      previewPoint: null,
    }));

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      }
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    useSelectionStore.getState().deselectAll();
    vi.restoreAllMocks();
  });

  it('进入 lasso spline 时会立即把开口路径替换为闭合预览路径', async () => {
    const { result } = renderHook(() =>
      useCanvasLassoSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'lasso',
        displayScale: 1,
        offsetX: 0,
        offsetY: 0,
        commitLabel: 'Commit',
        cancelLabel: 'Cancel',
        circleLabel: 'Circle',
        polygonLabel: 'Polygon',
        toStrokeLabel: 'To Stroke',
        getBrushConfig: () => BRUSH_CONFIG,
        commitSelectionPath: vi.fn(async () => true),
        restoreCreationPath: vi.fn(),
        cancelCreationPath: vi.fn(),
        switchToBrushTool: vi.fn(),
      })
    );

    let started = false;
    await act(async () => {
      started = await result.current.startSessionFromCreation(OPEN_LASSO_PATH);
    });

    expect(started).toBe(true);
    expect(result.current.isEditingActive()).toBe(true);

    const previewPath = useSelectionStore.getState().creationPoints;
    expect(previewPath.length).toBeGreaterThan(OPEN_LASSO_PATH.length);
    expect(previewPath[0]?.x).toBeCloseTo(previewPath[previewPath.length - 1]!.x);
    expect(previewPath[0]?.y).toBeCloseTo(previewPath[previewPath.length - 1]!.y);
  });

  it('polygon 拖拽改边数时保持基准尺寸，不会越拖越小', async () => {
    const harnessRef: { current: LassoSessionHarnessHandle | null } = { current: null };
    const { container, getByRole } = render(
      <LassoSessionHarness ref={(value) => void (harnessRef.current = value)} />
    );

    await act(async () => {
      await harnessRef.current!.startSessionFromCreation(OPEN_LASSO_PATH);
    });

    const polygonButton = getByRole('button', { name: 'Polygon' });
    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerdown', {
        pointerId: 41,
        clientX: 100,
        clientY: 120,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointerup', {
        pointerId: 41,
        clientX: 100,
        clientY: 120,
        buttons: 0,
      });
    });

    const polygonSix = getOverlayAnchorCenters(container);
    expect(polygonSix).toHaveLength(6);
    const baseRadius = getMaxRadius(polygonSix);

    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerdown', {
        pointerId: 42,
        clientX: 100,
        clientY: 120,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointermove', {
        pointerId: 42,
        clientX: 154,
        clientY: 120,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointerup', {
        pointerId: 42,
        clientX: 154,
        clientY: 120,
        buttons: 0,
      });
    });

    const polygonNine = getOverlayAnchorCenters(container);
    expect(polygonNine).toHaveLength(9);
    const draggedRadius = getMaxRadius(polygonNine);
    expect(draggedRadius / baseRadius).toBeGreaterThan(0.94);
    expect(draggedRadius / baseRadius).toBeLessThan(1.06);
  });

  it('shift 点击转正多边形后，拖拽改边数仍保持正多边形', async () => {
    const harnessRef: { current: LassoSessionHarnessHandle | null } = { current: null };
    const { container, getByRole } = render(
      <LassoSessionHarness ref={(value) => void (harnessRef.current = value)} />
    );

    await act(async () => {
      await harnessRef.current!.startSessionFromCreation(OPEN_LASSO_PATH);
    });

    const polygonButton = getByRole('button', { name: 'Polygon' });
    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerdown', {
        pointerId: 51,
        clientX: 100,
        clientY: 120,
        shiftKey: true,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointerup', {
        pointerId: 51,
        clientX: 100,
        clientY: 120,
        shiftKey: true,
        buttons: 0,
      });
    });

    act(() => {
      dispatchPointerEvent(polygonButton, 'pointerdown', {
        pointerId: 52,
        clientX: 100,
        clientY: 120,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointermove', {
        pointerId: 52,
        clientX: 154,
        clientY: 120,
        buttons: 1,
      });
      dispatchPointerEvent(polygonButton, 'pointerup', {
        pointerId: 52,
        clientX: 154,
        clientY: 120,
        buttons: 0,
      });
    });

    const polygonNine = getOverlayAnchorCenters(container);
    expect(polygonNine).toHaveLength(9);
    expect(getRadiusSpreadRatio(polygonNine)).toBeLessThan(0.03);
  });

  it('polygonal 顶点进入 session 后保留 corner 语义，右键可在 corner 和 smooth 间切换', async () => {
    const harnessRef: { current: LassoSessionHarnessHandle | null } = { current: null };
    const { container, getByRole } = render(
      <LassoSessionHarness ref={(value) => void (harnessRef.current = value)} />
    );

    await act(async () => {
      await harnessRef.current!.startSessionFromCreation(POLYGON_SQUARE_PATH);
    });

    expect(container.querySelectorAll('circle.stroke-spline-overlay__handle-point')).toHaveLength(
      0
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
      fireEvent.click(getByRole('button', { name: 'Convert to Smooth' }));
    });

    expect(container.querySelectorAll('circle.stroke-spline-overlay__handle-point')).toHaveLength(
      2
    );

    fireEvent.contextMenu(firstAnchor!, {
      clientX: 160,
      clientY: 180,
    });

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Convert to Corner' }));
    });

    expect(container.querySelectorAll('circle.stroke-spline-overlay__handle-point')).toHaveLength(
      0
    );
  });

  it('supports deleting lasso spline anchors and disables deletion at the minimum closed contour count', async () => {
    const harnessRef: { current: LassoSessionHarnessHandle | null } = { current: null };
    const { container, getByRole } = render(
      <LassoSessionHarness ref={(value) => void (harnessRef.current = value)} />
    );

    await act(async () => {
      await harnessRef.current!.startSessionFromCreation(POLYGON_SQUARE_PATH);
    });

    expect(container.querySelectorAll('rect.stroke-spline-overlay__anchor-point')).toHaveLength(4);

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

  it('polygonal session commit 使用直边 contour，不会把方形边导出成弧线', async () => {
    const commitSelectionPath = vi.fn(async (_path: SelectionPoint[]) => true);
    const harnessRef: { current: LassoSessionHarnessHandle | null } = { current: null };
    const { container, getByRole } = render(
      <LassoSessionHarness
        ref={(value) => void (harnessRef.current = value)}
        commitSelectionPath={commitSelectionPath}
      />
    );

    await act(async () => {
      await harnessRef.current!.startSessionFromCreation(POLYGON_SQUARE_PATH);
    });

    const previewPath = useSelectionStore.getState().creationPoints.map((point) => ({ ...point }));

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Commit' }));
    });

    expect(commitSelectionPath).toHaveBeenCalledTimes(1);
    const committedPath = commitSelectionPath.mock.calls[0]![0] as SelectionPoint[];
    expect(committedPath).toEqual(previewPath);
    expect(committedPath.some((point) => point.type === 'polygonal')).toBe(true);
    expect(committedPath.every(pointLiesOnSquareEdge)).toBe(true);
    expect(container.querySelector('svg.stroke-spline-overlay__svg')).toBeNull();
  });

  it('转为描边时直接传递当前 lasso spline seed，不再重建 capture spline', async () => {
    const startStrokeSplineSessionFromSeed = vi.fn<[LastStrokeSplineSeed], Promise<boolean>>(
      async () => true
    );
    const cancelCreationPath = vi.fn();
    const switchToBrushTool = vi.fn();
    const harnessRef: { current: LassoSessionHarnessHandle | null } = { current: null };
    const { getByRole } = render(
      <LassoSessionHarness
        ref={(value) => void (harnessRef.current = value)}
        cancelCreationPath={cancelCreationPath}
        switchToBrushTool={switchToBrushTool}
        startStrokeSplineSessionFromSeed={startStrokeSplineSessionFromSeed}
      />
    );

    await act(async () => {
      await harnessRef.current!.startSessionFromCreation(POLYGON_SQUARE_PATH);
    });

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'To Stroke' }));
    });

    expect(startStrokeSplineSessionFromSeed).toHaveBeenCalledTimes(1);
    const firstSeedCall = startStrokeSplineSessionFromSeed.mock.calls[0];
    expect(firstSeedCall).toBeDefined();
    const seed = firstSeedCall![0];
    expect(seed.regularSplinePath.closed).toBe(true);
    expect(seed.regularSplinePath.anchors).toHaveLength(4);
    expect(seed.regularSplinePath.anchors.every((anchor) => anchor.kind === 'corner')).toBe(true);
    expect(
      seed.regularSplinePath.anchors.map((anchor) => ({
        x: anchor.x,
        y: anchor.y,
      }))
    ).toEqual([
      { x: 24, y: 24 },
      { x: 104, y: 24 },
      { x: 104, y: 96 },
      { x: 24, y: 96 },
    ]);
    expect(cancelCreationPath).toHaveBeenCalledTimes(1);
    expect(switchToBrushTool).toHaveBeenCalledTimes(1);
  });
});
