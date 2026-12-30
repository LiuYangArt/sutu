import type { Rect } from '@/utils/strokeBuffer';

const DEFAULT_DIAGNOSTIC_COPY_BYTES_THRESHOLD = 64 * 1024 * 1024;
const DEFAULT_DIAGNOSTIC_PENDING_THRESHOLD_MS = 300;

interface StrokeAccumulatorDiagnosticsWindow {
  __gpuBrushDiag?: boolean;
  __gpuBrushDiagCopyBytesThreshold?: number;
  __gpuBrushDiagPendingMsThreshold?: number;
}

function readPositiveWindowNumber(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

function getStrokeAccumulatorDiagnosticsWindow(): StrokeAccumulatorDiagnosticsWindow | null {
  if (typeof window === 'undefined') {
    return null;
  }
  return window as unknown as StrokeAccumulatorDiagnosticsWindow;
}

function pushBoundedEntry<T>(entries: T[], entry: T, limit: number): void {
  entries.push(entry);
  if (entries.length > limit) {
    entries.shift();
  }
}

function resolvePendingDurationMs(nowMs: number, pendingSinceMs: number | null): number {
  if (pendingSinceMs === null) {
    return 0;
  }
  return nowMs - pendingSinceMs;
}

export interface DebugRect {
  rect: Rect;
  label: string;
  color: string;
}

export interface GpuDiagnosticEvent {
  kind: string;
  atMs: number;
  payload: Record<string, unknown>;
}

export interface GpuUncapturedErrorSnapshot {
  atMs: number;
  message: string;
  name: string;
  constructorName: string;
  recentSubmitLabel: string | null;
}

export function getStrokeAccumulatorNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function shouldLogStrokeAccumulatorDiagnostics(): boolean {
  return Boolean(getStrokeAccumulatorDiagnosticsWindow()?.__gpuBrushDiag);
}

export function getStrokeAccumulatorDiagnosticCopyBytesThreshold(): number {
  const value = getStrokeAccumulatorDiagnosticsWindow()?.__gpuBrushDiagCopyBytesThreshold;
  return readPositiveWindowNumber(value, DEFAULT_DIAGNOSTIC_COPY_BYTES_THRESHOLD);
}

export function getStrokeAccumulatorDiagnosticPendingThresholdMs(): number {
  const value = getStrokeAccumulatorDiagnosticsWindow()?.__gpuBrushDiagPendingMsThreshold;
  return readPositiveWindowNumber(value, DEFAULT_DIAGNOSTIC_PENDING_THRESHOLD_MS);
}

export function getStrokeAccumulatorRectArea(rect: Rect | null): number {
  if (!rect) return 0;
  return Math.max(0, rect.right - rect.left) * Math.max(0, rect.bottom - rect.top);
}

export function serializeStrokeAccumulatorError(error: unknown): {
  name: string;
  message: string;
  constructorName: string;
} {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      constructorName: error.constructor?.name ?? 'Error',
    };
  }
  if (typeof error === 'object' && error !== null) {
    const maybeObj = error as {
      name?: unknown;
      message?: unknown;
      constructor?: { name?: string };
    };
    return {
      name: typeof maybeObj.name === 'string' ? maybeObj.name : 'UnknownError',
      message: typeof maybeObj.message === 'string' ? maybeObj.message : String(error),
      constructorName: maybeObj.constructor?.name ?? 'Object',
    };
  }
  return {
    name: 'UnknownError',
    message: String(error),
    constructorName: typeof error,
  };
}

export function pushStrokeAccumulatorDiagnosticEvent(args: {
  events: GpuDiagnosticEvent[];
  kind: string;
  atMs: number;
  payload: Record<string, unknown>;
  forceLog?: boolean;
  logDiagnostics: boolean;
}): void {
  const { events, kind, atMs, payload, forceLog = false, logDiagnostics } = args;
  pushBoundedEntry(events, { kind, atMs, payload }, 40);

  if (forceLog || logDiagnostics) {
    const logFn = forceLog ? console.error : console.warn;
    logFn(`[GPUStrokeAccumulator][Diag] ${kind}`, payload);
  }
}

export function recordStrokeAccumulatorSubmit(args: {
  submitHistory: Array<{ label: string; atMs: number }>;
  label: string;
  atMs: number;
}): void {
  const { submitHistory, label, atMs } = args;
  pushBoundedEntry(submitHistory, { label, atMs }, 20);
}

