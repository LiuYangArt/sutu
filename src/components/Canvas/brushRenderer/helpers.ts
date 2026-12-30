import {
  DEFAULT_SHAPE_DYNAMICS,
  DEFAULT_TRANSFER_SETTINGS,
  type BrushTexture,
  type DualBrushSettings,
  type ShapeDynamicsSettings,
  type TransferSettings,
} from '@/stores/tool';
import {
  createDefaultGlobalPressureLut,
  createLinearSensorLut,
  type KritaPressurePipelineConfig,
} from '@/engine/kritaParityInput';
import type { RandomFn, DynamicsInput } from '@/utils/shapeDynamics';
import { computeDabTransfer, isTransferActive } from '@/utils/transferDynamics';
import type { ToolSmoothingMode } from '@/engine/kritaParityInput/toolSmoothing/types';
import type {
  BrushRenderConfig,
  LowPressureDabClassification,
  LowPressureDabClassificationCounters,
} from './types';
import type { GPUStrokeAccumulator, GpuScratchHandle } from '@/gpu';

const MIN_ROUNDNESS = 0.01;
const STROKE_PROGRESS_DISTANCE_PX = 1200;
const STROKE_PROGRESS_TIME_MS = 1500;
const STROKE_PROGRESS_DAB_COUNT = 180;
const MAX_RAW_TIME_DELTA_US = 1_000_000;
const LOW_PRESSURE_STARTER_MIN_DAB_OPACITY = 0.03;
const NATIVE_FALLBACK_MIN_DAB_PRESSURE_MAX = 0.2;
const PIPELINE_TIMED_INTERVAL_MS = 200;

interface PipelineTimingConfig {
  timedSpacingEnabled: boolean;
  maxIntervalMs: number;
}

interface EffectiveDynamicsConfig {
  shapeDynamics: ShapeDynamicsSettings | null;
  transfer: TransferSettings | null;
}

function clampRoundness(roundness: number): number {
  return Math.max(MIN_ROUNDNESS, Math.min(1, roundness));
}

function computeTipDimensions(
  size: number,
  roundness: number,
  texture?: BrushTexture | null
): { width: number; height: number } {
  const safeSize = Math.max(1, size);
  const roundnessScale = clampRoundness(roundness);
  if (texture?.width && texture?.height) {
    const aspect = texture.width / texture.height;
    const width = aspect >= 1 ? safeSize : safeSize * aspect;
    const height = aspect >= 1 ? safeSize / aspect : safeSize;
    return { width, height: height * roundnessScale };
  }
  return { width: safeSize, height: safeSize * roundnessScale };
}

export function createLowPressureDabClassificationCounters(): LowPressureDabClassificationCounters {
  return {
    inputWithoutDabsCount: 0,
    renderInvisibleCount: 0,
    renderVisibleCount: 0,
    unclassifiedCount: 0,
  };
}

export function resolveLowPressureDabClassification(
  dabsCount: number,
  renderableDabOpacity: number
): LowPressureDabClassification {
  if (dabsCount <= 0) {
    return 'input_without_dabs';
  }
  return renderableDabOpacity <= 0.01 ? 'render_invisible' : 'render_visible';
}

export function applyLowPressureStarterVisibility(dabOpacity: number, enabled: boolean): number {
  return enabled ? Math.max(dabOpacity, LOW_PRESSURE_STARTER_MIN_DAB_OPACITY) : dabOpacity;
}

export function isNativeFallbackMinDabPressure(value: number): boolean {
  return Number.isFinite(value) && value > 0.08 && value <= NATIVE_FALLBACK_MIN_DAB_PRESSURE_MAX;
}

