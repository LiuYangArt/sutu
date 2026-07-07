import { mixPaintInfo } from '../core/paintInfoMix';
import { PaintInfoBuilder, type PaintInfoBuilderConfig } from '../core/paintInfoBuilder';
import { KritaSegmentSampler } from '../core/segmentSampler';
import type { NormalizedInputPhase, PaintInfo, RawInputSample } from '../core/types';
import { ToolSmoothingSession } from '../toolSmoothing/ToolSmoothingSession';
import type { ToolSmoothingConfig, ToolSmoothingMode } from '../toolSmoothing/types';

const EPSILON = 1e-6;
const LOW_PRESSURE_INITIAL_DAB_MAX = 0.08;

function hasVisiblePressureDab(dabs: PaintInfo[]): boolean {
  return dabs.some((dab) => dab.pressure_01 > EPSILON);
}

function shouldRecoverLastContactDab(
  emittedDabCount: number,
  dabs: PaintInfo[],
  previous: PaintInfo,
  lastPhase: NormalizedInputPhase | null
): boolean {
  return (
    emittedDabCount === 0 &&
    !hasVisiblePressureDab(dabs) &&
    previous.pressure_01 > EPSILON &&
    lastPhase !== 'up'
  );
}

function shouldAppendTerminalDab(tail: PaintInfo | undefined, next: PaintInfo): boolean {
  return (
    !tail ||
    Math.abs(tail.x_px - next.x_px) > EPSILON ||
    Math.abs(tail.y_px - next.y_px) > EPSILON ||
    Math.abs(tail.time_us - next.time_us) > 1 ||
    Math.abs(tail.pressure_01 - next.pressure_01) > EPSILON
  );
}

export interface KritaPressurePipelineConfig extends PaintInfoBuilderConfig {
  spacing_px: number;
  max_interval_us: number;
  timed_spacing_enabled?: boolean;
  tool_smoothing_mode?: ToolSmoothingMode;
  tool_smoothing_brush_size_canvas_px?: number;
  tool_smoothing_canvas_units_per_screen_px?: number;
  tool_smoothing_motion_filtering_amount?: number;
  tool_smoothing_motion_filtering_expression?: number;
  tool_smoothing_stabilization_amount?: number;
}

export interface PipelineStepResult {
  paint_infos: PaintInfo[];
  current_info: PaintInfo;
}

export class KritaPressurePipeline {
  private readonly builder: PaintInfoBuilder;
  private readonly sampler = new KritaSegmentSampler();
  private readonly toolSmoothing: ToolSmoothingSession;
  private lastInfo: PaintInfo | null = null;
  private lastPhase: NormalizedInputPhase | null = null;
  private seenPointerUp = false;
  private emittedDabCount = 0;
  private spacingPx: number;
  private maxIntervalUs: number;
  private timedSpacingEnabled: boolean;

  constructor(config: KritaPressurePipelineConfig) {
    this.builder = new PaintInfoBuilder(config);
    this.toolSmoothing = new ToolSmoothingSession({
      mode: config.tool_smoothing_mode ?? 'none',
      brushSizeCanvasPx: config.tool_smoothing_brush_size_canvas_px ?? 10,
      canvasUnitsPerScreenPx: config.tool_smoothing_canvas_units_per_screen_px ?? 1,
      motionFilteringAmount: config.tool_smoothing_motion_filtering_amount ?? 0.01,
      motionFilteringExpression: config.tool_smoothing_motion_filtering_expression ?? 0.003,
      stabilizationAmount: config.tool_smoothing_stabilization_amount ?? 0,
    });
    this.spacingPx = Math.max(0.5, config.spacing_px);
    this.maxIntervalUs = Math.max(1_000, config.max_interval_us);
    this.timedSpacingEnabled = config.timed_spacing_enabled !== false;
  }

  reset(): void {
    this.builder.reset();
    this.sampler.reset();
    this.toolSmoothing.reset();
    this.lastInfo = null;
    this.lastPhase = null;
    this.seenPointerUp = false;
    this.emittedDabCount = 0;
  }

  updateConfig(config: Partial<KritaPressurePipelineConfig>): void {
    this.builder.updateConfig(config);
    const toolSmoothingConfig = this.extractToolSmoothingConfig(config);
    if (Object.keys(toolSmoothingConfig).length > 0) {
      this.toolSmoothing.updateConfig(toolSmoothingConfig);
    }
    if (typeof config.spacing_px === 'number') {
      this.spacingPx = Math.max(0.5, config.spacing_px);
    }
    if (typeof config.max_interval_us === 'number') {
      this.maxIntervalUs = Math.max(1_000, config.max_interval_us);
    }
    if (typeof config.timed_spacing_enabled === 'boolean') {
      this.timedSpacingEnabled = config.timed_spacing_enabled;
    }
  }

