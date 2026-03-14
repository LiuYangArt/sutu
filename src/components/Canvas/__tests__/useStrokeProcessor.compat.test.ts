import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStrokeProcessor } from '../useStrokeProcessor';
import type { SyntheticStrokePoint } from '../splineStroke/types';

type UseStrokeProcessorParams = Parameters<typeof useStrokeProcessor>[0];

function createCanvasStub() {
  const ctx = {
    canvas: { width: 256, height: 256 },
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D;

  return {
    width: 256,
    height: 256,
    getContext: vi.fn(() => ctx),
  } as unknown as HTMLCanvasElement;
}

function createSyntheticPoints(): SyntheticStrokePoint[] {
  return [
    {
      x: 10,
      y: 20,
      pressure: 0.4,
      tiltX: 0,
      tiltY: 0,
      rotation: 0,
      timestampMs: 0,
    },
    {
      x: 36,
      y: 48,
      pressure: 0.6,
      tiltX: 0,
      tiltY: 0,
      rotation: 0,
      timestampMs: 16,
    },
  ];
}

describe('useStrokeProcessor compatibility fallback', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  it('keeps synthetic preview working when preview helpers are missing', async () => {
    const renderGpuFrame = vi.fn();
    const beginBrushStroke = vi.fn(async () => {});
    const processBrushPoint = vi.fn();
    const flushPending = vi.fn();
    const abortBrushStroke = vi.fn();
    const compositeAndRender = vi.fn();

    const params: UseStrokeProcessorParams = {
      canvasRef: { current: createCanvasStub() },
      layerRendererRef: { current: null },
      width: 256,
      height: 256,
      scale: 1,
      activeLayerId: 'layer-1',
      captureBeforeImage: vi.fn(async () => {}),
      currentTool: 'brush' as const,
      brushHardness: 100,
      wetEdge: 0,
      wetEdgeEnabled: false,
      brushBackend: 'gpu' as const,
      useGpuDisplay: true,
      renderGpuFrame,
      getBrushConfig: vi.fn(),
      getShiftLineGuide: vi.fn(() => null),
      constrainShiftLinePoint: vi.fn((x: number, y: number) => ({ x, y })),
      onShiftLineStrokeEnd: vi.fn(),
      isDrawingRef: { current: false },
      strokeStateRef: { current: 'idle' },
      pendingPointsRef: { current: [] },
      inputQueueRef: { current: [] },
      lastRenderedPosRef: { current: null },
      lastInputPosRef: { current: null },
      needsRenderRef: { current: false },
      pendingEndRef: { current: false },
      lagometerRef: {
        current: {
          setBrushRadius: vi.fn(),
          measure: vi.fn(),
        } as unknown as UseStrokeProcessorParams['lagometerRef']['current'],
      },
      fpsCounterRef: {
        current: {
          start: vi.fn(),
          stop: vi.fn(),
          tick: vi.fn(),
        } as unknown as UseStrokeProcessorParams['fpsCounterRef']['current'],
      },
      latencyProfilerRef: {
        current: {
          enable: vi.fn(),
        } as unknown as UseStrokeProcessorParams['latencyProfilerRef']['current'],
      },
      beginBrushStroke,
      processBrushPoint,
      endBrushStroke: vi.fn(async () => {}),
      abortBrushStroke,
      getPreviewCanvas: vi.fn(() => null),
      getPreviewOpacity: vi.fn(() => 1),
      getPreviewCompositeMode: vi.fn(() => 'paint'),
      isStrokeActive: vi.fn(() => true),
      getLastDabPosition: vi.fn(() => null),
      getLastDabSample: vi.fn(() => null),
      getDebugRects: vi.fn(() => null),
      flushPending,
      compositeAndRender,
      saveStrokeToHistory: vi.fn(),
      discardCapturedStrokeHistory: vi.fn(),
      updateThumbnail: vi.fn(),
      resetInputBuffers: vi.fn(),
    };

    const { result } = renderHook(() => useStrokeProcessor(params));

    await act(async () => {
      await result.current.renderSyntheticStrokePreview(createSyntheticPoints(), {
        size: 18,
        flow: 1,
        opacity: 1,
        hardness: 100,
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
      });
    });

    expect(beginBrushStroke).toHaveBeenCalledTimes(1);
    expect(processBrushPoint).toHaveBeenCalledTimes(2);
    expect(flushPending).toHaveBeenCalled();
    expect(renderGpuFrame).toHaveBeenCalledWith(true);
    expect(abortBrushStroke).toHaveBeenCalledTimes(1);
    expect(compositeAndRender).not.toHaveBeenCalled();
  });
});
