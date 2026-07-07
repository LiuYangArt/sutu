import type { MutableRefObject } from 'react';
import type { StrokeCompositeMode, RenderBackend } from '@/gpu';
import type { GPUStrokeAccumulator } from '@/gpu';
import type { DualBrushSettings } from '@/stores/tool';
import {
  KritaPressurePipeline,
  DualBrushSecondaryPipeline,
  createDefaultGlobalPressureLut,
  normalizeInputPhase,
  normalizeInputSource,
  sampleGlobalPressureCurve,
} from '@/engine/kritaParityInput';
import { isLowPressureNormalizedPressure } from '../inputSession/types';
import { logTabletTrace } from '@/utils/tabletTrace';
import type { RandomFn, DynamicsInput } from '@/utils/shapeDynamics';
import { computeControlledSize } from '@/utils/shapeDynamics';
import {
  applyLowPressureStarterVisibility,
  clampFiniteDeltaUs,
  computeSpacingBasePx,
  createPipelineConfig,
  createSeededRandom,
  isNativeFallbackMinDabPressure,
  resolveEffectiveDynamicsConfig,
  resolveLowPressureDabClassification,
  resolvePipelineTimingConfig,
  resolveRenderableDabSizeAndOpacity,
  resolveStrokeProgress,
} from './helpers';
import type {
  BrushRenderConfig,
  LowPressureDabClassificationCounters,
  RenderPipelineDab,
} from './types';

export interface BrushPointDynamics {
  tiltX?: number;
  tiltY?: number;
  rotation?: number;
}

export interface BrushPointInputMeta {
  timestampMs?: number;
  source?: 'wintab' | 'macnative' | 'pointerevent';
  phase?: 'down' | 'move' | 'up' | 'hover';
  hostTimeUs?: number;
  deviceTimeUs?: number;
  sessionOwner?: 'dom_seeded' | 'native_fallback';
  ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
  seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
  randomSeed?: number;
}

interface BrushRenderBenchmarkProfiler {
  markCpuEncodeStart: () => void;
  shouldSampleGpu: (pointIndex: number) => boolean;
  markRenderSubmit: (pointIndex: number) => Promise<void> | void;
}

interface ProcessBrushPointArgs {
  x: number;
  y: number;
  pressure: number;
  config: BrushRenderConfig;
  pointIndex?: number;
  dynamics?: BrushPointDynamics;
  inputMeta?: BrushPointInputMeta;
}

interface ProcessBrushPointContext {
  backend: RenderBackend;
  benchmarkProfiler?: BrushRenderBenchmarkProfiler;
  gpuBufferRef: MutableRefObject<GPUStrokeAccumulator | null>;
  primaryPipelineRef: MutableRefObject<KritaPressurePipeline>;
  secondaryPipelineRef: MutableRefObject<DualBrushSecondaryPipeline>;
  strokeCancelledRef: MutableRefObject<boolean>;
  strokeCompositeModeLockedRef: MutableRefObject<boolean>;
  strokeCompositeModeRef: MutableRefObject<StrokeCompositeMode>;
  strokeOpacityRef: MutableRefObject<number>;
  lastConfigRef: MutableRefObject<BrushRenderConfig | null>;
  lastPointerDynamicsRef: MutableRefObject<{ tiltX: number; tiltY: number; rotation: number }>;
  lastSpacingPxRef: MutableRefObject<number>;
  strokeDabCountRef: MutableRefObject<number>;
  strokeDistanceRef: MutableRefObject<number>;
  strokeStartTimestampMsRef: MutableRefObject<number | null>;
  strokeCurrentTimestampMsRef: MutableRefObject<number | null>;
  nativeFallbackMinDabRecoveredPointIndexRef: MutableRefObject<number | null>;
  lowPressureDabClassificationCountersRef: MutableRefObject<LowPressureDabClassificationCounters>;
  normalizedTimeRef: MutableRefObject<{
    lastTimestampMs: number | null;
    lastRawHostUs: number | null;
    lastRawDeviceUs: number | null;
    hostUs: number;
    deviceUs: number;
  }>;
  lastDabPosRef: MutableRefObject<{ x: number; y: number } | null>;
  resolveStrokeLockedConfig: (config: BrushRenderConfig) => BrushRenderConfig;
  mapStamperPressureToBrush: (config: BrushRenderConfig, stamperPressure: number) => number;
  renderPrimaryDabs: (
    dabs: RenderPipelineDab[],
    config: BrushRenderConfig,
    dynamics: { tiltX: number; tiltY: number; rotation: number },
    random: RandomFn
  ) => void;
  stampSecondaryDabs: (
    secondaryDabs: Array<{ x: number; y: number }>,
    secondarySize: number,
    dualBrushSettings: DualBrushSettings,
    config: BrushRenderConfig,
    random: RandomFn
  ) => void;
}

