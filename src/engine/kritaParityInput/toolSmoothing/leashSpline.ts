export interface Vec2 {
  x: number;
  y: number;
}

export interface SmootherInputSample {
  position: Vec2;
  pressure: number;
  timestamp: number;
}

export interface LeashSplineSmoothingSettings {
  stabilizationAmount: number;
  motionFilteringAmount: number;
  motionFilteringExpression: number;
  leashRadiusCanvas: number;
  /** Speed (canvas units/sec) below which the leash radius stays at its minimum. */
  speedRadiusLowCanvas: number;
  /** Speed (canvas units/sec) at/above which the leash radius reaches full value. */
  speedRadiusHighCanvas: number;
  /** Fraction of leashRadiusCanvas used as the minimum radius at low speed (0..1). */
  minRadiusFraction: number;
  controlSpacingCanvas: number;
  outputSpacingCanvas: number;
  dwellSpeedThresholdCanvas: number;
  dwellActivationSeconds: number;
  dwellCatchUpTau: number;
}

export interface LeashSplineOutputSample {
  x: number;
  y: number;
  pressure: number;
}

export interface LeashSplineStrokeUpdate {
  committedSamples: LeashSplineOutputSample[];
  tailSamples: LeashSplineOutputSample[];
}

interface OneEuroAxisState {
  hasPrev: boolean;
  prevRaw: number;
  prevFiltered: number;
  prevDxFiltered: number;
}

const FINE_STEPS = 16;
const TAIL_LEASH_APPEND_THRESHOLD = 0.25;
const ENDPOINT_SNAP_EPSILON = 0.001;

function createOneEuroAxisState(): OneEuroAxisState {
  return { hasPrev: false, prevRaw: 0, prevFiltered: 0, prevDxFiltered: 0 };
}

function oneEuroAlpha(cutoffHz: number, dt: number): number {
  const tau = 1 / (2 * Math.PI * Math.max(cutoffHz, 1e-6));
  return 1 / (1 + tau / dt);
}

function oneEuroStep(
  state: OneEuroAxisState,
  value: number,
  dt: number,
  minCutoff: number,
  beta: number,
  dCutoff = 1.0
): number {
  if (!state.hasPrev) {
    state.hasPrev = true;
    state.prevRaw = value;
    state.prevFiltered = value;
    state.prevDxFiltered = 0;
    return value;
  }
  const dx = (value - state.prevRaw) / dt;
  const alphaD = oneEuroAlpha(dCutoff, dt);
  const edx = alphaD * dx + (1 - alphaD) * state.prevDxFiltered;
  const cutoff = minCutoff + beta * Math.abs(edx);
  const alpha = oneEuroAlpha(cutoff, dt);
  const filtered = alpha * value + (1 - alpha) * state.prevFiltered;
  state.prevRaw = value;
  state.prevDxFiltered = edx;
  state.prevFiltered = filtered;
  return filtered;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clamp(value, 0, 1);
}

