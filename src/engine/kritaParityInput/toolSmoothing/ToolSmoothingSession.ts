import type { RawInputSample } from '../core/types';
import {
  LeashSplineStrokeSmoother,
  resolveLeashSplineSmoothingSettings,
  type LeashSplineOutputSample,
} from './leashSpline';
import type { ToolSmoothingConfig, ToolSmoothingProcessor } from './types';

const DEFAULT_TOOL_SMOOTHING_CONFIG: ToolSmoothingConfig = {
  mode: 'none',
  brushSizeCanvasPx: 10,
  canvasUnitsPerScreenPx: 1,
  motionFilteringAmount: 0.01,
  motionFilteringExpression: 0.003,
  stabilizationAmount: 0,
};

const EPSILON = 1e-6;

function cloneSample(sample: RawInputSample): RawInputSample {
  return { ...sample };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function resolveSampleTimeSeconds(sample: RawInputSample): number {
  const deviceTimeUs = Number.isFinite(sample.device_time_us) ? sample.device_time_us : 0;
  const hostTimeUs = Number.isFinite(sample.host_time_us) ? sample.host_time_us : 0;
  return Math.max(deviceTimeUs, hostTimeUs) / 1_000_000;
}

function isSamePoint(a: RawInputSample, b: RawInputSample): boolean {
  return (
    Math.abs(a.x_px - b.x_px) <= EPSILON &&
    Math.abs(a.y_px - b.y_px) <= EPSILON &&
    Math.abs(a.pressure_01 - b.pressure_01) <= EPSILON &&
    a.phase === b.phase
  );
}

function dedupeAdjacent(samples: RawInputSample[]): RawInputSample[] {
  const output: RawInputSample[] = [];
  for (const sample of samples) {
    const previous = output[output.length - 1];
    if (!previous || !isSamePoint(previous, sample)) {
      output.push(sample);
    }
  }
  return output;
}

export class ToolSmoothingSession implements ToolSmoothingProcessor {
  private config: ToolSmoothingConfig;
  private smoother = new LeashSplineStrokeSmoother();
  private latestTemplate: RawInputSample | null = null;

  constructor(config?: Partial<ToolSmoothingConfig>) {
    this.config = {
      ...DEFAULT_TOOL_SMOOTHING_CONFIG,
      ...config,
    };
  }

  reset(): void {
    this.smoother.reset();
    this.latestTemplate = null;
  }

  updateConfig(config: Partial<ToolSmoothingConfig>): void {
    const previousMode = this.config.mode;
    this.config = {
      ...this.config,
      ...config,
    };
    if (previousMode !== this.config.mode) {
      this.reset();
    }
  }

  processSample(sample: RawInputSample): RawInputSample[] {
    const nextSample = cloneSample(sample);

    if (!this.shouldUseLeashSplineSmoothing(sample) || sample.phase === 'hover') {
      this.reset();
      return [nextSample];
    }

    if (sample.phase === 'down') {
      this.reset();
      this.appendToSmoother(nextSample);
      this.latestTemplate = nextSample;
      return [nextSample];
    }

    const output = this.mapCommitted(this.appendToSmoother(nextSample), nextSample, 'move');
    this.latestTemplate = nextSample;

    if (sample.phase !== 'up') {
      return dedupeAdjacent(output);
    }

    output.push(
      ...this.mapCommitted(
        this.smoother.finalize(this.resolveSettings()).committedSamples,
        nextSample,
        'move'
      )
    );
    this.latestTemplate = null;
    return this.withTerminalUp(dedupeAdjacent(output), nextSample);
  }

  finalize(): RawInputSample[] {
    if (this.config.mode !== 'basic' || !this.latestTemplate) {
      this.reset();
      return [];
    }
    const template = this.latestTemplate;
    const output = this.mapCommitted(
      this.smoother.finalize(this.resolveSettings()).committedSamples,
      template,
      'move'
    );
    this.latestTemplate = null;
    return dedupeAdjacent(output);
  }

  private shouldUseLeashSplineSmoothing(sample: RawInputSample): boolean {
    return this.config.mode === 'basic' && sample.source === 'pointerevent';
  }

  private appendToSmoother(sample: RawInputSample): LeashSplineOutputSample[] {
    return this.smoother.append(
      [
        {
          position: { x: sample.x_px, y: sample.y_px },
          pressure: clamp01(sample.pressure_01),
          timestamp: resolveSampleTimeSeconds(sample),
        },
      ],
      this.resolveSettings()
    ).committedSamples;
  }

  private resolveSettings() {
    return resolveLeashSplineSmoothingSettings({
      stabilizationAmount: this.config.stabilizationAmount,
      motionFilteringAmount: this.config.motionFilteringAmount,
      motionFilteringExpression: this.config.motionFilteringExpression,
      brushSizeCanvasPx: this.config.brushSizeCanvasPx,
      canvasUnitsPerScreenPx: this.config.canvasUnitsPerScreenPx,
    });
  }

  private mapCommitted(
    points: LeashSplineOutputSample[],
    template: RawInputSample,
    phase: RawInputSample['phase']
  ): RawInputSample[] {
    return points.map((point) => ({
      ...template,
      x_px: point.x,
      y_px: point.y,
      pressure_01: clamp01(point.pressure),
      phase,
      seq: undefined,
    }));
  }

  private withTerminalUp(samples: RawInputSample[], upSample: RawInputSample): RawInputSample[] {
    if (samples.length === 0) {
      return [upSample];
    }
    const output = samples.map(cloneSample);
    const last = output[output.length - 1]!;
    const terminalDistance = Math.hypot(last.x_px - upSample.x_px, last.y_px - upSample.y_px);
    if (terminalDistance > EPSILON) {
      output.push(upSample);
      return output;
    }
    output[output.length - 1] = {
      ...last,
      x_px: upSample.x_px,
      y_px: upSample.y_px,
      phase: 'up',
      pressure_01: clamp01(upSample.pressure_01),
      device_time_us: upSample.device_time_us,
      host_time_us: upSample.host_time_us,
      seq: upSample.seq,
    };
    return output;
  }
}
