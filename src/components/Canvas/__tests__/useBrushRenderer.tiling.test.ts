import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useBrushRenderer, type BrushRenderConfig } from '../useBrushRenderer';
import { StrokeAccumulator } from '@/utils/strokeBuffer';

function createConfig(): BrushRenderConfig {
  return {
    size: 16,
    flow: 1,
    opacity: 1,
    hardness: 100,
    maskType: 'gaussian',
    spacing: 0.25,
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
}

function emitStroke(
  processPoint: ReturnType<typeof useBrushRenderer>['processPoint'],
  config: BrushRenderConfig,
  options: {
    startX: number;
    endX: number;
    y: number;
    count: number;
  }
): void {
  const { startX, endX, y, count } = options;
  for (let i = 0; i < count; i += 1) {
    const ratio = count <= 1 ? 0 : i / (count - 1);
    const x = startX + (endX - startX) * ratio;
    processPoint(x, y, 0.8, config, i, undefined, {
      timestampMs: i * 4,
      source: 'pointerevent',
      phase: i === 0 ? 'down' : 'move',
      hostTimeUs: i * 4_000,
      deviceTimeUs: i * 4_000,
    });
  }
}

describe('useBrushRenderer tiling mode', () => {
  let getContextSpy: ReturnType<typeof vi.spyOn>;
  let stampDabSpy: ReturnType<typeof vi.spyOn>;
  let stampSecondarySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    const mockCtx = {
      createImageData: (width: number, height: number) => new ImageData(width, height),
      clearRect: vi.fn(),
    };

    // @ts-expect-error test mock
    getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return mockCtx as any;
    });

    stampDabSpy = vi.spyOn(StrokeAccumulator.prototype, 'stampDab') as ReturnType<typeof vi.spyOn>;
    stampDabSpy.mockImplementation(() => {});
    stampSecondarySpy = vi.spyOn(StrokeAccumulator.prototype, 'stampSecondaryDab') as ReturnType<
      typeof vi.spyOn
    >;
    stampSecondarySpy.mockImplementation(() => {});
  });

  afterEach(() => {
    getContextSpy.mockRestore();
    stampDabSpy.mockRestore();
    stampSecondarySpy.mockRestore();
  });

  it('replicates main dabs across wrapped edges when tiling is enabled', async () => {
    const config = createConfig();
    config.tilingEnabled = true;

    const { result } = renderHook(() =>
      useBrushRenderer({
        width: 100,
        height: 100,
        renderMode: 'cpu',
      })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      emitStroke(result.current.processPoint, config, {
        startX: 92,
        endX: 99,
        y: 44,
        count: 16,
      });
    });

    const stampedXs = stampDabSpy.mock.calls
      .map((call) => (call[0] as { x?: number } | undefined)?.x)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));

    expect(stampedXs.length).toBeGreaterThan(0);
    expect(stampedXs.some((x) => x < 0)).toBe(true);
    expect(stampedXs.some((x) => x > 90)).toBe(true);
  });

  it('keeps original stamp behavior when tiling is disabled', async () => {
    const config = createConfig();
    config.tilingEnabled = false;

    const { result } = renderHook(() =>
      useBrushRenderer({
        width: 100,
        height: 100,
        renderMode: 'cpu',
      })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      emitStroke(result.current.processPoint, config, {
        startX: 92,
        endX: 99,
        y: 44,
        count: 16,
      });
    });

    const stampedXs = stampDabSpy.mock.calls
      .map((call) => (call[0] as { x?: number } | undefined)?.x)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));

    expect(stampedXs.length).toBeGreaterThan(0);
    expect(stampedXs.every((x) => x >= 0)).toBe(true);
  });

  it('forces horizontal wrap for panorama documents even when tiling is disabled', async () => {
    const config = createConfig();
    config.tilingEnabled = false;
    config.canvasWrapMode = 'panoramaX';

    const { result } = renderHook(() =>
      useBrushRenderer({
        width: 100,
        height: 100,
        renderMode: 'cpu',
      })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      emitStroke(result.current.processPoint, config, {
        startX: 92,
        endX: 99,
        y: 44,
        count: 16,
      });
    });

    const stampedXs = stampDabSpy.mock.calls
      .map((call) => (call[0] as { x?: number } | undefined)?.x)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));

    expect(stampedXs.length).toBeGreaterThan(0);
    expect(stampedXs.some((x) => x < 0)).toBe(true);
  });

  it('does not create screen-edge replicas for skysphere projective dabs', async () => {
    const config = createConfig();
    config.tilingEnabled = false;
    config.canvasWrapMode = 'panoramaX';
    config.surfaceMode = 'skysphere3d';
    config.skysphereProjection = {
      angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
      documentWidth: 100,
      documentHeight: 100,
      surfaceWidth: 100,
      surfaceHeight: 100,
    };

    const { result } = renderHook(() =>
      useBrushRenderer({
        width: 100,
        height: 100,
        renderMode: 'cpu',
      })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      emitStroke(result.current.processPoint, config, {
        startX: 92,
        endX: 99,
        y: 44,
        count: 16,
      });
    });

    const stampedXs = stampDabSpy.mock.calls
      .map((call) => (call[0] as { x?: number } | undefined)?.x)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));

    expect(stampedXs.length).toBeGreaterThan(0);
    expect(stampedXs.every((x) => x >= 0 && x <= 100)).toBe(true);
  });

  it('replicates dual-brush secondary dabs on wrapped edges', async () => {
    const config = createConfig();
    config.tilingEnabled = true;
    config.dualBrushEnabled = true;
    config.dualBrush = {
      enabled: true,
      brushId: 'dual-test',
      brushIndex: 0,
      brushName: 'Dual Test',
      mode: 'multiply',
      flip: false,
      size: 12,
      sizeRatio: 0.75,
      spacing: 0.25,
      roundness: 100,
      scatter: 0,
      bothAxes: false,
      count: 1,
    };

    const { result } = renderHook(() =>
      useBrushRenderer({
        width: 100,
        height: 100,
        renderMode: 'cpu',
      })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      emitStroke(result.current.processPoint, config, {
        startX: 1,
        endX: 7,
        y: 36,
        count: 18,
      });
    });

    const secondaryXs = stampSecondarySpy.mock.calls
      .map((call) => call[0] as number | undefined)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));

    expect(secondaryXs.length).toBeGreaterThan(0);
    expect(secondaryXs.some((x) => x > 100)).toBe(true);
  });

  it('does not create screen-edge replicas for skysphere secondary dabs', async () => {
    const config = createConfig();
    config.tilingEnabled = true;
    config.canvasWrapMode = 'panoramaX';
    config.surfaceMode = 'skysphere3d';
    config.skysphereProjection = {
      angles: { yaw: 0, pitch: 0, fovDegrees: 55 },
      documentWidth: 100,
      documentHeight: 100,
      surfaceWidth: 100,
      surfaceHeight: 100,
    };
    config.dualBrushEnabled = true;
    config.dualBrush = {
      enabled: true,
      brushId: 'dual-test',
      brushIndex: 0,
      brushName: 'Dual Test',
      mode: 'multiply',
      flip: false,
      size: 12,
      sizeRatio: 0.75,
      spacing: 0.25,
      roundness: 100,
      scatter: 0,
      bothAxes: false,
      count: 1,
    };

    const { result } = renderHook(() =>
      useBrushRenderer({
        width: 100,
        height: 100,
        renderMode: 'cpu',
      })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      emitStroke(result.current.processPoint, config, {
        startX: 1,
        endX: 7,
        y: 36,
        count: 18,
      });
    });

    const secondaryXs = stampSecondarySpy.mock.calls
      .map((call) => call[0] as number | undefined)
      .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));

    expect(secondaryXs.length).toBeGreaterThan(0);
    expect(secondaryXs.every((x) => x >= 0 && x <= 100)).toBe(true);
  });
});
