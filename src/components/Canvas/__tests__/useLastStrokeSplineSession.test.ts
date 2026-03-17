import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useLastStrokeSplineSession } from '../splineStroke/useLastStrokeSplineSession';
import type {
  LastStrokeCapture,
  LastStrokeSplineSeed,
  SplinePathModel,
  StrokeCapturePoint,
  SyntheticStrokePoint,
} from '../splineStroke/types';
import type { BrushRenderConfig } from '../useBrushRenderer';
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

function createCapture(): LastStrokeCapture {
  return {
    pointerId: 7,
    layerId: 'layer-1',
    tool: 'brush',
    brushSnapshot: createBrushSnapshot(),
    points: [
      createStrokePoint(0, 0, 0),
      createStrokePoint(18, 8, 10),
      createStrokePoint(36, 20, 20),
      createStrokePoint(52, 42, 30),
      createStrokePoint(70, 78, 40),
      createStrokePoint(90, 118, 50),
    ],
  };
}

function createNearLoopCapture(): LastStrokeCapture {
  const points: StrokeCapturePoint[] = [];
  const count = 140;
  const start = 0.1;
  const end = Math.PI * 2 - 0.1;
  for (let index = 0; index < count; index += 1) {
    const t = start + ((end - start) * index) / (count - 1);
    points.push(createStrokePoint(220 + Math.cos(t) * 84, 180 + Math.sin(t) * 122, index * 8, 0.5));
  }
  return {
    pointerId: 11,
    layerId: 'layer-1',
    tool: 'brush',
    brushSnapshot: createBrushSnapshot(),
    points,
  };
}

