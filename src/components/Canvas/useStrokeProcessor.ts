import { useCallback, useEffect, useRef, type RefObject, type MutableRefObject } from 'react';
import { ToolType } from '@/stores/tool';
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

const MAX_POINTS_PER_FRAME = 80;
// Photoshop Build-up (Airbrush) rate tuning:
// Use a timer-driven stamp rate so buildup works for both mouse + tablet stationary holds.
// 5Hz (~200ms) is closer to PS feel than 60Hz (which accumulates too fast).
const TARGET_BUILDUP_DABS_PER_SEC = 5;
const BUILDUP_INTERVAL_MS = 1000 / TARGET_BUILDUP_DABS_PER_SEC;
const MAX_BUILDUP_DABS_PER_FRAME = 1;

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

function isStrokeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'eraser';
}

interface UseStrokeProcessorParams {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  width: number;
  height: number;
  scale: number;
  activeLayerId: string | null;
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
  processBrushPoint: (
    x: number,
    y: number,
    pressure: number,
    config: BrushRenderConfig,
    pointIndex?: number,
    dynamics?: { tiltX?: number; tiltY?: number; rotation?: number },
    inputMeta?: {
      timestampMs?: number;
      source?: 'wintab' | 'macnative' | 'pointerevent';
      phase?: 'down' | 'move' | 'up' | 'hover';
      hostTimeUs?: number;
      deviceTimeUs?: number;
      sessionOwner?: 'dom_seeded' | 'native_fallback';
      ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
      seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
    }
  ) => void;
  endBrushStroke: (ctx: CanvasRenderingContext2D) => Promise<void>;
  getPreviewCanvas: () => HTMLCanvasElement | null;
  getPreviewOpacity: () => number;
  getPreviewCompositeMode: () => StrokeCompositeMode;
  isStrokeActive: () => boolean;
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
  processBrushPoint,
  endBrushStroke,
  getPreviewCanvas,
  getPreviewOpacity,
  getPreviewCompositeMode,
  isStrokeActive,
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
  // Get the active layer's context for drawing
  const getActiveLayerCtx = useCallback(() => {
    if (!layerRendererRef.current || !activeLayerId) return null;
    const layer = layerRendererRef.current.getLayer(activeLayerId);
    return layer?.ctx ?? null;
  }, [activeLayerId, layerRendererRef]);

  const lastPressureRef = useRef(0);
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

  // Composite with stroke buffer preview overlay at correct layer position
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

