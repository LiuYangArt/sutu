import { useEffect, useMemo, useRef, useState } from 'react';
import {
  LeashSplineStrokeSmoother,
  type LeashSplineSmoothingSettings,
  type SmootherInputSample,
} from '@/strokeLab/leashSpline';
import type { StrokeLabPoint } from '@/strokeLab/tailFrozenBezier';
import './TailFrozenBezierLab.css';

interface CompletedStroke {
  points: StrokeLabPoint[];
}

interface LabMetrics {
  rawPoints: number;
  committedDabs: number;
  tailDabs: number;
}

function clientPointToSample(event: PointerEvent, canvas: HTMLCanvasElement): SmootherInputSample {
  const rect = canvas.getBoundingClientRect();
  const zoom = Number(canvas.dataset.previewZoom ?? '1') || 1;
  return {
    position: {
      x: (event.clientX - rect.left) / zoom,
      y: (event.clientY - rect.top) / zoom,
    },
    pressure: event.pressure > 0 ? event.pressure : 0.55,
    timestamp: event.timeStamp / 1000,
  };
}

export function LeashSplineLab(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const smootherRef = useRef<LeashSplineStrokeSmoother | null>(null);
  const activeCommittedRef = useRef<StrokeLabPoint[]>([]);
  const activeTailRef = useRef<StrokeLabPoint[]>([]);
  const activeRawPointsRef = useRef<StrokeLabPoint[]>([]);
  const completedStrokesRef = useRef<CompletedStroke[]>([]);

  const [previewZoom, setPreviewZoom] = useState(1);
  const [stabilizationAmount, setStabilizationAmount] = useState(0);
  const [motionFilteringAmount, setMotionFilteringAmount] = useState(0.01);
  const [motionFilteringExpression, setMotionFilteringExpression] = useState(0.003);
  const [speedRadiusLow, setSpeedRadiusLow] = useState(60);
  const [speedRadiusHigh, setSpeedRadiusHigh] = useState(700);
  const [minRadiusFraction, setMinRadiusFraction] = useState(0.12);
  const [brushSize, setBrushSize] = useState(7);
  const [showRaw, setShowRaw] = useState(true);
  const [showTailDebug, setShowTailDebug] = useState(true);
  const [showRadius, setShowRadius] = useState(true);
  const [showControls, setShowControls] = useState(true);
  const [metrics, setMetrics] = useState<LabMetrics>({
    rawPoints: 0,
    committedDabs: 0,
    tailDabs: 0,
  });

  const canvasUnitsPerScreenPx = 1 / previewZoom;
  const brushSizeCanvasPx = brushSize * canvasUnitsPerScreenPx;

  const settings = useMemo<LeashSplineSmoothingSettings>(() => {
    const leashRadiusScreen = 1.5 + motionFilteringAmount * 38;
    const controlSpacingScreen = Math.max(3.0, leashRadiusScreen * 0.45);
    return {
      stabilizationAmount,
      motionFilteringAmount,
      motionFilteringExpression,
      leashRadiusCanvas: leashRadiusScreen * canvasUnitsPerScreenPx,
      speedRadiusLowCanvas: speedRadiusLow * canvasUnitsPerScreenPx,
      speedRadiusHighCanvas: Math.max(
        speedRadiusHigh * canvasUnitsPerScreenPx,
        speedRadiusLow * canvasUnitsPerScreenPx + 1
      ),
      minRadiusFraction,
      controlSpacingCanvas: controlSpacingScreen * canvasUnitsPerScreenPx,
      outputSpacingCanvas: Math.max(0.5, brushSizeCanvasPx * 0.06),
      dwellSpeedThresholdCanvas: 12 * canvasUnitsPerScreenPx,
      dwellActivationSeconds: 0.1,
      dwellCatchUpTau: 0.1,
    };
  }, [
    stabilizationAmount,
    motionFilteringAmount,
    motionFilteringExpression,
    speedRadiusLow,
    speedRadiusHigh,
    minRadiusFraction,
    canvasUnitsPerScreenPx,
    brushSizeCanvasPx,
  ]);

  useEffect(() => {
    drawScene();
  }, [brushSizeCanvasPx, previewZoom, showRadius, showRaw, showTailDebug, settings]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resizeObserver = new ResizeObserver(() => drawScene());
    resizeObserver.observe(canvas);
    return () => resizeObserver.disconnect();
  }, []);

  const drawScene = (): void => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;

    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.floor(rect.width * dpr));
    const height = Math.max(1, Math.floor(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, rect.width, rect.height);
    paintBackground(context, rect.width, rect.height);
    context.scale(previewZoom, previewZoom);

    for (const stroke of completedStrokesRef.current) {
      drawPolyline(context, stroke.points, '#17140f', brushSizeCanvasPx, 0.95);
    }

    if (showRaw) {
      drawRawPoints(context, activeRawPointsRef.current, 'rgba(42, 41, 38, 0.32)');
    }

    drawPolyline(context, activeCommittedRef.current, '#1d1b16', brushSizeCanvasPx, 0.9);
    drawPolyline(
      context,
      activeTailRef.current,
      showTailDebug ? '#3d8ff2' : '#1d1b16',
      brushSizeCanvasPx,
      0.92
    );
    if (showRadius)
      drawLeashRadius(context, activeRawPointsRef.current, settings.leashRadiusCanvas);
    if (showTailDebug) {
      drawEndpoint(
        context,
        activeRawPointsRef.current[activeRawPointsRef.current.length - 1] ?? null
      );
    }
  };

  const updateMetrics = (): void => {
    setMetrics({
      rawPoints: activeRawPointsRef.current.length,
      committedDabs: activeCommittedRef.current.length,
      tailDabs: activeTailRef.current.length,
    });
  };

  const appendPointerEvents = (event: PointerEvent): void => {
    const canvas = canvasRef.current;
    const smoother = smootherRef.current;
    if (!canvas || !smoother) return;

    const coalesced = event.getCoalescedEvents?.() ?? [event];
    const samples = coalesced.map((coalescedEvent) => clientPointToSample(coalescedEvent, canvas));
    activeRawPointsRef.current.push(
      ...samples.map((sample) => ({
        x: sample.position.x,
        y: sample.position.y,
        pressure: sample.pressure,
      }))
    );
    const update = smoother.append(samples, settings);
    activeCommittedRef.current.push(...update.committedSamples);
    activeTailRef.current = update.tailSamples;
    updateMetrics();
    drawScene();
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    smootherRef.current = new LeashSplineStrokeSmoother();
    activeCommittedRef.current = [];
    activeTailRef.current = [];
    activeRawPointsRef.current = [];
    appendPointerEvents(event.nativeEvent);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!smootherRef.current) return;
    appendPointerEvents(event.nativeEvent);
  };

  const finishStroke = (): void => {
    const smoother = smootherRef.current;
    if (!smoother) return;
    const update = smoother.finalize(settings);
    activeCommittedRef.current.push(...update.committedSamples);
    if (activeCommittedRef.current.length > 0) {
      completedStrokesRef.current.push({ points: [...activeCommittedRef.current] });
    }
    smootherRef.current = null;
    activeCommittedRef.current = [];
    activeTailRef.current = [];
    activeRawPointsRef.current = [];
    updateMetrics();
    drawScene();
  };

  const clearCanvas = (): void => {
    completedStrokesRef.current = [];
    smootherRef.current = null;
    activeCommittedRef.current = [];
    activeTailRef.current = [];
    activeRawPointsRef.current = [];
    updateMetrics();
    drawScene();
  };

  const runSyntheticStroke = (): void => {
    clearCanvas();
    const smoother = new LeashSplineStrokeSmoother();
    const samples: SmootherInputSample[] = Array.from({ length: 54 }, (_, index) => {
      const x = 120 + index * 13;
      const wave = Math.sin(index * 0.86) * 10 + (index % 2 === 0 ? 3 : -3);
      return {
        position: { x, y: 160 + index * 5.2 + wave },
        pressure: 0.62,
        timestamp: index / 120,
      };
    });
    const committed: StrokeLabPoint[] = [];
    for (const sample of samples) {
      const update = smoother.append([sample], settings);
      committed.push(...update.committedSamples);
    }
    const finalUpdate = smoother.finalize(settings);
    committed.push(...finalUpdate.committedSamples);
    completedStrokesRef.current = committed.length > 0 ? [{ points: committed }] : [];
    activeRawPointsRef.current = samples.map((s) => ({
      x: s.position.x,
      y: s.position.y,
      pressure: s.pressure,
    }));
    updateMetrics();
    drawScene();
  };

  return (
    <main className="stroke-lab">
      <section className="stroke-lab__canvas-wrap">
        <canvas
          ref={canvasRef}
          data-preview-zoom={previewZoom}
          className="stroke-lab__canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishStroke}
          onPointerCancel={finishStroke}
        />
      </section>

      <aside className="stroke-lab__panel" data-collapsed={!showControls}>
        <button
          className="stroke-lab__collapse"
          type="button"
          onClick={() => setShowControls((value) => !value)}
        >
          {showControls ? 'Hide' : 'Show'} controls
        </button>
        <div className="stroke-lab__panel-body">
          <p className="stroke-lab__eyebrow">Leash-Spline Stroke Lab</p>
          <h1>One Euro + Leash deadzone testbed</h1>
          <p className="stroke-lab__copy">
            One Euro 稳定 + Leash 死区 + Catmull-Rom 桥接尾巴。committed 段 append-only，tail
            每帧重画并钉在笔尖。
          </p>

          <LabSlider
            label="Preview zoom"
            value={previewZoom}
            min={0.25}
            max={4}
            step={0.05}
            unit="x"
            onChange={setPreviewZoom}
          />
          <LabSlider
            label="Stabilization"
            value={stabilizationAmount * 100}
            min={0}
            max={100}
            step={1}
            unit="%"
            onChange={(value) => setStabilizationAmount(value / 100)}
          />
          <LabSlider
            label="Motion Filtering"
            value={motionFilteringAmount * 100}
            min={0}
            max={100}
            step={1}
            unit="%"
            onChange={(value) => setMotionFilteringAmount(value / 100)}
          />
          <LabSlider
            label="Motion Filtering Expression"
            value={motionFilteringExpression * 100}
            min={0}
            max={100}
            step={1}
            unit="%"
            onChange={(value) => setMotionFilteringExpression(value / 100)}
          />
          <LabSlider
            label="Speed low (px/s)"
            value={speedRadiusLow}
            min={0}
            max={300}
            step={1}
            unit=""
            onChange={setSpeedRadiusLow}
          />
          <LabSlider
            label="Speed high (px/s)"
            value={speedRadiusHigh}
            min={100}
            max={2000}
            step={1}
            unit=""
            onChange={setSpeedRadiusHigh}
          />
          <LabSlider
            label="Min radius fraction"
            value={minRadiusFraction}
            min={0}
            max={1}
            step={0.01}
            unit=""
            precision={2}
            onChange={setMinRadiusFraction}
          />
          <LabSlider
            label="Brush size"
            value={brushSize}
            min={2}
            max={22}
            step={1}
            unit="px"
            onChange={setBrushSize}
          />

          <label className="stroke-lab__toggle">
            <input
              checked={showRaw}
              type="checkbox"
              onChange={(event) => setShowRaw(event.target.checked)}
            />
            Show raw points
          </label>
          <label className="stroke-lab__toggle">
            <input
              checked={showTailDebug}
              type="checkbox"
              onChange={(event) => setShowTailDebug(event.target.checked)}
            />
            Show blue tail
          </label>
          <label className="stroke-lab__toggle">
            <input
              checked={showRadius}
              type="checkbox"
              onChange={(event) => setShowRadius(event.target.checked)}
            />
            Show leash radius circle
          </label>

          <div className="stroke-lab__actions">
            <button type="button" onClick={runSyntheticStroke}>
              Synthetic jitter
            </button>
            <button type="button" onClick={clearCanvas}>
              Clear
            </button>
          </div>

          <dl className="stroke-lab__metrics">
            <div>
              <dt>Raw</dt>
              <dd>{metrics.rawPoints}</dd>
            </div>
            <div>
              <dt>Committed</dt>
              <dd>{metrics.committedDabs}</dd>
            </div>
            <div>
              <dt>Tail</dt>
              <dd>{metrics.tailDabs}</dd>
            </div>
          </dl>
        </div>
      </aside>
    </main>
  );
}