export function resolveStrokeProgress(metrics: {
  distancePx: number;
  dabCount: number;
  startTimestampMs: number | null;
  currentTimestampMs: number | null;
}): {
  fadeProgress: number;
  distanceProgress: number;
  timeProgress: number;
  strokeProgress: number;
} {
  const distanceProgress = Math.max(
    0,
    Math.min(1, metrics.distancePx / STROKE_PROGRESS_DISTANCE_PX)
  );
  const timeElapsedMs =
    metrics.startTimestampMs !== null && metrics.currentTimestampMs !== null
      ? Math.max(0, metrics.currentTimestampMs - metrics.startTimestampMs)
      : 0;
  const timeProgress = Math.max(0, Math.min(1, timeElapsedMs / STROKE_PROGRESS_TIME_MS));
  const dabProgress = Math.max(0, Math.min(1, metrics.dabCount / STROKE_PROGRESS_DAB_COUNT));
  const strokeProgress = Math.max(distanceProgress, timeProgress, dabProgress);
  return {
    fadeProgress: strokeProgress,
    distanceProgress,
    timeProgress,
    strokeProgress,
  };
}

export function clampFiniteDeltaUs(deltaUs: number): number {
  if (!Number.isFinite(deltaUs) || deltaUs <= 0) return 0;
  return Math.min(MAX_RAW_TIME_DELTA_US, Math.round(deltaUs));
}

export function resolveTilingRadius(size: number): number {
  if (!Number.isFinite(size)) return 0;
  return Math.max(0, size * 0.5);
}

export function computeSpacingBasePx(
  size: number,
  roundness: number,
  texture?: BrushTexture | null
): number {
  const { width, height } = computeTipDimensions(size, roundness, texture);
  return Math.min(width, height);
}

export function cloneDualBrushSettings(
  settings: DualBrushSettings | null | undefined
): DualBrushSettings | null {
  if (!settings) return null;
  return {
    ...settings,
    texture: settings.texture
      ? {
          ...settings.texture,
          cursorBounds: settings.texture.cursorBounds
            ? { ...settings.texture.cursorBounds }
            : undefined,
        }
      : undefined,
  };
}

export function createPipelineConfig(params: {
  pressureLut: Float32Array;
  speedPxPerMs: number;
  smoothingSamples: number;
  spacingPx: number;
  timedSpacingEnabled: boolean;
  maxIntervalMs: number;
  toolSmoothingMode?: ToolSmoothingMode;
  toolSmoothingBrushSizeCanvasPx?: number;
  toolSmoothingCanvasUnitsPerScreenPx?: number;
}): KritaPressurePipelineConfig {
  return {
    pressure_enabled: true,
    global_pressure_lut: params.pressureLut,
    use_device_time_for_speed: false,
    max_allowed_speed_px_per_ms: params.speedPxPerMs,
    speed_smoothing_samples: params.smoothingSamples,
    spacing_px: params.spacingPx,
    max_interval_us: Math.max(1_000, Math.round(params.maxIntervalMs * 1000)),
    timed_spacing_enabled: params.timedSpacingEnabled,
    tool_smoothing_mode: params.toolSmoothingMode ?? 'none',
    tool_smoothing_brush_size_canvas_px: params.toolSmoothingBrushSizeCanvasPx,
    tool_smoothing_canvas_units_per_screen_px: params.toolSmoothingCanvasUnitsPerScreenPx,
  };
}

export function resolvePipelineTimingConfig(buildupEnabled: boolean): PipelineTimingConfig {
  return {
    timedSpacingEnabled: buildupEnabled,
    maxIntervalMs: PIPELINE_TIMED_INTERVAL_MS,
  };
}

