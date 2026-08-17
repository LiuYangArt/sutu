import { useCallback, useEffect, useRef, type RefObject, type MutableRefObject } from 'react';
import { isStrokeTool, type ToolType } from '@/stores/tool';
import { useFileStore } from '@/stores/file';
import { useTabletStore } from '@/stores/tablet';
import { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { LagometerMonitor } from '@/benchmark/LagometerMonitor';
import { FPSCounter } from '@/benchmark/FPSCounter';
import { BrushRenderConfig } from './useBrushRenderer';
import { LayerRenderer } from '@/utils/layerRenderer';
import type { GpuStrokeCommitResult, RenderBackend, StrokeCompositeMode } from '@/gpu';
import { isNativeTabletStreamingState } from './inputUtils';
import { logTabletTrace } from '@/utils/tabletTrace';
import type { InputBufferResetOptions } from './inputSession/createInputBufferReset';
import type { SyntheticStrokePoint } from './splineStroke/types';
import type { FanBrushPoint, FanBrushRenderSettings } from '@/gpu/fanBrush/fanBrushGeometry';
import { useFanBrushStrokeRuntime } from './fanBrush/useFanBrushStrokeRuntime';
import { FAN_BRUSH_TEXTURES, type FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
import { useFanBrushStore } from '@/stores/fanBrush';
import {
  normalizeSyntheticStrokePoints,
  replaySyntheticStrokePoints,
} from './splineStroke/syntheticReplay';
const MAX_POINTS_PER_FRAME = 80,
  BUILDUP_INTERVAL_MS = 200,
  MAX_BUILDUP_DABS_PER_FRAME = 1;
function buildSyntheticReplaySeed(point: SyntheticStrokePoint, index: number): number {
  const timestampPart =
    typeof point.timestampMs === 'number' && Number.isFinite(point.timestampMs)
      ? Math.round(point.timestampMs * 1000)
      : index * 9973;
  return (timestampPart ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0;
}
interface QueuedPoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'down' | 'move' | 'up' | 'hover';
  hostTimeUs: number;
  deviceTimeUs: number;
  physicalXPx?: number;
  physicalYPx?: number;
  pointIndex: number;
  sessionOwner?: 'dom_seeded' | 'native_fallback';
  ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
  seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
}
type StrokePointDynamics = { tiltX?: number; tiltY?: number; rotation?: number };
interface StrokePointInputMeta {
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
interface SessionLaneMeta {
  sessionOwner: 'dom_seeded' | 'native_fallback';
  ingressPath: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
  seedState: 'seed_bound' | 'seed_empty' | 'seed_rejected';
}
const DEFAULT_SESSION_LANE_META: SessionLaneMeta = {
  sessionOwner: 'dom_seeded',
  ingressPath: 'pointerdown_seed',
  seedState: 'seed_bound',
};
interface DebugRect {
  rect: { left: number; top: number; right: number; bottom: number };
  label: string;
  color: string;
}
function isBrushStrokeState(state: string): boolean {
  return state === 'active' || state === 'finishing';
}
interface UseStrokeProcessorParams {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  width: number;
  height: number;
  scale: number;
  activeLayerId: string | null;
  captureBeforeImage: () => Promise<void>;
  currentTool: ToolType;
  brushHardness: number;
  wetEdge: number;
  wetEdgeEnabled: boolean;
  brushBackend: RenderBackend;
  useGpuDisplay: boolean;
  renderGpuFrame: (showScratch: boolean) => void;
  commitStrokeGpu?: () => Promise<GpuStrokeCommitResult>;
  getBrushConfig: () => BrushRenderConfig;
  getShiftLineGuide: () => {
    start: { x: number; y: number };
    end: { x: number; y: number };
  } | null;
  constrainShiftLinePoint: (x: number, y: number) => { x: number; y: number };
  onShiftLineStrokeEnd: (lastDabPos?: { x: number; y: number; pressure?: number } | null) => void;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pendingPointsRef: MutableRefObject<QueuedPoint[]>;
  inputQueueRef: MutableRefObject<QueuedPoint[]>;
  lastRenderedPosRef: MutableRefObject<{ x: number; y: number } | null>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  needsRenderRef: MutableRefObject<boolean>;
  pendingEndRef: MutableRefObject<boolean>;
  lagometerRef: MutableRefObject<LagometerMonitor>;
  fpsCounterRef: MutableRefObject<FPSCounter>;
  latencyProfilerRef: MutableRefObject<LatencyProfiler>;
  beginBrushStroke: (hardness: number, wetEdge: number) => Promise<void>;
  renderFanBrush?: (points: readonly FanBrushPoint[], settings: FanBrushRenderSettings) => void;
  prewarmFanBrushTexture?: (texture: FanBrushTextureDefinition) => Promise<void>;
  processBrushPoint: (
    x: number,
    y: number,
    pressure: number,
    config: BrushRenderConfig,
    pointIndex?: number,
    dynamics?: StrokePointDynamics,
    inputMeta?: StrokePointInputMeta
  ) => void;
  endBrushStroke: (ctx: CanvasRenderingContext2D) => Promise<void>;
  finishPreviewBrushStroke?: () => Promise<void>;
  abortBrushStroke: () => void;
  getPreviewCanvas: () => HTMLCanvasElement | null;
  getPreviewOpacity: () => number;
  getPreviewCompositeMode: () => StrokeCompositeMode;
  isStrokeActive: () => boolean;
  hasPreviewStroke?: () => boolean;
  getLastDabPosition: () => { x: number; y: number } | null;
  getLastDabSample: () => { x: number; y: number; pressure: number } | null;
  getDebugRects: () => DebugRect[] | null;
  flushPending: () => void;
  compositeAndRender: () => void;
  saveStrokeToHistory: () => void;
  discardCapturedStrokeHistory: () => void;
  updateThumbnail: (layerId: string) => void;
  resetInputBuffers: (options?: InputBufferResetOptions) => void;
}
function drawDebugRects(
  ctx: CanvasRenderingContext2D,
  rects: Array<{
    rect: { left: number; top: number; right: number; bottom: number };
    label: string;
    color: string;
  }>
): void {
  if (rects.length === 0) return;
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 2]);
  ctx.font = '12px monospace';
  ctx.textBaseline = 'top';
  const canvasWidth = ctx.canvas.width;
  const canvasHeight = ctx.canvas.height;
  for (const { rect, label, color } of rects) {
    const left = Math.max(0, Math.floor(rect.left));
    const top = Math.max(0, Math.floor(rect.top));
    const right = Math.min(canvasWidth, Math.ceil(rect.right));
    const bottom = Math.min(canvasHeight, Math.ceil(rect.bottom));
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) continue;
    ctx.strokeStyle = color;
    ctx.strokeRect(left + 0.5, top + 0.5, width, height);
    ctx.fillStyle = color;
    ctx.fillText(label, left + 2, top + 2);
  }
  ctx.restore();
}
export function useStrokeProcessor({
  canvasRef,
  layerRendererRef,
  width,
  height,
  scale,
  activeLayerId,
  captureBeforeImage,
  currentTool,
  brushHardness,
  wetEdge,
  wetEdgeEnabled,
  brushBackend,
  useGpuDisplay,
  renderGpuFrame,
  commitStrokeGpu,
  getBrushConfig,
  getShiftLineGuide,
  constrainShiftLinePoint,
  onShiftLineStrokeEnd,
  isDrawingRef,
  strokeStateRef,
  pendingPointsRef,
  inputQueueRef,
  lastRenderedPosRef,
  lastInputPosRef,
  needsRenderRef,
  pendingEndRef,
  lagometerRef,
  fpsCounterRef,
  latencyProfilerRef,
  beginBrushStroke,
  renderFanBrush,
  prewarmFanBrushTexture,
  processBrushPoint,
  endBrushStroke,
  finishPreviewBrushStroke,
  abortBrushStroke,
  getPreviewCanvas,
  getPreviewOpacity,
  getPreviewCompositeMode,
  isStrokeActive,
  hasPreviewStroke,
  getLastDabPosition,
  getLastDabSample,
  getDebugRects,
  flushPending,
  compositeAndRender,
  saveStrokeToHistory,
  discardCapturedStrokeHistory,
  updateThumbnail,
  resetInputBuffers,
}: UseStrokeProcessorParams) {
  const getActiveLayerCtx = useCallback(() => {
    if (!layerRendererRef.current || !activeLayerId) return null;
    const layer = layerRendererRef.current.getLayer(activeLayerId);
    return layer?.ctx ?? null;
  }, [activeLayerId, layerRendererRef]);
  const lastPressureRef = useRef(0);
  const activeStrokeToolRef = useRef<ToolType | null>(null);
  const fanBrushRuntime = useFanBrushStrokeRuntime(renderFanBrush);
  const lastDynamicsRef = useRef<{ tiltX: number; tiltY: number; rotation: number }>({
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
  });
  const lastSessionLaneMetaRef = useRef<SessionLaneMeta>(DEFAULT_SESSION_LANE_META);
  const buildupAccMsRef = useRef(0);
  const rafPrevTimeRef = useRef<number | null>(null);
  const rememberSessionLaneMeta = useCallback(
    (input: {
      sessionOwner?: 'dom_seeded' | 'native_fallback';
      ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
      seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
    }): SessionLaneMeta => {
      const resolved: SessionLaneMeta = {
        sessionOwner: input.sessionOwner ?? lastSessionLaneMetaRef.current.sessionOwner,
        ingressPath: input.ingressPath ?? lastSessionLaneMetaRef.current.ingressPath,
        seedState: input.seedState ?? lastSessionLaneMetaRef.current.seedState,
      };
      lastSessionLaneMetaRef.current = resolved;
      return resolved;
    },
    []
  );
  const renderGuideLine = useCallback(
    (ctx: CanvasRenderingContext2D) => {
      const guideLine = getShiftLineGuide();
      if (!guideLine) return;
      const guideLineOpacity = isDrawingRef.current ? 0.1 : 1;
      const outerWidth = 3 / scale;
      const innerWidth = 1 / scale;
      ctx.save();
      ctx.globalAlpha = guideLineOpacity;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = outerWidth;
      ctx.beginPath();
      ctx.moveTo(guideLine.start.x, guideLine.start.y);
      ctx.lineTo(guideLine.end.x, guideLine.end.y);
      ctx.stroke();
      ctx.strokeStyle = '#000000';
      ctx.lineWidth = innerWidth;
      ctx.beginPath();
      ctx.moveTo(guideLine.start.x, guideLine.start.y);
      ctx.lineTo(guideLine.end.x, guideLine.end.y);
      ctx.stroke();
      ctx.restore();
    },
    [getShiftLineGuide, scale, isDrawingRef]
  );
  const resolveHasPreviewStroke = useCallback(() => {
    if (typeof hasPreviewStroke === 'function') {
      return hasPreviewStroke();
    }
    return isStrokeActive();
  }, [hasPreviewStroke, isStrokeActive]);
  const finishPreviewStrokeCompat = useCallback(async (): Promise<void> => {
    if (typeof finishPreviewBrushStroke !== 'function') {
      return;
    }
    await finishPreviewBrushStroke();
  }, [finishPreviewBrushStroke]);
  const compositeAndRenderWithPreview = useCallback(() => {
    const showPreview = resolveHasPreviewStroke();
    if (useGpuDisplay) {
      renderGpuFrame(showPreview);
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;
      ctx.clearRect(0, 0, width, height);
      if (window.__gpuBrushDebugRects) {
        const rects = getDebugRects();
        if (rects && rects.length > 0) {
          drawDebugRects(ctx, rects);
        }
      }
      renderGuideLine(ctx);
      return;
    }
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const renderer = layerRendererRef.current;
    if (!canvas || !ctx || !renderer) return;
    let preview: Parameters<LayerRenderer['composite']>[0];
    if (showPreview && activeLayerId) {
      const previewCanvas = getPreviewCanvas();
      if (previewCanvas) {
        preview = {
          activeLayerId,
          canvas: previewCanvas,
          opacity: getPreviewOpacity(),
          compositeMode: getPreviewCompositeMode(),
        };
      }
    }
    const compositeCanvas = renderer.composite(preview);
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(compositeCanvas, 0, 0);
    if (window.__gpuBrushDebugRects) {
      const rects = getDebugRects();
      if (rects && rects.length > 0) {
        drawDebugRects(ctx, rects);
      }
    }
    renderGuideLine(ctx);
  }, [
    useGpuDisplay,
    renderGpuFrame,
    width,
    height,
    resolveHasPreviewStroke,
    getPreviewCanvas,
    getPreviewOpacity,
    getPreviewCompositeMode,
    getDebugRects,
    activeLayerId,
    renderGuideLine,
    canvasRef,
    layerRendererRef,
  ]);
  const processSinglePointWithConfig = useCallback(
    (
      x: number,
      y: number,
      pressure: number,
      config: BrushRenderConfig,
      pointIndex?: number,
      dynamics?: StrokePointDynamics,
      inputMeta?: StrokePointInputMeta
    ) => {
      const constrained = constrainShiftLinePoint(x, y);
      lagometerRef.current.setBrushRadius(config.size / 2);
      const pointDynamics = {
        tiltX: dynamics?.tiltX ?? 0,
        tiltY: dynamics?.tiltY ?? 0,
        rotation: dynamics?.rotation ?? 0,
      };
      processBrushPoint(
        constrained.x,
        constrained.y,
        pressure,
        config,
        pointIndex,
        pointDynamics,
        inputMeta
      );
      lastRenderedPosRef.current = { x: constrained.x, y: constrained.y };
      lastInputPosRef.current = { x: constrained.x, y: constrained.y };
      lastPressureRef.current = pressure;
      lastDynamicsRef.current = pointDynamics;
    },
    [processBrushPoint, constrainShiftLinePoint, lagometerRef, lastRenderedPosRef, lastInputPosRef]
  );
  const processSinglePoint = useCallback(
    (
      x: number,
      y: number,
      pressure: number,
      pointIndex?: number,
      dynamics?: StrokePointDynamics,
      inputMeta?: StrokePointInputMeta
    ) => {
      const strokeTool = activeStrokeToolRef.current ?? currentTool;
      if (strokeTool === 'fan-brush') {
        fanBrushRuntime.process(x, y, pressure, pointIndex);
        lastRenderedPosRef.current = lastInputPosRef.current = { x, y };
        lastPressureRef.current = pressure;
        return;
      }
      processSinglePointWithConfig(
        x,
        y,
        pressure,
        getBrushConfig(),
        pointIndex,
        dynamics,
        inputMeta
      );
    },
    [
      currentTool,
      fanBrushRuntime,
      getBrushConfig,
      lastInputPosRef,
      lastRenderedPosRef,
      processSinglePointWithConfig,
    ]
  );
  const processBrushPointWithConfig = useCallback(
    (
      x: number,
      y: number,
      pressure: number,
      pointIndex?: number,
      dynamics?: StrokePointDynamics,
      inputMeta?: StrokePointInputMeta
    ) => {
      processSinglePoint(x, y, pressure, pointIndex, dynamics, inputMeta);
      needsRenderRef.current = true;
    },
    [processSinglePoint, needsRenderRef]
  );
  useEffect(() => {
    latencyProfilerRef.current.enable();
    const fpsCounter = fpsCounterRef.current;
    fpsCounter.start();
    buildupAccMsRef.current = 0;
    rafPrevTimeRef.current = null;
    let id: number;
    const loop = (time: number) => {
      fpsCounter.tick();
      const prev = rafPrevTimeRef.current;
      const dtMs = prev === null ? 0 : time - prev;
      rafPrevTimeRef.current = time;
      let processedAnyPoints = false;
      const queue = inputQueueRef.current;
      if (queue.length > 0) {
        const canConsumeQueue =
          strokeStateRef.current === 'active' || strokeStateRef.current === 'finishing';
        if (!canConsumeQueue) {
          logTabletTrace('frontend.canvas.queue_drop', {
            reason: 'stroke_state_not_consumable',
            stroke_state: strokeStateRef.current,
            dropped_count: queue.length,
            first_point_index: queue[0]?.pointIndex ?? null,
            last_point_index: queue[queue.length - 1]?.pointIndex ?? null,
          });
          inputQueueRef.current = [];
        } else {
          processedAnyPoints = true;
          const lastQueuedPoint = queue[queue.length - 1]!;
          const renderedPosBefore = lastRenderedPosRef.current;
          if (renderedPosBefore) {
            lagometerRef.current.measure(renderedPosBefore, lastQueuedPoint);
          }
          const count = Math.min(queue.length, MAX_POINTS_PER_FRAME);
          for (let i = 0; i < count; i++) {
            const p = queue[i]!;
            const sessionLaneMeta = rememberSessionLaneMeta({
              sessionOwner: p.sessionOwner,
              ingressPath: p.ingressPath,
              seedState: p.seedState,
            });
            logTabletTrace('frontend.canvas.consume_point', {
              point_index: p.pointIndex,
              source: p.source,
              phase: p.phase,
              x_canvas: p.x,
              y_canvas: p.y,
              pressure_0_1: p.pressure,
              host_time_us: p.hostTimeUs,
              device_time_us: p.deviceTimeUs,
              stroke_state: strokeStateRef.current,
              queue_depth: queue.length,
              session_owner: p.sessionOwner ?? null,
              ingress_path: p.ingressPath ?? null,
              seed_state: p.seedState ?? null,
            });
            processSinglePoint(
              p.x,
              p.y,
              p.pressure,
              p.pointIndex,
              {
                tiltX: p.tiltX,
                tiltY: p.tiltY,
                rotation: p.rotation,
              },
              {
                timestampMs: p.timestampMs,
                source: p.source,
                phase: p.phase,
                hostTimeUs: p.hostTimeUs,
                deviceTimeUs: p.deviceTimeUs,
                sessionOwner: sessionLaneMeta.sessionOwner,
                ingressPath: sessionLaneMeta.ingressPath,
                seedState: sessionLaneMeta.seedState,
              }
            );
          }
          inputQueueRef.current = count === queue.length ? [] : queue.slice(count);
          flushPending();
          needsRenderRef.current = true;
        }
      }
      const canBuildupTick =
        isStrokeTool(currentTool) && isDrawingRef.current && strokeStateRef.current === 'active';
      if (canBuildupTick) {
        const config = getBrushConfig();
        if (currentTool !== 'fan-brush' && config.buildupEnabled && !processedAnyPoints) {
          buildupAccMsRef.current += dtMs;
          let steps = 0;
          while (
            buildupAccMsRef.current >= BUILDUP_INTERVAL_MS &&
            steps < MAX_BUILDUP_DABS_PER_FRAME
          ) {
            buildupAccMsRef.current -= BUILDUP_INTERVAL_MS;
            const pos = lastInputPosRef.current ?? lastRenderedPosRef.current;
            if (!pos) break;
            let pressure = lastPressureRef.current;
            const tabletState = useTabletStore.getState();
            const isNativeBackendActive = isNativeTabletStreamingState(tabletState);
            if (isNativeBackendActive) {
              const pt = tabletState.currentPoint;
              if (pt) {
                pressure = pt.pressure;
              }
            }
            processBrushPointWithConfig(
              pos.x,
              pos.y,
              pressure,
              undefined,
              lastDynamicsRef.current,
              {
                timestampMs: time,
                source: 'pointerevent',
                phase: 'move',
                hostTimeUs: Math.round(time * 1000),
                deviceTimeUs: 0,
                sessionOwner: lastSessionLaneMetaRef.current.sessionOwner,
                ingressPath: lastSessionLaneMetaRef.current.ingressPath,
                seedState: lastSessionLaneMetaRef.current.seedState,
              }
            );
            steps++;
          }
          if (steps > 0) {
            flushPending();
            needsRenderRef.current = true;
          }
        } else {
          buildupAccMsRef.current = 0;
        }
      } else {
        buildupAccMsRef.current = 0;
      }
      if (needsRenderRef.current) {
        fanBrushRuntime.flush();
        compositeAndRenderWithPreview();
        needsRenderRef.current = false;
      }
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => {
      fpsCounter.stop();
      cancelAnimationFrame(id);
      buildupAccMsRef.current = 0;
      rafPrevTimeRef.current = null;
    };
  }, [
    compositeAndRenderWithPreview,
    processSinglePoint,
    processBrushPointWithConfig,
    flushPending,
    inputQueueRef,
    lastRenderedPosRef,
    lastInputPosRef,
    brushBackend,
    currentTool,
    getBrushConfig,
    lagometerRef,
    rememberSessionLaneMeta,
    needsRenderRef,
    fpsCounterRef,
    latencyProfilerRef,
    isDrawingRef,
    strokeStateRef,
  ]);
  const resetStrokeRuntimeState = useCallback(() => {
    isDrawingRef.current = false;
    useFileStore.getState().setWebDraftStrokeActive(false);
    strokeStateRef.current = 'idle';
    resetInputBuffers({ clearPendingPoints: true, clearQueuedPoints: true });
    pendingEndRef.current = false;
    lastRenderedPosRef.current = null;
    lastInputPosRef.current = null;
    lastDynamicsRef.current = { tiltX: 0, tiltY: 0, rotation: 0 };
    lastSessionLaneMetaRef.current = DEFAULT_SESSION_LANE_META;
    fanBrushRuntime.reset();
    activeStrokeToolRef.current = null;
  }, [
    isDrawingRef,
    strokeStateRef,
    pendingEndRef,
    lastRenderedPosRef,
    lastInputPosRef,
    lastDynamicsRef,
    fanBrushRuntime,
    activeStrokeToolRef,
    resetInputBuffers,
  ]);
  const finalizeStroke = useCallback(async () => {
    resetInputBuffers({ clearNativePointBuffer: true });
    const isBrushStroke = isBrushStrokeState(strokeStateRef.current) || isStrokeActive();
    let persistHistoryEntry = true;
    if (isBrushStroke) {
      const remainingQueue = inputQueueRef.current;
      let processedTailQueue = false;
      if (remainingQueue.length > 0) {
        for (const p of remainingQueue) {
          const sessionLaneMeta = rememberSessionLaneMeta({
            sessionOwner: p.sessionOwner,
            ingressPath: p.ingressPath,
            seedState: p.seedState,
          });
          logTabletTrace('frontend.canvas.consume_tail_point', {
            point_index: p.pointIndex,
            source: p.source,
            phase: p.phase,
            x_canvas: p.x,
            y_canvas: p.y,
            pressure_0_1: p.pressure,
            host_time_us: p.hostTimeUs,
            device_time_us: p.deviceTimeUs,
            stroke_state: strokeStateRef.current,
            session_owner: sessionLaneMeta.sessionOwner,
            ingress_path: sessionLaneMeta.ingressPath,
            seed_state: sessionLaneMeta.seedState,
          });
          processSinglePoint(
            p.x,
            p.y,
            p.pressure,
            p.pointIndex,
            {
              tiltX: p.tiltX,
              tiltY: p.tiltY,
              rotation: p.rotation,
            },
            {
              timestampMs: p.timestampMs,
              source: p.source,
              phase: p.phase,
              hostTimeUs: p.hostTimeUs,
              deviceTimeUs: p.deviceTimeUs,
              sessionOwner: sessionLaneMeta.sessionOwner,
              ingressPath: sessionLaneMeta.ingressPath,
              seedState: sessionLaneMeta.seedState,
            }
          );
        }
        resetInputBuffers({ clearQueuedPoints: true });
        processedTailQueue = true;
      }
      if (processedTailQueue || fanBrushRuntime.flush()) {
        flushPending();
        if (useGpuDisplay) {
          renderGpuFrame(true);
        }
      }
      if (useGpuDisplay && commitStrokeGpu) {
        const commitResult = await commitStrokeGpu();
        persistHistoryEntry = commitResult.committed;
      } else {
        const layerCtx = getActiveLayerCtx();
        if (layerCtx) {
          await endBrushStroke(layerCtx);
        }
      }
      compositeAndRender();
    }
    if (isBrushStroke) {
      const fallbackPos = lastRenderedPosRef.current ?? lastInputPosRef.current;
      const lastSample =
        getLastDabSample() ??
        (() => {
          const fallback = getLastDabPosition() ?? fallbackPos;
          if (!fallback) return null;
          return {
            x: fallback.x,
            y: fallback.y,
            pressure: lastPressureRef.current,
          };
        })();
      onShiftLineStrokeEnd(lastSample ?? null);
    }
    lastInputPosRef.current = null;
    if (persistHistoryEntry) {
      saveStrokeToHistory();
      if (activeLayerId) {
        useFileStore.getState().invalidateWebDraftLayerExportCache(activeLayerId);
        updateThumbnail(activeLayerId);
      }
    } else {
      discardCapturedStrokeHistory();
    }
    resetStrokeRuntimeState();
    window.__strokeDiagnostics?.onStrokeEnd();
  }, [
    processSinglePoint,
    flushPending,
    renderGpuFrame,
    useGpuDisplay,
    commitStrokeGpu,
    getActiveLayerCtx,
    endBrushStroke,
    compositeAndRender,
    saveStrokeToHistory,
    discardCapturedStrokeHistory,
    activeLayerId,
    updateThumbnail,
    getLastDabPosition,
    getLastDabSample,
    isStrokeActive,
    onShiftLineStrokeEnd,
    lastRenderedPosRef,
    lastInputPosRef,
    rememberSessionLaneMeta,
    inputQueueRef,
    strokeStateRef,
    resetInputBuffers,
    resetStrokeRuntimeState,
  ]);
  const clearStrokeWithoutHistoryMutation = useCallback(
    (options?: { clearNativePointBuffer?: boolean; includeComposite?: boolean }) => {
      if (options?.clearNativePointBuffer) {
        resetInputBuffers({ clearNativePointBuffer: true });
      }
      resetInputBuffers({ clearPendingPoints: true, clearQueuedPoints: true });
      abortBrushStroke();
      resetStrokeRuntimeState();
      if (options?.includeComposite) {
        compositeAndRender();
      }
    },
    [abortBrushStroke, compositeAndRender, resetInputBuffers, resetStrokeRuntimeState]
  );
  const replaySyntheticPointsWithInputMeta = useCallback(
    async (points: SyntheticStrokePoint[], brushSnapshot: BrushRenderConfig): Promise<void> => {
      await replaySyntheticStrokePoints({
        points,
        brushSnapshot,
        beginBrushStroke,
        processPoint: (point, index, config) => {
          const timestampMs = point.timestampMs;
          const randomSeed = buildSyntheticReplaySeed(point, index);
          processSinglePointWithConfig(
            point.x,
            point.y,
            point.pressure,
            config,
            index,
            {
              tiltX: point.tiltX,
              tiltY: point.tiltY,
              rotation: point.rotation,
            },
            {
              timestampMs,
              source: 'pointerevent',
              phase: index === 0 ? 'down' : index === points.length - 1 ? 'up' : 'move',
              hostTimeUs: Math.max(0, Math.round(timestampMs * 1000)),
              deviceTimeUs: 0,
              sessionOwner: 'dom_seeded',
              ingressPath: 'pointerdown_seed',
              seedState: 'seed_bound',
              randomSeed,
            }
          );
        },
        flushPending,
        markNeedsRender: () => {
          needsRenderRef.current = true;
        },
      });
    },
    [beginBrushStroke, flushPending, needsRenderRef, processSinglePointWithConfig]
  );
  const abortCurrentStroke = useCallback(async () => {
    clearStrokeWithoutHistoryMutation({
      clearNativePointBuffer: true,
      includeComposite: true,
    });
    discardCapturedStrokeHistory();
    onShiftLineStrokeEnd(null);
    window.__strokeDiagnostics?.onStrokeEnd();
  }, [clearStrokeWithoutHistoryMutation, discardCapturedStrokeHistory, onShiftLineStrokeEnd]);
  const renderSyntheticStrokePreview = useCallback(
    async (points: SyntheticStrokePoint[], brushSnapshot: BrushRenderConfig): Promise<void> => {
      const normalizedPoints = normalizeSyntheticStrokePoints(points);
      clearStrokeWithoutHistoryMutation();
      if (normalizedPoints.length === 0) {
        compositeAndRender();
        return;
      }
      await replaySyntheticPointsWithInputMeta(normalizedPoints, brushSnapshot);
      await finishPreviewStrokeCompat();
      compositeAndRenderWithPreview();
    },
    [
      clearStrokeWithoutHistoryMutation,
      compositeAndRender,
      compositeAndRenderWithPreview,
      finishPreviewStrokeCompat,
      replaySyntheticPointsWithInputMeta,
    ]
  );
  const applySyntheticStroke = useCallback(
    async (points: SyntheticStrokePoint[], brushSnapshot: BrushRenderConfig): Promise<void> => {
      const normalizedPoints = normalizeSyntheticStrokePoints(points);
      clearStrokeWithoutHistoryMutation();
      discardCapturedStrokeHistory();
      if (normalizedPoints.length === 0) {
        compositeAndRender();
        return;
      }
      try {
        await captureBeforeImage();
        await replaySyntheticPointsWithInputMeta(normalizedPoints, brushSnapshot);
        let persistHistoryEntry = true;
        if (useGpuDisplay && commitStrokeGpu) {
          const commitResult = await commitStrokeGpu();
          persistHistoryEntry = commitResult.committed;
        } else {
          const layerCtx = getActiveLayerCtx();
          if (layerCtx) {
            await endBrushStroke(layerCtx);
          } else {
            persistHistoryEntry = false;
          }
        }
        compositeAndRender();
        const lastPoint = normalizedPoints[normalizedPoints.length - 1] ?? null;
        onShiftLineStrokeEnd(lastPoint);
        lastInputPosRef.current = null;
        if (persistHistoryEntry) {
          saveStrokeToHistory();
          if (activeLayerId) {
            useFileStore.getState().invalidateWebDraftLayerExportCache(activeLayerId);
            updateThumbnail(activeLayerId);
          }
        } else {
          discardCapturedStrokeHistory();
        }
      } catch (error) {
        discardCapturedStrokeHistory();
        clearStrokeWithoutHistoryMutation({
          includeComposite: true,
        });
        throw error;
      } finally {
        resetStrokeRuntimeState();
        window.__strokeDiagnostics?.onStrokeEnd();
      }
    },
    [
      clearStrokeWithoutHistoryMutation,
      discardCapturedStrokeHistory,
      compositeAndRender,
      captureBeforeImage,
      replaySyntheticPointsWithInputMeta,
      useGpuDisplay,
      commitStrokeGpu,
      getActiveLayerCtx,
      endBrushStroke,
      onShiftLineStrokeEnd,
      lastInputPosRef,
      saveStrokeToHistory,
      activeLayerId,
      updateThumbnail,
      resetStrokeRuntimeState,
    ]
  );
  const finishCurrentStroke = useCallback(async () => {
    if (!isDrawingRef.current) return;
    const state = strokeStateRef.current;
    if (state === 'starting') return void (pendingEndRef.current = true);
    if (state === 'active') {
      strokeStateRef.current = 'finishing';
      await finalizeStroke();
    }
  }, [finalizeStroke, isDrawingRef, strokeStateRef, pendingEndRef]);
  const initializeBrushStroke = useCallback(async () => {
    try {
      if (currentTool === 'fan-brush') {
        if (brushBackend !== 'gpu' || !useGpuDisplay)
          throw new Error('Fan brush requires WebGPU display');
        if (!prewarmFanBrushTexture) throw new Error('Fan brush texture loader unavailable');
        await prewarmFanBrushTexture(FAN_BRUSH_TEXTURES[useFanBrushStore.getState().textureId]);
        fanBrushRuntime.begin();
      }
      activeStrokeToolRef.current = currentTool;
      const wetEdgeValue = wetEdgeEnabled ? wetEdge : 0;
      await beginBrushStroke(brushHardness, wetEdgeValue);
      if (strokeStateRef.current !== 'starting')
        return resetInputBuffers({ clearPendingPoints: true });
      strokeStateRef.current = 'active';
      window.__strokeDiagnostics?.onStateChange('active');
      const points = pendingPointsRef.current;
      const config = getBrushConfig();
      const isBuildup = config.buildupEnabled;
      let replayPoints = points;
      if (isBuildup && points.length > 1) {
        const out: QueuedPoint[] = [];
        const eps2 = 0.5 * 0.5;
        let last = points[0]!;
        out.push(last);
        for (let i = 1; i < points.length; i++) {
          const p = points[i]!;
          const dx = p.x - last.x;
          const dy = p.y - last.y;
          if (dx * dx + dy * dy <= eps2) {
            out[out.length - 1] = p;
            last = p;
            continue;
          }
          out.push(p);
          last = p;
        }
        replayPoints = out;
      }
      for (const p of replayPoints) {
        const sessionLaneMeta = rememberSessionLaneMeta({
          sessionOwner: p.sessionOwner,
          ingressPath: p.ingressPath,
          seedState: p.seedState,
        });
        processBrushPointWithConfig(
          p.x,
          p.y,
          p.pressure,
          p.pointIndex,
          {
            tiltX: p.tiltX,
            tiltY: p.tiltY,
            rotation: p.rotation,
          },
          {
            timestampMs: p.timestampMs,
            source: p.source,
            phase: p.phase,
            hostTimeUs: p.hostTimeUs,
            deviceTimeUs: p.deviceTimeUs,
            sessionOwner: sessionLaneMeta.sessionOwner,
            ingressPath: sessionLaneMeta.ingressPath,
            seedState: sessionLaneMeta.seedState,
          }
        );
        window.__strokeDiagnostics?.onPointBuffered();
      }
      resetInputBuffers({ clearPendingPoints: true });
      if (pendingEndRef.current) {
        strokeStateRef.current = 'finishing';
        await finalizeStroke();
      }
    } catch (err) {
      clearStrokeWithoutHistoryMutation({ clearNativePointBuffer: true, includeComposite: true });
      discardCapturedStrokeHistory();
      throw Object.assign(new Error('Failed to begin stroke'), { cause: err });
    }
  }, [
    beginBrushStroke,
    brushHardness,
    brushBackend,
    clearStrokeWithoutHistoryMutation,
    currentTool,
    discardCapturedStrokeHistory,
    fanBrushRuntime,
    finalizeStroke,
    getBrushConfig,
    processBrushPointWithConfig,
    rememberSessionLaneMeta,
    resetInputBuffers,
    isDrawingRef,
    pendingEndRef,
    pendingPointsRef,
    prewarmFanBrushTexture,
    strokeStateRef,
    useGpuDisplay,
    wetEdge,
    wetEdgeEnabled,
  ]);
  return {
    finishCurrentStroke,
    initializeBrushStroke,
    abortCurrentStroke,
    renderSyntheticStrokePreview,
    applySyntheticStroke,
  };
}
