import { isToneTool } from '@/utils/toneStroke';
import type { ToolType } from '@/stores/tool';
import type { Rect, StrokeFinalizeDebugSnapshot } from '@/utils/strokeBuffer';
import type { StrokeCaptureData, StrokeReplayOptions } from '@/test/StrokeCapture';
import type {
  FixedStrokeCaptureLoadResult,
  FixedStrokeCaptureSaveResult,
} from '@/test/strokeCaptureFixedFile';
import type { GpuBrushCommitMetricsSnapshot, GpuBrushCommitReadbackMode } from '@/gpu';
import type {
  CurvesCommitRequest,
  CurvesCommitResult,
  CurvesPreviewPayload,
  CurvesPreviewResult,
  CurvesSessionInfo,
} from '@/types/curves';
import type { GpuTransformDiagEvent, GpuTransformDiagSnapshot } from '../transformGpuDiag';
import type {
  MoveSelectionPerfDiagSnapshot,
  MoveSelectionPerfEvent,
} from '../moveSelectionPerfDiag';
import type { GradientPreviewPayload } from '../useGradientTool';
import type { LayerAlphaSelectionStatus } from './useLayerAlphaSelection';
import { collectTileCoordsForRect } from '../movePreviewGpuSync';

export const MIN_GRADIENT_GUIDE_SCALE = 0.0001;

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

export const GPU_RESIDENCY_LOG_ENABLED = isGpuResidencyLogEnabled();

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

export function drawGradientGuideOverlay(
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
    __canvasOpenColorQuickPanel?: (x: number, y: number) => void;
    __canvasOpenColorQuickPanelAtLastPointer?: () => void;
    __canvasBeforeSelectionMutation?: (reason?: string) => void;
    __canvasBeforeLayerMutation?: (reason?: string) => void;
    __canvasClearLayer?: () => void;
    __getLayerImageData?: (layerId: string) => Promise<string | undefined>;
    __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
    __getLayerTileRgbaPayloads?: (
      layerId: string,
      tiles: Array<{ x: number; y: number }>
    ) => Promise<
      Array<{
        x: number;
        y: number;
        rgbaBytes?: number[];
        rgbaBase64?: string;
        rgbaByteLength?: number;
        rgbaCodec?: 'raw_rgba' | 'raw_rgba_lz4';
      }>
    >;
    __getFlattenedImage?: () => Promise<string | undefined>;
    __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
    __getThumbnail?: () => Promise<string | undefined>;
    __getThumbnailBytes?: () => Promise<number[] | undefined>;
    __loadLayerImages?: (
      layersData: Array<{
        id: string;
        imageData?: string;
        pngBytes?: Uint8Array | number[] | ArrayBuffer;
        rgbaBytes?: Uint8Array | number[] | ArrayBuffer;
        rgbaWidth?: number;
        rgbaHeight?: number;
        rgbaCodec?: 'raw_rgba' | 'raw_rgba_lz4';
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
    __moveSelectionPerfDiag?: () => boolean;
    __moveSelectionPerfDiagSet?: (enabled: boolean) => boolean;
    __moveSelectionPerfDiagEvents?: () => MoveSelectionPerfEvent[];
    __moveSelectionPerfDiagSnapshot?: () => MoveSelectionPerfDiagSnapshot;
    __moveSelectionPerfDiagReset?: () => boolean;
    __moveSelectionPerfDiagExportIssue237?: () => Promise<{
      summary: MoveSelectionPerfDiagSnapshot;
      previewPngBytes?: number[];
      committedPngBytes?: number[];
      diff: { compared: boolean; maxChannelDelta: number; changedPixels: number; reason?: string };
    }>;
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
    __canvasOpenFreeTransform?: () => boolean | Promise<boolean>;
    __canvasOpenSelectionFeatherDialog?: () => void;
    __canvasCommitTransformBeforeLayerSwitch?: (nextLayerId: string) => Promise<boolean>;
    __canvasLoadLayerAlphaSelection?: (layerId: string) => Promise<LayerAlphaSelectionStatus>;
    __strokeDiagnostics?: {
      onPointBuffered: () => void;
      onStrokeStart: () => void;
      onStrokeEnd: () => void;
      onStateChange: (state: string) => void;
    };
    __classicShiftDiag?: boolean;
  }
}

export type QueuedPoint = {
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

export const GPU_TILE_SIZE = 512;
export const GPU_LAYER_FORMAT: GPUTextureFormat = 'rgba8unorm';
const TRANSFORM_DIRTY_TILE_GUARD_PX = 2;
export const MIN_GPU_HISTORY_BUDGET_BYTES = 256 * 1024 * 1024;
const MAX_GPU_HISTORY_BUDGET_BYTES = 1024 * 1024 * 1024;
const GPU_HISTORY_BUDGET_RATIO = 0.2;
export const ENABLE_GPU_CURVES = true;
export const ENABLE_GPU_SELECTION_MOVE_PREVIEW = true;
const TILING_PREVIEW_ACTIVE_FPS = 12;
export const TILING_PREVIEW_ACTIVE_INTERVAL_MS = 1000 / TILING_PREVIEW_ACTIVE_FPS;
export const TILING_PREVIEW_FRAME_BUDGET_MS = 6;
export const TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT = 6;

export interface CompositeClipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface CompositeMovePreview {
  layerId: string;
  canvas: HTMLCanvasElement;
  dirtyRect?: CompositeClipRect | null;
}

export interface CompositeRenderOptions {
  clipRect?: CompositeClipRect | null;
  forceCpu?: boolean;
  movePreview?: CompositeMovePreview | null;
  tilingPreviewMode?: 'normal' | 'force';
  skipTilingPreviewRefresh?: boolean;
}

export interface PendingSelectionAutoFillPreview {
  path: Array<{ x: number; y: number }>;
  color: string;
  startedAt: number;
}

export function isLineTool(tool: ToolType | null): boolean {
  return tool === 'brush' || tool === 'eraser' || isToneTool(tool);
}

export function tileCoordKey(x: number, y: number): string {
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

export function resolveGpuHistoryBudgetBytes(residencyBudgetBytes: number): number {
  return Math.min(
    MAX_GPU_HISTORY_BUDGET_BYTES,
    Math.max(
      MIN_GPU_HISTORY_BUDGET_BYTES,
      Math.floor(residencyBudgetBytes * GPU_HISTORY_BUDGET_RATIO)
    )
  );
}

export function parseTrackedTileCoordKeys(tileKeys: Set<string>): Array<{ x: number; y: number }> {
  const tiles: Array<{ x: number; y: number }> = [];
  for (const key of tileKeys) {
    const coord = parseTileCoordKey(key);
    if (coord) {
      tiles.push(coord);
    }
  }
  return tiles;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function resolveTileCoordsForRectWithFallback(
  rect: { left: number; top: number; right: number; bottom: number } | null | undefined,
  width: number,
  height: number,
  tileSize: number
) {
  const tiles = collectTileCoordsForRect(rect ?? null, width, height, tileSize);
  if (tiles.length > 0) return tiles;
  return collectTileCoordsForRect(null, width, height, tileSize);
}

export function inflateTransformDirtyRect(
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