function createBrushSnapshot(): BrushRenderConfig {
  return {
    size: 18,
    flow: 1,
    opacity: 1,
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

function getAnchorRadiusSpreadRatio(path: SplinePathModel): number {
  const center = path.anchors.reduce(
    (acc, anchor) => ({
      x: acc.x + anchor.x,
      y: acc.y + anchor.y,
    }),
    { x: 0, y: 0 }
  );
  center.x /= path.anchors.length;
  center.y /= path.anchors.length;
  const radii = path.anchors.map((anchor) => Math.hypot(anchor.x - center.x, anchor.y - center.y));
  const minRadius = Math.min(...radii);
  const maxRadius = Math.max(...radii);
  return minRadius <= 1e-6 ? 0 : (maxRadius - minRadius) / minRadius;
}

function createSplineSeed(): LastStrokeSplineSeed {
  return {
    capture: createCapture(),
    regularSplinePath: createSeedPath(),
    circleSplinePath: null,
    canConvertToCircle: false,
    initialCircleMode: false,
  };
}

describe('useLastStrokeSplineSession', () => {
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

  it('records one local snapshot per completed edit and supports undo/redo', async () => {
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      expect(await result.current.startSessionFromCapture(createCapture())).toBe(true);
    });

    expect(result.current.state.status).toBe('editing');
    expect(result.current.canLocalUndo).toBe(false);

    const anchor = result.current.state.spline!.anchors[1]!;
    act(() => {
      result.current.moveAnchor(anchor.id, anchor.x + 20, anchor.y + 16);
      result.current.moveAnchor(anchor.id, anchor.x + 26, anchor.y + 24);
    });

    expect(result.current.canLocalUndo).toBe(false);
    act(() => {
      expect(result.current.finalizePendingEdit()).toBe(true);
    });

    const movedAnchor = result.current.state.spline!.anchors[1]!;
    expect(movedAnchor.x).toBeCloseTo(anchor.x + 26, 5);
    expect(result.current.canLocalUndo).toBe(true);
    expect(result.current.canLocalRedo).toBe(false);

    act(() => {
      expect(result.current.undoLocal()).toBe(true);
    });

    const undoneAnchor = result.current.state.spline!.anchors[1]!;
    expect(undoneAnchor.x).toBeCloseTo(anchor.x, 5);
    expect(result.current.canLocalRedo).toBe(true);

    act(() => {
      expect(result.current.redoLocal()).toBe(true);
    });

    const redoneAnchor = result.current.state.spline!.anchors[1]!;
    expect(redoneAnchor.x).toBeCloseTo(anchor.x + 26, 5);
  });

  it('uses provided spline seed path directly instead of refitting capture points', async () => {
    const seed = createSplineSeed();
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      expect(await result.current.startSessionFromSplineSeed(seed)).toBe(true);
    });

    expect(result.current.state.status).toBe('editing');
    expect(result.current.state.spline).toEqual(seed.regularSplinePath);
    expect(result.current.state.regularSplinePath).toEqual(seed.regularSplinePath);
    expect(result.current.canConvertToCircle).toBe(false);
  });

  it('treats first local undo as cancel when no spline edit snapshot exists yet', async () => {
    const abortCurrentStroke = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke,
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      expect(await result.current.startSessionFromCapture(createCapture())).toBe(true);
    });

    expect(result.current.state.status).toBe('editing');

    act(() => {
      expect(result.current.undoLocal()).toBe(true);
    });

    await waitFor(() => {
      expect(abortCurrentStroke).toHaveBeenCalledTimes(1);
      expect(result.current.state.status).toBe('idle');
    });
  });

  it('pushes closed toggle into local history and clears history on cancel', async () => {
    const abortCurrentStroke = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke,
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    act(() => {
      result.current.setClosed(true);
    });

    expect(result.current.state.spline!.closed).toBe(true);
    const closedFirstAnchor = result.current.state.spline!.anchors[0]!;
    const closedLastAnchor =
      result.current.state.spline!.anchors[result.current.state.spline!.anchors.length - 1]!;
    expect(closedFirstAnchor.role).toBe('turn');
    expect(closedLastAnchor.role).toBe('turn');
    expect(closedFirstAnchor.handleIn.x).not.toBeCloseTo(closedFirstAnchor.x, 6);
    expect(closedLastAnchor.handleOut.y).not.toBeCloseTo(closedLastAnchor.y, 6);

    act(() => {
      result.current.setClosed(false);
    });
    const reopenedFirstAnchor = result.current.state.spline!.anchors[0]!;
    const reopenedLastAnchor =
      result.current.state.spline!.anchors[result.current.state.spline!.anchors.length - 1]!;
    expect(reopenedFirstAnchor.role).toBe('endpoint');
    expect(reopenedLastAnchor.role).toBe('endpoint');
    expect(reopenedFirstAnchor.handleIn.x).toBeCloseTo(reopenedFirstAnchor.x, 6);
    expect(reopenedFirstAnchor.handleOut.y).toBeCloseTo(reopenedFirstAnchor.y, 6);
    expect(reopenedLastAnchor.handleIn.x).toBeCloseTo(reopenedLastAnchor.x, 6);
    expect(reopenedLastAnchor.handleOut.y).toBeCloseTo(reopenedLastAnchor.y, 6);
    expect(result.current.canLocalUndo).toBe(true);

    await act(async () => {
      await result.current.cancelSession('manual');
    });

    expect(abortCurrentStroke).toHaveBeenCalledTimes(1);
    expect(result.current.state.status).toBe('idle');
    expect(result.current.canLocalUndo).toBe(false);
    expect(result.current.canLocalRedo).toBe(false);
  });

  it('scales spline geometry without changing render brush size', async () => {
    const renderSyntheticStrokePreview = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview,
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    const initialFrame = result.current.state.frameBounds!;
    const initialBrushSize = result.current.state.renderBrushSnapshot!.size;
    const initialAnchorX = result.current.state.spline!.anchors[2]!.x;

    act(() => {
      expect(
        result.current.beginTransformDrag({
          type: 'corner-scale',
          pointerId: 11,
          corner: 'br',
          preserveAspect: true,
        })
      ).toBe(true);
      expect(
        result.current.updateTransformDrag({
          pointerId: 11,
          point: {
            x: initialFrame.x + initialFrame.width + 36,
            y: initialFrame.y + initialFrame.height + 36,
          },
          preserveAspect: true,
        })
      ).toBe(true);
      expect(result.current.finishTransformDrag(11)).toBe(true);
    });

    expect(result.current.state.renderBrushSnapshot!.size).toBe(initialBrushSize);
    expect(result.current.state.frameBounds!.width).toBeGreaterThan(initialFrame.width);
    expect(result.current.state.spline!.anchors[2]!.x).toBeGreaterThan(initialAnchorX);
    expect(result.current.canLocalUndo).toBe(true);
    expect(renderSyntheticStrokePreview).toHaveBeenCalled();
  });

  it('moves whole spline geometry when dragging frame body', async () => {
    const renderSyntheticStrokePreview = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview,
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    const beforeAnchor = result.current.state.spline!.anchors[1]!;
    const startPoint = {
      x: result.current.state.frameBounds!.x + 8,
      y: result.current.state.frameBounds!.y + 6,
    };
    const deltaX = 24;
    const deltaY = -12;

    act(() => {
      expect(
        result.current.beginTransformDrag({
          type: 'move',
          pointerId: 23,
          startPoint,
        })
      ).toBe(true);
      expect(
        result.current.updateTransformDrag({
          pointerId: 23,
          point: {
            x: startPoint.x + deltaX,
            y: startPoint.y + deltaY,
          },
        })
      ).toBe(true);
      expect(result.current.finishTransformDrag(23)).toBe(true);
    });

    const movedAnchor = result.current.state.spline!.anchors[1]!;
    expect(movedAnchor.x).toBeCloseTo(beforeAnchor.x + deltaX, 5);
    expect(movedAnchor.y).toBeCloseTo(beforeAnchor.y + deltaY, 5);
    expect(result.current.canLocalUndo).toBe(true);
    expect(renderSyntheticStrokePreview).toHaveBeenCalled();
  });

  it('syncs render brush snapshot only when explicitly committed', async () => {
    const renderSyntheticStrokePreview = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview,
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    const nextBrushSnapshot: BrushRenderConfig = {
      ...createBrushSnapshot(),
      size: 42,
      flow: 0.62,
      opacity: 0.48,
    };

    await act(async () => {
      expect(result.current.syncRenderBrushSnapshot(nextBrushSnapshot)).toBe(true);
    });

    expect(result.current.state.renderBrushSnapshot).toMatchObject({
      size: 42,
      flow: 0.62,
      opacity: 0.48,
    });
    expect(result.current.state.frameBounds!.inflateBy).toBe(21);
    await waitFor(() => {
      expect(renderSyntheticStrokePreview).toHaveBeenLastCalledWith(
        expect.any(Array),
        expect.objectContaining({
          size: 42,
          flow: 0.62,
          opacity: 0.48,
        })
      );
    });
  });

  it('uses the newly committed brush snapshot in the first rebuilt preview frame', async () => {
    const renderSyntheticStrokePreview = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview,
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    const callsBeforeSync = renderSyntheticStrokePreview.mock.calls.length;
    const nextBrushSnapshot: BrushRenderConfig = {
      ...createBrushSnapshot(),
      texture: {
        id: 'tip-next',
        data: '',
        width: 4,
        height: 4,
      },
    };

    await act(async () => {
      expect(result.current.syncRenderBrushSnapshot(nextBrushSnapshot)).toBe(true);
    });

    await waitFor(() => {
      expect(renderSyntheticStrokePreview.mock.calls.length).toBeGreaterThan(callsBeforeSync);
    });

    const firstPreviewCallAfterSync = renderSyntheticStrokePreview.mock.calls[callsBeforeSync] as
      | [SyntheticStrokePoint[], BrushRenderConfig]
      | undefined;
    expect(firstPreviewCallAfterSync).toBeDefined();
    const [, brushSnapshotUsed] = firstPreviewCallAfterSync!;
    expect(brushSnapshotUsed.texture?.id).toBe('tip-next');
  });

  it('skips brush sync when the committed snapshot is value-equivalent', async () => {
    const renderSyntheticStrokePreview = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview,
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    const previewCallCountBefore = renderSyntheticStrokePreview.mock.calls.length;

    const equivalentSnapshot: BrushRenderConfig = {
      ...result.current.state.renderBrushSnapshot!,
    };

    await act(async () => {
      expect(result.current.syncRenderBrushSnapshot(equivalentSnapshot)).toBe(false);
    });

    expect(renderSyntheticStrokePreview).toHaveBeenCalledTimes(previewCallCountBefore);
  });

  it('rebuilds preview while moving spline handle', async () => {
    const renderSyntheticStrokePreview = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview,
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });

    const anchor = result.current.state.spline!.anchors[1]!;
    const before = renderSyntheticStrokePreview.mock.calls.length;

    act(() => {
      result.current.moveHandle(anchor.id, 'in', anchor.handleIn.x + 16, anchor.handleIn.y + 8);
      result.current.moveHandle(anchor.id, 'in', anchor.handleIn.x + 26, anchor.handleIn.y + 16);
    });

    await waitFor(() => {
      expect(renderSyntheticStrokePreview.mock.calls.length).toBeGreaterThan(before);
    });
  });

  it('auto-commits spline session when switching to another tool', async () => {
    const applySyntheticStroke = vi.fn(async () => {});
    const { result, rerender } = renderHook(
      ({ tool }) =>
        useLastStrokeSplineSession({
          activeLayerId: 'layer-1',
          currentTool: tool,
          abortCurrentStroke: vi.fn(async () => {}),
          renderSyntheticStrokePreview: vi.fn(async () => {}),
          applySyntheticStroke,
        }),
      {
        initialProps: { tool: 'brush' as ToolType },
      }
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });
    expect(result.current.state.status).toBe('editing');

    await act(async () => {
      rerender({ tool: 'lasso' as ToolType });
    });

    await waitFor(() => {
      expect(applySyntheticStroke).toHaveBeenCalledTimes(1);
      expect(result.current.state.status).toBe('idle');
    });
  });

  it('keeps spline session while temporary Alt eyedropper is active', async () => {
    const applySyntheticStroke = vi.fn(async () => {});
    const { result, rerender } = renderHook(
      ({ tool, suspendAutoCommitForTemporaryEyedropper }) =>
        useLastStrokeSplineSession({
          activeLayerId: 'layer-1',
          currentTool: tool,
          suspendAutoCommitForTemporaryEyedropper,
          abortCurrentStroke: vi.fn(async () => {}),
          renderSyntheticStrokePreview: vi.fn(async () => {}),
          applySyntheticStroke,
        }),
      {
        initialProps: {
          tool: 'brush' as ToolType,
          suspendAutoCommitForTemporaryEyedropper: false,
        },
      }
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createCapture());
    });
    expect(result.current.state.status).toBe('editing');

    await act(async () => {
      rerender({
        tool: 'eyedropper' as ToolType,
        suspendAutoCommitForTemporaryEyedropper: true,
      });
    });

    expect(applySyntheticStroke).not.toHaveBeenCalled();
    expect(result.current.state.status).toBe('editing');
  });

  it('converts near-loop stroke to ellipse or perfect circle without toggling back to regular mode', async () => {
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createNearLoopCapture());
    });

    expect(result.current.canConvertToCircle).toBe(true);
    expect(result.current.isCircleMode).toBe(false);

    act(() => {
      expect(result.current.convertToCircle(false)).toBe(true);
    });
    expect(result.current.isCircleMode).toBe(true);
    expect(result.current.state.spline!.closed).toBe(true);
    expect(getAnchorRadiusSpreadRatio(result.current.state.spline!)).toBeGreaterThan(0.08);

    act(() => {
      expect(result.current.convertToCircle(true)).toBe(true);
    });
    expect(result.current.isCircleMode).toBe(true);
    expect(getAnchorRadiusSpreadRatio(result.current.state.spline!)).toBeLessThan(0.03);
  });

  it('converts near-loop stroke to regular polygon and keeps Shift polygon drag as regular polygon', async () => {
    const { result } = renderHook(() =>
      useLastStrokeSplineSession({
        activeLayerId: 'layer-1',
        currentTool: 'brush',
        abortCurrentStroke: vi.fn(async () => {}),
        renderSyntheticStrokePreview: vi.fn(async () => {}),
        applySyntheticStroke: vi.fn(async () => {}),
      })
    );

    await act(async () => {
      await result.current.startSessionFromCapture(createNearLoopCapture());
    });

    act(() => {
      expect(result.current.convertToPolygon(6, false, true)).toBe(true);
    });
    expect(result.current.isPolygonMode).toBe(true);
    expect(result.current.state.spline?.anchors).toHaveLength(6);

    act(() => {
      result.current.beginPolygonDrag();
      expect(result.current.updatePolygonDrag(54, true)).toBe(true);
      result.current.finishPolygonDrag();
    });

    expect(result.current.isPolygonMode).toBe(true);
    expect(result.current.state.polygonRegular).toBe(true);
    expect(result.current.state.spline?.anchors).toHaveLength(9);
    expect(getAnchorRadiusSpreadRatio(result.current.state.spline!)).toBeLessThan(0.03);
  });
});