export function buildStrokeAccumulatorDebugRects(args: {
  combined: Rect;
  hasCombined: boolean;
  lastPreviewUpdateRect: Rect | null;
  lastPreviewUpdateSource: 'combined-dirty' | 'batch-union' | null;
  previewUpdateCount: number;
  lastPreviewUpdateMs: number | null;
  previewUpdateSkipCount: number;
  lastPrimaryBatchRect: Rect | null;
  lastPrimaryBatchLabel: string | null;
  lastDualBatchRect: Rect | null;
  lastDualBatchLabel: string | null;
}): DebugRect[] {
  const rects: DebugRect[] = [];

  if (args.hasCombined) {
    rects.push({ rect: args.combined, label: 'combined-dirty', color: '#34c759' });
  }

  if (args.lastPreviewUpdateRect) {
    const parts: string[] = ['preview-update'];
    if (args.lastPreviewUpdateSource) {
      parts.push(`(${args.lastPreviewUpdateSource})`);
    }
    if (args.previewUpdateCount > 0) {
      parts.push(`#${args.previewUpdateCount}`);
    }
    if (args.lastPreviewUpdateMs !== null) {
      parts.push(`${Math.round(args.lastPreviewUpdateMs)}ms`);
    }
    if (args.previewUpdateSkipCount > 0) {
      parts.push(`skip:${args.previewUpdateSkipCount}`);
    }
    rects.push({
      rect: args.lastPreviewUpdateRect,
      label: parts.join(' '),
      color: '#ffd60a',
    });
  }

  if (args.lastPrimaryBatchRect) {
    rects.push({
      rect: args.lastPrimaryBatchRect,
      label: args.lastPrimaryBatchLabel ?? 'primary-batch',
      color: '#ff3b30',
    });
  }

  if (args.lastDualBatchRect) {
    rects.push({
      rect: args.lastDualBatchRect,
      label: args.lastDualBatchLabel ?? 'dual-batch',
      color: '#0a84ff',
    });
  }

  return rects;
}

export function buildStrokeAccumulatorDiagnosticSnapshot(args: {
  diagnosticsSessionId: number;
  resetAtMs: number;
  width: number;
  height: number;
  currentRenderScale: number;
  previewReadbackEnabled: boolean;
  previewUpdateCount: number;
  previewUpdateSkipCount: number;
  diagPreviewUpdateCount: number;
  diagPreviewSkipCount: number;
  lastPreviewUpdateSource: 'combined-dirty' | 'batch-union' | null;
  lastPreviewUpdateMs: number | null;
  previewMaxCopyBytes: number;
  diagPreviewMaxCopyBytes: number;
  previewUpdatePending: boolean;
  previewPendingSinceMs: number | null;
  nowMs: number;
  dualMaskCopyCount: number;
  dualMaskCopyPixels: number;
  diagDualMaskCopyCount: number;
  diagDualMaskCopyPixels: number;
  lastPrimaryBatchLabel: string | null;
  lastDualBatchLabel: string | null;
  lastSubmitLabel: string | null;
  lastSubmitAtMs: number | null;
  submitHistory: Array<{ label: string; atMs: number }>;
  uncapturedErrors: GpuUncapturedErrorSnapshot[];
  events: GpuDiagnosticEvent[];
  fallbackRequest: string | null;
  deviceLost: boolean;
  sparseScratch?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    diagnosticsSessionId: args.diagnosticsSessionId,
    resetAtMs: args.resetAtMs,
    canvas: {
      width: args.width,
      height: args.height,
      renderScale: args.currentRenderScale,
      previewReadbackEnabled: args.previewReadbackEnabled,
    },
    preview: {
      strokeUpdateCount: args.previewUpdateCount,
      strokeSkipCount: args.previewUpdateSkipCount,
      totalUpdateCount: args.diagPreviewUpdateCount,
      totalSkipCount: args.diagPreviewSkipCount,
      lastSource: args.lastPreviewUpdateSource,
      lastMs: args.lastPreviewUpdateMs,
      strokeMaxCopyBytes: args.previewMaxCopyBytes,
      totalMaxCopyBytes: args.diagPreviewMaxCopyBytes,
      pending: args.previewUpdatePending,
      pendingMs: resolvePendingDurationMs(args.nowMs, args.previewPendingSinceMs),
    },
    dual: {
      strokeMaskCopyCount: args.dualMaskCopyCount,
      strokeMaskCopyPixels: args.dualMaskCopyPixels,
      totalMaskCopyCount: args.diagDualMaskCopyCount,
      totalMaskCopyPixels: args.diagDualMaskCopyPixels,
      lastPrimaryBatchLabel: args.lastPrimaryBatchLabel,
      lastDualBatchLabel: args.lastDualBatchLabel,
    },
    submit: {
      lastLabel: args.lastSubmitLabel,
      lastAtMs: args.lastSubmitAtMs,
      recent: args.submitHistory.slice(-8),
    },
    uncapturedErrors: args.uncapturedErrors.slice(-8),
    events: args.events.slice(-20),
    fallbackRequest: args.fallbackRequest,
    deviceLost: args.deviceLost,
    ...(args.sparseScratch ? { sparseScratch: args.sparseScratch } : {}),
  };
}