  const compositeAndRenderWithPreview = useCallback(() => {
    if (useGpuDisplay) {
      renderGpuFrame(isStrokeActive());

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

    // Build preview config if stroke is active
    let preview: Parameters<LayerRenderer['composite']>[0];
    if (isStrokeActive() && activeLayerId) {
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

    // Composite with optional preview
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
    isStrokeActive,
    getPreviewCanvas,
    getPreviewOpacity,
    getPreviewCompositeMode,
    getDebugRects,
    activeLayerId,
    renderGuideLine,
    canvasRef,
    layerRendererRef,
  ]);

  // Process a single point through the brush renderer WITHOUT triggering composite
  // Used by batch processing loop in RAF
  const processSinglePoint = useCallback(
    (
      x: number,
      y: number,
      pressure: number,
      pointIndex?: number,
      dynamics?: { tiltX?: number; tiltY?: number; rotation?: number },
      inputMeta?: {
        timestampMs?: number;
        source?: 'wintab' | 'macnative' | 'pointerevent';
        phase?: 'down' | 'move' | 'up' | 'hover';
        hostTimeUs?: number;
        deviceTimeUs?: number;
        sessionOwner?: 'dom_seeded' | 'native_fallback';
        ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
        seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
      }
    ) => {
      const constrained = constrainShiftLinePoint(x, y);
      const config = getBrushConfig();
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

      // Track last rendered position for Visual Lag measurement
      lastRenderedPosRef.current = { x: constrained.x, y: constrained.y };
      lastInputPosRef.current = { x: constrained.x, y: constrained.y };
      lastPressureRef.current = pressure;
      lastDynamicsRef.current = pointDynamics;
    },
    [
      getBrushConfig,
      processBrushPoint,
      constrainShiftLinePoint,
      lagometerRef,
      lastRenderedPosRef,
      lastInputPosRef,
    ]
  );

  // Process a single point AND trigger composite (legacy behavior, used during state machine replay)
  const processBrushPointWithConfig = useCallback(
    (
      x: number,
      y: number,
      pressure: number,
      pointIndex?: number,
      dynamics?: { tiltX?: number; tiltY?: number; rotation?: number },
      inputMeta?: {
        timestampMs?: number;
        source?: 'wintab' | 'macnative' | 'pointerevent';
        phase?: 'down' | 'move' | 'up' | 'hover';
        hostTimeUs?: number;
        deviceTimeUs?: number;
        sessionOwner?: 'dom_seeded' | 'native_fallback';
        ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
        seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
      }
    ) => {
      processSinglePoint(x, y, pressure, pointIndex, dynamics, inputMeta);
      // Mark that we need to render after processing
      needsRenderRef.current = true;
    },
    [processSinglePoint, needsRenderRef]
  );

  // RAF loop: Batch process queued points and composite once per frame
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

      // Batch process all queued points (with soft limit)
      const queue = inputQueueRef.current;
      if (queue.length > 0) {
        const canConsumeQueue =
          strokeStateRef.current === 'active' || strokeStateRef.current === 'finishing';
        if (!canConsumeQueue) {
          // Drop stale points captured around stroke end to prevent late tail dabs.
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
          // Visual Lag: measure distance from last queued point (newest input)
          // to last rendered point (before this batch)
          const lastQueuedPoint = queue[queue.length - 1]!;
          const renderedPosBefore = lastRenderedPosRef.current;
          if (renderedPosBefore) {
            lagometerRef.current.measure(renderedPosBefore, lastQueuedPoint);
          }

          const count = Math.min(queue.length, MAX_POINTS_PER_FRAME);

          // Drain and process points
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

          // Clear processed points from queue
          inputQueueRef.current = count === queue.length ? [] : queue.slice(count);

          flushPending();

          needsRenderRef.current = true;
        }
      }

      // Build-up tick: stationary hold behavior (CPU/GPU)
      const canBuildupTick =
        isStrokeTool(currentTool) && isDrawingRef.current && strokeStateRef.current === 'active';

      if (canBuildupTick) {
        const config = getBrushConfig();
        if (config.buildupEnabled && !processedAnyPoints) {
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

      // Composite once per frame if needed
      if (needsRenderRef.current) {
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

  // Internal stroke finishing logic (called after state machine validation)
  // Renamed to finalizeStroke for clarity
  const finalizeStroke = useCallback(async () => {
    resetInputBuffers({ clearNativePointBuffer: true });

    const isBrushStroke = isBrushStrokeState(strokeStateRef.current) || isStrokeActive();
    let persistHistoryEntry = true;

    if (isBrushStroke) {
      // Process any remaining points in queue before finalizing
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

      // Flush/render tail points immediately so pointer-up does not show delayed late dabs.
      if (processedTailQueue) {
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

    // Save stroke to history (uses beforeImage captured at stroke start)
    if (persistHistoryEntry) {
      saveStrokeToHistory();
      if (activeLayerId) {
        useFileStore.getState().invalidateWebDraftLayerExportCache(activeLayerId);
        updateThumbnail(activeLayerId);
      }
    } else {
      // GPU no-op commit should not create a history entry.
      discardCapturedStrokeHistory();
    }

    isDrawingRef.current = false;
    useFileStore.getState().setWebDraftStrokeActive(false);
    strokeStateRef.current = 'idle';
    resetInputBuffers({ clearPendingPoints: true, clearQueuedPoints: true });
    pendingEndRef.current = false;
    lastRenderedPosRef.current = null;
    lastDynamicsRef.current = { tiltX: 0, tiltY: 0, rotation: 0 };
    lastSessionLaneMetaRef.current = DEFAULT_SESSION_LANE_META;
    window.__strokeDiagnostics?.onStrokeEnd();
  }, [
    pendingEndRef,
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
    lastDynamicsRef,
    rememberSessionLaneMeta,
    isDrawingRef,
    strokeStateRef,
    inputQueueRef,
    resetInputBuffers,
  ]);

  // Finish the current stroke properly (used by PointerUp and Alt key)
  // Phase 2.7: Uses state machine to handle starting/active/finishing states
  const finishCurrentStroke = useCallback(async () => {
    if (!isDrawingRef.current) return;

    const state = strokeStateRef.current;

    // Case 1: Still in 'starting' phase - mark pendingEnd, let PointerDown callback handle it
    if (state === 'starting') {
      pendingEndRef.current = true;
      return;
    }

    // Case 2: In 'active' phase - transition to 'finishing' and complete
    if (state === 'active') {
      strokeStateRef.current = 'finishing';
      await finalizeStroke();
      return;
    }

    // Case 3: 'idle' or 'finishing' - ignore (already handled or never started)
  }, [finalizeStroke, isDrawingRef, strokeStateRef, pendingEndRef]);

  /**
   * Initialize brush stroke asynchronously.
   * Handles state transitions and replaying buffered input.
   */
  const initializeBrushStroke = useCallback(async () => {
    try {
      const wetEdgeValue = wetEdgeEnabled ? wetEdge : 0;
      await beginBrushStroke(brushHardness, wetEdgeValue);

      // Check if cancelled or state changed during await
      if (strokeStateRef.current !== 'starting') {
        resetInputBuffers({ clearPendingPoints: true });
        return;
      }

      // Transition to 'active' state
      strokeStateRef.current = 'active';
      window.__strokeDiagnostics?.onStateChange('active');

      // Replay all buffered points
      const points = pendingPointsRef.current;
      const config = getBrushConfig();
      const isBuildup = config.buildupEnabled;

      let replayPoints = points;
      if (isBuildup && points.length > 1) {
        // When Build-up is enabled, the 'starting' phase can accumulate many
        // near-identical points at the same coordinate (especially with native/raw input).
        // Replaying all of them can create an overly heavy "starting blob".
        // Collapse consecutive near-identical points by keeping only the latest.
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

      // If pendingEnd flag was set during 'starting' phase, finish immediately
      if (pendingEndRef.current) {
        strokeStateRef.current = 'finishing';
        await finalizeStroke();
      }
    } catch (err) {
      console.error('Failed to begin stroke:', err);
      // Reset state on error to avoid sticking in 'starting'
      strokeStateRef.current = 'idle';
      resetInputBuffers({ clearPendingPoints: true, clearQueuedPoints: true });
      pendingEndRef.current = false;
      isDrawingRef.current = false;
      useFileStore.getState().setWebDraftStrokeActive(false);
      lastDynamicsRef.current = { tiltX: 0, tiltY: 0, rotation: 0 };
      lastSessionLaneMetaRef.current = DEFAULT_SESSION_LANE_META;
    }
  }, [
    beginBrushStroke,
    brushHardness,
    wetEdgeEnabled,
    wetEdge,
    finalizeStroke,
    processBrushPointWithConfig,
    getBrushConfig,
    rememberSessionLaneMeta,
    strokeStateRef,
    pendingEndRef,
    isDrawingRef,
    pendingPointsRef,
    lastDynamicsRef,
    resetInputBuffers,
  ]);

  return { finishCurrentStroke, initializeBrushStroke };
}