function LabSlider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  precision?: number;
  onChange: (value: number) => void;
}): JSX.Element {
  const precision = props.precision ?? (props.step < 1 ? 1 : 0);
  return (
    <label className="stroke-lab__slider">
      <span>
        {props.label}
        <strong>
          {props.value.toFixed(precision)}
          {props.unit ? ` ${props.unit}` : ''}
        </strong>
      </span>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(event) => props.onChange(Number(event.target.value))}
      />
    </label>
  );
}

function paintBackground(context: CanvasRenderingContext2D, width: number, height: number): void {
  context.fillStyle = '#f4efe3';
  context.fillRect(0, 0, width, height);
  context.strokeStyle = 'rgba(38, 31, 22, 0.06)';
  context.lineWidth = 1;
  for (let x = 0; x < width; x += 28) {
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
  }
  for (let y = 0; y < height; y += 28) {
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.stroke();
  }
}

function drawPolyline(
  context: CanvasRenderingContext2D,
  points: StrokeLabPoint[],
  color: string,
  brushSize: number,
  alpha: number
): void {
  if (points.length === 0) return;
  context.save();
  context.globalAlpha = alpha;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = brushSize;
  context.strokeStyle = color;
  context.beginPath();
  context.moveTo(points[0]!.x, points[0]!.y);
  for (const point of points.slice(1)) {
    context.lineTo(point.x, point.y);
  }
  context.stroke();
  context.restore();
}

function drawRawPoints(
  context: CanvasRenderingContext2D,
  points: StrokeLabPoint[],
  color: string
): void {
  context.fillStyle = color;
  for (const point of points) {
    context.beginPath();
    context.arc(point.x, point.y, 2.2, 0, Math.PI * 2);
    context.fill();
  }
}

function drawLeashRadius(
  context: CanvasRenderingContext2D,
  points: StrokeLabPoint[],
  radius: number
): void {
  const endpoint = points[points.length - 1];
  if (!endpoint) return;
  context.save();
  context.strokeStyle = 'rgba(61, 143, 242, 0.24)';
  context.lineWidth = 2;
  context.setLineDash([8, 8]);
  context.beginPath();
  context.arc(endpoint.x, endpoint.y, radius, 0, Math.PI * 2);
  context.stroke();
  context.restore();
}

function drawEndpoint(context: CanvasRenderingContext2D, point: StrokeLabPoint | null): void {
  if (!point) return;
  context.fillStyle = '#3d8ff2';
  context.beginPath();
  context.arc(point.x, point.y, 5, 0, Math.PI * 2);
  context.fill();
}