export function resolveLeashSplineSmoothingSettings(params: {
  motionFilteringAmount: number;
  motionFilteringExpression?: number;
  stabilizationAmount?: number;
  brushSizeCanvasPx: number;
  canvasUnitsPerScreenPx?: number;
  speedRadiusLowScreen?: number;
  speedRadiusHighScreen?: number;
  minRadiusFraction?: number;
}): LeashSplineSmoothingSettings {
  const amount = clamp01(params.motionFilteringAmount);
  const canvasUnitsPerScreenPx = Math.max(1e-6, params.canvasUnitsPerScreenPx ?? 1);
  const brushSizeCanvasPx = Math.max(
    1,
    Number.isFinite(params.brushSizeCanvasPx) ? params.brushSizeCanvasPx : 1
  );
  const leashRadiusScreen = 1.5 + amount * 38;
  const controlSpacingScreen = Math.max(3, leashRadiusScreen * 0.45);
  const speedRadiusLowScreen = Number.isFinite(params.speedRadiusLowScreen)
    ? Math.max(0, params.speedRadiusLowScreen!)
    : 60;
  const speedRadiusHighScreen = Number.isFinite(params.speedRadiusHighScreen)
    ? Math.max(0, params.speedRadiusHighScreen!)
    : 700;
  const speedRadiusLowCanvas = speedRadiusLowScreen * canvasUnitsPerScreenPx;
  const speedRadiusHighCanvas = Math.max(
    speedRadiusHighScreen * canvasUnitsPerScreenPx,
    speedRadiusLowCanvas + 1
  );
  return {
    stabilizationAmount: clamp01(params.stabilizationAmount ?? 0),
    motionFilteringAmount: amount,
    motionFilteringExpression: clamp01(params.motionFilteringExpression ?? 0.003),
    leashRadiusCanvas: leashRadiusScreen * canvasUnitsPerScreenPx,
    speedRadiusLowCanvas,
    speedRadiusHighCanvas,
    minRadiusFraction: clamp01(params.minRadiusFraction ?? 0.12),
    controlSpacingCanvas: controlSpacingScreen * canvasUnitsPerScreenPx,
    outputSpacingCanvas: Math.max(0.5, brushSizeCanvasPx * 0.06),
    dwellSpeedThresholdCanvas: 12 * canvasUnitsPerScreenPx,
    dwellActivationSeconds: 0.1,
    dwellCatchUpTau: 0.1,
  };
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function normalize(v: Vec2): Vec2 {
  const len = Math.hypot(v.x, v.y);
  if (len <= 1e-9) return { x: 0, y: 0 };
  return { x: v.x / len, y: v.y / len };
}

function clampVectorLength(v: Vec2, maxLength: number): Vec2 {
  const len = Math.hypot(v.x, v.y);
  if (len <= maxLength || len <= 1e-9) return v;
  const scale = maxLength / len;
  return { x: v.x * scale, y: v.y * scale };
}

function catmullRomAt(
  p0: LeashSplineOutputSample,
  p1: LeashSplineOutputSample,
  p2: LeashSplineOutputSample,
  p3: LeashSplineOutputSample,
  t: number
): LeashSplineOutputSample {
  const t2 = t * t;
  const t3 = t2 * t;
  const c = (a: number, b: number, cc: number, d: number): number =>
    0.5 *
    (2 * b + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t2 + (-a + 3 * b - 3 * cc + d) * t3);
  return {
    x: c(p0.x, p1.x, p2.x, p3.x),
    y: c(p0.y, p1.y, p2.y, p3.y),
    pressure: c(p0.pressure, p1.pressure, p2.pressure, p3.pressure),
  };
}

function sampleCatmullRomSegment(
  p0: LeashSplineOutputSample,
  p1: LeashSplineOutputSample,
  p2: LeashSplineOutputSample,
  p3: LeashSplineOutputSample,
  steps = FINE_STEPS
): LeashSplineOutputSample[] {
  const points: LeashSplineOutputSample[] = [];
  for (let index = 0; index <= steps; index += 1) {
    points.push(catmullRomAt(p0, p1, p2, p3, index / steps));
  }
  return points;
}

interface Tangent extends Vec2 {
  pressure: number;
}

function hermiteAt(
  p1: LeashSplineOutputSample,
  p2: LeashSplineOutputSample,
  m1: Tangent,
  m2: Tangent,
  t: number
): LeashSplineOutputSample {
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return {
    x: h00 * p1.x + h10 * m1.x + h01 * p2.x + h11 * m2.x,
    y: h00 * p1.y + h10 * m1.y + h01 * p2.y + h11 * m2.y,
    pressure: h00 * p1.pressure + h10 * m1.pressure + h01 * p2.pressure + h11 * m2.pressure,
  };
}

/** Same as a Catmull-Rom segment, but the end tangent is bent toward the live pen velocity
 * instead of using neighbor-point geometry, so the tail curves into the tip direction. */
function sampleTailEndSegment(
  p0: LeashSplineOutputSample,
  p1: LeashSplineOutputSample,
  p2: LeashSplineOutputSample,
  velocity: Vec2,
  steps = FINE_STEPS
): LeashSplineOutputSample[] {
  const m1: Tangent = {
    x: (p2.x - p0.x) / 2,
    y: (p2.y - p0.y) / 2,
    pressure: (p2.pressure - p0.pressure) / 2,
  };
  const velocityLength = Math.hypot(velocity.x, velocity.y);
  const segmentLength = distance(p1, p2);
  const m2: Tangent =
    velocityLength > 1e-4
      ? {
          x: (velocity.x / velocityLength) * segmentLength,
          y: (velocity.y / velocityLength) * segmentLength,
          pressure: p2.pressure - p1.pressure,
        }
      : { x: p2.x - p1.x, y: p2.y - p1.y, pressure: p2.pressure - p1.pressure };
  const points: LeashSplineOutputSample[] = [];
  for (let index = 0; index <= steps; index += 1) {
    points.push(hermiteAt(p1, p2, m1, m2, index / steps));
  }
  return points;
}

/** Resamples a fine polyline into dabs at equal arc-length spacing, carrying a leftover
 * `residual` distance across calls so dab spacing stays continuous across segments/updates. */
function resampleFinePolyline(
  points: LeashSplineOutputSample[],
  spacing: number,
  residual: number
): { dabs: LeashSplineOutputSample[]; residual: number } {
  const dabs: LeashSplineOutputSample[] = [];
  let acc = residual;
  const step = Math.max(spacing, 1e-4);
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const segLen = distance(a, b);
    if (segLen <= 1e-9) continue;
    let traveled = 0;
    while (acc + (segLen - traveled) >= step) {
      const need = step - acc;
      traveled += need;
      const t = traveled / segLen;
      dabs.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        pressure: a.pressure + (b.pressure - a.pressure) * t,
      });
      acc = 0;
    }
    acc += segLen - traveled;
  }
  return { dabs, residual: acc };
}

