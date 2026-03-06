import type { RawInputSample } from '../core/types';
import {
  computeBasicTangent,
  isZeroBasicTangent,
  resampleBasicBezierSegment,
} from './basicSmoothing';
import type { ToolSmoothingConfig, ToolSmoothingProcessor } from './types';

const DEFAULT_TOOL_SMOOTHING_CONFIG: ToolSmoothingConfig = {
  mode: 'none',
  curveStepPx: 6,
};

type Tangent = ReturnType<typeof computeBasicTangent>;

function cloneSample(sample: RawInputSample): RawInputSample {
  return { ...sample };
}

function toSingleSampleResult(sample: RawInputSample): RawInputSample[] {
  return [cloneSample(sample)];
}

export class ToolSmoothingSession implements ToolSmoothingProcessor {
  private config: ToolSmoothingConfig;
  private olderSample: RawInputSample | null = null;
  private previousSample: RawInputSample | null = null;
  private previousTangent: Tangent | null = null;
  private haveTangent = false;

  constructor(config?: Partial<ToolSmoothingConfig>) {
    this.config = {
      ...DEFAULT_TOOL_SMOOTHING_CONFIG,
      ...config,
    };
  }

  reset(): void {
    this.olderSample = null;
    this.previousSample = null;
    this.previousTangent = null;
    this.haveTangent = false;
  }

  updateConfig(config: Partial<ToolSmoothingConfig>): void {
    const previousMode = this.config.mode;
    this.config = {
      ...this.config,
      ...config,
    };
    if (previousMode !== this.config.mode && this.config.mode !== 'basic') {
      this.reset();
    }
  }

  processSample(sample: RawInputSample): RawInputSample[] {
    const nextSample = cloneSample(sample);

    if (!this.shouldUseBasicSmoothing(sample)) {
      this.reset();
      return [nextSample];
    }

    if (sample.phase === 'hover') {
      return [nextSample];
    }

    if (!this.previousSample) {
      this.previousSample = nextSample;
      return [nextSample];
    }

    if (!this.haveTangent) {
      this.haveTangent = true;
      this.previousTangent = computeBasicTangent(this.previousSample, sample);
      this.olderSample = this.previousSample;
      this.previousSample = nextSample;
      if (sample.phase === 'up') {
        return this.finishPendingSegment();
      }
      return [];
    }

    const olderSample = this.olderSample ?? this.previousSample;
    const nextTangent = computeBasicTangent(olderSample, sample);
    const currentSegment = this.emitPendingSegment(
      olderSample,
      this.previousSample,
      this.previousTangent,
      nextTangent
    );

    this.previousTangent = nextTangent;
    this.olderSample = this.previousSample;
    this.previousSample = nextSample;

    if (sample.phase === 'up') {
      return [...currentSegment, ...this.finishPendingSegment()];
    }

    return currentSegment;
  }

  finalize(): RawInputSample[] {
    if (this.config.mode !== 'basic') {
      this.reset();
      return [];
    }
    return this.finishPendingSegment();
  }

  private shouldUseBasicSmoothing(sample: RawInputSample): boolean {
    return this.config.mode === 'basic' && sample.source === 'pointerevent';
  }

  private finishPendingSegment(): RawInputSample[] {
    if (!this.haveTangent || !this.olderSample || !this.previousSample) {
      const fallback =
        this.previousSample?.phase === 'up' ? [cloneSample(this.previousSample)] : [];
      this.reset();
      return fallback;
    }

    const finalTangent = computeBasicTangent(this.olderSample, this.previousSample);
    const result = this.emitPendingSegment(
      this.olderSample,
      this.previousSample,
      this.previousTangent,
      finalTangent
    );
    this.reset();
    return result;
  }

  private emitPendingSegment(
    startSample: RawInputSample,
    endSample: RawInputSample,
    startTangent: Tangent | null,
    endTangent: Tangent | null
  ): RawInputSample[] {
    if (!startTangent || !endTangent) {
      return toSingleSampleResult(endSample);
    }

    if (isZeroBasicTangent(startTangent) || isZeroBasicTangent(endTangent)) {
      return toSingleSampleResult(endSample);
    }

    return resampleBasicBezierSegment({
      startSample,
      endSample,
      startTangent,
      endTangent,
      curveStepPx: this.config.curveStepPx,
    });
  }
}