export function processBrushPoint(args: ProcessBrushPointArgs & ProcessBrushPointContext): void {
  const {
    x,
    y,
    pressure,
    config,
    pointIndex,
    dynamics,
    inputMeta,
    backend,
    benchmarkProfiler,
    gpuBufferRef,
    primaryPipelineRef,
    secondaryPipelineRef,
    strokeCancelledRef,
    strokeCompositeModeLockedRef,
    strokeCompositeModeRef,
    strokeOpacityRef,
    lastConfigRef,
    lastPointerDynamicsRef,
    lastSpacingPxRef,
    strokeDabCountRef,
    strokeDistanceRef,
    strokeStartTimestampMsRef,
    strokeCurrentTimestampMsRef,
    nativeFallbackMinDabRecoveredPointIndexRef,
    lowPressureDabClassificationCountersRef,
    normalizedTimeRef,
    lastDabPosRef,
    resolveStrokeLockedConfig,
    mapStamperPressureToBrush,
    renderPrimaryDabs,
    stampSecondaryDabs,
  } = args;

  if (strokeCancelledRef.current) {
    return;
  }
  const effectiveConfig = resolveStrokeLockedConfig(config);
  lastConfigRef.current = effectiveConfig;
  if (pointIndex !== undefined) {
    benchmarkProfiler?.markCpuEncodeStart();
  }
  if (!strokeCompositeModeLockedRef.current) {
    strokeCompositeModeRef.current = effectiveConfig.strokeCompositeMode;
    strokeCompositeModeLockedRef.current = true;
  }

  const effectiveDynamics = resolveEffectiveDynamicsConfig(effectiveConfig);
  const effectiveShapeDynamics = effectiveDynamics.shapeDynamics;
  const tiltX = dynamics?.tiltX ?? 0;
  const tiltY = dynamics?.tiltY ?? 0;
  const rotation = dynamics?.rotation ?? 0;
  const timestampMs =
    typeof inputMeta?.timestampMs === 'number' && Number.isFinite(inputMeta.timestampMs)
      ? inputMeta.timestampMs
      : typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
  const normalizedSource =
    normalizeInputSource(inputMeta?.source ?? 'pointerevent') ?? 'pointerevent';
  const normalizedPhase = normalizeInputPhase(inputMeta?.phase ?? 'move');
  const rawHostTimeUs =
    typeof inputMeta?.hostTimeUs === 'number' && Number.isFinite(inputMeta.hostTimeUs)
      ? Math.max(0, Math.round(inputMeta.hostTimeUs))
      : Math.max(0, Math.round(timestampMs * 1000));
  const rawDeviceTimeUs =
    typeof inputMeta?.deviceTimeUs === 'number' && Number.isFinite(inputMeta.deviceTimeUs)
      ? Math.max(0, Math.round(inputMeta.deviceTimeUs))
      : rawHostTimeUs;
  const sessionOwner = inputMeta?.sessionOwner ?? null;
  const ingressPath = inputMeta?.ingressPath ?? null;
  const seedState = inputMeta?.seedState ?? null;
  const random =
    typeof inputMeta?.randomSeed === 'number' && Number.isFinite(inputMeta.randomSeed)
      ? createSeededRandom(inputMeta.randomSeed)
      : Math.random;

  const timeState = normalizedTimeRef.current;
  const fallbackDeltaUs =
    timeState.lastTimestampMs === null
      ? 0
      : clampFiniteDeltaUs((timestampMs - timeState.lastTimestampMs) * 1000);
  const nextHostDeltaUs =
    timeState.lastRawHostUs === null
      ? 0
      : clampFiniteDeltaUs(rawHostTimeUs - timeState.lastRawHostUs);
  const hostDeltaUs =
    nextHostDeltaUs === 0 && timeState.lastRawHostUs !== null ? fallbackDeltaUs : nextHostDeltaUs;
  timeState.hostUs += hostDeltaUs;
  timeState.lastRawHostUs = rawHostTimeUs;
  const nextDeviceDeltaUs =
    timeState.lastRawDeviceUs === null
      ? 0
      : clampFiniteDeltaUs(rawDeviceTimeUs - timeState.lastRawDeviceUs);
  const deviceDeltaUs =
    nextDeviceDeltaUs === 0 && timeState.lastRawDeviceUs !== null ? hostDeltaUs : nextDeviceDeltaUs;
  timeState.deviceUs += deviceDeltaUs;
  timeState.lastRawDeviceUs = rawDeviceTimeUs;
  timeState.lastTimestampMs = timestampMs;
  const hostTimeUs = timeState.hostUs;
  const deviceTimeUs = timeState.deviceUs;

  const pressureLut = effectiveConfig.globalPressureLut ?? createDefaultGlobalPressureLut();
  const globalPressureInput = sampleGlobalPressureCurve(pressureLut, pressure);
  const adjustedPressure = mapStamperPressureToBrush(effectiveConfig, globalPressureInput);
  const hasShapeSizeControl =
    effectiveShapeDynamics !== null && effectiveShapeDynamics.sizeControl !== 'off';

  strokeOpacityRef.current = Math.max(0, Math.min(1, effectiveConfig.opacity));
  const size = effectiveConfig.size;
  let spacingSize = size;
  if (hasShapeSizeControl) {
    const spacingProgress = resolveStrokeProgress({
      distancePx: strokeDistanceRef.current,
      dabCount: strokeDabCountRef.current,
      startTimestampMs: strokeStartTimestampMsRef.current,
      currentTimestampMs:
        typeof inputMeta?.timestampMs === 'number' && Number.isFinite(inputMeta.timestampMs)
          ? inputMeta.timestampMs
          : strokeCurrentTimestampMsRef.current,
    });
    const spacingInput: DynamicsInput = {
      pressure: adjustedPressure,
      tiltX,
      tiltY,
      rotation,
      direction: 0,
      initialDirection: 0,
      ...spacingProgress,
    };
    spacingSize = computeControlledSize(size, effectiveShapeDynamics!, spacingInput);
  }
  const spacingBase = computeSpacingBasePx(
    spacingSize,
    effectiveConfig.roundness / 100,
    effectiveConfig.texture
  );
  const spacingPx = spacingBase * effectiveConfig.spacing;
  lastSpacingPxRef.current = Math.max(0.5, spacingPx);

  const timingConfig = resolvePipelineTimingConfig(effectiveConfig.buildupEnabled);
  primaryPipelineRef.current.updateConfig(
    createPipelineConfig({
      pressureLut,
      speedPxPerMs: effectiveConfig.maxBrushSpeedPxPerMs ?? 30,
      smoothingSamples: effectiveConfig.brushSpeedSmoothingSamples ?? 3,
      spacingPx: lastSpacingPxRef.current,
      timedSpacingEnabled: timingConfig.timedSpacingEnabled,
      maxIntervalMs: timingConfig.maxIntervalMs,
      toolSmoothingMode: effectiveConfig.toolSmoothingMode,
      toolSmoothingBrushSizeCanvasPx: effectiveConfig.size,
      toolSmoothingCanvasUnitsPerScreenPx: effectiveConfig.toolSmoothingCanvasUnitsPerScreenPx,
    })
  );

  const rawSample = {
    x_px: x,
    y_px: y,
    pressure_01: pressure,
    tilt_x_deg: tiltX * 90,
    tilt_y_deg: tiltY * 90,
    rotation_deg: rotation,
    device_time_us: deviceTimeUs,
    host_time_us: hostTimeUs,
    source: normalizedSource,
    phase: normalizedPhase,
  };
  const pipelineResult = primaryPipelineRef.current.processSample(rawSample);
  const pipelineDabs: RenderPipelineDab[] = pipelineResult.paint_infos.map((info) => ({
    x: info.x_px,
    y: info.y_px,
    pressure: info.pressure_01,
    timestampMs: info.time_us / 1000,
    normalizedSpeed: info.drawing_speed_01,
    timeUs: info.time_us,
  }));

  const pressureInputGuaranteesDabEnabled = effectiveConfig.pressureInputGuaranteesDab === true;
  const shouldInjectLowPressureStarterDab =
    pipelineDabs.length === 0 &&
    !pressureInputGuaranteesDabEnabled &&
    strokeDabCountRef.current === 0 &&
    (normalizedPhase === 'down' || normalizedPhase === 'move') &&
    isLowPressureNormalizedPressure(pressure);
  const lowPressureContinuationGapPx =
    lastDabPosRef.current === null
      ? 0
      : Math.hypot(x - lastDabPosRef.current.x, y - lastDabPosRef.current.y);
  const shouldInjectNativeFallbackStarterDab =
    pipelineDabs.length === 0 &&
    !pressureInputGuaranteesDabEnabled &&
    strokeDabCountRef.current === 0 &&
    (normalizedPhase === 'down' || normalizedPhase === 'move') &&
    sessionOwner === 'native_fallback' &&
    (pointIndex === undefined ||
      nativeFallbackMinDabRecoveredPointIndexRef.current !== pointIndex) &&
    isNativeFallbackMinDabPressure(pressure);
  const shouldInjectNativeFallbackContinuationDab =
    pipelineDabs.length === 0 &&
    !pressureInputGuaranteesDabEnabled &&
    strokeDabCountRef.current > 0 &&
    (normalizedPhase === 'down' || normalizedPhase === 'move') &&
    sessionOwner === 'native_fallback' &&
    (pointIndex === undefined ||
      nativeFallbackMinDabRecoveredPointIndexRef.current !== pointIndex) &&
    isNativeFallbackMinDabPressure(pressure);
  const shouldInjectLowPressureContinuationDab =
    pipelineDabs.length === 0 &&
    !pressureInputGuaranteesDabEnabled &&
    strokeDabCountRef.current > 0 &&
    normalizedPhase === 'move' &&
    isLowPressureNormalizedPressure(pressure);
  const shouldInjectPressureInputGuaranteedDab =
    pipelineDabs.length === 0 &&
    pressureInputGuaranteesDabEnabled &&
    (normalizedPhase === 'down' || normalizedPhase === 'move') &&
    pressure > 0;

  const dabs: RenderPipelineDab[] = shouldInjectPressureInputGuaranteedDab
    ? [
        {
          x,
          y,
          pressure: adjustedPressure,
          timestampMs: hostTimeUs / 1000,
          normalizedSpeed: 0,
          timeUs: hostTimeUs,
        },
      ]
    : shouldInjectLowPressureStarterDab
      ? [
          {
            x,
            y,
            pressure: adjustedPressure,
            timestampMs: hostTimeUs / 1000,
            normalizedSpeed: 0,
            timeUs: hostTimeUs,
            forceLowPressureVisibility: true,
          },
        ]
      : shouldInjectNativeFallbackStarterDab
        ? [
            {
              x,
              y,
              pressure: adjustedPressure,
              timestampMs: hostTimeUs / 1000,
              normalizedSpeed: 0,
              timeUs: hostTimeUs,
              forceLowPressureVisibility: true,
            },
          ]
        : shouldInjectLowPressureContinuationDab
          ? [
              {
                x,
                y,
                pressure: adjustedPressure,
                timestampMs: hostTimeUs / 1000,
                normalizedSpeed: 0,
                timeUs: hostTimeUs,
                forceLowPressureVisibility: true,
              },
            ]
          : shouldInjectNativeFallbackContinuationDab
            ? [
                {
                  x,
                  y,
                  pressure: adjustedPressure,
                  timestampMs: hostTimeUs / 1000,
                  normalizedSpeed: 0,
                  timeUs: hostTimeUs,
                  forceLowPressureVisibility: true,
                },
              ]
            : pipelineDabs;

  const lowPressureVisibilityFloorApplied =
    shouldInjectLowPressureStarterDab ||
    shouldInjectNativeFallbackStarterDab ||
    shouldInjectLowPressureContinuationDab ||
    shouldInjectNativeFallbackContinuationDab ||
    (!pressureInputGuaranteesDabEnabled &&
      strokeDabCountRef.current === 0 &&
      dabs.length > 0 &&
      isLowPressureNormalizedPressure(dabs[0]!.pressure));
  const recoveredByStarter =
    shouldInjectLowPressureStarterDab || shouldInjectNativeFallbackStarterDab;
  const recoveredByContinuation =
    shouldInjectLowPressureContinuationDab || shouldInjectNativeFallbackContinuationDab;

  if (
    (shouldInjectNativeFallbackStarterDab || shouldInjectNativeFallbackContinuationDab) &&
    pointIndex !== undefined
  ) {
    nativeFallbackMinDabRecoveredPointIndexRef.current = pointIndex;
  }
  const firstDab = dabs[0] ?? null;
  const lastDab = dabs[dabs.length - 1] ?? null;
  logTabletTrace('frontend.canvas.dab_emit', {
    point_index: typeof pointIndex === 'number' ? pointIndex : null,
    source: normalizedSource,
    phase: normalizedPhase,
    input_x_canvas: x,
    input_y_canvas: y,
    input_pressure_0_1: pressure,
    host_time_us: hostTimeUs,
    device_time_us: deviceTimeUs,
    pipeline_dabs_count: pipelineDabs.length,
    dabs_count: dabs.length,
    low_pressure_starter_injected: shouldInjectLowPressureStarterDab,
    pressure_input_guarantees_dab_injected: shouldInjectPressureInputGuaranteedDab,
    native_fallback_starter_min_dab_injected: shouldInjectNativeFallbackStarterDab,
    low_pressure_continuation_injected: shouldInjectLowPressureContinuationDab,
    native_fallback_min_dab_injected: shouldInjectNativeFallbackContinuationDab,
    recovered_by_starter: recoveredByStarter,
    recovered_by_continuation: recoveredByContinuation,
    low_pressure_continuation_gap_px: lowPressureContinuationGapPx,
    low_pressure_visibility_floor_applied: lowPressureVisibilityFloorApplied,
    first_dab_x: firstDab?.x ?? null,
    first_dab_y: firstDab?.y ?? null,
    first_dab_pressure_0_1: firstDab?.pressure ?? null,
    last_dab_x: lastDab?.x ?? null,
    last_dab_y: lastDab?.y ?? null,
    last_dab_pressure_0_1: lastDab?.pressure ?? null,
    session_owner: sessionOwner,
    ingress_path: ingressPath,
    seed_state: seedState,
  });

  if (
    pipelineDabs.length === 0 &&
    (normalizedPhase === 'down' || normalizedPhase === 'move') &&
    pressure > 0.001
  ) {
    logTabletTrace('frontend.anomaly.input_without_dabs', {
      point_index: typeof pointIndex === 'number' ? pointIndex : null,
      source: normalizedSource,
      phase: normalizedPhase,
      input_x_canvas: x,
      input_y_canvas: y,
      input_pressure_0_1: pressure,
      host_time_us: hostTimeUs,
      device_time_us: deviceTimeUs,
      recovered_by_low_pressure_starter: shouldInjectLowPressureStarterDab,
      recovered_by_pressure_input_guarantees_dab: shouldInjectPressureInputGuaranteedDab,
      recovered_by_native_fallback_starter_min_dab: shouldInjectNativeFallbackStarterDab,
      recovered_by_low_pressure_continuation: shouldInjectLowPressureContinuationDab,
      recovered_by_native_fallback_min_dab: shouldInjectNativeFallbackContinuationDab,
      recovered_by_starter: recoveredByStarter,
      recovered_by_continuation: recoveredByContinuation,
      low_pressure_continuation_gap_px: lowPressureContinuationGapPx,
      session_owner: sessionOwner,
      ingress_path: ingressPath,
      seed_state: seedState,
    });
  }

  if (isLowPressureNormalizedPressure(pressure)) {
    const renderablePreview = resolveRenderableDabSizeAndOpacity(size, effectiveConfig.opacity);
    const renderableDabOpacity = applyLowPressureStarterVisibility(
      renderablePreview.dabOpacity,
      lowPressureVisibilityFloorApplied
    );
    const classification = resolveLowPressureDabClassification(dabs.length, renderableDabOpacity);
    const counters = lowPressureDabClassificationCountersRef.current;
    if (classification === 'input_without_dabs') {
      counters.inputWithoutDabsCount += 1;
    } else if (classification === 'render_invisible') {
      counters.renderInvisibleCount += 1;
    } else if (classification === 'render_visible') {
      counters.renderVisibleCount += 1;
    } else {
      counters.unclassifiedCount += 1;
    }
    logTabletTrace('frontend.low_pressure.dab_classification', {
      point_index: typeof pointIndex === 'number' ? pointIndex : null,
      source: normalizedSource,
      phase: normalizedPhase,
      input_pressure_0_1: pressure,
      pipeline_dabs_count: pipelineDabs.length,
      dabs_count: dabs.length,
      classification,
      renderable_size: renderablePreview.size,
      renderable_dab_opacity: renderableDabOpacity,
      low_pressure_starter_injected: shouldInjectLowPressureStarterDab,
      pressure_input_guarantees_dab_injected: shouldInjectPressureInputGuaranteedDab,
      native_fallback_starter_min_dab_injected: shouldInjectNativeFallbackStarterDab,
      low_pressure_continuation_injected: shouldInjectLowPressureContinuationDab,
      low_pressure_continuation_gap_px: lowPressureContinuationGapPx,
      low_pressure_visibility_floor_applied: lowPressureVisibilityFloorApplied,
      session_owner: sessionOwner,
      ingress_path: ingressPath,
      seed_state: seedState,
      low_pressure_input_without_dabs_count: counters.inputWithoutDabsCount,
      low_pressure_render_invisible_count: counters.renderInvisibleCount,
      low_pressure_render_visible_count: counters.renderVisibleCount,
      low_pressure_unclassified_count: counters.unclassifiedCount,
    });
  }

  const dualBrushSettings = effectiveConfig.dualBrush ?? null;
  const dualEnabled = effectiveConfig.dualBrushEnabled && Boolean(dualBrushSettings);
  if (backend === 'gpu' && gpuBufferRef.current) {
    gpuBufferRef.current.setDualBrushState(
      dualEnabled,
      dualBrushSettings?.mode ?? null,
      dualBrushSettings?.texture ?? null
    );
  }
  if (dualEnabled && dualBrushSettings) {
    const secondarySize = dualBrushSettings.size;
    const secondarySpacing = dualBrushSettings.spacing ?? 0.1;
    const secondaryRoundness = (dualBrushSettings.roundness ?? 100) / 100;
    const secondarySpacingBase = computeSpacingBasePx(
      secondarySize,
      secondaryRoundness,
      dualBrushSettings.texture
    );
    const secondarySpacingPx = secondarySpacingBase * secondarySpacing;
    const timingConfig = resolvePipelineTimingConfig(effectiveConfig.buildupEnabled);
    secondaryPipelineRef.current.updateConfig(
      createPipelineConfig({
        pressureLut,
        speedPxPerMs: effectiveConfig.maxBrushSpeedPxPerMs ?? 30,
        smoothingSamples: effectiveConfig.brushSpeedSmoothingSamples ?? 3,
        spacingPx: Math.max(0.5, secondarySpacingPx),
        timedSpacingEnabled: timingConfig.timedSpacingEnabled,
        maxIntervalMs: timingConfig.maxIntervalMs,
        toolSmoothingMode: effectiveConfig.toolSmoothingMode,
        toolSmoothingBrushSizeCanvasPx: secondarySize,
        toolSmoothingCanvasUnitsPerScreenPx: effectiveConfig.toolSmoothingCanvasUnitsPerScreenPx,
      })
    );
    const secondaryResult = secondaryPipelineRef.current.processSample(rawSample);
    stampSecondaryDabs(
      secondaryResult.paint_infos,
      secondarySize,
      dualBrushSettings,
      effectiveConfig,
      random
    );
  }

  lastPointerDynamicsRef.current = { tiltX, tiltY, rotation };
  renderPrimaryDabs(dabs, effectiveConfig, lastPointerDynamicsRef.current, random);

  if (pointIndex !== undefined && benchmarkProfiler) {
    if (
      backend !== 'gpu' &&
      gpuBufferRef.current &&
      benchmarkProfiler.shouldSampleGpu(pointIndex)
    ) {
      gpuBufferRef.current.flush();
    }
    void benchmarkProfiler.markRenderSubmit(pointIndex);
  }
}