export class LeashSplineStrokeSmoother {
  private oneEuroX = createOneEuroAxisState();
  private oneEuroY = createOneEuroAxisState();
  private oneEuroPressure = createOneEuroAxisState();
  private prevStageATimestamp: number | null = null;

  private leashPoint: Vec2 | null = null;
  private leashPressure = 0;

  private controls: LeashSplineOutputSample[] = [];
  private lastControlEmitPos: Vec2 | null = null;
  private committedSegmentEnd = -1;
  private committedArcResidual = 0;
  private distanceSinceLastControl = 0;
  private residualSum: Vec2 = { x: 0, y: 0 };
  private residualCount = 0;
  private prevExpressionOffset: Vec2 = { x: 0, y: 0 };

  private latestRawSample: SmootherInputSample | null = null;
  private prevRawSample: SmootherInputSample | null = null;
  private recentRawVelocity: Vec2 = { x: 0, y: 0 };
  private smoothedRawSpeed = 0;
  private dwellSeconds = 0;
  private dwellPinned = false;

  reset(): void {
    this.oneEuroX = createOneEuroAxisState();
    this.oneEuroY = createOneEuroAxisState();
    this.oneEuroPressure = createOneEuroAxisState();
    this.prevStageATimestamp = null;
    this.leashPoint = null;
    this.leashPressure = 0;
    this.controls = [];
    this.lastControlEmitPos = null;
    this.committedSegmentEnd = -1;
    this.committedArcResidual = 0;
    this.distanceSinceLastControl = 0;
    this.residualSum = { x: 0, y: 0 };
    this.residualCount = 0;
    this.prevExpressionOffset = { x: 0, y: 0 };
    this.latestRawSample = null;
    this.prevRawSample = null;
    this.recentRawVelocity = { x: 0, y: 0 };
    this.smoothedRawSpeed = 0;
    this.dwellSeconds = 0;
    this.dwellPinned = false;
  }

