import { useEffect, useMemo, useRef, useState } from 'react';
import {
  TailFrozenBezierSession,
  type CubicBezierSegment,
  type StrokeLabPoint,
  type TailFrozenBezierSettings,
  type TailFrozenBezierUpdate,
} from '@/strokeLab/tailFrozenBezier';
import './TailFrozenBezierLab.css';

interface CompletedStroke {
  segments: CubicBezierSegment[];
  rawPoints: StrokeLabPoint[];
}

interface LabMetrics {
  rawPoints: number;
  frozenSegments: number;
  tailSegments: number;
}

function clientPointToCanvas(event: PointerEvent, canvas: HTMLCanvasElement): StrokeLabPoint {
  const rect = canvas.getBoundingClientRect();
  const zoom = Number(canvas.dataset.previewZoom ?? '1') || 1;
  return {
    x: (event.clientX - rect.left) / zoom,
    y: (event.clientY - rect.top) / zoom,
    pressure: event.pressure > 0 ? event.pressure : 0.55,
  };
}

export function TailFrozenBezierLab(): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sessionRef = useRef<TailFrozenBezierSession | null>(null);
  const activeUpdateRef = useRef<TailFrozenBezierUpdate | null>(null);
  const activeRawPointsRef = useRef<StrokeLabPoint[]>([]);
  const completedStrokesRef = useRef<CompletedStroke[]>([]);
  const [mutableRadiusScreenPx, setMutableRadiusScreenPx] = useState(84);
  const [fitErrorScreenPx, setFitErrorScreenPx] = useState(4.5);
  const [previewZoom, setPreviewZoom] = useState(1);
  const [basicSmoothingEnabled, setBasicSmoothingEnabled] = useState(true);
  const [tailStability, setTailStability] = useState(0.55);
  const [brushSize, setBrushSize] = useState(7);
  const [showRaw, setShowRaw] = useState(true);
  const [showTailDebug, setShowTailDebug] = useState(true);
  const [showRadius, setShowRadius] = useState(true);
  const [showControls, setShowControls] = useState(true);
  const [metrics, setMetrics] = useState<LabMetrics>({
    rawPoints: 0,
    frozenSegments: 0,
    tailSegments: 0,
  });
  const canvasUnitsPerScreenPx = 1 / previewZoom;
  const mutableRadiusCanvasPx = mutableRadiusScreenPx * canvasUnitsPerScreenPx;
  const fitErrorCanvasPx = fitErrorScreenPx * canvasUnitsPerScreenPx;
  const brushSizeCanvasPx = brushSize * canvasUnitsPerScreenPx;

  const settings = useMemo<TailFrozenBezierSettings>(
    () => ({
      mutableRadiusPx: mutableRadiusCanvasPx,
      fitErrorPx: fitErrorCanvasPx,
      maxTailSamples: 32,
      basicSmoothingEnabled,
      basicSmoothingStepPx: 6 * canvasUnitsPerScreenPx,
      tailStability,
    }),
    [
      basicSmoothingEnabled,
      canvasUnitsPerScreenPx,
      fitErrorCanvasPx,
      mutableRadiusCanvasPx,
      tailStability,
    ]
  );

  useEffect(() => {
    drawScene();
  }, [
    brushSizeCanvasPx,
    mutableRadiusCanvasPx,
    previewZoom,
    showRadius,
    showRaw,
    showTailDebug,
    settings,
  ]);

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
      drawSegments(context, stroke.segments, '#17140f', brushSizeCanvasPx, 0.95);
    }

    const activeUpdate = activeUpdateRef.current;
    if (showRaw) {
      for (const stroke of completedStrokesRef.current)
        drawRawPoints(context, stroke.rawPoints, 'rgba(42, 41, 38, 0.16)');
      drawRawPoints(context, activeRawPointsRef.current, 'rgba(42, 41, 38, 0.32)');
    }

    if (activeUpdate) {
      drawSegments(context, activeUpdate.frozenSegments, '#1d1b16', brushSizeCanvasPx, 0.9);
      drawSegments(
        context,
        activeUpdate.tailSegments,
        showTailDebug ? '#f26d3d' : '#1d1b16',
        brushSizeCanvasPx,
        0.92
      );
      if (showRadius) drawTailRadius(context, activeRawPointsRef.current, mutableRadiusCanvasPx);
      if (showTailDebug)
        drawEndpoint(
          context,
          activeRawPointsRef.current[activeRawPointsRef.current.length - 1] ?? null
        );
    }
  };

  const updateMetrics = (update: TailFrozenBezierUpdate | null): void => {
    setMetrics({
      rawPoints: activeRawPointsRef.current.length,
      frozenSegments: update?.frozenSegments.length ?? 0,
      tailSegments: update?.tailSegments.length ?? 0,
    });
  };

  const appendPointerEvents = (event: PointerEvent): void => {
    const canvas = canvasRef.current;
    const session = sessionRef.current;
    if (!canvas || !session) return;

    const coalesced = event.getCoalescedEvents?.() ?? [event];
    const points = coalesced.map((coalescedEvent) => clientPointToCanvas(coalescedEvent, canvas));
    activeRawPointsRef.current.push(...points);
    const update = session.append(points, settings);
    activeUpdateRef.current = update;
    updateMetrics(update);
    drawScene();
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    sessionRef.current = new TailFrozenBezierSession();
    activeUpdateRef.current = null;
    activeRawPointsRef.current = [];
    appendPointerEvents(event.nativeEvent);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!sessionRef.current) return;
    appendPointerEvents(event.nativeEvent);
  };

  const finishStroke = (): void => {
    const session = sessionRef.current;
    if (!session) return;
    const update = session.finalize(settings);
    if (update.frozenSegments.length > 0) {
      completedStrokesRef.current.push({
        segments: update.frozenSegments,
        rawPoints: [...activeRawPointsRef.current],
      });
    }
    sessionRef.current = null;
    activeUpdateRef.current = null;
    activeRawPointsRef.current = [];
    updateMetrics(null);
    drawScene();
  };

  const clearCanvas = (): void => {
    completedStrokesRef.current = [];
    sessionRef.current = null;
    activeUpdateRef.current = null;
    activeRawPointsRef.current = [];
    updateMetrics(null);
    drawScene();
  };

  const runSyntheticStroke = (): void => {
    clearCanvas();
    const session = new TailFrozenBezierSession();
    const points = Array.from({ length: 54 }, (_, index) => {
      const x = 120 + index * 13;
      const wave = Math.sin(index * 0.86) * 10 + (index % 2 === 0 ? 3 : -3);
      return { x, y: 160 + index * 5.2 + wave, pressure: 0.62 };
    });
    let update: TailFrozenBezierUpdate | null = null;
    for (const point of points) update = session.append([point], settings);
    update = session.finalize(settings);
    completedStrokesRef.current =
      update.frozenSegments.length > 0
        ? [{ segments: update.frozenSegments, rawPoints: points }]
        : [];
    updateMetrics(update);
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
          <p className="stroke-lab__eyebrow">Bezier Stroke Lab</p>
          <h1>Tail-frozen fit-curve testbed</h1>
          <p className="stroke-lab__copy">
            只重算尾部 radius 内的 Bezier，旧段冻结。用鼠标/手写板直接画。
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
            label="Mutable radius"
            value={mutableRadiusScreenPx}
            min={1}
            max={220}
            step={1}
            unit="screen px"
            onChange={setMutableRadiusScreenPx}
          />
          <LabSlider
            label="Fit error"
            value={fitErrorScreenPx}
            min={0.5}
            max={18}
            step={0.1}
            unit="screen px"
            onChange={setFitErrorScreenPx}
          />
          <LabSlider
            label="Tail stability"
            value={tailStability}
            min={0}
            max={0.92}
            step={0.01}
            unit=""
            onChange={setTailStability}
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
              checked={basicSmoothingEnabled}
              type="checkbox"
              onChange={(event) => setBasicSmoothingEnabled(event.target.checked)}
            />
            Basic smoothing
          </label>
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
            Show orange tail
          </label>
          <label className="stroke-lab__toggle">
            <input
              checked={showRadius}
              type="checkbox"
              onChange={(event) => setShowRadius(event.target.checked)}
            />
            Show radius circle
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
              <dt>Frozen</dt>
              <dd>{metrics.frozenSegments}</dd>
            </div>
            <div>
              <dt>Tail</dt>
              <dd>{metrics.tailSegments}</dd>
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
  onChange: (value: number) => void;
}): JSX.Element {
  return (
    <label className="stroke-lab__slider">
      <span>
        {props.label}
        <strong>
          {props.value.toFixed(props.step < 1 ? 1 : 0)} {props.unit}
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

function drawSegments(
  context: CanvasRenderingContext2D,
  segments: CubicBezierSegment[],
  color: string,
  brushSize: number,
  alpha: number
): void {
  context.save();
  context.globalAlpha = alpha;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = brushSize;
  context.strokeStyle = color;
  for (const segment of segments) {
    context.beginPath();
    context.moveTo(segment.p0.x, segment.p0.y);
    context.bezierCurveTo(
      segment.p1.x,
      segment.p1.y,
      segment.p2.x,
      segment.p2.y,
      segment.p3.x,
      segment.p3.y
    );
    context.stroke();
  }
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

function drawTailRadius(
  context: CanvasRenderingContext2D,
  points: StrokeLabPoint[],
  radius: number
): void {
  const endpoint = points[points.length - 1];
  if (!endpoint) return;
  context.save();
  context.strokeStyle = 'rgba(242, 109, 61, 0.24)';
  context.lineWidth = 2;
  context.setLineDash([8, 8]);
  context.beginPath();
  context.arc(endpoint.x, endpoint.y, radius, 0, Math.PI * 2);
  context.stroke();
  context.restore();
}

function drawEndpoint(context: CanvasRenderingContext2D, point: StrokeLabPoint | null): void {
  if (!point) return;
  context.fillStyle = '#f26d3d';
  context.beginPath();
  context.arc(point.x, point.y, 5, 0, Math.PI * 2);
  context.fill();
}
