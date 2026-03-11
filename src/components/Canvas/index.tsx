import React, { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { LOCKED_NOISE_SETTINGS, useToolStore, ToolType } from '@/stores/tool';
import {
  useSelectionStore,
  type SelectionMode,
  type SelectionPoint,
  type SelectionSnapshot,
} from '@/stores/selection';
import { useDocumentStore } from '@/stores/document';
import { shouldZoomToFit, useViewportStore } from '@/stores/viewport';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import {
  hasFloatingSelectionSession as hasFloatingSelectionSessionStore,
  invalidateFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { createHistoryEntryId, type HistoryEntry, useHistoryStore } from '@/stores/history';
import { useSettingsStore } from '@/stores/settings';
import { clearPointBuffer, useTabletStore } from '@/stores/tablet';
import { usePanelStore } from '@/stores/panel';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { useSelectionHandler } from './useSelectionHandler';
import { useCursor } from './useCursor';
import { useBrushRenderer, BrushRenderConfig } from './useBrushRenderer';
import { useRawPointerInput } from './useRawPointerInput';
import { useAltEyedropper } from './useAltEyedropper';
import { useShiftLineMode } from './useShiftLineMode';
import {
  useLayerOperations,
  type ApplyGpuSelectionFillToActiveLayerParams,
  type ApplyGradientToActiveLayerParams,
} from './useLayerOperations';
import { useMoveTool } from './useMoveTool';
import { useGlobalExports } from './useGlobalExports';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { usePointerHandlers } from './usePointerHandlers';
import { useCanvasTouchGestures, type TouchGesturePoint } from './useCanvasTouchGestures';
import { useStrokeProcessor } from './useStrokeProcessor';
import { createInputBufferReset } from './inputSession/createInputBufferReset';
import { useGradientTool, type GradientPreviewPayload } from './useGradientTool';
import { SelectionOverlay } from './SelectionOverlay';
import { SelectionContextMenu } from './SelectionContextMenu';
import { BrushQuickPanel } from './BrushQuickPanel';
import {
  useFreeTransformTool,
  type FreeTransformGpuCommitPayload,
  type FreeTransformGpuPreviewPayload,
} from './useFreeTransformTool';
import { TransformOverlay } from './TransformOverlay';
import { clientToCanvasPoint, getDisplayScale, getSafeDevicePixelRatio } from './canvasGeometry';
import { isNativeTabletStreamingBackend } from './inputUtils';
import { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { LagometerMonitor } from '@/benchmark/LagometerMonitor';
import { FPSCounter } from '@/benchmark/FPSCounter';
import { LayerRenderer, type LayerMovePreview } from '@/utils/layerRenderer';
import type { Rect, StrokeFinalizeDebugSnapshot } from '@/utils/strokeBuffer';
import type {
  StrokeCaptureController,
  StrokeCaptureData,
  StrokeReplayOptions,
} from '@/test/StrokeCapture';
import type {
  FixedStrokeCaptureLoadResult,
  FixedStrokeCaptureSaveResult,
} from '@/test/strokeCaptureFixedFile';
import {
  GPUContext,
  GpuCanvasRenderer,
  GpuStrokeCommitCoordinator,
  GpuStrokeHistoryStore,
  evaluateGpuTilingPreviewSupport,
  loadResidencyBudget,
  type GpuCurvesRenderParams,
  type GpuRenderableLayer,
  type GpuGradientRenderParams,
  type GpuBrushCommitReadbackMode,
  type GpuBrushCommitMetricsSnapshot,
  type GpuStrokeCommitResult,
} from '@/gpu';
import type {
  CurvesCommitRequest,
  CurvesCommitResult,
  CurvesHistogramByChannel,
  CurvesPreviewPayload,
  CurvesPreviewResult,
  CurvesRuntimeError,
  CurvesSessionInfo,
} from '@/types/curves';
import {
  applyCurvesToImageData,
  computeHistogramsByChannel,
  curvesPayloadToLuts,
} from '@/utils/curvesRenderer';
import {
  bumpLayerRevisions,
  isGpuCurvesPathAvailable,
  isGpuHistoryPathAvailable,
  isGpuLayerStackPathAvailable,
  reconcileLayerRevisionMap,
} from './gpuLayerStackPolicy';
import { collectTileCoordsForRect, runGpuMovePreviewFrame } from './movePreviewGpuSync';
import { buildPressureCurveLut } from '@/utils/pressureCurve';
import { drawTilingPreviewFrame, resizeTilingPreviewCanvas } from './tilingPreview';
import type { TransformMode } from '@/types/transform';
import {
  dispatchGlobalContextMenuOpened,
  subscribeGlobalContextMenuOpened,
} from '@/utils/contextMenuBus';
import { getNextAutoLayerName } from '@/utils/layerName';
import {
  getGpuTransformDiagEvents,
  getGpuTransformDiagSnapshot,
  isGpuTransformDiagEnabled,
  logGpuTransformDiag,
  resetGpuTransformDiagEvents,
  setGpuTransformDiagEnabled,
  type GpuTransformDiagEvent,
  type GpuTransformDiagSnapshot,
} from './transformGpuDiag';

import './Canvas.css';
import './TransformOverlay.css';

const MIN_GRADIENT_GUIDE_SCALE = 0.0001;
const TRANSFORM_CONTEXT_MENU_MODES: TransformMode[] = ['auto', 'warp'];
const TRANSFORM_CONTEXT_MENU_ACTIONS = [
  { id: 'rotate180', labelKey: 'transform.context.rotate180' },
  { id: 'rotate90Clockwise', labelKey: 'transform.context.rotate90Clockwise' },
  { id: 'rotateNegative90Clockwise', labelKey: 'transform.context.rotateNegative90Clockwise' },
  { id: 'flipHorizontal', labelKey: 'transform.context.flipHorizontal' },
  { id: 'flipVertical', labelKey: 'transform.context.flipVertical' },
] as const;
type TransformContextMenuActionId = (typeof TRANSFORM_CONTEXT_MENU_ACTIONS)[number]['id'];
const TRANSFORM_CONTEXT_MENU_PADDING = 8;
const TRANSFORM_CONTEXT_MENU_WIDTH = 236;
const TRANSFORM_CONTEXT_MENU_ITEM_HEIGHT = 30;
const TRANSFORM_CONTEXT_MENU_DIVIDER_HEIGHT = 9;
const TRANSFORM_CONTEXT_MENU_TOTAL_HEIGHT =
  (TRANSFORM_CONTEXT_MENU_MODES.length + TRANSFORM_CONTEXT_MENU_ACTIONS.length) *
    TRANSFORM_CONTEXT_MENU_ITEM_HEIGHT +
  TRANSFORM_CONTEXT_MENU_PADDING * 2 +
  TRANSFORM_CONTEXT_MENU_DIVIDER_HEIGHT;
const SELECTION_CONTEXT_MENU_PADDING = 8;
const SELECTION_CONTEXT_MENU_WIDTH = 240;
const SELECTION_CONTEXT_MENU_ITEM_HEIGHT = 32;
const SELECTION_CONTEXT_MENU_TOTAL_HEIGHT =
  SELECTION_CONTEXT_MENU_ITEM_HEIGHT * 4 + SELECTION_CONTEXT_MENU_PADDING * 2;

function isGpuResidencyLogEnabled(): boolean {
  if (!import.meta.env.DEV || import.meta.env.MODE === 'test') return false;
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem('sutu.gpu.logResidency');
    if (!raw) return false;
    const normalized = raw.trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'on';
  } catch {
    return false;
  }
}

const GPU_RESIDENCY_LOG_ENABLED = isGpuResidencyLogEnabled();

function strokeGradientGuideLine(
  ctx: CanvasRenderingContext2D,
  start: { x: number; y: number },
  end: { x: number; y: number },
  color: string,
  width: number
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(start.x, start.y);
  ctx.lineTo(end.x, end.y);
  ctx.stroke();
}

function strokeGradientGuideCircle(
  ctx: CanvasRenderingContext2D,
  center: { x: number; y: number },
  radius: number,
  color: string,
  width: number
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.arc(center.x, center.y, radius, 0, Math.PI * 2);
  ctx.stroke();
}

function drawGradientGuideOverlay(
  ctx: CanvasRenderingContext2D,
  guide: NonNullable<GradientPreviewPayload['guide']>,
  displayScale: number
): void {
  const safeScale = Math.max(displayScale, MIN_GRADIENT_GUIDE_SCALE);
  const lineOuterWidth = 3 / safeScale;
  const lineInnerWidth = 1.5 / safeScale;
  const anchorRadius = 4.5 / safeScale;
  const anchorCoreRadius = 1.6 / safeScale;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  strokeGradientGuideLine(ctx, guide.start, guide.end, 'rgba(255, 255, 255, 0.95)', lineOuterWidth);
  strokeGradientGuideLine(ctx, guide.start, guide.end, 'rgba(0, 0, 0, 0.9)', lineInnerWidth);

  if (guide.showAnchor) {
    strokeGradientGuideCircle(
      ctx,
      guide.start,
      anchorRadius,
      'rgba(255, 255, 255, 0.95)',
      lineOuterWidth
    );
    strokeGradientGuideCircle(ctx, guide.start, anchorRadius, 'rgba(0, 0, 0, 0.9)', lineInnerWidth);

    ctx.fillStyle = 'rgba(0, 0, 0, 0.9)';
    ctx.beginPath();
    ctx.arc(guide.start.x, guide.start.y, anchorCoreRadius, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
}

declare global {
  interface Window {
    __canvasFillLayer?: (color: string) => void;
    __canvasClearSelection?: () => void;
    __canvasCopyImage?: () => void | Promise<void>;
    __canvasBeforeSelectionMutation?: () => void;
    __canvasClearLayer?: () => void;
    __getLayerImageData?: (layerId: string) => Promise<string | undefined>;
    __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
    __getFlattenedImage?: () => Promise<string | undefined>;
    __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
    __getThumbnail?: () => Promise<string | undefined>;
    __getThumbnailBytes?: () => Promise<number[] | undefined>;
    __loadLayerImages?: (
      layersData: Array<{
        id: string;
        imageData?: string;
        pngBytes?: Uint8Array | number[] | ArrayBuffer;
        offsetX?: number;
        offsetY?: number;
        drawWidth?: number;
        drawHeight?: number;
        skipThumbnail?: boolean;
        traceBridgePerf?: boolean;
      }>,
      benchmarkSessionId?: string
    ) => Promise<void>;
    __gpuBrushDebugRects?: boolean;
    __gpuBrushUseBatchUnionRect?: boolean;
    __gpuBrushDiag?: boolean;
    __gpuBrushDiagCopyBytesThreshold?: number;
    __gpuBrushDiagPendingMsThreshold?: number;
    __gpuBrushDiagnostics?: () => unknown;
    __gpuBrushDiagnosticsReset?: () => boolean;
    __gpuLayerStackCacheStats?: () => unknown;
    __gpuBrushCommitMetrics?: () => GpuBrushCommitMetricsSnapshot | null;
    __gpuBrushCommitMetricsReset?: () => boolean;
    __gpuBrushCommitReadbackMode?: () => GpuBrushCommitReadbackMode;
    __gpuBrushCommitReadbackModeSet?: (mode: GpuBrushCommitReadbackMode) => boolean;
    __gpuBrushNoReadbackPilot?: () => boolean;
    __gpuBrushNoReadbackPilotSet?: (enabled: boolean) => boolean;
    __gpuM0Baseline?: () => Promise<void>;
    __strokeCaptureStart?: () => boolean;
    __strokeCaptureStop?: () => StrokeCaptureData | null;
    __strokeCaptureLast?: () => StrokeCaptureData | null;
    __strokeCaptureReplay?: (
      capture?: StrokeCaptureData | string,
      options?: StrokeReplayOptions
    ) => Promise<{ events: number; durationMs: number } | null>;
    __strokeCaptureDownload?: (fileName?: string, capture?: StrokeCaptureData | string) => boolean;
    __strokeCaptureSaveFixed?: (
      capture?: StrokeCaptureData | string
    ) => Promise<FixedStrokeCaptureSaveResult>;
    __strokeCaptureLoadFixed?: () => Promise<FixedStrokeCaptureLoadResult | null>;
    __gpuM4ParityGate?: (options?: {
      seed?: number;
      capture?: StrokeCaptureData | string;
    }) => Promise<{
      passed: boolean;
      report: string;
      cases: Array<{
        caseId: string;
        passed: boolean;
        meanAbsDiff: number;
        mismatchRatio: number;
      }>;
    }>;
    __kritaPressureFullGate?: (options?: {
      capture?: StrokeCaptureData | string;
      baselineVersion?: string;
      thresholdVersion?: string;
    }) => Promise<{
      overall: 'pass' | 'fail';
      stage_gate: 'pass' | 'fail';
      final_gate: 'pass' | 'fail';
      fast_gate: 'pass' | 'fail';
      blocking_failures: string[];
      run_meta: { run_id: string };
    }>;
    __tabletInputTraceGet?: () => boolean;
    __tabletInputTraceSet?: (enabled: boolean) => Promise<{
      frontendEnabled: boolean;
      backendEnabled: boolean;
      traceFile: { baseDir: 'AppConfig'; relativePath: string };
    }>;
    __tabletInputTraceEnabled?: boolean;
    __gpuSelectionPipelineV2?: () => boolean;
    __gpuSelectionPipelineV2Set?: (enabled: boolean) => boolean;
    __gpuTransformPipelineV1?: () => boolean;
    __gpuTransformPipelineV1Set?: (enabled: boolean) => boolean;
    __gpuTransformWarpV1?: () => boolean;
    __gpuTransformWarpV1Set?: (enabled: boolean) => boolean;
    __gpuTransformPipelineV1Metrics?: () => {
      previewFrames: number;
      avgPreviewMs: number;
      commitCount: number;
      avgCommitMs: number;
      fallbackCount: number;
      lastFallbackReason: string | null;
    };
    __gpuTransformDiag?: () => boolean;
    __gpuTransformDiagSet?: (enabled: boolean) => boolean;
    __gpuTransformDiagEvents?: () => GpuTransformDiagEvent[];
    __gpuTransformDiagSnapshot?: () => GpuTransformDiagSnapshot;
    __gpuTransformDiagReset?: () => boolean;
    __brushTailTaperDebug?: () => StrokeFinalizeDebugSnapshot | null;
    __brushStrokeFinalizeDebug?: () => StrokeFinalizeDebugSnapshot | null;
    __canvasCurvesBeginSession?: () => CurvesSessionInfo | null;
    __canvasCurvesPreview?: (
      sessionId: string,
      payload: CurvesPreviewPayload
    ) => CurvesPreviewResult;
    __canvasCurvesCommit?: (
      sessionId: string,
      payload: CurvesPreviewPayload,
      request?: CurvesCommitRequest
    ) => Promise<CurvesCommitResult>;
    __canvasCurvesCancel?: (sessionId: string) => void;
    __canvasOpenFreeTransform?: () => boolean;
    __canvasCommitTransformBeforeLayerSwitch?: (nextLayerId: string) => Promise<boolean>;
    __strokeDiagnostics?: {
      onPointBuffered: () => void;
      onStrokeStart: () => void;
      onStrokeEnd: () => void;
      onStateChange: (state: string) => void;
    };
    __classicShiftDiag?: boolean;
  }
}

type QueuedPoint = {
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
};

const GPU_TILE_SIZE = 512;
const GPU_LAYER_FORMAT: GPUTextureFormat = 'rgba8unorm';
const TRANSFORM_DIRTY_TILE_GUARD_PX = 2;
const MIN_GPU_HISTORY_BUDGET_BYTES = 256 * 1024 * 1024;
const MAX_GPU_HISTORY_BUDGET_BYTES = 1024 * 1024 * 1024;
const GPU_HISTORY_BUDGET_RATIO = 0.2;
const ENABLE_GPU_CURVES = true;
const TILING_PREVIEW_ACTIVE_FPS = 12;
const TILING_PREVIEW_ACTIVE_INTERVAL_MS = 1000 / TILING_PREVIEW_ACTIVE_FPS;
const TILING_PREVIEW_FRAME_BUDGET_MS = 6;
const TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT = 6;

interface CompositeClipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface CompositeRenderOptions {
  clipRect?: CompositeClipRect | null;
  forceCpu?: boolean;
  movePreview?: CompositeMovePreview | null;
  tilingPreviewMode?: 'normal' | 'force';
  skipTilingPreviewRefresh?: boolean;
}

interface CompositeMovePreview {
  layerId: string;
  canvas: HTMLCanvasElement;
  dirtyRect?: CompositeClipRect | null;
}

interface PendingSelectionAutoFillPreview {
  path: SelectionPoint[];
  color: string;
  startedAt: number;
}

interface TransformContextMenuState {
  open: boolean;
  x: number;
  y: number;
}

interface SelectionContextMenuState {
  open: boolean;
  x: number;
  y: number;
}

interface CurvesSessionState {
  sessionId: string;
  layerId: string;
  renderMode: 'gpu' | 'cpu';
  baseImageData: ImageData;
  selectionMask: ImageData | null;
  selectionBounds: { x: number; y: number; width: number; height: number } | null;
  histogram: number[];
  histogramByChannel: CurvesHistogramByChannel;
  previewCanvas: HTMLCanvasElement;
  previewRafId: number | null;
  pendingPayload: CurvesPreviewPayload | null;
  gpuError: CurvesRuntimeError | null;
  previewHalted: boolean;
  lastPreviewResult: CurvesPreviewResult;
}

function cloneCurvesSessionImageData(imageData: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
}

function isLineTool(tool: ToolType | null): boolean {
  return tool === 'brush' || tool === 'eraser';
}

function tileCoordKey(x: number, y: number): string {
  return `${x},${y}`;
}

function parseTileCoordKey(key: string): { x: number; y: number } | null {
  const [xStr, yStr] = key.split(',');
  if (xStr === undefined || yStr === undefined) return null;
  const x = Number.parseInt(xStr, 10);
  const y = Number.parseInt(yStr, 10);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function resolveGpuHistoryBudgetBytes(residencyBudgetBytes: number): number {
  return Math.min(
    MAX_GPU_HISTORY_BUDGET_BYTES,
    Math.max(
      MIN_GPU_HISTORY_BUDGET_BYTES,
      Math.floor(residencyBudgetBytes * GPU_HISTORY_BUDGET_RATIO)
    )
  );
}

function errorDetailText(error: unknown): string | undefined {
  if (error instanceof Error) return error.stack ?? error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function createCurvesRuntimeError(args: {
  code: CurvesRuntimeError['code'];
  stage: CurvesRuntimeError['stage'];
  message: string;
  error?: unknown;
}): CurvesRuntimeError {
  return {
    code: args.code,
    stage: args.stage,
    message: args.message,
    detail: args.error === undefined ? undefined : errorDetailText(args.error),
  };
}

function createCurvesSessionInvalidPreviewResult(): CurvesPreviewResult {
  return {
    ok: false,
    renderMode: 'cpu',
    halted: true,
    error: {
      code: 'SESSION_INVALID',
      stage: 'preview',
      message: '曲线会话不存在或已失效。',
    },
  };
}

function createCurvesSessionInvalidCommitResult(): CurvesCommitResult {
  return {
    ok: false,
    canForceCpuCommit: false,
    error: {
      code: 'SESSION_INVALID',
      stage: 'commit',
      message: '曲线会话不存在或已失效。',
    },
  };
}

function parseTrackedTileCoordKeys(tileKeys: Set<string>): Array<{ x: number; y: number }> {
  const tiles: Array<{ x: number; y: number }> = [];
  for (const key of tileKeys) {
    const coord = parseTileCoordKey(key);
    if (coord) {
      tiles.push(coord);
    }
  }
  return tiles;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function clampNumber(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function resolveSelectionDirtyRect(
  width: number,
  height: number,
  selectionBounds: { x: number; y: number; width: number; height: number } | null
): Rect {
  if (!selectionBounds) {
    return { left: 0, top: 0, right: width, bottom: height };
  }
  const left = Math.max(0, Math.floor(selectionBounds.x));
  const top = Math.max(0, Math.floor(selectionBounds.y));
  const right = Math.min(width, Math.ceil(selectionBounds.x + selectionBounds.width));
  const bottom = Math.min(height, Math.ceil(selectionBounds.y + selectionBounds.height));
  if (right <= left || bottom <= top) {
    return { left: 0, top: 0, right: width, bottom: height };
  }
  return { left, top, right, bottom };
}

function resolveTileCoordsForRectWithFallback(
  rect: { left: number; top: number; right: number; bottom: number } | null | undefined,
  width: number,
  height: number,
  tileSize: number
) {
  const tiles = collectTileCoordsForRect(rect ?? null, width, height, tileSize);
  if (tiles.length > 0) return tiles;
  return collectTileCoordsForRect(null, width, height, tileSize);
}

function inflateTransformDirtyRect(
  rect: Rect | null | undefined,
  sourceEdgePaddingPx: number | undefined
): Rect | null {
  if (!rect) return null;
  const rawPadding = sourceEdgePaddingPx ?? 0;
  const safePadding = Number.isFinite(rawPadding) ? Math.max(0, rawPadding) : 0;
  const inflatePx = Math.max(TRANSFORM_DIRTY_TILE_GUARD_PX, safePadding + 1);
  return {
    left: rect.left - inflatePx,
    top: rect.top - inflatePx,
    right: rect.right + inflatePx,
    bottom: rect.bottom + inflatePx,
  };
}

export function Canvas() {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gpuCanvasRef = useRef<HTMLCanvasElement>(null);
  const gradientPreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const tilingPreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isDrawingRef = useRef(false);
  const brushCursorRef = useRef<HTMLDivElement>(null);
  const eyedropperCursorRef = useRef<HTMLDivElement>(null);
  const layerRendererRef = useRef<LayerRenderer | null>(null);
  const gpuRendererRef = useRef<GpuCanvasRenderer | null>(null);
  const gpuCommitCoordinatorRef = useRef<GpuStrokeCommitCoordinator | null>(null);
  const gpuStrokeHistoryStoreRef = useRef<GpuStrokeHistoryStore | null>(null);
  const pendingGpuHistoryEntryIdRef = useRef<string | null>(null);
  const residencyBudgetLoggedRef = useRef(false);
  const layerRevisionMapRef = useRef<Map<string, number>>(new Map());
  const lagometerRef = useRef(new LagometerMonitor());
  const fpsCounterRef = useRef(new FPSCounter());
  const lastRenderedPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastInputPosRef = useRef<{ x: number; y: number } | null>(null);
  const needsRenderRef = useRef(false);
  const pendingEndRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number } | null>(null);
  const zoomStartRef = useRef<{ x: number; y: number; startScale: number } | null>(null);
  const isZoomingRef = useRef(false);
  const previousToolRef = useRef<ToolType | null>('brush');
  const historyInitializedRef = useRef(false);
  const strokeCaptureRef = useRef<StrokeCaptureController | null>(null);
  const pendingGpuCpuSyncTilesRef = useRef<Map<string, Set<string>>>(new Map());
  const prevGpuDisplayActiveRef = useRef(false);
  const prevGpuDisplayLayerIdRef = useRef<string | null>(null);
  const pendingGpuCpuSyncLayerRef = useRef<string | null>(null);
  const pendingGpuCpuSyncRafRef = useRef<number | null>(null);
  const syncPendingGpuCpuPromiseRef = useRef<Promise<number> | null>(null);
  const gpuCanvasClearedForCpuRef = useRef(false);
  const pendingMovePreviewRestoreRef = useRef<{
    layerId: string;
    dirtyRect: CompositeClipRect | null;
  } | null>(null);
  const tilingPreviewLoopRafRef = useRef<number | null>(null);
  const tilingPreviewRefreshRafRef = useRef<number | null>(null);
  const tilingPreviewLastFrameMsRef = useRef<number>(0);
  const tilingPreviewOverBudgetStreakRef = useRef<number>(0);
  const tilingPreviewStrokeEndOnlyRef = useRef<boolean>(false);
  const tilingPreviewLastDrawingRef = useRef<boolean>(false);
  const requestTilingPreviewRefreshRef = useRef<(mode?: 'normal' | 'force') => void>(() => {});
  const tilingPreviewUnsupportedToastSignatureRef = useRef<string | null>(null);
  const activeGpuTransformPreviewRef = useRef<FreeTransformGpuPreviewPayload | null>(null);
  const lastPointerClientPosRef = useRef<{ x: number; y: number } | null>(null);
  const curvesSessionRef = useRef<CurvesSessionState | null>(null);
  const disposeCurvesSessionOnUnmountRef = useRef<() => void>(() => {});
  const finalizeFloatingSelectionSessionRef = useRef<(reason?: string) => void>(() => undefined);
  const hasFloatingSelectionSessionRef = useRef<() => boolean>(() => false);
  const openFreeTransformRef = useRef<() => void>(() => undefined);
  const transformUndoRef = useRef<() => boolean>(() => false);
  const transformRedoRef = useRef<() => boolean>(() => false);
  const commitSelectionFillGpuRef = useRef<
    ((params: ApplyGpuSelectionFillToActiveLayerParams) => Promise<boolean>) | null
  >(null);
  const [keepGpuCanvasVisible, setKeepGpuCanvasVisible] = useState(false);
  const [gpuSelectionPipelineV2Enabled, setGpuSelectionPipelineV2Enabled] = useState(true);
  const [gpuTransformPipelineV1Enabled, setGpuTransformPipelineV1Enabled] = useState(true);
  const [gpuTransformWarpV1Enabled, setGpuTransformWarpV1Enabled] = useState(true);
  const gpuTransformMetricsRef = useRef<{
    previewFrames: number;
    previewTotalMs: number;
    commitCount: number;
    commitTotalMs: number;
    fallbackCount: number;
    lastFallbackReason: string | null;
  }>({
    previewFrames: 0,
    previewTotalMs: 0,
    commitCount: 0,
    commitTotalMs: 0,
    fallbackCount: 0,
    lastFallbackReason: null,
  });
  const [devicePixelRatio, setDevicePixelRatio] = useState(() =>
    getSafeDevicePixelRatio(typeof window === 'undefined' ? undefined : window)
  );
  const [brushQuickPanelOpen, setBrushQuickPanelOpen] = useState(false);
  const [brushQuickPanelAnchor, setBrushQuickPanelAnchor] = useState({ x: 0, y: 0 });
  const [brushQuickPanelHovering, setBrushQuickPanelHovering] = useState(false);
  const [transformContextMenu, setTransformContextMenu] = useState<TransformContextMenuState>({
    open: false,
    x: 0,
    y: 0,
  });
  const [selectionContextMenu, setSelectionContextMenu] = useState<SelectionContextMenuState>({
    open: false,
    x: 0,
    y: 0,
  });
  const transformContextMenuRef = useRef<HTMLDivElement>(null);
  const [pendingSelectionAutoFillPreview, setPendingSelectionAutoFillPreview] =
    useState<PendingSelectionAutoFillPreview | null>(null);
  // Input processing refs
  const strokeStateRef = useRef<string>('idle');
  const pendingPointsRef = useRef<QueuedPoint[]>([]);
  const inputQueueRef = useRef<QueuedPoint[]>([]);
  const pointIndexRef = useRef(0);
  const usingRawInputRef = useRef(false);
  const rawPointerIngressHandlerRef = useRef<((events: PointerEvent[]) => void) | null>(null);
  // Profiling
  const latencyProfilerRef = useRef(new LatencyProfiler());
  // Store access
  const {
    currentTool,
    brushRoundness,
    brushAngle,
    brushTexture,
    brushColor,
    backgroundColor,
    lineMode,
    brushOpacity,
    brushFlow,
    brushHardness,
    brushMaskType,
    brushSpacing,
    shapeDynamics,
    scatter,
    colorDynamics,
    transfer,
    wetEdge,
    wetEdgeEnabled,
    buildupEnabled,
    shapeDynamicsEnabled,
    scatterEnabled,
    colorDynamicsEnabled,
    transferEnabled,
    textureEnabled,
    textureSettings,
    noiseEnabled,
    dualBrush,
    dualBrushEnabled,
    showCrosshair,
    setTool,
    setCurrentSize,
    setBrushColor,
    pressureCurve,
    pressureFlowEnabled,
    pressureOpacityEnabled,
    pressureSizeEnabled,
    toolSmoothingMode,
    tilingEnabled,
    tilingPreviewEnabled,
    eraserBackgroundMode,
  } = useToolStore();
  const setTilingPreviewEnabled = useToolStore((s) => s.setTilingPreviewEnabled);
  const setGpuTilingPreviewRuntimeSupport = useToolStore(
    (s) => s.setGpuTilingPreviewRuntimeSupport
  );

  const { eraserSize } = useToolStore();
  const brushSize = useToolStore((s) => s.brushSize);
  const currentSize = currentTool === 'eraser' ? eraserSize : brushSize;
  const isBrushQuickPanelTool = currentTool === 'brush' || currentTool === 'eraser';
  const isSelectionContextMenuTool = currentTool === 'select' || currentTool === 'lasso';

  const {
    brush: { renderMode, forceDomCursorDebug },
    general: { selectionAutoFillEnabled, selectionAutoFillOpacity },
    tablet: {
      pressureCurvePoints,
      maxBrushSpeedPxPerMs,
      brushSpeedSmoothingSamples,
      pressureInputGuaranteesDab,
    },
  } = useSettingsStore();
  const globalPressureLut = useMemo(
    () => buildPressureCurveLut(pressureCurvePoints),
    [pressureCurvePoints]
  );

  const {
    width,
    height,
    activeLayerId,
    selectedLayerIds,
    setActiveLayer,
    layers,
    initDocument,
    backgroundFillColor,
    consumePendingHistoryLayerAdd,
  } = useDocumentStore((s) => ({
    width: s.width,
    height: s.height,
    activeLayerId: s.activeLayerId,
    selectedLayerIds: s.selectedLayerIds,
    setActiveLayer: s.setActiveLayer,
    layers: s.layers,
    initDocument: s.initDocument,
    backgroundFillColor: s.backgroundFillColor,
    consumePendingHistoryLayerAdd: s.consumePendingHistoryLayerAdd,
  }));

  const { pushAddLayer } = useHistoryStore();
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);

  const {
    isPanning,
    scale,
    setScale,
    setIsPanning,
    pan,
    zoomIn,
    zoomOut,
    zoomToFit,
    offsetX,
    offsetY,
    pendingCenteringRequestId,
    pendingCenteringCanvasWidth,
    pendingCenteringCanvasHeight,
    pendingCenteringMode,
    resetZoomToCenter,
    clearPendingCenterOnNextLayout,
  } = useViewportStore();
  const displayScale = useMemo(
    () => getDisplayScale(scale, devicePixelRatio),
    [scale, devicePixelRatio]
  );
  const actualPixelsDisplayScale = useMemo(
    () => getDisplayScale(1, devicePixelRatio),
    [devicePixelRatio]
  );

  useEffect(() => {
    if (pendingCenteringCanvasWidth === null || pendingCenteringCanvasHeight === null) {
      return;
    }

    const container = containerRef.current;
    if (!container) {
      return;
    }

    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }

    if (
      pendingCenteringMode === 'fit-if-needed' &&
      shouldZoomToFit(
        pendingCenteringCanvasWidth,
        pendingCenteringCanvasHeight,
        rect.width,
        rect.height,
        actualPixelsDisplayScale
      )
    ) {
      zoomToFit(
        pendingCenteringCanvasWidth,
        pendingCenteringCanvasHeight,
        rect.width,
        rect.height,
        actualPixelsDisplayScale
      );
    } else {
      resetZoomToCenter(
        pendingCenteringCanvasWidth,
        pendingCenteringCanvasHeight,
        rect.width,
        rect.height,
        actualPixelsDisplayScale
      );
    }
    clearPendingCenterOnNextLayout();
  }, [
    pendingCenteringRequestId,
    pendingCenteringCanvasWidth,
    pendingCenteringCanvasHeight,
    pendingCenteringMode,
    actualPixelsDisplayScale,
    zoomToFit,
    resetZoomToCenter,
    clearPendingCenterOnNextLayout,
  ]);

  useEffect(() => {
    let disposed = false;

    const setupStrokeCapture = async () => {
      if (strokeCaptureRef.current) return;
      try {
        const { StrokeCaptureController } = await import('@/test/StrokeCapture');
        if (disposed || strokeCaptureRef.current) return;
        strokeCaptureRef.current = new StrokeCaptureController({
          getCanvas: () => canvasRef.current,
          getCaptureRoot: () => containerRef.current,
          getScale: () => useViewportStore.getState().scale,
          getLiveInputOverride: (event) => {
            // Native tablet backend can report richer pressure/tilt than raw PointerEvent.
            // For recording/replay fidelity, capture pressure/tilt from tablet stream when available.
            if (!event.isTrusted) return null;
            if (event.type !== 'pointerdown' && event.type !== 'pointermove') return null;

            const tablet = useTabletStore.getState();
            const activeBackend =
              typeof tablet.activeBackend === 'string' && tablet.activeBackend.length > 0
                ? tablet.activeBackend
                : tablet.backend;
            const isNativeBackendActive =
              tablet.isStreaming && isNativeTabletStreamingBackend(activeBackend);
            if (!isNativeBackendActive) return null;

            const pt = tablet.currentPoint;
            if (!pt) return null;

            return {
              pressure: pt.pressure,
              tiltX: pt.tilt_x,
              tiltY: pt.tilt_y,
              pointerType: 'pen',
            };
          },
          getMetadata: () => {
            const docState = useDocumentStore.getState();
            const toolState = useToolStore.getState();
            const viewportState = useViewportStore.getState();
            const { texture: _ignoredDualTexture, ...dualBrushWithoutTexture } =
              toolState.dualBrush;
            return {
              canvasWidth: docState.width,
              canvasHeight: docState.height,
              viewportScale: viewportState.scale,
              viewportOffsetX: viewportState.offsetX,
              viewportOffsetY: viewportState.offsetY,
              activeLayerId: docState.activeLayerId,
              tool: {
                currentTool: toolState.currentTool,
                brushColor: toolState.brushColor,
                brushSize: toolState.brushSize,
                brushFlow: toolState.brushFlow,
                brushOpacity: toolState.brushOpacity,
                brushHardness: toolState.brushHardness,
                brushSpacing: toolState.brushSpacing,
                brushMaskType: toolState.brushMaskType,
                brushRoundness: toolState.brushRoundness,
                brushAngle: toolState.brushAngle,
                pressureCurve: toolState.pressureCurve,
                pressureSizeEnabled: toolState.pressureSizeEnabled,
                toolSmoothingMode: toolState.toolSmoothingMode,
                pressureFlowEnabled: toolState.pressureFlowEnabled,
                pressureOpacityEnabled: toolState.pressureOpacityEnabled,
                scatterEnabled: toolState.scatterEnabled,
                scatter: { ...toolState.scatter },
                textureEnabled: toolState.textureEnabled,
                textureSettings: {
                  patternId: toolState.textureSettings.patternId,
                  scale: toolState.textureSettings.scale,
                  brightness: toolState.textureSettings.brightness,
                  contrast: toolState.textureSettings.contrast,
                  mode: toolState.textureSettings.mode,
                  depth: toolState.textureSettings.depth,
                  invert: toolState.textureSettings.invert,
                },
                dualBrushEnabled: toolState.dualBrushEnabled,
                dualBrush: dualBrushWithoutTexture,
                wetEdgeEnabled: toolState.wetEdgeEnabled,
                wetEdge: toolState.wetEdge,
                noiseEnabled: toolState.noiseEnabled,
                noiseSettings: {
                  size: LOCKED_NOISE_SETTINGS.size,
                  sizeJitter: LOCKED_NOISE_SETTINGS.sizeJitter,
                  densityJitter: LOCKED_NOISE_SETTINGS.densityJitter,
                },
                buildupEnabled: toolState.buildupEnabled,
              },
            };
          },
        });
      } catch (error) {
        console.warn('[StrokeCapture] Failed to initialize controller', error);
      }
    };

    void setupStrokeCapture();

    return () => {
      disposed = true;
      strokeCaptureRef.current?.cancel();
    };
  }, []);

  const startStrokeCapture = useCallback(() => {
    return strokeCaptureRef.current?.start() ?? false;
  }, []);

  const stopStrokeCapture = useCallback(() => {
    return strokeCaptureRef.current?.stop() ?? null;
  }, []);

  const getLastStrokeCapture = useCallback(() => {
    return strokeCaptureRef.current?.getLastCapture() ?? null;
  }, []);

  const replayStrokeCapture = useCallback(
    async (capture?: StrokeCaptureData | string, options?: StrokeReplayOptions) => {
      if (!strokeCaptureRef.current) return null;
      return strokeCaptureRef.current.replay(capture, options);
    },
    []
  );

  const downloadStrokeCapture = useCallback(
    (fileName?: string, capture?: StrokeCaptureData | string) => {
      if (!strokeCaptureRef.current) return false;
      return strokeCaptureRef.current.download(fileName, capture);
    },
    []
  );

  const finalizeFloatingSessionIfNeeded = useCallback((reason: string): void => {
    if (!hasFloatingSelectionSessionRef.current()) return;
    finalizeFloatingSelectionSessionRef.current(reason);
  }, []);

  const onBeforeCanvasMutation = useCallback(() => {
    finalizeFloatingSessionIfNeeded('canvas-mutation');
  }, [finalizeFloatingSessionIfNeeded]);

  const onBeforeSelectionMutation = useCallback(() => {
    finalizeFloatingSessionIfNeeded('selection-mutation');
  }, [finalizeFloatingSessionIfNeeded]);

  useEffect(() => {
    window.__canvasBeforeSelectionMutation = onBeforeSelectionMutation;
    return () => {
      delete window.__canvasBeforeSelectionMutation;
    };
  }, [onBeforeSelectionMutation]);

  const clearPendingSelectionAutoFillPreview = useCallback(() => {
    setPendingSelectionAutoFillPreview(null);
  }, []);

  const latchPendingSelectionAutoFillPreview = useCallback(
    (path: SelectionPoint[]): void => {
      if (!selectionAutoFillEnabled) return;
      setPendingSelectionAutoFillPreview({
        path: path.map((point) => ({ ...point })),
        color: brushColor,
        startedAt: performance.now(),
      });
    },
    [brushColor, selectionAutoFillEnabled]
  );

  // Get selection store actions for keyboard shortcuts
  const { selectAll, deselectAll, cancelSelection } = useSelectionStore();
  const hasSelection = useSelectionStore((s) => s.hasSelection);
  const isCreatingSelection = useSelectionStore((s) => s.isCreating);
  const isSelectionMoving = useSelectionStore((s) => s.isMoving);
  const selectionMask = useSelectionStore((s) => s.selectionMask);
  const selectionMaskPending = useSelectionStore((s) => s.selectionMaskPending);

  // Initialize brush renderer for Flow/Opacity three-level pipeline
  const {
    beginStroke: beginBrushStroke,
    processPoint: processBrushPoint,
    endStroke: endBrushStroke,
    getPreviewCanvas,
    getPreviewOpacity,
    getPreviewCompositeMode,
    isStrokeActive,
    getLastDabPosition,
    getLastDabSample,
    getDebugRects,
    flushPending,
    backend: brushBackend,
    gpuAvailable,
    setGpuPreviewReadbackEnabled,
    getScratchHandle,
    prepareStrokeEndGpu,
    clearScratchGpu,
    getGpuRenderScale,
    getGpuDiagnosticsSnapshot,
    resetGpuDiagnostics,
    getStrokeFinalizeDebugSnapshot,
  } = useBrushRenderer({
    width,
    height,
    renderMode,
    benchmarkProfiler: latencyProfilerRef.current,
  });

  const gpuLayerStackPathAvailable = useMemo(
    () =>
      isGpuLayerStackPathAvailable({
        brushBackend,
        gpuAvailable,
        currentTool,
        layers: layers.map((layer) => ({ visible: layer.visible, blendMode: layer.blendMode })),
      }),
    [brushBackend, gpuAvailable, currentTool, layers]
  );

  const gpuCurvesPathAvailable = useMemo(
    () =>
      isGpuCurvesPathAvailable({
        gpuAvailable,
        layers: layers.map((layer) => ({ visible: layer.visible, blendMode: layer.blendMode })),
      }),
    [gpuAvailable, layers]
  );

  const gpuDisplayActive = gpuLayerStackPathAvailable;
  const gpuTilingPreviewSupport = useMemo(
    () =>
      evaluateGpuTilingPreviewSupport({
        width,
        height,
        maxTextureDimension2D: GPUContext.getInstance().limits?.maxTextureDimension2D ?? null,
      }),
    [height, width]
  );
  const gpuTilingPreviewRuntimeSupported = !gpuDisplayActive || gpuTilingPreviewSupport.supported;

  useEffect(() => {
    setGpuTilingPreviewRuntimeSupport(
      gpuTilingPreviewRuntimeSupported,
      gpuTilingPreviewSupport.maxCanvasDimension
    );
  }, [
    gpuTilingPreviewRuntimeSupported,
    gpuTilingPreviewSupport.maxCanvasDimension,
    setGpuTilingPreviewRuntimeSupport,
  ]);

  useEffect(() => {
    if (!gpuDisplayActive || gpuTilingPreviewRuntimeSupported) {
      tilingPreviewUnsupportedToastSignatureRef.current = null;
      return;
    }
    if (!tilingEnabled || !tilingPreviewEnabled) return;

    const signature = `${width}x${height}`;
    if (tilingPreviewUnsupportedToastSignatureRef.current !== signature) {
      tilingPreviewUnsupportedToastSignatureRef.current = signature;
      pushToast(
        t('toolbar.brush.tilingPreviewUnsupportedToast', {
          width,
          height,
        }),
        {
          variant: 'error',
          durationMs: 3600,
        }
      );
    }
    setTilingPreviewEnabled(false);
  }, [
    gpuDisplayActive,
    gpuTilingPreviewRuntimeSupported,
    height,
    pushToast,
    setTilingPreviewEnabled,
    t,
    tilingEnabled,
    tilingPreviewEnabled,
    width,
  ]);

  const gpuHistoryEnabled = useMemo(
    () =>
      isGpuHistoryPathAvailable({
        gpuDisplayActive,
        currentTool,
      }),
    [gpuDisplayActive, currentTool]
  );

  const clearPendingGpuHistoryEntry = useCallback((): void => {
    pendingGpuHistoryEntryIdRef.current = null;
  }, []);

  const collectLiveGpuHistoryEntries = useCallback(
    (entries: HistoryEntry[], liveIds: Set<string>) => {
      for (const entry of entries) {
        if (entry.type !== 'stroke') continue;
        if (entry.snapshotMode !== 'gpu') continue;
        if (!entry.entryId) continue;
        liveIds.add(entry.entryId);
      }
    },
    []
  );

  const pruneGpuStrokeHistory = useCallback(() => {
    const historyStore = gpuStrokeHistoryStoreRef.current;
    if (!historyStore) return;

    const { undoStack, redoStack } = useHistoryStore.getState();
    const liveIds = new Set<string>();
    collectLiveGpuHistoryEntries(undoStack, liveIds);
    collectLiveGpuHistoryEntries(redoStack, liveIds);
    historyStore.pruneExcept(liveIds);
  }, [collectLiveGpuHistoryEntries]);

  useEffect(() => {
    if (!gpuAvailable) return;
    const device = GPUContext.getInstance().device;
    const gpuCanvas = gpuCanvasRef.current;
    if (!device || !gpuCanvas) return;

    if (!gpuRendererRef.current) {
      gpuRendererRef.current = new GpuCanvasRenderer(device, gpuCanvas, {
        tileSize: GPU_TILE_SIZE,
        layerFormat: GPU_LAYER_FORMAT,
      });
    }

    const budgetInfo = loadResidencyBudget();
    gpuRendererRef.current.setResidencyBudgetBytes(budgetInfo.budgetBytes);
    const historyBudgetBytes = resolveGpuHistoryBudgetBytes(budgetInfo.budgetBytes);
    if (!gpuStrokeHistoryStoreRef.current) {
      gpuStrokeHistoryStoreRef.current = new GpuStrokeHistoryStore({
        device,
        tileSize: GPU_TILE_SIZE,
        layerFormat: GPU_LAYER_FORMAT,
        budgetBytes: historyBudgetBytes,
      });
    } else {
      gpuStrokeHistoryStoreRef.current.setBudgetBytes(historyBudgetBytes);
    }
    pruneGpuStrokeHistory();

    if (!residencyBudgetLoggedRef.current) {
      if (GPU_RESIDENCY_LOG_ENABLED) {
        const budgetMb = (budgetInfo.budgetBytes / (1024 * 1024)).toFixed(0);
        if (budgetInfo.source === 'probe') {
          const maxProbeGb = ((budgetInfo.maxAllocationBytes ?? 0) / (1024 * 1024 * 1024)).toFixed(
            2
          );
          // eslint-disable-next-line no-console
          console.info(
            `[GpuCanvasRenderer] Residency budget from probe: ${budgetMb} MB (probe max ${maxProbeGb} GiB)`
          );
        } else {
          // eslint-disable-next-line no-console
          console.info(`[GpuCanvasRenderer] Residency budget fallback: ${budgetMb} MB`);
        }
      }
      residencyBudgetLoggedRef.current = true;
    }

    gpuRendererRef.current.resize(width, height);
    const gpuTilingPreviewDisplayActive =
      gpuDisplayActive && tilingEnabled && tilingPreviewEnabled && gpuTilingPreviewRuntimeSupported;
    const presentationWidth = gpuTilingPreviewDisplayActive ? Math.max(1, width * 3) : width;
    const presentationHeight = gpuTilingPreviewDisplayActive ? Math.max(1, height * 3) : height;
    gpuRendererRef.current.setPresentationSize(presentationWidth, presentationHeight);
  }, [
    gpuAvailable,
    gpuDisplayActive,
    gpuTilingPreviewRuntimeSupported,
    height,
    pruneGpuStrokeHistory,
    tilingEnabled,
    tilingPreviewEnabled,
    width,
  ]);

  useEffect(() => {
    const gpuRenderer = gpuRendererRef.current;
    if (!gpuRenderer) return;

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu,
      clearScratchGpu,
      getTargetLayer: (layerId: string) => {
        const layer = layerRendererRef.current?.getLayer(layerId);
        if (!layer) return null;
        return { canvas: layer.canvas, ctx: layer.ctx };
      },
    });
    coordinator.setReadbackMode('disabled');
    gpuCommitCoordinatorRef.current = coordinator;
  }, [prepareStrokeEndGpu, clearScratchGpu]);

  useEffect(() => {
    setGpuPreviewReadbackEnabled(!gpuDisplayActive);
  }, [gpuDisplayActive, setGpuPreviewReadbackEnabled]);

  useEffect(() => {
    if (gpuRendererRef.current) {
      if (curvesSessionRef.current) return;
      gpuRendererRef.current.setSelectionMask(selectionMask ?? null);
    }
  }, [selectionMask]);

  useEffect(() => {
    if (selectionAutoFillEnabled) return;
    clearPendingSelectionAutoFillPreview();
  }, [clearPendingSelectionAutoFillPreview, selectionAutoFillEnabled]);

  useEffect(() => {
    if (currentTool === 'select' || currentTool === 'lasso') return;
    clearPendingSelectionAutoFillPreview();
  }, [clearPendingSelectionAutoFillPreview, currentTool]);

  useEffect(() => {
    if (hasSelection || isCreatingSelection) return;
    clearPendingSelectionAutoFillPreview();
  }, [
    clearPendingSelectionAutoFillPreview,
    hasSelection,
    isCreatingSelection,
    pendingSelectionAutoFillPreview,
  ]);

  useEffect(() => {
    window.__gpuSelectionPipelineV2 = () => gpuSelectionPipelineV2Enabled;
    window.__gpuSelectionPipelineV2Set = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      setGpuSelectionPipelineV2Enabled(enabled);
      return true;
    };
    return () => {
      delete window.__gpuSelectionPipelineV2;
      delete window.__gpuSelectionPipelineV2Set;
    };
  }, [gpuSelectionPipelineV2Enabled]);

  useEffect(() => {
    window.__gpuTransformPipelineV1 = () => gpuTransformPipelineV1Enabled;
    window.__gpuTransformPipelineV1Set = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      setGpuTransformPipelineV1Enabled(enabled);
      return true;
    };
    window.__gpuTransformWarpV1 = () => gpuTransformWarpV1Enabled;
    window.__gpuTransformWarpV1Set = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      setGpuTransformWarpV1Enabled(enabled);
      return true;
    };
    window.__gpuTransformPipelineV1Metrics = () => {
      const metrics = gpuTransformMetricsRef.current;
      return {
        previewFrames: metrics.previewFrames,
        avgPreviewMs:
          metrics.previewFrames > 0 ? metrics.previewTotalMs / metrics.previewFrames : 0,
        commitCount: metrics.commitCount,
        avgCommitMs: metrics.commitCount > 0 ? metrics.commitTotalMs / metrics.commitCount : 0,
        fallbackCount: metrics.fallbackCount,
        lastFallbackReason: metrics.lastFallbackReason,
      };
    };
    return () => {
      delete window.__gpuTransformPipelineV1;
      delete window.__gpuTransformPipelineV1Set;
      delete window.__gpuTransformWarpV1;
      delete window.__gpuTransformWarpV1Set;
      delete window.__gpuTransformPipelineV1Metrics;
    };
  }, [gpuTransformPipelineV1Enabled, gpuTransformWarpV1Enabled]);

  useEffect(() => {
    window.__gpuTransformDiag = () => isGpuTransformDiagEnabled();
    window.__gpuTransformDiagSet = (enabled: boolean) => {
      if (typeof enabled !== 'boolean') return false;
      return setGpuTransformDiagEnabled(enabled);
    };
    window.__gpuTransformDiagEvents = () => getGpuTransformDiagEvents();
    window.__gpuTransformDiagSnapshot = () => getGpuTransformDiagSnapshot();
    window.__gpuTransformDiagReset = () => resetGpuTransformDiagEvents();
    return () => {
      delete window.__gpuTransformDiag;
      delete window.__gpuTransformDiagSet;
      delete window.__gpuTransformDiagEvents;
      delete window.__gpuTransformDiagSnapshot;
      delete window.__gpuTransformDiagReset;
    };
  }, []);

  useEffect(() => {
    pruneGpuStrokeHistory();
    const unsubscribe = useHistoryStore.subscribe(() => {
      pruneGpuStrokeHistory();
    });
    return () => {
      unsubscribe();
    };
  }, [pruneGpuStrokeHistory]);

  useEffect(() => {
    return () => {
      gpuStrokeHistoryStoreRef.current?.clear();
      gpuStrokeHistoryStoreRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!gpuHistoryEnabled && !isDrawingRef.current) {
      clearPendingGpuHistoryEntry();
    }
  }, [clearPendingGpuHistoryEntry, gpuHistoryEnabled]);

  useEffect(() => {
    const updateDevicePixelRatio = () => {
      const normalizedDpr = getSafeDevicePixelRatio(window);
      setDevicePixelRatio((prev) => {
        return Math.abs(prev - normalizedDpr) < 0.0001 ? prev : normalizedDpr;
      });
    };

    updateDevicePixelRatio();
    window.addEventListener('resize', updateDevicePixelRatio);
    window.visualViewport?.addEventListener('resize', updateDevicePixelRatio);

    return () => {
      window.removeEventListener('resize', updateDevicePixelRatio);
      window.visualViewport?.removeEventListener('resize', updateDevicePixelRatio);
    };
  }, []);

  // Tablet store: We use getState() directly in event handlers for real-time data
  // No need to subscribe to state changes here since we sync-read in handlers

  // Q1 Optimization: Use pointerrawupdate for lower-latency input (1-3ms improvement)
  useRawPointerInput({
    containerRef,
    canvasRef,
    isDrawingRef,
    usingRawInputRef,
    pointerIngressHandlerRef: rawPointerIngressHandlerRef,
    currentTool,
    strokeStateRef,
    pendingPointsRef,
    inputQueueRef,
    pointIndexRef,
    latencyProfiler: latencyProfilerRef.current,
    onPointBuffered: () => window.__strokeDiagnostics?.onPointBuffered(),
  });

  const isLineToolActive = currentTool === 'brush' || currentTool === 'eraser';

  const requestRender = useCallback(() => {
    needsRenderRef.current = true;
  }, []);

  useEffect(() => {
    layerRevisionMapRef.current = reconcileLayerRevisionMap(
      layerRevisionMapRef.current,
      layers.map((layer) => layer.id)
    );
  }, [layers]);

  const markLayerDirty = useCallback(
    (dirtyLayerIds?: string | string[]) => {
      const allLayerIds = layers.map((layer) => layer.id);
      const normalizedDirtyLayerIds =
        typeof dirtyLayerIds === 'string'
          ? [dirtyLayerIds]
          : Array.isArray(dirtyLayerIds)
            ? dirtyLayerIds
            : undefined;
      layerRevisionMapRef.current = bumpLayerRevisions({
        current: layerRevisionMapRef.current,
        allLayerIds,
        dirtyLayerIds: normalizedDirtyLayerIds,
      });
    },
    [layers]
  );

  const getLayerRevision = useCallback((layerId: string): number => {
    return layerRevisionMapRef.current.get(layerId) ?? 0;
  }, []);

  const getVisibleGpuRenderableLayers = useCallback((): GpuRenderableLayer[] => {
    return layers
      .filter((layer) => layer.visible)
      .map((layer) => ({
        id: layer.id,
        visible: layer.visible,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        revision: getLayerRevision(layer.id),
      }));
  }, [getLayerRevision, layers]);

  const trackPendingGpuCpuSyncTiles = useCallback(
    (layerId: string, tiles: Array<{ x: number; y: number }>) => {
      if (tiles.length === 0) return;
      let layerTiles = pendingGpuCpuSyncTilesRef.current.get(layerId);
      if (!layerTiles) {
        layerTiles = new Set<string>();
        pendingGpuCpuSyncTilesRef.current.set(layerId, layerTiles);
      }
      for (const tile of tiles) {
        layerTiles.add(tileCoordKey(tile.x, tile.y));
      }
    },
    []
  );

  const syncGpuLayerTilesToCpu = useCallback(
    async (layerId: string, tiles: Array<{ x: number; y: number }>): Promise<boolean> => {
      if (tiles.length === 0) return false;

      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return false;

      const layer = renderer.getLayer(layerId);
      if (!layer) return false;

      try {
        await gpuRenderer.readbackTilesToLayer({
          layerId,
          tiles,
          targetCtx: layer.ctx,
        });

        const trackedTileKeys = pendingGpuCpuSyncTilesRef.current.get(layerId);
        if (trackedTileKeys) {
          for (const tile of tiles) {
            trackedTileKeys.delete(tileCoordKey(tile.x, tile.y));
          }
          if (trackedTileKeys.size === 0) {
            pendingGpuCpuSyncTilesRef.current.delete(layerId);
          }
        }
        return true;
      } catch (error) {
        console.warn('[NoReadback] Failed to sync GPU tiles to CPU layer', { layerId, error });
        return false;
      }
    },
    []
  );

  const syncGpuLayerToCpu = useCallback(
    async (layerId: string): Promise<boolean> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return false;

      const layer = renderer.getLayer(layerId);
      if (!layer) return false;

      const trackedTileKeys = pendingGpuCpuSyncTilesRef.current.get(layerId);
      if (!trackedTileKeys || trackedTileKeys.size === 0) return false;

      const tiles = parseTrackedTileCoordKeys(trackedTileKeys);
      if (tiles.length === 0) {
        pendingGpuCpuSyncTilesRef.current.delete(layerId);
        return false;
      }
      return syncGpuLayerTilesToCpu(layerId, tiles);
    },
    [syncGpuLayerTilesToCpu]
  );

  const syncAllPendingGpuLayersToCpu = useCallback(async (): Promise<number> => {
    if (syncPendingGpuCpuPromiseRef.current) {
      return syncPendingGpuCpuPromiseRef.current;
    }
    const pending = (async (): Promise<number> => {
      const layerIds = Array.from(pendingGpuCpuSyncTilesRef.current.keys());
      if (layerIds.length === 0) return 0;
      let synced = 0;
      for (const layerId of layerIds) {
        if (await syncGpuLayerToCpu(layerId)) {
          synced += 1;
        }
      }
      return synced;
    })().finally(() => {
      if (syncPendingGpuCpuPromiseRef.current === pending) {
        syncPendingGpuCpuPromiseRef.current = null;
      }
    });
    syncPendingGpuCpuPromiseRef.current = pending;
    return pending;
  }, [syncGpuLayerToCpu]);

  const schedulePendingGpuCpuSync = useCallback(
    (layerId: string) => {
      pendingGpuCpuSyncLayerRef.current = layerId;
      if (pendingGpuCpuSyncRafRef.current !== null) return;

      const run = async () => {
        pendingGpuCpuSyncRafRef.current = null;
        const targetLayerId = pendingGpuCpuSyncLayerRef.current;
        if (!targetLayerId) return;

        if (isDrawingRef.current) {
          pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
            void run();
          });
          return;
        }

        await syncGpuLayerToCpu(targetLayerId);
        const stillPending = pendingGpuCpuSyncTilesRef.current.get(targetLayerId);
        if (stillPending && stillPending.size > 0) {
          pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
            void run();
          });
        }
      };

      pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
        void run();
      });
    },
    [syncGpuLayerToCpu]
  );

  useEffect(() => {
    return () => {
      if (pendingGpuCpuSyncRafRef.current !== null) {
        cancelAnimationFrame(pendingGpuCpuSyncRafRef.current);
        pendingGpuCpuSyncRafRef.current = null;
      }
    };
  }, []);

  const getGpuBrushNoReadbackPilot = useCallback((): boolean => {
    return gpuCommitCoordinatorRef.current?.getReadbackMode() === 'disabled';
  }, []);

  const setGpuCommitReadbackMode = useCallback(
    (mode: GpuBrushCommitReadbackMode): boolean => {
      const coordinator = gpuCommitCoordinatorRef.current;
      if (!coordinator) {
        return false;
      }
      coordinator.setReadbackMode(mode);
      if (mode === 'enabled') {
        void syncAllPendingGpuLayersToCpu();
      }
      return true;
    },
    [syncAllPendingGpuLayersToCpu]
  );

  const setGpuBrushNoReadbackPilot = useCallback(
    (enabled: boolean): boolean => {
      return setGpuCommitReadbackMode(enabled ? 'disabled' : 'enabled');
    },
    [setGpuCommitReadbackMode]
  );

  const {
    getGuideLine: getShiftLineGuide,
    getAnchorSample: getShiftLineAnchor,
    updateCursor: updateShiftLineCursor,
    constrainPoint: constrainShiftLinePoint,
    lockLine: lockShiftLine,
    onStrokeEnd: onShiftLineStrokeEnd,
  } = useShiftLineMode({
    enabled: isLineToolActive,
    mode: lineMode,
    onInvalidate: requestRender,
    focusContainerRef: containerRef,
  });

  const resolveGpuTilingPreviewEnabled = useCallback(
    (mode?: 'normal' | 'force'): boolean => {
      if (!gpuDisplayActive || !tilingEnabled || !tilingPreviewEnabled) return false;
      if (!gpuTilingPreviewRuntimeSupported) return false;
      if (mode === 'force') return true;
      const drawing = isDrawingRef.current;
      if (!drawing) return true;
      const effectiveMode = mode ?? 'normal';
      if (effectiveMode !== 'normal') return false;
      return !tilingPreviewStrokeEndOnlyRef.current;
    },
    [gpuDisplayActive, gpuTilingPreviewRuntimeSupported, tilingEnabled, tilingPreviewEnabled]
  );

  // Composite all layers and render to display canvas
  const compositeAndRender = useCallback(
    (options?: CompositeRenderOptions) => {
      const canvas = canvasRef.current;
      const renderer = layerRendererRef.current;

      if (!canvas || !renderer) return;

      try {
        // Ensure display canvas buffer matches document size (needed for immediate resize/undo/redo)
        const { width: docWidth, height: docHeight } = useDocumentStore.getState();
        if (canvas.width !== docWidth) canvas.width = docWidth;
        if (canvas.height !== docHeight) canvas.height = docHeight;
        const gpuTilingPreviewDisplayActive =
          gpuDisplayActive &&
          tilingEnabled &&
          tilingPreviewEnabled &&
          gpuTilingPreviewRuntimeSupported;
        const gpuCanvasTargetWidth = gpuTilingPreviewDisplayActive
          ? Math.max(1, docWidth * 3)
          : docWidth;
        const gpuCanvasTargetHeight = gpuTilingPreviewDisplayActive
          ? Math.max(1, docHeight * 3)
          : docHeight;
        const gpuCanvas = gpuCanvasRef.current;
        if (gpuCanvas) {
          if (gpuCanvas.width !== gpuCanvasTargetWidth) gpuCanvas.width = gpuCanvasTargetWidth;
          if (gpuCanvas.height !== gpuCanvasTargetHeight) gpuCanvas.height = gpuCanvasTargetHeight;
        }
        gpuRendererRef.current?.setPresentationSize(gpuCanvasTargetWidth, gpuCanvasTargetHeight);

        const clipRect = options?.clipRect ?? null;
        const movePreview = options?.movePreview ?? null;
        const normalizedRegion = clipRect
          ? (() => {
              const x = Math.max(0, Math.floor(clipRect.left));
              const y = Math.max(0, Math.floor(clipRect.top));
              const right = Math.min(docWidth, Math.ceil(clipRect.right));
              const bottom = Math.min(docHeight, Math.ceil(clipRect.bottom));
              const width = right - x;
              const height = bottom - y;
              if (width <= 0 || height <= 0) return null;
              return { x, y, width, height };
            })()
          : null;
        const normalizedMovePreviewRect = movePreview?.dirtyRect
          ? (() => {
              const x = Math.max(0, Math.floor(movePreview.dirtyRect.left));
              const y = Math.max(0, Math.floor(movePreview.dirtyRect.top));
              const right = Math.min(docWidth, Math.ceil(movePreview.dirtyRect.right));
              const bottom = Math.min(docHeight, Math.ceil(movePreview.dirtyRect.bottom));
              if (right <= x || bottom <= y) return null;
              return { left: x, top: y, right, bottom };
            })()
          : null;

        const useGpuPath =
          gpuDisplayActive &&
          !!gpuRendererRef.current &&
          !options?.forceCpu &&
          (normalizedRegion === null || !!movePreview);
        if (isGpuTransformDiagEnabled()) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:decision', {
            useGpuPath,
            gpuDisplayActive,
            hasGpuRenderer: !!gpuRendererRef.current,
            forceCpu: options?.forceCpu === true,
            hasNormalizedRegion: normalizedRegion !== null,
            hasMovePreview: !!movePreview,
            hasTransformPreview: !!activeGpuTransformPreviewRef.current,
          });
        }
        const gpuTilingPreviewEnabled = resolveGpuTilingPreviewEnabled(options?.tilingPreviewMode);
        if (useGpuPath) {
          const gpuRenderer = gpuRendererRef.current;
          if (!gpuRenderer) return;
          const visibleGpuLayers = getVisibleGpuRenderableLayers();
          const activeTransformPreview = movePreview ? null : activeGpuTransformPreviewRef.current;
          const transformPreviewCandidate = activeTransformPreview?.transforms[0] ?? null;
          const canRenderTransformPreview =
            !!activeTransformPreview &&
            activeTransformPreview.transforms.length === 1 &&
            !!activeTransformPreview.activeLayerId &&
            !!transformPreviewCandidate &&
            transformPreviewCandidate.layerId === activeTransformPreview.activeLayerId &&
            !!transformPreviewCandidate.baseLayerCanvas;
          if (activeTransformPreview && !canRenderTransformPreview) {
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-skip', {
              activeLayerId: activeTransformPreview.activeLayerId,
              transformCount: activeTransformPreview.transforms.length,
              hasTransform: !!transformPreviewCandidate,
              transformLayerId: transformPreviewCandidate?.layerId ?? null,
              hasBaseLayerCanvas: !!transformPreviewCandidate?.baseLayerCanvas,
            });
          }
          if (canRenderTransformPreview && transformPreviewCandidate) {
            const transform = transformPreviewCandidate;
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-hit', {
              layerId: transform.layerId,
              quality: transform.quality,
              dirtyRect: transform.dirtyRect,
            });
            for (const visibleLayer of visibleGpuLayers) {
              if (visibleLayer.id === transform.layerId) {
                gpuRenderer.syncLayerTilesFromCanvas(
                  visibleLayer.id,
                  transform.baseLayerCanvas!,
                  resolveTileCoordsForRectWithFallback(
                    transform.dirtyRect,
                    docWidth,
                    docHeight,
                    GPU_TILE_SIZE
                  )
                );
                continue;
              }
              const sourceLayer = renderer.getLayer(visibleLayer.id);
              if (!sourceLayer) continue;
              gpuRenderer.syncLayerFromCanvas(
                visibleLayer.id,
                sourceLayer.canvas,
                visibleLayer.revision
              );
            }
            pendingMovePreviewRestoreRef.current = null;
            gpuRenderer.renderLayerStackFrameWithTransformPreview({
              layers: visibleGpuLayers,
              activeLayerId: transform.layerId,
              transforms: activeTransformPreview.transforms,
              tilingPreviewEnabled: gpuTilingPreviewEnabled,
            });
            const ctx = canvas.getContext('2d');
            if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
            gpuCanvasClearedForCpuRef.current = false;
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-rendered', {
              layerId: transform.layerId,
            });
            return;
          }
          logGpuTransformDiag('Canvas', 'compositeAndRender:move-preview-path', {
            hasMovePreview: !!movePreview,
            pendingRestoreLayerId: pendingMovePreviewRestoreRef.current?.layerId ?? null,
          });
          pendingMovePreviewRestoreRef.current = runGpuMovePreviewFrame({
            gpuRenderer,
            visibleLayers: visibleGpuLayers,
            movePreview: movePreview
              ? {
                  layerId: movePreview.layerId,
                  canvas: movePreview.canvas,
                  dirtyRect: normalizedMovePreviewRect,
                }
              : null,
            pendingRestore: pendingMovePreviewRestoreRef.current,
            getLayerCanvas: (layerId: string) => renderer.getLayer(layerId)?.canvas ?? null,
            width: docWidth,
            height: docHeight,
            tileSize: GPU_TILE_SIZE,
            onRender: (layers) => {
              gpuRenderer.renderLayerStackFrame({
                layers,
                activeLayerId,
                scratchTexture: null,
                strokeOpacity: 1,
                compositeMode: 'paint',
                renderScale: getGpuRenderScale(),
                tilingPreview: gpuTilingPreviewEnabled ? { enabled: true } : null,
              });
            },
          });
          const ctx = canvas.getContext('2d');
          if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
          gpuCanvasClearedForCpuRef.current = false;
          logGpuTransformDiag('Canvas', 'compositeAndRender:move-preview-rendered', {
            restoreLayerId: pendingMovePreviewRestoreRef.current?.layerId ?? null,
          });
          return;
        }

        if (activeGpuTransformPreviewRef.current) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-path-with-transform-preview', {
            gpuDisplayActive,
            forceCpu: options?.forceCpu === true,
            hasNormalizedRegion: normalizedRegion !== null,
            hasMovePreview: !!movePreview,
          });
        }
        if (gpuDisplayActive && gpuRendererRef.current && !gpuCanvasClearedForCpuRef.current) {
          gpuRendererRef.current.renderLayerStackFrame({
            layers: [],
            activeLayerId: null,
            scratchTexture: null,
            strokeOpacity: 1,
            compositeMode: 'paint',
            renderScale: 1,
            tilingPreview: null,
          });
          gpuCanvasClearedForCpuRef.current = true;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const movePreviewSource: LayerMovePreview | undefined = movePreview
          ? {
              activeLayerId: movePreview.layerId,
              canvas: movePreview.canvas,
            }
          : undefined;
        const compositeCanvas = renderer.composite(
          undefined,
          normalizedRegion ?? undefined,
          movePreviewSource
        );
        if (normalizedRegion) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-region', normalizedRegion);
          ctx.clearRect(
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height
          );
          ctx.drawImage(
            compositeCanvas,
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height,
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height
          );
          return;
        }

        logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-full');
        ctx.clearRect(0, 0, docWidth, docHeight);
        ctx.drawImage(compositeCanvas, 0, 0);
      } finally {
        if (!gpuDisplayActive && options?.skipTilingPreviewRefresh !== true) {
          requestTilingPreviewRefreshRef.current('normal');
        }
      }
    },
    [
      activeLayerId,
      getGpuRenderScale,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuTilingPreviewRuntimeSupported,
      resolveGpuTilingPreviewEnabled,
      tilingEnabled,
      tilingPreviewEnabled,
    ]
  );

  const beginGpuStrokeHistory = useCallback(
    (layerId: string): { entryId: string; snapshotMode: 'cpu' | 'gpu' } | null => {
      if (!gpuHistoryEnabled) {
        clearPendingGpuHistoryEntry();
        return null;
      }

      const historyStore = gpuStrokeHistoryStoreRef.current;
      if (!historyStore) {
        clearPendingGpuHistoryEntry();
        return null;
      }

      const entryId = createHistoryEntryId();
      const snapshotMode = historyStore.beginStroke(entryId, layerId);
      pendingGpuHistoryEntryIdRef.current = snapshotMode === 'gpu' ? entryId : null;
      return { entryId, snapshotMode };
    },
    [clearPendingGpuHistoryEntry, gpuHistoryEnabled]
  );

  const applyGpuStrokeHistory = useCallback(
    async (entryId: string, direction: 'undo' | 'redo', layerId: string): Promise<boolean> => {
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const gpuRenderer = gpuRendererRef.current;
      if (!historyStore || !gpuRenderer) return false;

      const applyPayload = historyStore.apply(entryId, direction);
      if (!applyPayload || applyPayload.layerId !== layerId) {
        return false;
      }

      try {
        const appliedTiles = gpuRenderer.applyHistoryTiles({
          layerId: applyPayload.layerId,
          tiles: applyPayload.tiles,
        });
        if (appliedTiles.length === 0) return false;

        await syncGpuLayerTilesToCpu(applyPayload.layerId, appliedTiles);
        return true;
      } catch (error) {
        console.warn('[GpuStrokeHistory] Failed to apply history snapshot', {
          entryId,
          direction,
          layerId,
          error,
        });
        return false;
      }
    },
    [syncGpuLayerTilesToCpu]
  );

  const {
    updateThumbnail,
    captureBeforeImage,
    getCapturedStrokeHistoryMeta,
    saveStrokeToHistory,
    discardCapturedStrokeHistory,
    fillActiveLayer,
    applySelectionAutoFillToActiveLayer,
    applyGradientToActiveLayer,
    handleClearSelection,
    handleUndo,
    handleRedo,
    jumpToHistoryIndex,
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyActiveLayerImage,
    handlePasteImageAsNewLayer,
    handleImportImageFiles,
    handlePreviewLayerBlendMode,
    handleClearLayerBlendModePreview,
    handleSetLayerOpacity,
    handleSetLayerBlendMode,
    handleDuplicateActiveLayer,
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers,
    handleMergeAllLayers,
    handleResizeCanvas,
  } = useLayerOperations({
    layerRendererRef,
    activeLayerId,
    layers,
    width,
    height,
    compositeAndRender,
    markLayerDirty,
    syncGpuLayerForHistory: syncGpuLayerToCpu,
    gpuHistoryEnabled,
    beginGpuStrokeHistory,
    applyGpuStrokeHistory,
    applyGpuSelectionFillToActiveLayer: async (params) => {
      const commit = commitSelectionFillGpuRef.current;
      if (!commit) return false;
      return commit(params);
    },
    onBeforeCanvasMutation,
  });

  const handleUndoWithTransform = useCallback(() => {
    if (transformUndoRef.current()) return;
    handleUndo();
  }, [handleUndo]);

  const handleRedoWithTransform = useCallback(() => {
    if (transformRedoRef.current()) return;
    handleRedo();
  }, [handleRedo]);

  const handleGpuTransformFallback = useCallback((reason: string, error?: unknown): void => {
    logGpuTransformDiag('Canvas', 'handleGpuTransformFallback', {
      reason,
      hasError: error !== undefined,
      errorName: error instanceof Error ? error.name : undefined,
      errorMessage: error instanceof Error ? error.message : undefined,
    });
    activeGpuTransformPreviewRef.current = null;
    const metrics = gpuTransformMetricsRef.current;
    metrics.fallbackCount += 1;
    metrics.lastFallbackReason = reason;
    if (error !== undefined) {
      console.warn('[TransformGpuFallback]', { reason, error });
    } else {
      console.warn('[TransformGpuFallback]', { reason });
    }
  }, []);

  const resolveTransformDirtyTiles = useCallback(
    (dirtyRect: Rect | null | undefined, sourceEdgePaddingPx?: number) => {
      return resolveTileCoordsForRectWithFallback(
        inflateTransformDirtyRect(dirtyRect, sourceEdgePaddingPx),
        width,
        height,
        GPU_TILE_SIZE
      );
    },
    [height, width]
  );

  const renderGpuTransformPreview = useCallback(
    (payload: FreeTransformGpuPreviewPayload): boolean => {
      const fail = (reason: string): false => {
        logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:fail', {
          reason,
          activeLayerId: payload.activeLayerId,
          transformCount: payload.transforms.length,
        });
        return false;
      };
      logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:start', {
        activeLayerId: payload.activeLayerId,
        transformCount: payload.transforms.length,
      });
      if (!gpuDisplayActive || !gpuTransformPipelineV1Enabled) {
        return fail('pipeline-gate-disabled');
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return fail('renderer-unavailable');
      if (payload.transforms.length !== 1) return fail('unsupported-transform-count');

      const transform = payload.transforms[0];
      if (!transform) return fail('missing-transform');
      if (!transform.baseLayerCanvas) return fail('missing-base-layer-canvas');
      if (payload.activeLayerId !== transform.layerId) return fail('active-layer-mismatch');

      const startMs = performance.now();
      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          if (visibleLayer.id === transform.layerId) {
            gpuRenderer.syncLayerTilesFromCanvas(
              visibleLayer.id,
              transform.baseLayerCanvas,
              resolveTransformDirtyTiles(transform.dirtyRect, transform.sourceEdgePaddingPx)
            );
            continue;
          }
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }

        gpuRenderer.renderLayerStackFrameWithTransformPreview({
          layers: visibleGpuLayers,
          activeLayerId: transform.layerId,
          transforms: payload.transforms,
          tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        });
        activeGpuTransformPreviewRef.current = payload;
        const ctx = canvasRef.current?.getContext('2d');
        ctx?.clearRect(0, 0, width, height);
        gpuCanvasClearedForCpuRef.current = false;

        const metrics = gpuTransformMetricsRef.current;
        metrics.previewFrames += 1;
        metrics.previewTotalMs += performance.now() - startMs;
        logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:success', {
          layerId: transform.layerId,
          quality: transform.quality,
          dirtyRect: transform.dirtyRect,
          durationMs: performance.now() - startMs,
        });
        return true;
      } catch (error) {
        console.warn('[TransformGpuPreview] Failed to render preview', error);
        logGpuTransformDiag('Canvas', 'renderGpuTransformPreview:exception', {
          layerId: transform.layerId,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    [
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuTransformPipelineV1Enabled,
      height,
      resolveGpuTilingPreviewEnabled,
      resolveTransformDirtyTiles,
      width,
    ]
  );

  const clearGpuTransformPreview = useCallback(
    (sourceIds?: readonly string[], reason: string = 'unspecified') => {
      logGpuTransformDiag('Canvas', 'clearGpuTransformPreview', {
        reason,
        sourceIdCount: sourceIds?.length ?? 0,
        hadActivePreview: !!activeGpuTransformPreviewRef.current,
      });
      const gpuRenderer = gpuRendererRef.current;
      if (gpuRenderer) {
        gpuRenderer.releaseTransformSources(sourceIds);
      }
      activeGpuTransformPreviewRef.current = null;
    },
    []
  );

  const commitGpuTransformWithReadback = useCallback(
    async (params: FreeTransformGpuCommitPayload): Promise<boolean> => {
      const fail = (reason: string): false => {
        logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:fail', {
          reason,
          layerId: params.layerId,
        });
        return false;
      };
      logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:start', {
        layerId: params.layerId,
        dirtyRect: params.transform.dirtyRect,
      });
      if (!gpuDisplayActive || !gpuTransformPipelineV1Enabled) {
        return fail('pipeline-gate-disabled');
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return fail('renderer-unavailable');
      const layerState = layers.find((layer) => layer.id === params.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return fail('target-layer-not-editable');
      }
      const layer = renderer.getLayer(params.layerId);
      if (!layer) return fail('layer-missing-in-renderer');

      const startMs = performance.now();
      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          if (visibleLayer.id === params.layerId) {
            gpuRenderer.syncLayerTilesFromCanvas(
              visibleLayer.id,
              params.baseLayerCanvas,
              resolveTransformDirtyTiles(
                params.transform.dirtyRect,
                params.transform.sourceEdgePaddingPx
              )
            );
            continue;
          }
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }

        const committedTiles = gpuRenderer.commitTransform({
          layerId: params.layerId,
          transform: params.transform,
          baseLayerCanvas: params.baseLayerCanvas,
        });
        if (committedTiles.length <= 0) return fail('no-tiles-committed');

        await gpuRenderer.readbackTilesToLayer({
          layerId: params.layerId,
          tiles: committedTiles,
          targetCtx: layer.ctx,
        });

        markLayerDirty(params.layerId);
        compositeAndRender();

        const metrics = gpuTransformMetricsRef.current;
        metrics.commitCount += 1;
        metrics.commitTotalMs += performance.now() - startMs;
        logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:success', {
          layerId: params.layerId,
          committedTiles: committedTiles.length,
          durationMs: performance.now() - startMs,
        });
        return true;
      } catch (error) {
        console.warn('[TransformGpuCommit] Failed to commit transform', {
          layerId: params.layerId,
          error,
        });
        logGpuTransformDiag('Canvas', 'commitGpuTransformWithReadback:exception', {
          layerId: params.layerId,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    [
      compositeAndRender,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuTransformPipelineV1Enabled,
      layers,
      markLayerDirty,
      resolveTransformDirtyTiles,
    ]
  );

  const transformGpuSelectionMask = useCallback(
    (params: {
      selectionMask: ImageData;
      transform: FreeTransformGpuCommitPayload['transform'];
    }): ImageData | null => {
      if (!gpuDisplayActive || !gpuTransformPipelineV1Enabled) return null;
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer) return null;
      try {
        return gpuRenderer.transformSelectionMask(params);
      } catch (error) {
        logGpuTransformDiag('Canvas', 'transformGpuSelectionMask:exception', {
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
    [gpuDisplayActive, gpuTransformPipelineV1Enabled]
  );

  const setTransformToolbarSnapshot = useTransformToolbarStore((s) => s.setSnapshot);
  const setTransformToolbarHandlers = useTransformToolbarStore((s) => s.setHandlers);
  const resetTransformToolbar = useTransformToolbarStore((s) => s.reset);

  const freeTransform = useFreeTransformTool({
    currentTool,
    setTool,
    activeLayerId,
    selectedLayerIds,
    layers,
    width,
    height,
    scale: displayScale,
    layerRendererRef,
    gpuDisplayActive,
    onBeforeCanvasMutation,
    compositeAndRender,
    markLayerDirty,
    updateThumbnail,
    gpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    renderGpuTransformPreview,
    commitGpuTransform: commitGpuTransformWithReadback,
    clearGpuTransformPreview,
    transformGpuSelectionMask,
    onGpuTransformFallback: handleGpuTransformFallback,
  });

  useEffect(() => {
    openFreeTransformRef.current = () => {
      freeTransform.openSession();
    };
  }, [freeTransform]);

  useEffect(() => {
    transformUndoRef.current = () => {
      if (!freeTransform.isActive) return false;
      return freeTransform.handleLocalUndo();
    };
    transformRedoRef.current = () => {
      if (!freeTransform.isActive) return false;
      return freeTransform.handleLocalRedo();
    };
  }, [freeTransform]);

  useEffect(() => {
    setTransformToolbarHandlers({
      onUndoLocal: freeTransform.handleLocalUndo,
      onRedoLocal: freeTransform.handleLocalRedo,
      onSetModeLock: freeTransform.setModeLock,
      onSetLinkEnabled: freeTransform.setLinkEnabled,
      onUpdateProperties: freeTransform.updateProperties,
      onCommit: () => {
        void freeTransform.commitSession({ restorePreviousTool: true });
      },
      onCancel: () => {
        freeTransform.cancelSession({ restorePreviousTool: true });
      },
    });
  }, [
    freeTransform,
    freeTransform.cancelSession,
    freeTransform.commitSession,
    freeTransform.handleLocalRedo,
    freeTransform.handleLocalUndo,
    freeTransform.setLinkEnabled,
    freeTransform.setModeLock,
    freeTransform.updateProperties,
    setTransformToolbarHandlers,
  ]);

  useEffect(() => {
    window.__canvasOpenFreeTransform = () => freeTransform.openSession();
    return () => {
      delete window.__canvasOpenFreeTransform;
    };
  }, [freeTransform]);

  useEffect(() => {
    window.__canvasCommitTransformBeforeLayerSwitch = async (_nextLayerId: string) => {
      if (!freeTransform.isActive) return true;
      return freeTransform.commitSession({ restorePreviousTool: true });
    };
    return () => {
      delete window.__canvasCommitTransformBeforeLayerSwitch;
    };
  }, [freeTransform, freeTransform.commitSession, freeTransform.isActive]);

  useEffect(() => {
    setTransformToolbarSnapshot({
      isActive: freeTransform.isActive,
      modeLock: freeTransform.session?.modeLock ?? 'auto',
      linkEnabled: freeTransform.session?.linkEnabled ?? true,
      displayBounds: freeTransform.displayBounds
        ? {
            x: freeTransform.displayBounds.x,
            y: freeTransform.displayBounds.y,
            width: freeTransform.displayBounds.width,
            height: freeTransform.displayBounds.height,
          }
        : null,
      displayAngleDeg: freeTransform.displayAngleDeg,
      canLocalUndo: freeTransform.canLocalUndo,
      canLocalRedo: freeTransform.canLocalRedo,
    });
  }, [
    freeTransform.canLocalRedo,
    freeTransform.canLocalUndo,
    freeTransform.displayAngleDeg,
    freeTransform.displayBounds,
    freeTransform.isActive,
    freeTransform.session,
    setTransformToolbarSnapshot,
  ]);

  useEffect(() => {
    if (!freeTransform.isActive) {
      if (activeGpuTransformPreviewRef.current) {
        logGpuTransformDiag('Canvas', 'clear-active-transform-preview:on-transform-inactive');
      }
      activeGpuTransformPreviewRef.current = null;
    }
  }, [freeTransform.isActive]);

  useEffect(() => {
    return () => {
      resetTransformToolbar();
    };
  }, [resetTransformToolbar]);

  const {
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
    finalizeFloatingSelectionSession,
    hasFloatingSelectionSession,
  } = useMoveTool({
    layerRendererRef,
    currentTool,
    layers,
    activeLayerId,
    width,
    height,
    setActiveLayer,
    syncAllPendingGpuLayersToCpu,
    captureBeforeImage,
    saveStrokeToHistory,
    markLayerDirty,
    compositeAndRender,
    updateThumbnail,
    getVisibleCanvasRect: () => {
      const container = containerRef.current;
      if (!container || displayScale <= 0) return null;
      const rect = container.getBoundingClientRect();
      const left = Math.max(0, -offsetX / displayScale);
      const top = Math.max(0, -offsetY / displayScale);
      const right = Math.min(width, (rect.width - offsetX) / displayScale);
      const bottom = Math.min(height, (rect.height - offsetY) / displayScale);
      if (left >= right || top >= bottom) return null;
      return { left, top, right, bottom };
    },
  });
  finalizeFloatingSelectionSessionRef.current = finalizeFloatingSelectionSession;
  hasFloatingSelectionSessionRef.current = hasFloatingSelectionSession;
  const observedFloatingSessionLayerRef = useRef<string | null>(null);
  const observedFloatingSessionSizeRef = useRef<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const previousLayerId = observedFloatingSessionLayerRef.current;
    if (previousLayerId === null) {
      observedFloatingSessionLayerRef.current = activeLayerId;
      return;
    }
    if (previousLayerId !== activeLayerId && hasFloatingSelectionSessionRef.current()) {
      finalizeFloatingSelectionSessionRef.current('active-layer-changed');
    }
    observedFloatingSessionLayerRef.current = activeLayerId;
  }, [activeLayerId]);

  useEffect(() => {
    const previousSize = observedFloatingSessionSizeRef.current;
    if (!previousSize) {
      observedFloatingSessionSizeRef.current = { width, height };
      return;
    }
    const didSizeChange = previousSize.width !== width || previousSize.height !== height;
    if (didSizeChange && hasFloatingSelectionSessionStore()) {
      invalidateFloatingSelectionSession('canvas-size-changed');
    }
    observedFloatingSessionSizeRef.current = { width, height };
  }, [height, width]);

  const handleSelectionCommitted = useCallback(
    async ({
      before,
      after,
      mode: _mode,
    }: {
      before: SelectionSnapshot;
      after: SelectionSnapshot;
      mode: SelectionMode;
    }): Promise<boolean> => {
      if (!selectionAutoFillEnabled) return false;
      try {
        const applied = await applySelectionAutoFillToActiveLayer({
          color: brushColor,
          opacity: selectionAutoFillOpacity,
          selectionBefore: before,
          selectionAfter: after,
          beforeComposite: () => {
            flushSync(() => {
              clearPendingSelectionAutoFillPreview();
            });
          },
        });
        if (!applied) {
          console.error('[GPU_SELECTION_FILL_FAILED]', {
            layerId: activeLayerId,
            reason: 'auto-fill returned false',
          });
        }
        return applied;
      } finally {
        clearPendingSelectionAutoFillPreview();
      }
    },
    [
      activeLayerId,
      applySelectionAutoFillToActiveLayer,
      brushColor,
      clearPendingSelectionAutoFillPreview,
      selectionAutoFillEnabled,
      selectionAutoFillOpacity,
    ]
  );

  // Selection handler for rect select and lasso tools
  const {
    handleSelectionPointerDown,
    handleSelectionPointerMove,
    handleSelectionPointerUp,
    handleSelectionDoubleClick: _handleSelectionDoubleClick,
    isSelectionToolActive,
  } = useSelectionHandler({
    currentTool,
    scale,
    onBeforeSelectionMutation,
    onSelectionCommitStart: selectionAutoFillEnabled
      ? ({ path }) => {
          latchPendingSelectionAutoFillPreview(path);
        }
      : undefined,
    onSelectionCommitted: selectionAutoFillEnabled ? handleSelectionCommitted : undefined,
  });

  const renderGpuFrame = useCallback(
    (showScratch: boolean) => {
      if (activeGpuTransformPreviewRef.current) {
        logGpuTransformDiag('Canvas', 'renderGpuFrame:while-transform-preview-active', {
          showScratch,
          transformLayerId: activeGpuTransformPreviewRef.current.activeLayerId,
          transformCount: activeGpuTransformPreviewRef.current.transforms.length,
        });
        if (!showScratch) {
          logGpuTransformDiag('Canvas', 'renderGpuFrame:redirect-composite-transform-preview', {
            transformLayerId: activeGpuTransformPreviewRef.current.activeLayerId,
          });
          compositeAndRender();
          return;
        }
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return;

      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        gpuRenderer.syncLayerFromCanvas(visibleLayer.id, layer.canvas, visibleLayer.revision);
      }

      const scratchHandle = showScratch ? getScratchHandle() : null;
      const strokeOpacity = showScratch ? getPreviewOpacity() : 1;
      const strokeCompositeMode = showScratch ? getPreviewCompositeMode() : 'paint';
      const gpuTilingPreviewEnabled = resolveGpuTilingPreviewEnabled('normal');
      const frameStartMs =
        gpuDisplayActive && tilingEnabled && tilingPreviewEnabled ? performance.now() : 0;

      gpuRenderer.renderLayerStackFrame({
        layers: visibleGpuLayers,
        activeLayerId,
        scratchTexture: showScratch ? (scratchHandle?.texture ?? null) : null,
        strokeOpacity: showScratch ? strokeOpacity : 1,
        compositeMode: showScratch ? strokeCompositeMode : 'paint',
        renderScale: showScratch ? (scratchHandle?.renderScale ?? getGpuRenderScale()) : 1,
        tilingPreview: gpuTilingPreviewEnabled ? { enabled: true } : null,
      });
      if (frameStartMs > 0 && isDrawingRef.current && showScratch) {
        const frameMs = performance.now() - frameStartMs;
        if (gpuTilingPreviewEnabled && frameMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
          tilingPreviewOverBudgetStreakRef.current += 1;
        } else if (gpuTilingPreviewEnabled) {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
          tilingPreviewStrokeEndOnlyRef.current = true;
        }
      }
    },
    [
      activeLayerId,
      getScratchHandle,
      getPreviewOpacity,
      getPreviewCompositeMode,
      getGpuRenderScale,
      getVisibleGpuRenderableLayers,
      compositeAndRender,
      gpuDisplayActive,
      resolveGpuTilingPreviewEnabled,
      tilingEnabled,
      tilingPreviewEnabled,
    ]
  );

  const commitStrokeGpu = useCallback(async (): Promise<GpuStrokeCommitResult> => {
    const coordinator = gpuCommitCoordinatorRef.current;
    if (!coordinator) {
      clearPendingGpuHistoryEntry();
      return {
        committed: false,
        dirtyRect: null,
        dirtyTiles: [],
        timings: { prepareMs: 0, commitMs: 0, readbackMs: 0 },
      };
    }
    const historyStore = gpuStrokeHistoryStoreRef.current;
    const historyEntryId = pendingGpuHistoryEntryIdRef.current;
    const commitOptions =
      historyStore && historyEntryId
        ? {
            historyEntryId,
            historyStore,
          }
        : undefined;

    let result: GpuStrokeCommitResult;
    try {
      result = await coordinator.commit(activeLayerId, commitOptions);
    } finally {
      clearPendingGpuHistoryEntry();
    }
    if (
      activeLayerId &&
      result.dirtyTiles.length > 0 &&
      coordinator.getReadbackMode() === 'disabled'
    ) {
      trackPendingGpuCpuSyncTiles(activeLayerId, result.dirtyTiles);
      schedulePendingGpuCpuSync(activeLayerId);
    }
    return result;
  }, [
    activeLayerId,
    clearPendingGpuHistoryEntry,
    trackPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
  ]);

  const commitSelectionFillGpu = useCallback(
    async (params: ApplyGpuSelectionFillToActiveLayerParams): Promise<boolean> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      const fail = (message: string, extra?: Record<string, unknown>): false => {
        if (extra) {
          console.warn(`[SelectionAutoFillGpu] ${message}`, extra);
        } else {
          console.warn(`[SelectionAutoFillGpu] ${message}`);
        }
        return false;
      };
      if (!gpuRenderer || !renderer) return fail('GPU renderer unavailable');

      const layerState = layers.find((layer) => layer.id === params.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return fail('target layer is not editable', {
          layerId: params.layerId,
          layerLocked: layerState?.locked ?? null,
          layerVisible: layerState?.visible ?? null,
        });
      }

      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) {
        return fail('selection mask is still pending', {
          layerId: params.layerId,
        });
      }
      if (!selectionState.hasSelection || !selectionState.selectionMask) {
        return fail('selection mask is missing', {
          layerId: params.layerId,
          hasSelection: selectionState.hasSelection,
        });
      }

      const layer = renderer.getLayer(params.layerId);
      if (!layer) {
        return fail('target layer missing in renderer', {
          layerId: params.layerId,
        });
      }

      const historyStore = gpuStrokeHistoryStoreRef.current;
      const historyEntryId =
        params.historyMeta?.snapshotMode === 'gpu' ? params.historyMeta.entryId : null;
      const finalizeHistory = () => {
        if (historyStore && historyEntryId) {
          historyStore.finalizeStroke(historyEntryId);
        }
      };

      try {
        // Ensure this commit uses the exact selection snapshot passed from commit workflow.
        gpuRenderer.setSelectionMask(params.selectionMask);

        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }

        const committedTiles = gpuRenderer.commitSelectionFill({
          layerId: params.layerId,
          fill: {
            color: params.color,
            opacity: params.opacity,
            dirtyRect: params.dirtyRect,
          },
          baseLayerCanvas: layer.canvas,
          historyCapture:
            historyStore && historyEntryId
              ? {
                  entryId: historyEntryId,
                  store: historyStore,
                }
              : undefined,
        });
        if (committedTiles.length === 0) {
          return fail('no tiles committed', {
            layerId: params.layerId,
            dirtyRect: params.dirtyRect,
          });
        }

        // Selection auto-fill needs immediate CPU canvas coherence for composite/thumbnail/history UX.
        // Always read back committed tiles here to avoid stale CPU data clobbering GPU results.
        const synced = await syncGpuLayerTilesToCpu(params.layerId, committedTiles);
        if (!synced) {
          return fail('readback sync failed after commit', {
            layerId: params.layerId,
            committedTileCount: committedTiles.length,
          });
        }
        return true;
      } catch (error) {
        return fail('Failed to commit GPU selection fill', {
          layerId: params.layerId,
          error,
        });
      } finally {
        finalizeHistory();
      }
    },
    [getVisibleGpuRenderableLayers, layers, syncGpuLayerTilesToCpu]
  );
  commitSelectionFillGpuRef.current = commitSelectionFillGpu;

  const commitGradientGpu = useCallback(
    async (
      params: ApplyGradientToActiveLayerParams & { layerId: string; dirtyRect: Rect | null }
    ): Promise<boolean> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return false;
      const layerState = layers.find((layer) => layer.id === params.layerId);
      if (!layerState || layerState.locked || !layerState.visible) return false;

      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) return false;
      if (selectionState.hasSelection && !selectionState.selectionMask) return false;

      const layer = renderer.getLayer(params.layerId);
      if (!layer) return false;

      onBeforeCanvasMutation?.();
      await captureBeforeImage(true, true);

      const historyStore = gpuStrokeHistoryStoreRef.current;
      const capturedHistoryMeta = getCapturedStrokeHistoryMeta();
      if (!capturedHistoryMeta || capturedHistoryMeta.layerId !== params.layerId) {
        discardCapturedStrokeHistory();
        return false;
      }
      const historyEntryId =
        capturedHistoryMeta.snapshotMode === 'gpu' ? capturedHistoryMeta.entryId : null;
      const readbackMode = gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';
      const finalizeHistory = () => {
        if (historyStore && historyEntryId) {
          historyStore.finalizeStroke(historyEntryId);
        }
      };

      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }

        const gradientParams: GpuGradientRenderParams = {
          shape: params.shape,
          colorStops: params.colorStops,
          opacityStops: params.opacityStops,
          blendMode: params.blendMode,
          opacity: params.opacity,
          reverse: params.reverse,
          dither: params.dither,
          transparency: params.transparency,
          foregroundColor: params.foregroundColor,
          backgroundColor: params.backgroundColor,
          start: params.start,
          end: params.end,
          dirtyRect: params.dirtyRect,
        };

        const committedTiles = gpuRenderer.commitGradient({
          layerId: params.layerId,
          gradient: gradientParams,
          baseLayerCanvas: layer.canvas,
          historyCapture:
            historyStore && historyEntryId
              ? {
                  entryId: historyEntryId,
                  store: historyStore,
                }
              : undefined,
        });

        if (committedTiles.length === 0) {
          discardCapturedStrokeHistory();
          return false;
        }

        if (readbackMode === 'enabled') {
          await gpuRenderer.readbackTilesToLayer({
            layerId: params.layerId,
            tiles: committedTiles,
            targetCtx: layer.ctx,
          });
        } else {
          trackPendingGpuCpuSyncTiles(params.layerId, committedTiles);
          schedulePendingGpuCpuSync(params.layerId);
        }

        saveStrokeToHistory();
        updateThumbnail(params.layerId);
        compositeAndRender();
        return true;
      } catch (error) {
        discardCapturedStrokeHistory();
        console.warn('[GradientGpu] Failed to commit GPU gradient', {
          layerId: params.layerId,
          error,
        });
        return false;
      } finally {
        finalizeHistory();
        clearPendingGpuHistoryEntry();
      }
    },
    [
      captureBeforeImage,
      clearPendingGpuHistoryEntry,
      compositeAndRender,
      discardCapturedStrokeHistory,
      getCapturedStrokeHistoryMeta,
      getVisibleGpuRenderableLayers,
      layers,
      onBeforeCanvasMutation,
      saveStrokeToHistory,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
      updateThumbnail,
    ]
  );

  const getGpuBrushCommitMetricsSnapshot = useCallback((): GpuBrushCommitMetricsSnapshot | null => {
    return gpuCommitCoordinatorRef.current?.getCommitMetricsSnapshot() ?? null;
  }, []);

  const resetGpuBrushCommitMetrics = useCallback((): boolean => {
    const coordinator = gpuCommitCoordinatorRef.current;
    if (!coordinator) {
      return false;
    }
    coordinator.resetCommitMetrics();
    return true;
  }, []);

  const getGpuLayerStackCacheStats = useCallback(() => {
    return gpuRendererRef.current?.getLayerStackCacheStats() ?? null;
  }, []);

  const getGpuBrushCommitReadbackMode = useCallback((): GpuBrushCommitReadbackMode => {
    return gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';
  }, []);

  const setGpuBrushCommitReadbackMode = useCallback(
    (mode: GpuBrushCommitReadbackMode): boolean => {
      return setGpuCommitReadbackMode(mode);
    },
    [setGpuCommitReadbackMode]
  );

  const sampleGpuPixelColor = useCallback(
    async (canvasX: number, canvasY: number): Promise<string | null> => {
      const renderer = layerRendererRef.current;
      if (!renderer) return null;

      // Eyedropper must sample what is currently visible; sync pending no-readback tiles first.
      if (pendingGpuCpuSyncTilesRef.current.size > 0) {
        await syncAllPendingGpuLayersToCpu();
      }

      const x = Math.floor(canvasX);
      const y = Math.floor(canvasY);
      if (x < 0 || x >= width || y < 0 || y >= height) return null;

      const compositeCanvas = renderer.composite();
      const ctx = compositeCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;

      const pixel = ctx.getImageData(x, y, 1, 1).data;
      const alpha = pixel[3] ?? 0;
      if (alpha <= 0) return null;

      const r = pixel[0] ?? 0;
      const g = pixel[1] ?? 0;
      const b = pixel[2] ?? 0;
      return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b
        .toString(16)
        .padStart(2, '0')}`;
    },
    [height, syncAllPendingGpuLayersToCpu, width]
  );

  useEffect(() => {
    const prevActive = prevGpuDisplayActiveRef.current;
    const prevLayerId = prevGpuDisplayLayerIdRef.current;
    if (prevActive && prevLayerId && (!gpuDisplayActive || prevLayerId !== activeLayerId)) {
      if (!gpuDisplayActive) {
        setKeepGpuCanvasVisible(true);
      }
      void (async () => {
        try {
          const synced = await syncGpuLayerToCpu(prevLayerId);
          if (synced && !gpuDisplayActive) {
            compositeAndRender();
          }
        } finally {
          if (!gpuDisplayActive) {
            setKeepGpuCanvasVisible(false);
          }
        }
      })();
    }
    if (gpuDisplayActive) {
      setKeepGpuCanvasVisible(false);
    }
    prevGpuDisplayActiveRef.current = gpuDisplayActive;
    prevGpuDisplayLayerIdRef.current = activeLayerId;
  }, [gpuDisplayActive, activeLayerId, syncGpuLayerToCpu, compositeAndRender]);

  const showGpuCanvas = gpuDisplayActive || keepGpuCanvasVisible;
  const tilingPreviewActive = tilingEnabled && tilingPreviewEnabled;
  const gpuTilingPreviewDisplayActive =
    gpuDisplayActive && tilingPreviewActive && gpuTilingPreviewRuntimeSupported;
  const gpuCanvasDisplayWidth = gpuTilingPreviewDisplayActive ? Math.max(1, width * 3) : width;
  const gpuCanvasDisplayHeight = gpuTilingPreviewDisplayActive ? Math.max(1, height * 3) : height;

  const clearTilingPreviewCanvas = useCallback((): void => {
    const previewCanvas = tilingPreviewCanvasRef.current;
    if (!previewCanvas) return;
    const ctx = previewCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  }, []);

  const drawTilingPreview = useCallback(
    (mode: 'normal' | 'force'): boolean => {
      if (!tilingPreviewActive) {
        clearTilingPreviewCanvas();
        return false;
      }
      const drawing = isDrawingRef.current;
      if (gpuDisplayActive) {
        // During active stroke, GPU preview is produced by renderGpuFrame(showScratch=true).
        // Avoid forcing a non-scratch composite frame here, which can hide in-flight stroke preview.
        if (drawing && mode !== 'force') {
          return false;
        }
        const shouldRenderGpuPreview = resolveGpuTilingPreviewEnabled(mode);
        if (!shouldRenderGpuPreview) {
          return false;
        }
        const startMs = performance.now();
        compositeAndRender({
          tilingPreviewMode: mode,
          skipTilingPreviewRefresh: true,
        });
        const elapsedMs = performance.now() - startMs;
        if (mode === 'normal' && drawing) {
          if (elapsedMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
            tilingPreviewOverBudgetStreakRef.current += 1;
          } else {
            tilingPreviewOverBudgetStreakRef.current = 0;
          }
          if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
            tilingPreviewStrokeEndOnlyRef.current = true;
          }
        } else if (!drawing) {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        return true;
      }

      const previewCanvas = tilingPreviewCanvasRef.current;
      if (!previewCanvas) return false;

      const sourceCanvas = canvasRef.current;
      if (!sourceCanvas || width <= 0 || height <= 0) {
        clearTilingPreviewCanvas();
        return false;
      }

      const ctx = previewCanvas.getContext('2d');
      if (!ctx) return false;

      resizeTilingPreviewCanvas(previewCanvas, width, height);
      const startMs = performance.now();
      drawTilingPreviewFrame({
        ctx,
        source: sourceCanvas,
        width,
        height,
      });
      const elapsedMs = performance.now() - startMs;

      if (mode === 'normal' && drawing) {
        if (elapsedMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
          tilingPreviewOverBudgetStreakRef.current += 1;
        } else {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
          tilingPreviewStrokeEndOnlyRef.current = true;
        }
      } else if (!drawing) {
        tilingPreviewOverBudgetStreakRef.current = 0;
      }

      return true;
    },
    [
      clearTilingPreviewCanvas,
      compositeAndRender,
      gpuDisplayActive,
      height,
      resolveGpuTilingPreviewEnabled,
      tilingPreviewActive,
      width,
    ]
  );

  const requestTilingPreviewRefresh = useCallback(
    (mode: 'normal' | 'force' = 'normal'): void => {
      if (!tilingPreviewActive) {
        clearTilingPreviewCanvas();
        return;
      }

      if (mode === 'force') {
        drawTilingPreview('force');
        return;
      }

      if (tilingPreviewRefreshRafRef.current !== null) {
        return;
      }

      tilingPreviewRefreshRafRef.current = requestAnimationFrame(() => {
        tilingPreviewRefreshRafRef.current = null;
        drawTilingPreview('normal');
      });
    },
    [clearTilingPreviewCanvas, drawTilingPreview, tilingPreviewActive]
  );

  useEffect(() => {
    requestTilingPreviewRefreshRef.current = requestTilingPreviewRefresh;
  }, [requestTilingPreviewRefresh]);

  const cancelTilingPreviewRafs = useCallback(() => {
    if (tilingPreviewLoopRafRef.current !== null) {
      cancelAnimationFrame(tilingPreviewLoopRafRef.current);
      tilingPreviewLoopRafRef.current = null;
    }
    if (tilingPreviewRefreshRafRef.current !== null) {
      cancelAnimationFrame(tilingPreviewRefreshRafRef.current);
      tilingPreviewRefreshRafRef.current = null;
    }
  }, []);

  const resetTilingPreviewRuntimeState = useCallback(() => {
    tilingPreviewStrokeEndOnlyRef.current = false;
    tilingPreviewOverBudgetStreakRef.current = 0;
    tilingPreviewLastDrawingRef.current = false;
    tilingPreviewLastFrameMsRef.current = 0;
  }, []);

  useEffect(() => {
    if (!tilingPreviewActive) {
      resetTilingPreviewRuntimeState();
      cancelTilingPreviewRafs();
      clearTilingPreviewCanvas();
      return;
    }

    requestTilingPreviewRefresh('force');
    const loop = (now: number) => {
      const drawing = isDrawingRef.current;
      if (drawing) {
        if (!tilingPreviewStrokeEndOnlyRef.current) {
          const lastFrameMs = tilingPreviewLastFrameMsRef.current;
          if (lastFrameMs === 0 || now - lastFrameMs >= TILING_PREVIEW_ACTIVE_INTERVAL_MS) {
            tilingPreviewLastFrameMsRef.current = now;
            drawTilingPreview('normal');
          }
        }
      } else {
        if (tilingPreviewLastDrawingRef.current) {
          resetTilingPreviewRuntimeState();
          drawTilingPreview('force');
        }
      }

      tilingPreviewLastDrawingRef.current = drawing;
      tilingPreviewLoopRafRef.current = requestAnimationFrame(loop);
    };

    tilingPreviewLoopRafRef.current = requestAnimationFrame(loop);
    return () => {
      cancelTilingPreviewRafs();
    };
  }, [
    cancelTilingPreviewRafs,
    clearTilingPreviewCanvas,
    drawTilingPreview,
    requestTilingPreviewRefresh,
    resetTilingPreviewRuntimeState,
    tilingPreviewActive,
  ]);

  const exportGpuLayerImageData = useCallback(
    async (layerId: string): Promise<ImageData | null> => {
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer || !gpuDisplayActive) return null;
      return gpuRenderer.readbackLayerExport({
        layerId,
        chunkSize: 2048,
      });
    },
    [gpuDisplayActive]
  );

  const exportGpuFlattenedImageData = useCallback(async (): Promise<ImageData | null> => {
    const gpuRenderer = gpuRendererRef.current;
    if (!gpuRenderer || !gpuDisplayActive) return null;
    return gpuRenderer.readbackFlattenedExport({
      layers: getVisibleGpuRenderableLayers(),
      chunkSize: 2048,
    });
  }, [getVisibleGpuRenderableLayers, gpuDisplayActive]);

  useGlobalExports({
    layerRendererRef,
    compositeAndRender,
    fillActiveLayer,
    handleClearSelection,
    handleUndo: handleUndoWithTransform,
    handleRedo: handleRedoWithTransform,
    jumpToHistoryIndex,
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyImage: handleCopyActiveLayerImage,
    handlePreviewLayerBlendMode,
    handleClearLayerBlendModePreview,
    handleSetLayerOpacity,
    handleSetLayerBlendMode,
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers: (ids?: string[]) => {
      const selectedIds =
        ids && ids.length > 0 ? ids : useDocumentStore.getState().selectedLayerIds;
      return handleMergeSelectedLayers(selectedIds);
    },
    handleMergeAllLayers,
    handleResizeCanvas,
    getGpuDiagnosticsSnapshot,
    resetGpuDiagnostics,
    getGpuLayerStackCacheStats,
    getGpuBrushCommitMetricsSnapshot,
    resetGpuBrushCommitMetrics,
    getGpuBrushCommitReadbackMode,
    setGpuBrushCommitReadbackMode,
    getGpuBrushNoReadbackPilot,
    setGpuBrushNoReadbackPilot,
    getStrokeFinalizeDebugSnapshot,
    markGpuLayerDirty: markLayerDirty,
    getLayerRevision,
    exportGpuLayerImageData,
    exportGpuFlattenedImageData,
    syncGpuLayerToCpu,
    syncAllGpuLayersToCpu: syncAllPendingGpuLayersToCpu,
    startStrokeCapture,
    stopStrokeCapture,
    getLastStrokeCapture,
    replayStrokeCapture,
    downloadStrokeCapture,
  });

  // Initialize document and layer renderer
  useEffect(() => {
    // Initialize document if no layers exist
    if (layers.length === 0) {
      initDocument({ width, height, dpi: 72 });
    }
  }, [layers.length, initDocument, width, height]);

  // Initialize layer renderer and sync with document layers
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Create or update layer renderer
    if (!layerRendererRef.current) {
      layerRendererRef.current = new LayerRenderer(width, height);
    } else {
      const renderer = layerRendererRef.current;
      const compositeCanvas = renderer.getCompositeCanvas();
      if (compositeCanvas.width !== width || compositeCanvas.height !== height) {
        renderer.resize(width, height);
      }
    }

    const renderer = layerRendererRef.current;

    // Sync layers from document store
    const existingIds = new Set(renderer.getLayerIds());
    const documentIds = new Set(layers.map((l) => l.id));

    // Remove layers that no longer exist
    for (const id of existingIds) {
      if (!documentIds.has(id)) {
        renderer.removeLayer(id);
      }
    }

    // Add or update layers
    for (const layer of layers) {
      if (!existingIds.has(layer.id)) {
        // Create new layer
        renderer.createLayer(layer.id, {
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          fillColor: layer.isBackground ? backgroundFillColor : undefined,
          isBackground: layer.isBackground,
        });
        // Generate initial thumbnail for new layers
        updateThumbnail(layer.id);

        // Save initial state to history for new layers
        // Use pushAddLayer to record layer creation for undo
        if (consumePendingHistoryLayerAdd(layer.id)) {
          const layerIndex = layers.findIndex((l) => l.id === layer.id);
          pushAddLayer(layer.id, layer, layerIndex);
        }
      } else {
        // Update existing layer properties
        renderer.updateLayer(layer.id, {
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          isBackground: layer.isBackground,
        });
      }
    }

    // Update layer order
    renderer.setLayerOrder(layers.map((l) => l.id));

    // Initial composite render
    compositeAndRender();

    // Mark history as initialized after first layer is added
    if (activeLayerId && !historyInitializedRef.current) {
      historyInitializedRef.current = true;
    }
  }, [
    layers,
    width,
    height,
    activeLayerId,
    compositeAndRender,
    pushAddLayer,
    updateThumbnail,
    backgroundFillColor,
    consumePendingHistoryLayerAdd,
  ]);

  // Re-composite when layer visibility/opacity changes
  useEffect(() => {
    compositeAndRender();
  }, [layers, compositeAndRender]);

  // Re-render when GPU display mode toggles
  useEffect(() => {
    compositeAndRender();
  }, [gpuDisplayActive, compositeAndRender]);

  // 鼠标滚轮缩放
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const container = containerRef.current;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      const centerX = e.clientX - rect.left;
      const centerY = e.clientY - rect.top;

      if (e.deltaY < 0) {
        zoomIn(centerX, centerY);
      } else {
        zoomOut(centerX, centerY);
      }
    },
    [zoomIn, zoomOut]
  );

  // 使用 passive: false 注册 wheel 事件，以便 preventDefault() 正常工作
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    container.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [handleWheel]);

  // Build brush render config for the three-level pipeline
  const getBrushConfig = useCallback((): BrushRenderConfig => {
    const activeLayer = activeLayerId ? layers.find((layer) => layer.id === activeLayerId) : null;
    const isBackgroundLayer = activeLayer?.isBackground === true;
    const isEraser = currentTool === 'eraser';
    const shouldPaintBackgroundColor =
      isEraser && isBackgroundLayer && eraserBackgroundMode === 'background-color';

    let strokeCompositeMode: 'paint' | 'erase' = 'paint';
    let strokeColor = brushColor;
    if (isEraser) {
      strokeCompositeMode = shouldPaintBackgroundColor ? 'paint' : 'erase';
      strokeColor = shouldPaintBackgroundColor ? backgroundFillColor : brushColor;
    }

    return {
      size: currentSize,
      flow: brushFlow,
      opacity: brushOpacity,
      hardness: brushHardness,
      maskType: brushMaskType,
      spacing: brushSpacing,
      roundness: brushRoundness,
      angle: brushAngle,
      color: strokeColor,
      backgroundColor,
      pressureSizeEnabled,
      pressureFlowEnabled,
      pressureOpacityEnabled,
      globalPressureLut,
      maxBrushSpeedPxPerMs,
      brushSpeedSmoothingSamples,
      pressureInputGuaranteesDab,
      toolSmoothingMode,
      pressureCurve,
      texture: brushTexture,
      shapeDynamicsEnabled,
      shapeDynamics,
      scatterEnabled,
      scatter,
      colorDynamicsEnabled,
      colorDynamics,
      wetEdgeEnabled,
      wetEdge,
      buildupEnabled,
      transferEnabled,
      transfer,
      textureEnabled,
      textureSettings,
      noiseEnabled,
      noiseSize: LOCKED_NOISE_SETTINGS.size,
      noiseSizeJitter: LOCKED_NOISE_SETTINGS.sizeJitter,
      noiseDensityJitter: LOCKED_NOISE_SETTINGS.densityJitter,
      dualBrushEnabled,
      dualBrush,
      tilingEnabled,
      strokeCompositeMode,
      selectionHandledByGpu:
        gpuDisplayActive &&
        gpuSelectionPipelineV2Enabled &&
        !selectionMaskPending &&
        (!hasSelection || !!selectionMask),
    };
  }, [
    currentSize,
    brushFlow,
    brushOpacity,
    brushHardness,
    brushMaskType,
    brushSpacing,
    brushRoundness,
    brushAngle,
    brushColor,
    backgroundFillColor,
    backgroundColor,
    currentTool,
    eraserBackgroundMode,
    activeLayerId,
    layers,
    pressureSizeEnabled,
    pressureFlowEnabled,
    pressureOpacityEnabled,
    globalPressureLut,
    maxBrushSpeedPxPerMs,
    brushSpeedSmoothingSamples,
    pressureInputGuaranteesDab,
    toolSmoothingMode,
    pressureCurve,
    brushTexture,
    shapeDynamicsEnabled,
    shapeDynamics,
    scatterEnabled,
    scatter,
    colorDynamicsEnabled,
    colorDynamics,
    wetEdgeEnabled,
    wetEdge,
    buildupEnabled,
    transferEnabled,
    transfer,
    textureEnabled,
    textureSettings,
    noiseEnabled,
    dualBrushEnabled,
    dualBrush,
    tilingEnabled,
    gpuDisplayActive,
    gpuSelectionPipelineV2Enabled,
    hasSelection,
    selectionMask,
    selectionMaskPending,
  ]);

  const { finishCurrentStroke, initializeBrushStroke } = useStrokeProcessor({
    canvasRef,
    layerRendererRef,
    width,
    height,
    scale: displayScale,
    activeLayerId,
    currentTool,
    brushHardness,
    wetEdge,
    wetEdgeEnabled,
    brushBackend,
    useGpuDisplay: gpuDisplayActive,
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
    resetInputBuffers: createInputBufferReset({
      clearNativePointBuffer: clearPointBuffer,
      pendingPointsRef,
      inputQueueRef,
    }),
  });
  const previousLineToolRef = useRef<ToolType | null>(currentTool);

  useEffect(() => {
    const prevTool = previousLineToolRef.current;
    if (isLineTool(prevTool) && !isLineTool(currentTool) && isDrawingRef.current) {
      void finishCurrentStroke();
    }
    previousLineToolRef.current = currentTool;
  }, [currentTool, finishCurrentStroke]);

  // Alt eyedropper switching - must be after finishCurrentStroke to avoid TDZ
  useAltEyedropper(previousToolRef, finishCurrentStroke);

  const { spacePressed } = useKeyboardShortcuts({
    currentTool,
    currentSize,
    setTool,
    setCurrentSize,
    handleUndo: handleUndoWithTransform,
    handleRedo: handleRedoWithTransform,
    selectAll,
    deselectAll,
    cancelSelection,
    width,
    height,
    setIsPanning,
    panStartRef,
    onBeforeSelectionMutation,
    handleDuplicateActiveLayer,
    handleCopyImage: handleCopyActiveLayerImage,
    handleCreateLayer: () => {
      const doc = useDocumentStore.getState();
      doc.addLayer({
        name: getNextAutoLayerName(doc.layers, t('layerPanel.defaultLayerName')),
        type: 'raster',
      });
    },
    handleMergeSelectedLayers: () => {
      const selectedIds = useDocumentStore.getState().selectedLayerIds;
      handleMergeSelectedLayers(selectedIds);
    },
    handleMergeAllLayers,
    handleOpenCurvesPanel: () => {
      openPanel('curves-panel');
    },
    handleToggleHistoryPanel: () => {
      togglePanel('history-panel');
    },
    handleOpenFreeTransform: () => {
      openFreeTransformRef.current();
    },
  });

  const resolveImportAnchorPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }

      const point = clientToCanvasPoint(canvas, clientX, clientY);
      const maxX = Math.max(0, width - 1);
      const maxY = Math.max(0, height - 1);
      return {
        x: clampNumber(Math.round(point.x), 0, maxX),
        y: clampNumber(Math.round(point.y), 0, maxY),
      };
    },
    [height, width]
  );

  useEffect(() => {
    const handlePointerTracking = (event: PointerEvent): void => {
      lastPointerClientPosRef.current = { x: event.clientX, y: event.clientY };
    };

    window.addEventListener('pointermove', handlePointerTracking, { passive: true });
    window.addEventListener('pointerdown', handlePointerTracking, { passive: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerTracking);
      window.removeEventListener('pointerdown', handlePointerTracking);
    };
  }, []);

  useEffect(() => {
    const hasFilePayload = (event: DragEvent): boolean => {
      const types = event.dataTransfer?.types;
      if (!types) return false;
      return Array.from(types).includes('Files');
    };

    const handleWindowDragOver = (event: DragEvent): void => {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
    };

    const handleWindowDrop = (event: DragEvent): void => {
      if (!hasFilePayload(event)) return;
      event.preventDefault();
      const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
      if (droppedFiles.length === 0) return;
      const anchorPoint = resolveImportAnchorPoint(event.clientX, event.clientY);
      void handleImportImageFiles(droppedFiles, { anchorPoint });
    };

    const handleWindowPaste = (event: ClipboardEvent): void => {
      if (isEditableTarget(event.target)) return;

      event.preventDefault();
      const lastPointer = lastPointerClientPosRef.current;
      const anchorPoint = lastPointer
        ? resolveImportAnchorPoint(lastPointer.x, lastPointer.y)
        : null;
      void handlePasteImageAsNewLayer({
        clipboardData: event.clipboardData,
        anchorPoint,
        allowSystemClipboardRead: false,
      });
    };

    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    window.addEventListener('paste', handleWindowPaste);
    return () => {
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
      window.removeEventListener('paste', handleWindowPaste);
    };
  }, [handleImportImageFiles, handlePasteImageAsNewLayer, resolveImportAnchorPoint]);

  const cursorBrushTexture = useMemo(
    () =>
      brushTexture
        ? {
            cursorId: brushTexture.id,
            cursorPath: brushTexture.cursorPath,
            cursorBounds: brushTexture.cursorBounds,
            cursorPathLod0: brushTexture.cursorPathLod0,
            cursorPathLod1: brushTexture.cursorPathLod1,
            cursorPathLod2: brushTexture.cursorPathLod2,
            cursorComplexityLod0: brushTexture.cursorComplexityLod0,
            cursorComplexityLod1: brushTexture.cursorComplexityLod1,
            cursorComplexityLod2: brushTexture.cursorComplexityLod2,
          }
        : null,
    [brushTexture]
  );

  const { cursorStyle, showDomCursor, showEyedropperDomCursor, resolvedDomCursorPath } = useCursor({
    currentTool,
    currentSize,
    scale: displayScale,
    showCrosshair,
    spacePressed,
    isPanning,
    containerRef,
    brushCursorRef,
    eyedropperCursorRef,
    brushRoundness,
    brushAngle,
    brushTexture: cursorBrushTexture,
    forceDomCursor: forceDomCursorDebug,
    canvasRef,
    transformHoverHandle: freeTransform.hoverHandle,
    transformModeLock: freeTransform.session?.modeLock ?? null,
  });

  const clearGradientPreview = useCallback(() => {
    const overlay = gradientPreviewCanvasRef.current;
    if (!overlay) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
  }, [height, width]);

  const renderGradientPreview = useCallback(
    (payload: GradientPreviewPayload) => {
      const overlay = gradientPreviewCanvasRef.current;
      if (!overlay) return;

      const ctx = overlay.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, width, height);

      if (payload.previewLayerCanvas) {
        const renderer = layerRendererRef.current;
        if (renderer) {
          const compositePreview = renderer.composite(undefined, undefined, {
            activeLayerId: payload.layerId,
            canvas: payload.previewLayerCanvas,
          });
          ctx.drawImage(compositePreview, 0, 0);
        }
      }

      const guide = payload.guide;
      if (!guide) return;
      drawGradientGuideOverlay(ctx, guide, displayScale);
    },
    [displayScale, height, width]
  );

  const renderGpuGradientPreview = useCallback(
    (payload: {
      layerId: string;
      gradientParams: ApplyGradientToActiveLayerParams;
      dirtyRect: Rect | null;
    }) => {
      if (!gpuDisplayActive) return;
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return;

      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        gpuRenderer.syncLayerFromCanvas(visibleLayer.id, layer.canvas, visibleLayer.revision);
      }

      gpuRenderer.renderLayerStackFrameWithGradientPreview({
        layers: visibleGpuLayers,
        activeLayerId: payload.layerId,
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
        gradient: {
          shape: payload.gradientParams.shape,
          colorStops: payload.gradientParams.colorStops,
          opacityStops: payload.gradientParams.opacityStops,
          blendMode: payload.gradientParams.blendMode,
          opacity: payload.gradientParams.opacity,
          reverse: payload.gradientParams.reverse,
          dither: payload.gradientParams.dither,
          transparency: payload.gradientParams.transparency,
          foregroundColor: payload.gradientParams.foregroundColor,
          backgroundColor: payload.gradientParams.backgroundColor,
          start: payload.gradientParams.start,
          end: payload.gradientParams.end,
          dirtyRect: payload.dirtyRect,
        },
      });
    },
    [getVisibleGpuRenderableLayers, gpuDisplayActive, resolveGpuTilingPreviewEnabled]
  );

  const clearGpuGradientPreview = useCallback(() => {
    if (!gpuDisplayActive) return;
    compositeAndRender();
  }, [compositeAndRender, gpuDisplayActive]);

  const renderCurvesPreviewCpu = useCallback(
    (session: CurvesSessionState, payload: CurvesPreviewPayload) => {
      const renderer = layerRendererRef.current;
      if (!renderer) return;
      if (!payload.previewEnabled) {
        clearGradientPreview();
        return;
      }

      const luts = curvesPayloadToLuts(payload);
      const previewImage = applyCurvesToImageData({
        baseImageData: session.baseImageData,
        luts,
        selectionMask: session.selectionMask,
      });

      const previewCtx = session.previewCanvas.getContext('2d');
      if (!previewCtx) return;
      previewCtx.putImageData(previewImage, 0, 0);

      const overlay = gradientPreviewCanvasRef.current;
      if (!overlay) return;
      const overlayCtx = overlay.getContext('2d');
      if (!overlayCtx) return;
      overlayCtx.clearRect(0, 0, width, height);
      const composed = renderer.composite(undefined, undefined, {
        activeLayerId: session.layerId,
        canvas: session.previewCanvas,
      });
      overlayCtx.drawImage(composed, 0, 0);
    },
    [clearGradientPreview, height, width]
  );

  const renderCurvesPreviewGpu = useCallback(
    (session: CurvesSessionState, payload: CurvesPreviewPayload) => {
      if (!payload.previewEnabled) {
        compositeAndRender();
        return;
      }
      if (!gpuDisplayActive) {
        throw new Error('GPU display path inactive');
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) {
        throw new Error('GPU renderer unavailable');
      }

      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        gpuRenderer.syncLayerFromCanvas(visibleLayer.id, layer.canvas, visibleLayer.revision);
      }

      const dirtyRect = resolveSelectionDirtyRect(width, height, session.selectionBounds);
      const luts = curvesPayloadToLuts(payload);
      const curvesParams: GpuCurvesRenderParams = {
        rgbLut: luts.rgb,
        redLut: luts.red,
        greenLut: luts.green,
        blueLut: luts.blue,
        dirtyRect,
      };
      gpuRenderer.renderLayerStackFrameWithCurvesPreview({
        layers: visibleGpuLayers,
        activeLayerId: session.layerId,
        curves: curvesParams,
        tilingPreviewEnabled: resolveGpuTilingPreviewEnabled(),
      });
    },
    [
      compositeAndRender,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      height,
      resolveGpuTilingPreviewEnabled,
      width,
    ]
  );

  const restoreGpuSelectionMaskFromStore = useCallback(() => {
    const gpuRenderer = gpuRendererRef.current;
    if (!gpuRenderer) return;
    gpuRenderer.setSelectionMask(selectionMask ?? null);
  }, [selectionMask]);

  const clearCurvesPreviewVisual = useCallback(() => {
    clearGradientPreview();
    if (gpuDisplayActive) {
      compositeAndRender();
    }
  }, [clearGradientPreview, compositeAndRender, gpuDisplayActive]);

  const runCurvesPreviewFrame = useCallback(() => {
    const session = curvesSessionRef.current;
    if (!session) return;
    session.previewRafId = null;
    const payload = session.pendingPayload;
    if (!payload) return;
    session.pendingPayload = null;

    if (session.previewHalted) {
      return;
    }

    if (session.renderMode === 'gpu') {
      try {
        renderCurvesPreviewGpu(session, payload);
        session.gpuError = null;
        session.lastPreviewResult = {
          ok: true,
          renderMode: 'gpu',
          halted: false,
        };
      } catch (error) {
        const runtimeError = createCurvesRuntimeError({
          code: 'GPU_PREVIEW_FAILED',
          stage: 'preview',
          message: 'GPU 曲线预览失败，预览已停止。',
          error,
        });
        session.gpuError = runtimeError;
        session.previewHalted = true;
        session.lastPreviewResult = {
          ok: false,
          renderMode: 'gpu',
          halted: true,
          error: runtimeError,
        };
        console.error('[CurvesGpuFailFast]', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          stage: 'preview',
          code: runtimeError.code,
          error,
        });
      }
      return;
    }
    renderCurvesPreviewCpu(session, payload);
    session.lastPreviewResult = {
      ok: true,
      renderMode: 'cpu',
      halted: false,
    };
  }, [renderCurvesPreviewCpu, renderCurvesPreviewGpu]);

  const cancelCurvesPreviewSchedule = useCallback(() => {
    const session = curvesSessionRef.current;
    if (!session) return;
    if (session.previewRafId !== null) {
      window.cancelAnimationFrame(session.previewRafId);
      session.previewRafId = null;
    }
    session.pendingPayload = null;
  }, []);

  const commitCurvesGpu = useCallback(
    async (
      session: CurvesSessionState,
      payload: CurvesPreviewPayload
    ): Promise<CurvesCommitResult> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) {
        return {
          ok: false,
          canForceCpuCommit: true,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'GPU 提交前置条件不满足。',
          }),
        };
      }

      const layerState = layers.find((layer) => layer.id === session.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: '当前图层不可提交（锁定或不可见）。',
          }),
        };
      }

      const layer = renderer.getLayer(session.layerId);
      if (!layer) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: '目标图层不存在。',
          }),
        };
      }

      onBeforeCanvasMutation?.();
      const readbackMode = gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';

      try {
        const visibleGpuLayers = getVisibleGpuRenderableLayers();
        for (const visibleLayer of visibleGpuLayers) {
          const sourceLayer = renderer.getLayer(visibleLayer.id);
          if (!sourceLayer) continue;
          gpuRenderer.syncLayerFromCanvas(
            visibleLayer.id,
            sourceLayer.canvas,
            visibleLayer.revision
          );
        }

        const dirtyRect = resolveSelectionDirtyRect(width, height, session.selectionBounds);
        const luts = curvesPayloadToLuts(payload);
        const curvesParams: GpuCurvesRenderParams = {
          rgbLut: luts.rgb,
          redLut: luts.red,
          greenLut: luts.green,
          blueLut: luts.blue,
          dirtyRect,
        };

        const committedTiles = gpuRenderer.commitCurves({
          layerId: session.layerId,
          curves: curvesParams,
          baseLayerCanvas: layer.canvas,
        });

        if (committedTiles.length === 0) {
          discardCapturedStrokeHistory();
          return {
            ok: false,
            canForceCpuCommit: true,
            error: createCurvesRuntimeError({
              code: 'GPU_COMMIT_FAILED',
              stage: 'commit',
              message: 'GPU 曲线提交未生成有效 tile。',
            }),
          };
        }

        if (readbackMode === 'enabled') {
          await gpuRenderer.readbackTilesToLayer({
            layerId: session.layerId,
            tiles: committedTiles,
            targetCtx: layer.ctx,
          });
        } else {
          trackPendingGpuCpuSyncTiles(session.layerId, committedTiles);
          schedulePendingGpuCpuSync(session.layerId);
        }

        useHistoryStore.getState().pushStroke({
          layerId: session.layerId,
          entryId: session.sessionId,
          snapshotMode: 'cpu',
          beforeImage: cloneCurvesSessionImageData(session.baseImageData),
        });
        useDocumentStore.getState().markDirty();
        updateThumbnail(session.layerId);
        compositeAndRender();
        return {
          ok: true,
          appliedMode: 'gpu',
          canForceCpuCommit: false,
        };
      } catch (error) {
        console.error('[CurvesGpuFailFast]', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          stage: 'commit',
          code: 'GPU_COMMIT_FAILED',
          error,
        });
        return {
          ok: false,
          canForceCpuCommit: true,
          error: createCurvesRuntimeError({
            code: 'GPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'GPU 曲线提交失败。',
            error,
          }),
        };
      } finally {
        clearPendingGpuHistoryEntry();
        restoreGpuSelectionMaskFromStore();
      }
    },
    [
      clearPendingGpuHistoryEntry,
      compositeAndRender,
      discardCapturedStrokeHistory,
      getVisibleGpuRenderableLayers,
      height,
      layers,
      onBeforeCanvasMutation,
      restoreGpuSelectionMaskFromStore,
      schedulePendingGpuCpuSync,
      trackPendingGpuCpuSyncTiles,
      updateThumbnail,
      width,
    ]
  );

  const disposeCurvesSession = useCallback(
    (options?: { clearVisual?: boolean }) => {
      const session = curvesSessionRef.current;
      if (!session) return;
      cancelCurvesPreviewSchedule();
      if (options?.clearVisual !== false) {
        clearCurvesPreviewVisual();
      }
      curvesSessionRef.current = null;
      restoreGpuSelectionMaskFromStore();
    },
    [cancelCurvesPreviewSchedule, clearCurvesPreviewVisual, restoreGpuSelectionMaskFromStore]
  );

  const beginCurvesSession = useCallback((): CurvesSessionInfo | null => {
    disposeCurvesSession();
    const renderer = layerRendererRef.current;
    if (!renderer || !activeLayerId) return null;

    const layerState = layers.find((layer) => layer.id === activeLayerId);
    if (!layerState || layerState.locked || !layerState.visible) return null;

    const baseLayerImage = renderer.getLayerImageData(activeLayerId);
    if (!baseLayerImage) return null;

    const selectionState = useSelectionStore.getState();
    if (selectionState.selectionMaskPending) return null;

    let selectionMaskSnapshot: ImageData | null = null;
    if (selectionState.hasSelection) {
      if (!selectionState.selectionMask) return null;
      selectionMaskSnapshot = new ImageData(
        new Uint8ClampedArray(selectionState.selectionMask.data),
        selectionState.selectionMask.width,
        selectionState.selectionMask.height
      );
    }

    const baseImageData = new ImageData(
      new Uint8ClampedArray(baseLayerImage.data),
      baseLayerImage.width,
      baseLayerImage.height
    );
    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = width;
    previewCanvas.height = height;
    const renderMode: 'gpu' | 'cpu' = ENABLE_GPU_CURVES && gpuCurvesPathAvailable ? 'gpu' : 'cpu';
    const sessionId = createHistoryEntryId('curves');
    const histogramByChannel = computeHistogramsByChannel(baseImageData, selectionMaskSnapshot);
    const histogram = histogramByChannel.rgb;

    curvesSessionRef.current = {
      sessionId,
      layerId: activeLayerId,
      renderMode,
      baseImageData,
      selectionMask: selectionMaskSnapshot,
      selectionBounds: selectionState.bounds ? { ...selectionState.bounds } : null,
      histogram,
      histogramByChannel,
      previewCanvas,
      previewRafId: null,
      pendingPayload: null,
      gpuError: null,
      previewHalted: false,
      lastPreviewResult: {
        ok: true,
        renderMode,
        halted: false,
      },
    };
    if (renderMode === 'gpu') {
      gpuRendererRef.current?.setSelectionMask(selectionMaskSnapshot);
    }

    return {
      sessionId,
      layerId: activeLayerId,
      hasSelection: !!selectionMaskSnapshot,
      histogram,
      histogramByChannel,
      renderMode,
    };
  }, [activeLayerId, disposeCurvesSession, gpuCurvesPathAvailable, height, layers, width]);

  const previewCurvesSession = useCallback(
    (sessionId: string, payload: CurvesPreviewPayload): CurvesPreviewResult => {
      const session = curvesSessionRef.current;
      if (!session || session.sessionId !== sessionId) {
        console.error('[CurvesGpuFailFast]', {
          stage: 'preview',
          code: 'SESSION_INVALID',
          requestedSessionId: sessionId,
          activeSessionId: session?.sessionId ?? null,
        });
        return createCurvesSessionInvalidPreviewResult();
      }

      if (session.previewHalted) {
        const haltedError =
          session.gpuError ??
          createCurvesRuntimeError({
            code: 'GPU_PREVIEW_HALTED',
            stage: 'preview',
            message: 'GPU 曲线预览已停止，请先处理错误。',
          });
        session.lastPreviewResult = {
          ok: false,
          renderMode: session.renderMode,
          halted: true,
          error: haltedError,
        };
        return session.lastPreviewResult;
      }

      session.pendingPayload = payload;
      runCurvesPreviewFrame();
      return session.lastPreviewResult;
    },
    [runCurvesPreviewFrame]
  );

  const commitCurvesSession = useCallback(
    async (
      sessionId: string,
      payload: CurvesPreviewPayload,
      request?: CurvesCommitRequest
    ): Promise<CurvesCommitResult> => {
      const session = curvesSessionRef.current;
      if (!session || session.sessionId !== sessionId) {
        console.error('[CurvesGpuFailFast]', {
          stage: 'commit',
          code: 'SESSION_INVALID',
          requestedSessionId: sessionId,
          activeSessionId: session?.sessionId ?? null,
        });
        return createCurvesSessionInvalidCommitResult();
      }

      cancelCurvesPreviewSchedule();
      clearCurvesPreviewVisual();
      const forceCpu = request?.forceCpu === true;

      if (session.renderMode === 'gpu' && !forceCpu) {
        let gpuResult: CurvesCommitResult;
        try {
          gpuResult = await commitCurvesGpu(session, payload);
        } catch (error) {
          console.error('[CurvesGpuFailFast]', {
            sessionId: session.sessionId,
            layerId: session.layerId,
            stage: 'commit',
            code: 'GPU_COMMIT_FAILED',
            error,
          });
          gpuResult = {
            ok: false,
            canForceCpuCommit: true,
            error: createCurvesRuntimeError({
              code: 'GPU_COMMIT_FAILED',
              stage: 'commit',
              message: 'GPU 曲线提交失败。',
              error,
            }),
          };
        }
        if (gpuResult.ok) {
          curvesSessionRef.current = null;
          restoreGpuSelectionMaskFromStore();
          return gpuResult;
        }
        session.gpuError = gpuResult.error ?? null;
        session.previewHalted = true;
        return gpuResult;
      }

      const renderer = layerRendererRef.current;
      if (!renderer) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'CPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'CPU 提交前置条件不满足。',
          }),
        };
      }
      const layerState = layers.find((layer) => layer.id === session.layerId);
      if (!layerState || layerState.locked || !layerState.visible) {
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'CPU_COMMIT_FAILED',
            stage: 'commit',
            message: '当前图层不可提交（锁定或不可见）。',
          }),
        };
      }

      try {
        onBeforeCanvasMutation?.();
        const luts = curvesPayloadToLuts(payload);
        const nextImage = applyCurvesToImageData({
          baseImageData: session.baseImageData,
          luts,
          selectionMask: session.selectionMask,
        });
        renderer.setLayerImageData(session.layerId, nextImage);
        useHistoryStore.getState().pushStroke({
          layerId: session.layerId,
          entryId: session.sessionId,
          snapshotMode: 'cpu',
          beforeImage: cloneCurvesSessionImageData(session.baseImageData),
        });
        useDocumentStore.getState().markDirty();
        markLayerDirty(session.layerId);
        updateThumbnail(session.layerId);
        compositeAndRender();
      } catch (error) {
        console.error('[CurvesGpuFailFast]', {
          sessionId: session.sessionId,
          layerId: session.layerId,
          stage: 'commit',
          code: 'CPU_COMMIT_FAILED',
          error,
        });
        return {
          ok: false,
          canForceCpuCommit: false,
          error: createCurvesRuntimeError({
            code: 'CPU_COMMIT_FAILED',
            stage: 'commit',
            message: 'CPU 曲线提交失败。',
            error,
          }),
        };
      }

      curvesSessionRef.current = null;
      restoreGpuSelectionMaskFromStore();
      return {
        ok: true,
        appliedMode: 'cpu',
        canForceCpuCommit: false,
      };
    },
    [
      cancelCurvesPreviewSchedule,
      clearCurvesPreviewVisual,
      commitCurvesGpu,
      compositeAndRender,
      layers,
      markLayerDirty,
      onBeforeCanvasMutation,
      restoreGpuSelectionMaskFromStore,
      updateThumbnail,
    ]
  );

  const cancelCurvesSession = useCallback(
    (sessionId: string): void => {
      const session = curvesSessionRef.current;
      if (!session || session.sessionId !== sessionId) return;
      disposeCurvesSession();
    },
    [disposeCurvesSession]
  );

  useEffect(() => {
    disposeCurvesSessionOnUnmountRef.current = disposeCurvesSession;
  }, [disposeCurvesSession]);

  useEffect(() => {
    window.__canvasCurvesBeginSession = beginCurvesSession;
    window.__canvasCurvesPreview = previewCurvesSession;
    window.__canvasCurvesCommit = commitCurvesSession;
    window.__canvasCurvesCancel = cancelCurvesSession;
    return () => {
      delete window.__canvasCurvesBeginSession;
      delete window.__canvasCurvesPreview;
      delete window.__canvasCurvesCommit;
      delete window.__canvasCurvesCancel;
    };
  }, [beginCurvesSession, previewCurvesSession, commitCurvesSession, cancelCurvesSession]);

  useEffect(() => {
    return () => {
      disposeCurvesSessionOnUnmountRef.current();
    };
  }, []);

  const {
    handleGradientPointerDown,
    handleGradientPointerMove,
    handleGradientPointerUp,
    cancelGradientSession,
  } = useGradientTool({
    currentTool,
    activeLayerId,
    layers,
    width,
    height,
    layerRendererRef,
    applyGradientToActiveLayer,
    applyGpuGradientToActiveLayer: commitGradientGpu,
    useGpuGradientPath: gpuDisplayActive,
    renderGpuPreview: renderGpuGradientPreview,
    clearGpuPreview: clearGpuGradientPreview,
    renderPreview: renderGradientPreview,
    clearPreview: clearGradientPreview,
  });

  const {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleRawPointerIngressEvents,
  } = usePointerHandlers({
    containerRef,
    canvasRef,
    layerRendererRef,
    useGpuDisplay: gpuDisplayActive,
    sampleGpuPixelColor,
    currentTool,
    scale,
    spacePressed,
    isPanning,
    setIsPanning,
    panStartRef,
    pan,
    isZoomingRef,
    zoomStartRef,
    setScale,
    setBrushColor,
    width,
    height,
    layers,
    activeLayerId,
    captureBeforeImage,
    initializeBrushStroke,
    finishCurrentStroke,
    isSelectionToolActive,
    handleSelectionPointerDown,
    handleSelectionPointerMove,
    handleSelectionPointerUp,
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
    handleGradientPointerDown,
    handleGradientPointerMove,
    handleGradientPointerUp,
    handleTransformPointerDown: (_canvasX, _canvasY, e) => {
      return freeTransform.handlePointerDown(
        { x: _canvasX, y: _canvasY },
        {
          pointerId: e.pointerId,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          detail: e.detail,
        }
      );
    },
    handleTransformPointerMove: (canvasX, canvasY) => {
      freeTransform.handlePointerMove({ x: canvasX, y: canvasY });
    },
    handleTransformPointerUp: (_canvasX, _canvasY, e) => {
      freeTransform.handlePointerUp(e.pointerId);
    },
    updateShiftLineCursor,
    lockShiftLine,
    constrainShiftLinePoint,
    getShiftLineAnchor,
    lineMode,
    usingRawInput: usingRawInputRef,
    isDrawingRef,
    strokeStateRef,
    pendingPointsRef,
    inputQueueRef,
    pointIndexRef,
    pendingEndRef,
    lastInputPosRef,
    latencyProfilerRef,
    onBeforeCanvasMutation,
  });
  const cancelMainTouchPointerSession = useCallback(
    (touch: TouchGesturePoint) => {
      handlePointerCancel({
        nativeEvent: {
          pointerId: touch.pointerId,
          pointerType: 'touch',
          clientX: touch.clientX,
          clientY: touch.clientY,
          screenX: touch.clientX,
          screenY: touch.clientY,
          pressure: 0,
          tiltX: 0,
          tiltY: 0,
          twist: 0,
          button: 0,
          buttons: 0,
          isPrimary: false,
          isTrusted: true,
          type: 'pointercancel',
          getCoalescedEvents: () => [],
        } as unknown as PointerEvent,
      } as React.PointerEvent<HTMLDivElement>);
    },
    [handlePointerCancel]
  );

  const {
    handlePointerDown: handleTouchGesturePointerDown,
    handlePointerMove: handleTouchGesturePointerMove,
    handlePointerUp: handleTouchGesturePointerUp,
    handlePointerCancel: handleTouchGesturePointerCancel,
    handleLostPointerCapture: handleTouchGestureLostPointerCapture,
  } = useCanvasTouchGestures({
    containerRef,
    pan,
    setScale,
    cancelMainPointerSession: cancelMainTouchPointerSession,
  });

  useEffect(() => {
    rawPointerIngressHandlerRef.current = handleRawPointerIngressEvents;
    return () => {
      rawPointerIngressHandlerRef.current = null;
    };
  }, [handleRawPointerIngressEvents]);

  useEffect(() => {
    return () => {
      cancelGradientSession();
    };
  }, [cancelGradientSession]);

  const closeBrushQuickPanel = useCallback(() => {
    setBrushQuickPanelOpen(false);
    setBrushQuickPanelHovering(false);
  }, []);

  const closeTransformContextMenu = useCallback(() => {
    setTransformContextMenu((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  const closeSelectionContextMenu = useCallback(() => {
    setSelectionContextMenu((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  const runTransformContextAction = useCallback(
    (actionId: TransformContextMenuActionId) => {
      switch (actionId) {
        case 'rotate180':
          freeTransform.rotateByDegrees(180);
          break;
        case 'rotate90Clockwise':
          freeTransform.rotateByDegrees(90);
          break;
        case 'rotateNegative90Clockwise':
          freeTransform.rotateByDegrees(-90);
          break;
        case 'flipHorizontal':
          freeTransform.flipHorizontal();
          break;
        case 'flipVertical':
          freeTransform.flipVertical();
          break;
      }
      closeTransformContextMenu();
    },
    [closeTransformContextMenu, freeTransform]
  );

  const openTransformContextMenu = useCallback((x: number, y: number) => {
    const maxX = Math.max(
      TRANSFORM_CONTEXT_MENU_PADDING,
      window.innerWidth - TRANSFORM_CONTEXT_MENU_WIDTH - TRANSFORM_CONTEXT_MENU_PADDING
    );
    const maxY = Math.max(
      TRANSFORM_CONTEXT_MENU_PADDING,
      window.innerHeight - TRANSFORM_CONTEXT_MENU_TOTAL_HEIGHT - TRANSFORM_CONTEXT_MENU_PADDING
    );
    setTransformContextMenu({
      open: true,
      x: Math.min(Math.max(x, TRANSFORM_CONTEXT_MENU_PADDING), maxX),
      y: Math.min(Math.max(y, TRANSFORM_CONTEXT_MENU_PADDING), maxY),
    });
    dispatchGlobalContextMenuOpened('canvas-transform');
  }, []);

  const openSelectionContextMenu = useCallback((x: number, y: number) => {
    const maxX = Math.max(
      SELECTION_CONTEXT_MENU_PADDING,
      window.innerWidth - SELECTION_CONTEXT_MENU_WIDTH - SELECTION_CONTEXT_MENU_PADDING
    );
    const maxY = Math.max(
      SELECTION_CONTEXT_MENU_PADDING,
      window.innerHeight - SELECTION_CONTEXT_MENU_TOTAL_HEIGHT - SELECTION_CONTEXT_MENU_PADDING
    );
    setSelectionContextMenu({
      open: true,
      x: Math.min(Math.max(x, SELECTION_CONTEXT_MENU_PADDING), maxX),
      y: Math.min(Math.max(y, SELECTION_CONTEXT_MENU_PADDING), maxY),
    });
    dispatchGlobalContextMenuOpened('canvas-selection');
  }, []);

  const openBrushQuickPanel = useCallback((x: number, y: number) => {
    setBrushQuickPanelAnchor({ x, y });
    setBrushQuickPanelOpen(true);
  }, []);

  useEffect(() => {
    if (isBrushQuickPanelTool) return;
    setBrushQuickPanelOpen(false);
  }, [isBrushQuickPanelTool]);

  useEffect(() => {
    if (freeTransform.isActive) return;
    closeTransformContextMenu();
  }, [closeTransformContextMenu, freeTransform.isActive]);

  useEffect(() => {
    if (isSelectionContextMenuTool && !freeTransform.isActive) return;
    closeSelectionContextMenu();
  }, [closeSelectionContextMenu, freeTransform.isActive, isSelectionContextMenuTool]);

  useEffect(() => {
    if (!transformContextMenu.open) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const menu = transformContextMenuRef.current;
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      closeTransformContextMenu();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      closeTransformContextMenu();
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [closeTransformContextMenu, transformContextMenu.open]);

  useEffect(() => {
    return subscribeGlobalContextMenuOpened('canvas-transform', closeTransformContextMenu);
  }, [closeTransformContextMenu]);

  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerDown(e)) {
        return;
      }

      if (freeTransform.isActive && e.button === 2) {
        e.preventDefault();
        openTransformContextMenu(e.clientX, e.clientY);
        return;
      }

      if (isSelectionContextMenuTool && e.button === 2) {
        e.preventDefault();
        openSelectionContextMenu(e.clientX, e.clientY);
        return;
      }

      if (isBrushQuickPanelTool && e.button === 2) {
        e.preventDefault();
        openBrushQuickPanel(e.clientX, e.clientY);
        return;
      }

      if (transformContextMenu.open && e.button === 0) {
        closeTransformContextMenu();
      }

      if (selectionContextMenu.open && e.button === 0) {
        closeSelectionContextMenu();
      }

      if (brushQuickPanelOpen && e.button === 0) {
        closeBrushQuickPanel();
      }

      handlePointerDown(e);
    },
    [
      freeTransform.isActive,
      isSelectionContextMenuTool,
      isBrushQuickPanelTool,
      transformContextMenu.open,
      selectionContextMenu.open,
      brushQuickPanelOpen,
      openTransformContextMenu,
      openSelectionContextMenu,
      closeTransformContextMenu,
      closeSelectionContextMenu,
      openBrushQuickPanel,
      closeBrushQuickPanel,
      handlePointerDown,
      handleTouchGesturePointerDown,
    ]
  );

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerMove(e)) {
        return;
      }
      handlePointerMove(e);
    },
    [handlePointerMove, handleTouchGesturePointerMove]
  );

  const handleCanvasPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerUp(e)) {
        return;
      }
      handlePointerUp(e);
    },
    [handlePointerUp, handleTouchGesturePointerUp]
  );

  const handleCanvasPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGesturePointerCancel(e)) {
        return;
      }
      handlePointerCancel(e);
    },
    [handlePointerCancel, handleTouchGesturePointerCancel]
  );

  const handleCanvasLostPointerCapture = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (handleTouchGestureLostPointerCapture(e)) {
        return;
      }
      handlePointerCancel(e);
    },
    [handlePointerCancel, handleTouchGestureLostPointerCapture]
  );

  const handleCanvasContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!isBrushQuickPanelTool && !isSelectionContextMenuTool && !freeTransform.isActive) {
        return;
      }
      e.preventDefault();
    },
    [freeTransform.isActive, isBrushQuickPanelTool, isSelectionContextMenuTool]
  );

  const handleCanvasDoubleClick = useCallback(() => {
    if (!freeTransform.isActive) return;
    freeTransform.handleDoubleClick();
  }, [freeTransform]);

  // 计算 viewport 变换样式
  const viewportStyle: React.CSSProperties = {
    transform: `translate(${offsetX}px, ${offsetY}px) scale(${displayScale})`,
    transformOrigin: '0 0',
  };
  const centerFrameStrokeWidth = 1 / Math.max(displayScale, MIN_GRADIENT_GUIDE_SCALE);
  const tilingCenterFrameStyle: React.CSSProperties = {
    width,
    height,
    border: `${centerFrameStrokeWidth}px solid rgba(0, 0, 0, 0.5)`,
    boxShadow: `0 0 0 ${centerFrameStrokeWidth}px rgba(255, 255, 255, 0.5)`,
  };

  // Calculate clip-path for checkerboard
  const x = offsetX;
  const y = offsetY;
  const w = width * displayScale;
  const h = height * displayScale;
  const clipPathKey = `polygon(${x}px ${y}px, ${x + w}px ${y}px, ${x + w}px ${y + h}px, ${x}px ${y + h}px)`;

  return (
    <div
      ref={containerRef}
      className="canvas-container"
      tabIndex={-1}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerUp={handleCanvasPointerUp}
      onPointerCancel={handleCanvasPointerCancel}
      onLostPointerCapture={handleCanvasLostPointerCapture}
      onContextMenu={handleCanvasContextMenu}
      onDoubleClick={handleCanvasDoubleClick}
      // Note: onPointerEnter cursor handling is done by native event listener
      style={{ cursor: cursorStyle }}
    >
      <div className="canvas-checkerboard" style={{ clipPath: clipPathKey }} />
      {!freeTransform.isActive ? (
        <SelectionOverlay
          scale={displayScale}
          offsetX={offsetX}
          offsetY={offsetY}
          latchedFillPreview={pendingSelectionAutoFillPreview}
        />
      ) : null}
      <TransformOverlay
        session={freeTransform.session}
        scale={displayScale}
        offsetX={offsetX}
        offsetY={offsetY}
        previewSelectionPaths={freeTransform.previewSelectionPaths}
      />
      <div className="canvas-viewport" style={viewportStyle}>
        <canvas
          ref={tilingPreviewCanvasRef}
          width={Math.max(1, width * 3)}
          height={Math.max(1, height * 3)}
          className="tiling-preview-canvas"
          data-testid="tiling-preview-canvas"
          style={{
            display: tilingPreviewActive && !gpuDisplayActive ? 'block' : 'none',
            left: -width,
            top: -height,
          }}
        />
        <canvas
          ref={gpuCanvasRef}
          width={gpuCanvasDisplayWidth}
          height={gpuCanvasDisplayHeight}
          className="gpu-canvas"
          data-testid="gpu-canvas"
          style={{
            display: showGpuCanvas ? 'block' : 'none',
            left: gpuTilingPreviewDisplayActive ? -width : 0,
            top: gpuTilingPreviewDisplayActive ? -height : 0,
          }}
        />
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          className="main-canvas"
          data-testid="main-canvas"
        />
        <canvas
          ref={gradientPreviewCanvasRef}
          width={width}
          height={height}
          className="gradient-preview-canvas"
          data-testid="gradient-preview-canvas"
        />
        {tilingPreviewActive ? (
          <div
            className="tiling-center-frame"
            data-testid="tiling-center-frame"
            style={tilingCenterFrameStyle}
          />
        ) : null}
      </div>
      {showDomCursor && !brushQuickPanelHovering && (
        <div
          ref={brushCursorRef}
          className={`brush-cursor ${resolvedDomCursorPath ? 'brush-cursor--texture' : ''}`}
          style={{
            width: currentSize * displayScale,
            height: currentSize * displayScale * (brushRoundness / 100),
            // Note: position transform is set by useCursor via JS
            // rotation is applied to inner content, not the container
          }}
        >
          {resolvedDomCursorPath ? (
            <svg
              key={resolvedDomCursorPath.slice(0, 50)}
              width="100%"
              height="100%"
              viewBox="-0.5 -0.5 1 1"
              preserveAspectRatio="none"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                overflow: 'visible',
                transform: `rotate(${brushAngle}deg)`,
              }}
            >
              {/* Use vector-effect to keep stroke width constant regardless of viewBox scale */}
              <path
                d={resolvedDomCursorPath}
                fill="none"
                stroke="rgba(255,255,255,0.9)"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={resolvedDomCursorPath}
                fill="none"
                stroke="rgba(0,0,0,0.8)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          ) : (
            // For non-texture brushes, apply rotation via pseudo-element in CSS
            <div
              className="brush-cursor__ellipse"
              style={{
                width: '100%',
                height: '100%',
                borderRadius: '50%',
                border: '1px solid var(--border-strong)',
                boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.5)',
                transform: `rotate(${brushAngle}deg)`,
              }}
            />
          )}
        </div>
      )}
      {showEyedropperDomCursor && !brushQuickPanelHovering && (
        <div
          ref={eyedropperCursorRef}
          className="eyedropper-cursor"
          style={{
            position: 'fixed',
            left: 0,
            top: 0,
            pointerEvents: 'none',
            zIndex: 'var(--z-overlay)',
            width: 24,
            height: 24,
          }}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path
              d="m2 22 1-1h3l9-9"
              stroke="black"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m2 22 1-1h3l9-9"
              stroke="white"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M3 21v-3l9-9"
              stroke="black"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M3 21v-3l9-9"
              stroke="white"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"
              stroke="black"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"
              fill="white"
              stroke="white"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}
      {transformContextMenu.open && freeTransform.isActive && (
        <div
          ref={transformContextMenuRef}
          className="layer-context-menu"
          style={{
            position: 'fixed',
            left: transformContextMenu.x,
            top: transformContextMenu.y,
          }}
          onPointerDown={(e) => {
            e.stopPropagation();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
          }}
        >
          {TRANSFORM_CONTEXT_MENU_MODES.map((mode) => {
            const isActive = freeTransform.session?.modeLock === mode;
            return (
              <button
                key={mode}
                type="button"
                className="context-menu-item"
                onClick={() => {
                  freeTransform.setModeLock(mode);
                  closeTransformContextMenu();
                }}
                aria-current={isActive}
              >
                {t(`transform.mode.${mode}`)}
              </button>
            );
          })}
          <div
            aria-hidden="true"
            style={{ height: 1, margin: '4px 8px', background: 'rgba(255, 255, 255, 0.18)' }}
          />
          {TRANSFORM_CONTEXT_MENU_ACTIONS.map((action) => (
            <button
              key={action.id}
              type="button"
              className="context-menu-item"
              onClick={() => {
                runTransformContextAction(action.id);
              }}
            >
              {t(action.labelKey)}
            </button>
          ))}
        </div>
      )}
      <SelectionContextMenu
        open={selectionContextMenu.open && isSelectionContextMenuTool && !freeTransform.isActive}
        x={selectionContextMenu.x}
        y={selectionContextMenu.y}
        canFreeTransform={hasSelection}
        canDeselect={hasSelection}
        canCancel={hasSelection || isSelectionMoving || isCreatingSelection || selectionMaskPending}
        onClose={closeSelectionContextMenu}
      />
      <BrushQuickPanel
        isOpen={brushQuickPanelOpen}
        anchorX={brushQuickPanelAnchor.x}
        anchorY={brushQuickPanelAnchor.y}
        onRequestClose={closeBrushQuickPanel}
        onHoveringChange={setBrushQuickPanelHovering}
      />
    </div>
  );
}