  append(
    samples: SmootherInputSample[],
    settings: LeashSplineSmoothingSettings
  ): LeashSplineStrokeUpdate {
    const committedSamples: LeashSplineOutputSample[] = [];
    for (const sample of samples) {
      this.ingestSample(sample, settings, committedSamples);
    }
    return { committedSamples, tailSamples: this.buildTail(settings) };
  }

  finalize(settings: LeashSplineSmoothingSettings): LeashSplineStrokeUpdate {
    if (!this.latestRawSample) {
      this.reset();
      return { committedSamples: [], tailSamples: [] };
    }

    const tip: LeashSplineOutputSample = {
      x: this.latestRawSample.position.x,
      y: this.latestRawSample.position.y,
      pressure: this.latestRawSample.pressure,
    };
    this.leashPoint = { x: tip.x, y: tip.y };
    this.leashPressure = tip.pressure;

    const last = this.controls[this.controls.length - 1];
    if (!last || distance(last, tip) > ENDPOINT_SNAP_EPSILON) {
      this.controls.push({ ...tip });
    } else {
      this.controls[this.controls.length - 1] = { ...tip };
    }

    const committedSamples: LeashSplineOutputSample[] = [];
    let index = this.committedSegmentEnd + 1;
    while (index <= this.controls.length - 2) {
      const p0 = this.controls[index - 1] ?? this.controls[index]!;
      const p1 = this.controls[index]!;
      const p2 = this.controls[index + 1]!;
      const p3 = this.controls[index + 2] ?? p2;
      const fine = sampleCatmullRomSegment(p0, p1, p2, p3);
      const { dabs, residual } = resampleFinePolyline(
        fine,
        settings.outputSpacingCanvas,
        this.committedArcResidual
      );
      this.committedArcResidual = residual;
      committedSamples.push(...dabs);
      this.committedSegmentEnd = index;
      index += 1;
    }

    const lastDab = committedSamples[committedSamples.length - 1];
    if (!lastDab || distance(lastDab, tip) > ENDPOINT_SNAP_EPSILON) {
      committedSamples.push({ ...tip });
    } else {
      committedSamples[committedSamples.length - 1] = { ...tip };
    }

    this.reset();
    return { committedSamples, tailSamples: [] };
  }

