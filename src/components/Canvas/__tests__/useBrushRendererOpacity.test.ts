import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useBrushRenderer, type BrushRenderConfig } from '../useBrushRenderer';
import { StrokeAccumulator } from '@/utils/strokeBuffer';

describe('useBrushRenderer opacity pipeline', () => {
  let getContextSpy: ReturnType<typeof vi.spyOn>;
  let stampSpy: ReturnType<typeof vi.spyOn>;
  let endStrokeSpy: ReturnType<typeof vi.spyOn>;
  let consoleInfoSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    const mockCtx = {
      createImageData: (width: number, height: number) => new ImageData(width, height),
      clearRect: vi.fn(),
    };

    // @ts-expect-error - Mocking getContext for testing
    getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return mockCtx as any;
    });

    stampSpy = vi.spyOn(StrokeAccumulator.prototype, 'stampDab') as ReturnType<typeof vi.spyOn>;
    stampSpy.mockImplementation(() => {});
    endStrokeSpy = vi.spyOn(StrokeAccumulator.prototype, 'endStroke') as ReturnType<
      typeof vi.spyOn
    >;
    endStrokeSpy.mockImplementation(() => ({ left: 0, top: 0, right: 0, bottom: 0 }));
    consoleInfoSpy = vi.spyOn(console, 'info') as unknown as ReturnType<typeof vi.spyOn>;
    consoleInfoSpy.mockImplementation(() => undefined);
    (
      window as typeof window & {
        __tabletInputTraceEnabled?: boolean;
      }
    ).__tabletInputTraceEnabled = true;
  });

  afterEach(() => {
    getContextSpy.mockRestore();
    stampSpy.mockRestore();
    endStrokeSpy.mockRestore();
    consoleInfoSpy?.mockRestore();
    consoleInfoSpy = null;
    (
      window as typeof window & {
        __tabletInputTraceEnabled?: boolean;
      }
    ).__tabletInputTraceEnabled = false;
  });

  it('applies stroke opacity at composite stage (not baked into dabs)', async () => {
    const config: BrushRenderConfig = {
      size: 100,
      flow: 1,
      opacity: 0.5,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 128, height: 128, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(64, 64, 1.0, config);
      // KritaPressurePipeline emits by spacing; feed enough travel to cross at least one interval.
      for (let i = 1; i <= 8; i += 1) {
        result.current.processPoint(64 + i * 4, 64, 1.0, config);
      }
    });

    // Preview should be composited with stroke-level opacity.
    expect(result.current.getPreviewOpacity()).toBeCloseTo(0.5, 5);

    // Dabs should NOT bake in base opacity; they should use a per-dab multiplier (defaults to 1).
    expect(stampSpy).toHaveBeenCalled();
    const firstDab = stampSpy.mock.calls[0]?.[0] as { dabOpacity?: number } | undefined;
    expect(firstDab?.dabOpacity ?? 1.0).toBeCloseTo(1.0, 5);

    await act(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await result.current.endStroke({} as any);
    });

    // Final composite must use the same stroke-level opacity.
    expect(endStrokeSpy).toHaveBeenCalled();
    const compositeOpacity = endStrokeSpy.mock.calls[0]?.[1] as number | undefined;
    expect(compositeOpacity).toBeCloseTo(0.5, 5);
  });

  it('forces toolbar pressure flow through transfer pipeline when transfer uses non-pressure control', async () => {
    const config: BrushRenderConfig = {
      size: 40,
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
      pressureFlowEnabled: true,
      pressureOpacityEnabled: false,
      pressureCurve: 'linear',
      texture: null,
      shapeDynamicsEnabled: false,
      scatterEnabled: false,
      colorDynamicsEnabled: false,
      wetEdgeEnabled: false,
      wetEdge: 0,
      buildupEnabled: false,
      transferEnabled: true,
      transfer: {
        opacityJitter: 0,
        opacityControl: 'off',
        minimumOpacity: 0,
        flowJitter: 0,
        flowControl: 'penTilt',
        minimumFlow: 0,
      },
      textureEnabled: false,
      noiseEnabled: false,
      dualBrushEnabled: false,
      strokeCompositeMode: 'paint',
    };

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 0.4, config, 0, { tiltX: 0, tiltY: 0, rotation: 0 });
      for (let i = 1; i <= 8; i += 1) {
        result.current.processPoint(i * 4, 0, 0.4, config, i, {
          tiltX: 0,
          tiltY: 0,
          rotation: 0,
        });
      }
    });

    expect(stampSpy).toHaveBeenCalled();
    const maxFlow = Math.max(
      ...stampSpy.mock.calls
        .map((call) => (call[0] as { flow?: number } | undefined)?.flow ?? 0)
        .filter((flow) => Number.isFinite(flow))
    );
    expect(maxFlow).toBeGreaterThan(0.15);
  });

  it('does not emit stationary dabs when buildup is disabled', async () => {
    const config: BrushRenderConfig = {
      size: 40,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 160, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(32, 24, 0.8, config, 0, undefined, {
        timestampMs: 0,
        source: 'pointerevent',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
      });
      result.current.processPoint(32, 24, 0.8, config, 1, undefined, {
        timestampMs: 250,
        source: 'pointerevent',
        phase: 'move',
        hostTimeUs: 250_000,
        deviceTimeUs: 250_000,
      });
      result.current.processPoint(32, 24, 0.8, config, 2, undefined, {
        timestampMs: 500,
        source: 'pointerevent',
        phase: 'move',
        hostTimeUs: 500_000,
        deviceTimeUs: 500_000,
      });
    });

    expect(stampSpy).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'dom seeded path',
      sessionOwner: 'dom_seeded' as const,
      ingressPath: 'pointerdown_seed' as const,
      seedState: 'seed_bound' as const,
    },
    {
      name: 'native fallback path',
      sessionOwner: 'native_fallback' as const,
      ingressPath: 'native_tick' as const,
      seedState: 'seed_bound' as const,
    },
  ])(
    'injects low-pressure starter dab when pipeline emits none ($name)',
    async ({ sessionOwner, ingressPath, seedState }) => {
      const config: BrushRenderConfig = {
        size: 2,
        flow: 1,
        opacity: 1,
        hardness: 100,
        maskType: 'gaussian',
        spacing: 0.2,
        roundness: 100,
        angle: 0,
        color: '#000000',
        backgroundColor: '#ffffff',
        pressureSizeEnabled: true,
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

      const { result } = renderHook(() =>
        useBrushRenderer({ width: 160, height: 120, renderMode: 'cpu' })
      );

      await act(async () => {
        await result.current.beginStroke(100, 0);
      });

      act(() => {
        result.current.processPoint(20, 20, 0.03, config, 0, undefined, {
          timestampMs: 0,
          source: 'wintab',
          phase: 'down',
          hostTimeUs: 0,
          deviceTimeUs: 0,
          sessionOwner,
          ingressPath,
          seedState,
        });
      });

      expect(stampSpy).toHaveBeenCalledTimes(1);
      const starterDab = stampSpy.mock.calls[0]?.[0] as { dabOpacity?: number } | undefined;
      expect(starterDab?.dabOpacity ?? 0).toBeGreaterThanOrEqual(0.03);
    }
  );

  it('classifies low-pressure dabs with dabs_count=0 as input_without_dabs', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 1, config, 1, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 0.04, config, 2, undefined, {
        timestampMs: 17,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 17_000,
        deviceTimeUs: 17_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const classificationCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' &&
        call[0].includes('[TabletTrace][frontend.low_pressure.dab_classification]')
    );
    expect(classificationCalls.length).toBeGreaterThan(0);
    const payload = classificationCalls[classificationCalls.length - 1]?.[1] as
      | {
          classification?: string;
          dabs_count?: number;
          session_owner?: string;
          ingress_path?: string;
          low_pressure_unclassified_count?: number;
        }
      | undefined;
    expect(payload?.classification).toBe('input_without_dabs');
    expect(payload?.dabs_count ?? -1).toBe(0);
    expect(payload?.session_owner).toBe('dom_seeded');
    expect(payload?.ingress_path).toBe('pointerdown_seed');
    expect(payload?.low_pressure_unclassified_count ?? -1).toBe(0);
  });

  it('injects pressure-guaranteed dab when enabled and pipeline emits none', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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
      pressureInputGuaranteesDab: true,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 1, config, 1, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 0.04, config, 2, undefined, {
        timestampMs: 17,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 17_000,
        deviceTimeUs: 17_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          dabs_count?: number;
          pressure_input_guarantees_dab_injected?: boolean;
          low_pressure_starter_injected?: boolean;
          low_pressure_continuation_injected?: boolean;
          native_fallback_starter_min_dab_injected?: boolean;
          native_fallback_min_dab_injected?: boolean;
          session_owner?: string;
          ingress_path?: string;
        }
      | undefined;
    expect(payload?.pressure_input_guarantees_dab_injected).toBe(true);
    expect(payload?.low_pressure_starter_injected).toBe(false);
    expect(payload?.low_pressure_continuation_injected).toBe(false);
    expect(payload?.native_fallback_starter_min_dab_injected).toBe(false);
    expect(payload?.native_fallback_min_dab_injected).toBe(false);
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.session_owner).toBe('dom_seeded');
    expect(payload?.ingress_path).toBe('pointerdown_seed');

    const anomalyCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' &&
        call[0].includes('[TabletTrace][frontend.anomaly.input_without_dabs]')
    );
    expect(anomalyCalls.length).toBeGreaterThan(0);
    const anomalyPayload = anomalyCalls[anomalyCalls.length - 1]?.[1] as
      | {
          recovered_by_pressure_input_guarantees_dab?: boolean;
        }
      | undefined;
    expect(anomalyPayload?.recovered_by_pressure_input_guarantees_dab).toBe(true);
  });

  it('does not inject pressure-guaranteed dab when disabled', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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
      pressureInputGuaranteesDab: false,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 1, config, 1, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 0.04, config, 2, undefined, {
        timestampMs: 17,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 17_000,
        deviceTimeUs: 17_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          dabs_count?: number;
          pressure_input_guarantees_dab_injected?: boolean;
        }
      | undefined;
    expect(payload?.pressure_input_guarantees_dab_injected).toBe(false);
    expect(payload?.dabs_count ?? -1).toBe(0);
  });

  it('does not inject pressure-guaranteed dab when pressure is zero', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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
      pressureInputGuaranteesDab: true,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(20, 20, 0, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          input_pressure_0_1?: number;
          pressure_input_guarantees_dab_injected?: boolean;
        }
      | undefined;
    expect(payload?.input_pressure_0_1).toBe(0);
    expect(payload?.pressure_input_guarantees_dab_injected).toBe(false);
  });

  it('does not inject pressure-guaranteed dab on up phase', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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
      pressureInputGuaranteesDab: true,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(20, 20, 0.3, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'up',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          phase?: string;
          pressure_input_guarantees_dab_injected?: boolean;
        }
      | undefined;
    expect(payload?.phase).toBe('up');
    expect(payload?.pressure_input_guarantees_dab_injected).toBe(false);
  });

  it('injects low-pressure continuation dab for non-first move when pipeline emits none', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 1, config, 1, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
      result.current.processPoint(37, 0, 0.04, config, 2, undefined, {
        timestampMs: 17,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 17_000,
        deviceTimeUs: 17_000,
        sessionOwner: 'dom_seeded',
        ingressPath: 'pointerdown_seed',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const classificationCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' &&
        call[0].includes('[TabletTrace][frontend.low_pressure.dab_classification]')
    );
    expect(classificationCalls.length).toBeGreaterThan(0);
    const payload = classificationCalls[classificationCalls.length - 1]?.[1] as
      | {
          classification?: string;
          dabs_count?: number;
          session_owner?: string;
          ingress_path?: string;
          low_pressure_continuation_injected?: boolean;
          low_pressure_unclassified_count?: number;
        }
      | undefined;
    expect(payload?.classification).not.toBe('input_without_dabs');
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.low_pressure_continuation_injected).toBe(true);
    expect(payload?.session_owner).toBe('dom_seeded');
    expect(payload?.ingress_path).toBe('pointerdown_seed');
    expect(payload?.low_pressure_unclassified_count ?? -1).toBe(0);
  });

  it('injects native-fallback continuation dab for non-low-pressure move when pipeline emits none', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 1, config, 1, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
      result.current.processPoint(37, 0, 0.12, config, 2, undefined, {
        timestampMs: 17,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 17_000,
        deviceTimeUs: 17_000,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          native_fallback_min_dab_injected?: boolean;
          dabs_count?: number;
          session_owner?: string;
          ingress_path?: string;
        }
      | undefined;
    expect(payload?.native_fallback_min_dab_injected).toBe(true);
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.session_owner).toBe('native_fallback');
    expect(payload?.ingress_path).toBe('native_tick');

    const anomalyCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' &&
        call[0].includes('[TabletTrace][frontend.anomaly.input_without_dabs]')
    );
    expect(anomalyCalls.length).toBeGreaterThan(0);
    const anomalyPayload = anomalyCalls[anomalyCalls.length - 1]?.[1] as
      | {
          recovered_by_native_fallback_min_dab?: boolean;
          recovered_by_continuation?: boolean;
          session_owner?: string;
          ingress_path?: string;
        }
      | undefined;
    expect(anomalyPayload?.recovered_by_native_fallback_min_dab).toBe(true);
    expect(anomalyPayload?.recovered_by_continuation).toBe(true);
    expect(anomalyPayload?.session_owner).toBe('native_fallback');
    expect(anomalyPayload?.ingress_path).toBe('native_tick');
  });

  it('injects native-fallback continuation dab even when move gap is tiny', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36, 0, 1, config, 1, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
      result.current.processPoint(36.3, 0, 0.12, config, 2, undefined, {
        timestampMs: 17,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 17_000,
        deviceTimeUs: 17_000,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          native_fallback_min_dab_injected?: boolean;
          dabs_count?: number;
          session_owner?: string;
          ingress_path?: string;
        }
      | undefined;
    expect(payload?.native_fallback_min_dab_injected).toBe(true);
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.session_owner).toBe('native_fallback');
    expect(payload?.ingress_path).toBe('native_tick');
  });

  it('injects native-fallback starter min dab when the first accepted point is move', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(20, 16, 0.12, config, 0, undefined, {
        timestampMs: 16,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 16_000,
        deviceTimeUs: 16_000,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          native_fallback_starter_min_dab_injected?: boolean;
          dabs_count?: number;
          phase?: string;
          session_owner?: string;
        }
      | undefined;
    expect(payload?.native_fallback_starter_min_dab_injected).toBe(true);
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.phase).toBe('move');
    expect(payload?.session_owner).toBe('native_fallback');
  });

  it('injects native-fallback starter min dab for mid-low down when pipeline emits none', async () => {
    const config: BrushRenderConfig = {
      size: 24,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(20, 20, 0.12, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const emitCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' && call[0].includes('[TabletTrace][frontend.canvas.dab_emit]')
    );
    expect(emitCalls.length).toBeGreaterThan(0);
    const payload = emitCalls[emitCalls.length - 1]?.[1] as
      | {
          native_fallback_starter_min_dab_injected?: boolean;
          recovered_by_starter?: boolean;
          dabs_count?: number;
          session_owner?: string;
          ingress_path?: string;
        }
      | undefined;
    expect(payload?.native_fallback_starter_min_dab_injected).toBe(true);
    expect(payload?.recovered_by_starter).toBe(true);
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.session_owner).toBe('native_fallback');
    expect(payload?.ingress_path).toBe('native_tick');
  });

  it('classifies low-pressure dabs with low renderable opacity as render_invisible', async () => {
    const config: BrushRenderConfig = {
      size: 20,
      flow: 1,
      opacity: 0.005,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 192, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1, config, 0, undefined, {
        timestampMs: 0,
        source: 'wintab',
        phase: 'down',
        hostTimeUs: 0,
        deviceTimeUs: 0,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
      result.current.processPoint(40, 0, 0.05, config, 1, undefined, {
        timestampMs: 32,
        source: 'wintab',
        phase: 'move',
        hostTimeUs: 32_000,
        deviceTimeUs: 32_000,
        sessionOwner: 'native_fallback',
        ingressPath: 'native_tick',
        seedState: 'seed_bound',
      });
    });

    const traceSpy = consoleInfoSpy!;
    const classificationCalls = traceSpy.mock.calls.filter(
      (call) =>
        typeof call[0] === 'string' &&
        call[0].includes('[TabletTrace][frontend.low_pressure.dab_classification]')
    );
    expect(classificationCalls.length).toBeGreaterThan(0);
    const payload = classificationCalls[classificationCalls.length - 1]?.[1] as
      | {
          classification?: string;
          dabs_count?: number;
          session_owner?: string;
          ingress_path?: string;
          low_pressure_unclassified_count?: number;
        }
      | undefined;
    expect(payload?.classification).toBe('render_invisible');
    expect(payload?.dabs_count ?? 0).toBeGreaterThan(0);
    expect(payload?.session_owner).toBe('native_fallback');
    expect(payload?.ingress_path).toBe('native_tick');
    expect(payload?.low_pressure_unclassified_count ?? -1).toBe(0);
  });

  it('keeps sub-pixel pressure-size continuity by converting tiny size to alpha coverage', async () => {
    const config: BrushRenderConfig = {
      size: 2,
      flow: 1,
      opacity: 1,
      hardness: 100,
      maskType: 'gaussian',
      spacing: 0.2,
      roundness: 100,
      angle: 0,
      color: '#000000',
      backgroundColor: '#ffffff',
      pressureSizeEnabled: true,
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

    const { result } = renderHook(() =>
      useBrushRenderer({ width: 160, height: 120, renderMode: 'cpu' })
    );

    await act(async () => {
      await result.current.beginStroke(100, 0);
    });

    act(() => {
      result.current.processPoint(0, 0, 1.0, config);
      for (let i = 1; i <= 8; i += 1) {
        result.current.processPoint(i * 4, 0, 0.1, config);
      }
    });

    const tinyCoverageDabs = stampSpy.mock.calls
      .map((call) => call[0] as { size?: number; dabOpacity?: number })
      .filter(
        (dab) =>
          typeof dab.size === 'number' &&
          dab.size <= 1.0001 &&
          typeof dab.dabOpacity === 'number' &&
          dab.dabOpacity < 1
      );

    expect(tinyCoverageDabs.length).toBeGreaterThan(0);
  });
});