  processSample(sample: RawInputSample): PipelineStepResult {
    const smoothedSamples = this.toolSmoothing.processSample(sample);
    const paintInfos: PaintInfo[] = [];
    let currentInfo = this.createFallbackCurrentInfo(sample);

    for (const smoothedSample of smoothedSamples) {
      const result = this.processDirectSample(smoothedSample);
      paintInfos.push(...result.paint_infos);
      currentInfo = result.current_info;
    }

    return {
      paint_infos: paintInfos,
      current_info: currentInfo,
    };
  }

  finalize(): PaintInfo[] {
    const pendingSamples = this.toolSmoothing.finalize();
    const flushedInfos: PaintInfo[] = [];
    for (const sample of pendingSamples) {
      flushedInfos.push(...this.processDirectSample(sample).paint_infos);
    }

    if (!this.lastInfo) {
      this.reset();
      return flushedInfos;
    }

    const finalPoint = this.lastInfo;
    const shouldEmitFinalPoint =
      flushedInfos.length === 0 &&
      (this.emittedDabCount === 0 || (!this.seenPointerUp && this.lastPhase !== 'up'));
    this.reset();
    return shouldEmitFinalPoint ? [...flushedInfos, finalPoint] : flushedInfos;
  }

  private processDirectSample(sample: RawInputSample): PipelineStepResult {
    const { info } = this.builder.build(sample);
    const phase = sample.phase;

    if (!this.lastInfo) {
      this.lastInfo = info;
      this.lastPhase = phase;
      this.seenPointerUp = phase === 'up';
      if (phase === 'up') {
        this.emittedDabCount += 1;
        return {
          paint_infos: [info],
          current_info: info,
        };
      }
      if (
        phase === 'down' &&
        info.pressure_01 > EPSILON &&
        info.pressure_01 <= LOW_PRESSURE_INITIAL_DAB_MAX
      ) {
        this.emittedDabCount += 1;
        return {
          paint_infos: [info],
          current_info: info,
        };
      }
      return {
        paint_infos: [],
        current_info: info,
      };
    }

    const from = this.lastInfo;
    const to = info;
    const dx = to.x_px - from.x_px;
    const dy = to.y_px - from.y_px;
    const distancePx = Math.hypot(dx, dy);
    const durationUs = Math.max(0, to.time_us - from.time_us);

    const ts = this.sampler.sampleSegment({
      distance_px: distancePx,
      duration_us: durationUs,
      spacing_px: this.spacingPx,
      max_interval_us: this.maxIntervalUs,
      timed_spacing_enabled: this.timedSpacingEnabled,
    });

    const mixed: PaintInfo[] = [];
    if (ts.length > 0) {
      for (const t of ts) {
        mixed.push(mixPaintInfo(from, to, t));
      }
    }

    if (phase === 'up') {
      if (shouldRecoverLastContactDab(this.emittedDabCount, mixed, from, this.lastPhase)) {
        mixed.unshift(from);
      }

      const tail = mixed[mixed.length - 1];
      if (shouldAppendTerminalDab(tail, to)) {
        mixed.push(to);
      }
    }

    this.lastInfo = to;
    this.lastPhase = phase;
    this.seenPointerUp = this.seenPointerUp || phase === 'up';
    this.emittedDabCount += mixed.length;
    return {
      paint_infos: mixed,
      current_info: to,
    };
  }

  private createFallbackCurrentInfo(sample: RawInputSample): PaintInfo {
    return (
      this.lastInfo ?? {
        x_px: sample.x_px,
        y_px: sample.y_px,
        pressure_01: Math.max(0, Math.min(1, sample.pressure_01)),
        drawing_speed_01: 0,
        time_us: Math.max(sample.host_time_us, sample.device_time_us),
      }
    );
  }

  private extractToolSmoothingConfig(
    config: Partial<KritaPressurePipelineConfig>
  ): Partial<ToolSmoothingConfig> {
    const toolSmoothingConfig: Partial<ToolSmoothingConfig> = {};
    if (typeof config.tool_smoothing_mode === 'string') {
      toolSmoothingConfig.mode = config.tool_smoothing_mode;
    }
    if (typeof config.tool_smoothing_brush_size_canvas_px === 'number') {
      toolSmoothingConfig.brushSizeCanvasPx = config.tool_smoothing_brush_size_canvas_px;
    }
    if (typeof config.tool_smoothing_canvas_units_per_screen_px === 'number') {
      toolSmoothingConfig.canvasUnitsPerScreenPx = config.tool_smoothing_canvas_units_per_screen_px;
    }
    if (typeof config.tool_smoothing_motion_filtering_amount === 'number') {
      toolSmoothingConfig.motionFilteringAmount = config.tool_smoothing_motion_filtering_amount;
    }
    if (typeof config.tool_smoothing_motion_filtering_expression === 'number') {
      toolSmoothingConfig.motionFilteringExpression =
        config.tool_smoothing_motion_filtering_expression;
    }
    if (typeof config.tool_smoothing_stabilization_amount === 'number') {
      toolSmoothingConfig.stabilizationAmount = config.tool_smoothing_stabilization_amount;
    }
    return toolSmoothingConfig;
  }
}