  private ingestSample(
    sample: SmootherInputSample,
    settings: LeashSplineSmoothingSettings,
    committedOut: LeashSplineOutputSample[]
  ): void {
    let rawDt: number | null = null;
    let instantSpeed: number | null = null;
    if (this.prevRawSample) {
      const dt = Math.max(sample.timestamp - this.prevRawSample.timestamp, 1e-4);
      rawDt = dt;
      const vx = (sample.position.x - this.prevRawSample.position.x) / dt;
      const vy = (sample.position.y - this.prevRawSample.position.y) / dt;
      this.recentRawVelocity = {
        x: mix(this.recentRawVelocity.x, vx, 0.4),
        y: mix(this.recentRawVelocity.y, vy, 0.4),
      };
      instantSpeed =
        Math.hypot(
          sample.position.x - this.prevRawSample.position.x,
          sample.position.y - this.prevRawSample.position.y
        ) / dt;
      this.smoothedRawSpeed = mix(this.smoothedRawSpeed, instantSpeed, 0.3);
    }
    this.prevRawSample = sample;
    this.latestRawSample = sample;

    if (this.controls.length === 0) {
      this.seedStageA(sample);
      const c0: LeashSplineOutputSample = {
        x: sample.position.x,
        y: sample.position.y,
        pressure: sample.pressure,
      };
      this.controls.push(c0);
      this.lastControlEmitPos = { x: c0.x, y: c0.y };
      this.leashPoint = { x: c0.x, y: c0.y };
      this.leashPressure = c0.pressure;
      this.distanceSinceLastControl = 0;
      return;
    }

    const filtered = this.stepStageA(sample, settings);
    const before = this.leashPoint ?? filtered.position;
    this.stepStageB(filtered, settings);
    const after = { ...this.leashPoint! };
    const amount = clamp01(settings.motionFilteringAmount);
    if (amount > 0) {
      this.residualSum.x += filtered.position.x - this.leashPoint!.x;
      this.residualSum.y += filtered.position.y - this.leashPoint!.y;
      this.residualCount += 1;
    }

    let advanced = false;
    if (amount > 0 && rawDt !== null && instantSpeed !== null) {
      const isDwellCandidate = this.smoothedRawSpeed < settings.dwellSpeedThresholdCanvas;
      if (isDwellCandidate) {
        this.dwellSeconds += rawDt;
      } else {
        this.dwellSeconds = 0;
        this.dwellPinned = false;
      }

      if (this.dwellSeconds >= settings.dwellActivationSeconds && !this.dwellPinned) {
        this.advanceAndEmit(before, after, filtered, settings);
        advanced = true;

        const catchUp = 1 - Math.exp(-rawDt / Math.max(settings.dwellCatchUpTau, 1e-3));
        const vBefore = { ...this.leashPoint! };
        this.leashPoint = {
          x: vBefore.x + (filtered.position.x - vBefore.x) * catchUp,
          y: vBefore.y + (filtered.position.y - vBefore.y) * catchUp,
        };
        this.leashPressure = mix(this.leashPressure, filtered.pressure, 0.3);
        this.advanceAndEmit(vBefore, this.leashPoint, filtered, settings);

        if (distance(this.leashPoint, filtered.position) <= 1.5) {
          // Intentional dwell: snap V onto the pen and pin the corner anchor exactly.
          this.leashPoint = { x: filtered.position.x, y: filtered.position.y };
          const last = this.controls[this.controls.length - 1]!;
          if (distance(last, this.leashPoint) >= 0.01) {
            this.emitControlPointAt({ ...this.leashPoint }, filtered, settings);
          }
          this.distanceSinceLastControl = 0;
          this.dwellPinned = true;
        }
      }
    }

    if (!advanced) this.advanceAndEmit(before, after, filtered, settings);

    this.commitAvailableSegments(settings, committedOut);
  }

  private seedStageA(sample: SmootherInputSample): void {
    this.oneEuroX = createOneEuroAxisState();
    this.oneEuroY = createOneEuroAxisState();
    this.oneEuroPressure = createOneEuroAxisState();
    oneEuroStep(this.oneEuroX, sample.position.x, 1 / 60, 1, 0);
    oneEuroStep(this.oneEuroY, sample.position.y, 1 / 60, 1, 0);
    oneEuroStep(this.oneEuroPressure, sample.pressure, 1 / 60, 1, 0);
    this.prevStageATimestamp = sample.timestamp;
  }

  private stepStageA(
    sample: SmootherInputSample,
    settings: LeashSplineSmoothingSettings
  ): { position: Vec2; pressure: number } {
    if (settings.stabilizationAmount <= 0) {
      this.prevStageATimestamp = sample.timestamp;
      this.oneEuroX.prevRaw = sample.position.x;
      this.oneEuroX.prevFiltered = sample.position.x;
      this.oneEuroY.prevRaw = sample.position.y;
      this.oneEuroY.prevFiltered = sample.position.y;
      this.oneEuroPressure.prevRaw = sample.pressure;
      this.oneEuroPressure.prevFiltered = sample.pressure;
      return {
        position: { x: sample.position.x, y: sample.position.y },
        pressure: sample.pressure,
      };
    }

    const prevTimestamp = this.prevStageATimestamp ?? sample.timestamp;
    const dt = clamp(sample.timestamp - prevTimestamp, 1 / 1000, 1 / 30);
    this.prevStageATimestamp = sample.timestamp;
    const s = clamp01(settings.stabilizationAmount);
    const minCutoff = mix(1.8, 0.25, s);
    const beta = mix(0.05, 0.004, s);
    const x = oneEuroStep(this.oneEuroX, sample.position.x, dt, minCutoff, beta);
    const y = oneEuroStep(this.oneEuroY, sample.position.y, dt, minCutoff, beta);
    const pressure = oneEuroStep(this.oneEuroPressure, sample.pressure, dt, minCutoff, 0);
    return { position: { x, y }, pressure };
  }