export function createSeededRandom(seed: number): RandomFn {
  let state = Math.round(seed) >>> 0 || 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createInitialPipelineConfig(): KritaPressurePipelineConfig {
  const timingConfig = resolvePipelineTimingConfig(false);
  return createPipelineConfig({
    pressureLut: createDefaultGlobalPressureLut(),
    speedPxPerMs: 30,
    smoothingSamples: 3,
    spacingPx: 1,
    timedSpacingEnabled: timingConfig.timedSpacingEnabled,
    maxIntervalMs: timingConfig.maxIntervalMs,
    toolSmoothingMode: 'none',
  });
}

export function mapStamperPressureToBrush(
  _config: BrushRenderConfig,
  stamperPressure: number
): number {
  if (!Number.isFinite(stamperPressure)) return 0;
  return Math.max(0, Math.min(1, stamperPressure));
}

export function resolveDabFlowAndOpacity(
  config: BrushRenderConfig,
  dynamicsInput: DynamicsInput,
  effectiveTransfer: TransferSettings | null,
  strokeOpacity: number
): { flow: number; dabOpacity: number } {
  const hasStrokeOpacity = strokeOpacity > 1e-6;
  if (effectiveTransfer) {
    const transfer = computeDabTransfer(
      strokeOpacity,
      config.flow,
      effectiveTransfer,
      dynamicsInput
    );
    return {
      flow: transfer.flow,
      dabOpacity: hasStrokeOpacity ? transfer.opacity / strokeOpacity : 0,
    };
  }
  return {
    flow: config.flow,
    dabOpacity: hasStrokeOpacity ? 1 : 0,
  };
}

export function resolveEffectiveDynamicsConfig(config: BrushRenderConfig): EffectiveDynamicsConfig {
  let shapeDynamics: ShapeDynamicsSettings | null = null;
  const baseShape = config.shapeDynamics ?? DEFAULT_SHAPE_DYNAMICS;
  if (config.shapeDynamicsEnabled) {
    shapeDynamics = config.pressureSizeEnabled
      ? { ...baseShape, sizeControl: 'penPressure' }
      : baseShape;
  } else if (config.pressureSizeEnabled) {
    shapeDynamics = {
      ...DEFAULT_SHAPE_DYNAMICS,
      sizeControl: 'penPressure',
      minimumDiameter: 0,
    };
  }

  const baseTransfer = config.transfer ?? DEFAULT_TRANSFER_SETTINGS;
  let transfer: TransferSettings | null = null;
  if (config.transferEnabled) {
    transfer = baseTransfer;
  } else if (config.pressureFlowEnabled || config.pressureOpacityEnabled) {
    transfer = DEFAULT_TRANSFER_SETTINGS;
  }
  if (transfer) {
    const forcedTransfer: TransferSettings = {
      ...transfer,
      flowControl: config.pressureFlowEnabled ? 'penPressure' : transfer.flowControl,
      opacityControl: config.pressureOpacityEnabled ? 'penPressure' : transfer.opacityControl,
    };
    transfer = isTransferActive(forcedTransfer) ? forcedTransfer : null;
  }

  return { shapeDynamics, transfer };
}

export function resolveRenderableDabSizeAndOpacity(
  rawSize: number,
  baseDabOpacity: number
): { size: number; dabOpacity: number } {
  const safeOpacity = Number.isFinite(baseDabOpacity) ? Math.max(0, baseDabOpacity) : 0;
  const safeSize = Number.isFinite(rawSize) ? rawSize : 0;
  if (safeSize >= 1) {
    return { size: safeSize, dabOpacity: safeOpacity };
  }
  const clampedSubPixelSize = Math.max(0.01, safeSize);
  const coverage = Math.min(1, clampedSubPixelSize * clampedSubPixelSize);
  return {
    size: 1,
    dabOpacity: safeOpacity * coverage,
  };
}

export function resolveGpuScratchHandle(
  gpuBuffer: GPUStrokeAccumulator,
  includeDirtyInfo: boolean
): GpuScratchHandle | null {
  const sparseSource =
    typeof gpuBuffer.getScratchSource === 'function' ? gpuBuffer.getScratchSource() : null;
  const texture = sparseSource ? null : gpuBuffer.getScratchTexture();
  if (!sparseSource && !texture) return null;
  if (!includeDirtyInfo) {
    return { texture, sparseSource, renderScale: gpuBuffer.getRenderScale() };
  }
  const dirtyInfo = gpuBuffer.consumeDisplayDirtyInfo();
  return {
    texture,
    sparseSource,
    renderScale: gpuBuffer.getRenderScale(),
    dirtyRect: dirtyInfo.dirtyRect,
    updateRect: dirtyInfo.updateRect,
    strokeSessionId: dirtyInfo.strokeSessionId,
  };
}

export const LINEAR_PRESSURE_SENSOR_LUT = createLinearSensorLut();
export const LINEAR_PRESSURE_SENSOR_CONFIG = Object.freeze({
  enabled: true,
  input: 'pressure' as const,
  domain: 'scaling' as const,
  curve_lut: LINEAR_PRESSURE_SENSOR_LUT,
});