  private stepStageB(
    P: { position: Vec2; pressure: number },
    settings: LeashSplineSmoothingSettings
  ): void {
    const amount = clamp01(settings.motionFilteringAmount);
    if (amount <= 0 || !this.leashPoint) {
      this.leashPoint = { x: P.position.x, y: P.position.y };
      this.leashPressure = P.pressure;
      return;
    }
    const rFull = Math.max(0, settings.leashRadiusCanvas);
    // Speed-adaptive radius: slow strokes keep corners sharp, fast strokes get full smoothing.
    const low = settings.speedRadiusLowCanvas;
    const high = Math.max(settings.speedRadiusHighCanvas, low + 1e-6);
    const t01 = clamp01((this.smoothedRawSpeed - low) / (high - low));
    const speedT = t01 * t01 * (3 - 2 * t01);
    const minR = rFull * clamp01(settings.minRadiusFraction);
    const r = minR + (rFull - minR) * speedT;
    const dx = P.position.x - this.leashPoint.x;
    const dy = P.position.y - this.leashPoint.y;
    const d = Math.hypot(dx, dy);
    if (d > r && d > 1e-9) {
      const t = (d - r) / d;
      this.leashPoint = { x: this.leashPoint.x + dx * t, y: this.leashPoint.y + dy * t };
      this.leashPressure = mix(this.leashPressure, P.pressure, 0.5);
    }
  }

  private advanceAndEmit(
    from: Vec2,
    to: Vec2,
    P: { position: Vec2; pressure: number },
    settings: LeashSplineSmoothingSettings
  ): void {
    const segLen = distance(from, to);
    if (segLen <= 1e-9) return;
    const spacing = settings.controlSpacingCanvas;
    let traveled = 0;
    while (this.distanceSinceLastControl + (segLen - traveled) >= spacing) {
      const need = spacing - this.distanceSinceLastControl;
      traveled += need;
      const t = traveled / segLen;
      const emitPos: Vec2 = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
      this.emitControlPointAt(emitPos, P, settings);
      this.distanceSinceLastControl = 0;
    }
    this.distanceSinceLastControl += segLen - traveled;
  }

  private emitControlPointAt(
    emitPos: Vec2,
    _P: { position: Vec2; pressure: number },
    settings: LeashSplineSmoothingSettings
  ): void {
    const last = this.controls[this.controls.length - 1]!;
    const lastEmitPos = this.lastControlEmitPos ?? last;
    const forward = normalize({ x: emitPos.x - lastEmitPos.x, y: emitPos.y - lastEmitPos.y });
    let offset: Vec2 = { x: 0, y: 0 };
    const amount = clamp01(settings.motionFilteringAmount);
    const expression = clamp01(settings.motionFilteringExpression);
    if (amount > 0 && expression > 0 && (forward.x !== 0 || forward.y !== 0)) {
      const residual: Vec2 =
        this.residualCount > 0
          ? {
              x: this.residualSum.x / this.residualCount,
              y: this.residualSum.y / this.residualCount,
            }
          : { x: 0, y: 0 };
      const dotValue = residual.x * forward.x + residual.y * forward.y;
      const lateral: Vec2 = {
        x: residual.x - forward.x * dotValue,
        y: residual.y - forward.y * dotValue,
      };
      const budget = expression * (1 - 0.5 * amount) * 0.6 * settings.controlSpacingCanvas;
      const reliability = this.residualCount / (this.residualCount + 3);
      const target = clampVectorLength(
        { x: lateral.x * reliability, y: lateral.y * reliability },
        Math.max(0, budget)
      );
      offset = {
        x: mix(this.prevExpressionOffset.x, target.x, 0.35),
        y: mix(this.prevExpressionOffset.y, target.y, 0.35),
      };
    }
    this.controls.push({
      x: emitPos.x + offset.x,
      y: emitPos.y + offset.y,
      pressure: this.leashPressure,
    });
    this.lastControlEmitPos = { ...emitPos };
    this.prevExpressionOffset = { ...offset };
    this.residualSum = { x: 0, y: 0 };
    this.residualCount = 0;
  }

  private commitAvailableSegments(
    settings: LeashSplineSmoothingSettings,
    out: LeashSplineOutputSample[]
  ): void {
    let index = this.committedSegmentEnd + 1;
    while (index <= this.controls.length - 3) {
      const p0 = this.controls[index - 1] ?? this.controls[index]!;
      const p1 = this.controls[index]!;
      const p2 = this.controls[index + 1]!;
      const p3 = this.controls[index + 2]!;
      const fine = sampleCatmullRomSegment(p0, p1, p2, p3);
      const { dabs, residual } = resampleFinePolyline(
        fine,
        settings.outputSpacingCanvas,
        this.committedArcResidual
      );
      this.committedArcResidual = residual;
      out.push(...dabs);
      this.committedSegmentEnd = index;
      index += 1;
    }
  }

  private buildTail(settings: LeashSplineSmoothingSettings): LeashSplineOutputSample[] {
    const rawTip = this.latestRawSample;
    if (!rawTip) return [];
    const tip: LeashSplineOutputSample = {
      x: rawTip.position.x,
      y: rawTip.position.y,
      pressure: rawTip.pressure,
    };

    const anchorIndex = this.committedSegmentEnd + 1;
    const anchor = this.controls[anchorIndex];
    if (!anchor) return [tip];
    const prior = this.controls[this.committedSegmentEnd] ?? anchor;
    const uncommitted = this.controls.slice(anchorIndex + 1);

    const drawn: LeashSplineOutputSample[] = [anchor, ...uncommitted];
    const V = this.leashPoint ?? anchor;
    const leashSample: LeashSplineOutputSample = { x: V.x, y: V.y, pressure: this.leashPressure };
    const lastDrawn = drawn[drawn.length - 1]!;
    if (distance(leashSample, lastDrawn) > TAIL_LEASH_APPEND_THRESHOLD) {
      drawn.push(leashSample);
    }
    drawn.push(tip);

    const tailDabs: LeashSplineOutputSample[] = [];
    let residual = 0;
    for (let k = 0; k < drawn.length - 1; k += 1) {
      const p1 = drawn[k]!;
      const p2 = drawn[k + 1]!;
      const p0 = k === 0 ? prior : drawn[k - 1]!;
      const isLastSegment = k === drawn.length - 2;
      const fine = isLastSegment
        ? sampleTailEndSegment(p0, p1, p2, this.recentRawVelocity)
        : sampleCatmullRomSegment(p0, p1, p2, drawn[k + 2] ?? p2);
      const result = resampleFinePolyline(fine, settings.outputSpacingCanvas, residual);
      residual = result.residual;
      tailDabs.push(...result.dabs);
    }

    const lastTailDab = tailDabs[tailDabs.length - 1];
    if (!lastTailDab || distance(lastTailDab, tip) > ENDPOINT_SNAP_EPSILON) {
      tailDabs.push(tip);
    } else {
      tailDabs[tailDabs.length - 1] = tip;
    }
    return tailDabs;
  }
}
