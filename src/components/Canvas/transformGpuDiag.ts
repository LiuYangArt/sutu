const DIAG_HISTORY_LIMIT = 400;

export interface GpuTransformDiagEvent {
  seq: number;
  atMs: number;
  scope: string;
  event: string;
  payload?: unknown;
}

export interface GpuTransformDiagSnapshot {
  enabled: boolean;
  count: number;
  nextSeq: number;
  previewActive: boolean;
  lastClearReason: string | null;
  lastFallbackReason: string | null;
  sessionOwner: string | null;
  events: GpuTransformDiagEvent[];
}

let enabled = false;
let seq = 1;
const history: GpuTransformDiagEvent[] = [];

interface TransformDiagWindow {
  __gpuTransformDiagEnabled?: boolean;
  __gpuTransformTiming?: boolean;
}

function getWindowRef(): (Window & TransformDiagWindow) | null {
  if (typeof window === 'undefined') return null;
  return window as Window & TransformDiagWindow;
}

function syncEnabledFromWindow(): boolean {
  const win = getWindowRef();
  if (win && typeof win.__gpuTransformDiagEnabled === 'boolean') {
    enabled = win.__gpuTransformDiagEnabled;
  }
  return enabled;
}

function getStringPayloadField(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

export function isGpuTransformDiagEnabled(): boolean {
  return !getWindowRef()?.__gpuTransformTiming && syncEnabledFromWindow();
}

export function setGpuTransformDiagEnabled(next: boolean): boolean {
  enabled = Boolean(next);
  const win = getWindowRef();
  if (win) {
    win.__gpuTransformDiagEnabled = enabled;
  }
  return enabled;
}

export function logGpuTransformDiag(scope: string, event: string, payload?: unknown): void {
  const timing = getWindowRef()?.__gpuTransformTiming;
  if (
    timing &&
    !/react:session-commit|geometry|handlePointerDown:captured|openSession|commitSession|renderGpuTransformPreview|commitGpuTransformWithReadback|Fallback|applyPreviewCpu/.test(
      event
    )
  )
    return;
  if (!timing && !syncEnabledFromWindow()) return;
  const entry: GpuTransformDiagEvent = {
    seq,
    atMs: performance.now(),
    scope,
    event,
    payload,
  };
  seq += 1;
  history.push(entry);
  const limit = timing ? 5000 : DIAG_HISTORY_LIMIT;
  if (history.length > limit) {
    history.splice(0, history.length - limit);
  }
  if (timing) return;
  if (payload === undefined) {
    console.info('[GpuTransformDiag]', entry);
  } else {
    console.info('[GpuTransformDiag]', entry, payload);
  }
}

export function getGpuTransformDiagEvents(): GpuTransformDiagEvent[] {
  return history.slice();
}

export function resetGpuTransformDiagEvents(): boolean {
  history.length = 0;
  seq = 1;
  return true;
}

export function getGpuTransformDiagSnapshot(): GpuTransformDiagSnapshot {
  let previewActive = false;
  let sessionOwner: string | null = null;
  for (const event of history) {
    if (event.event === 'renderGpuTransformPreview:success') {
      previewActive = true;
    } else if (event.event === 'clearGpuTransformPreview') {
      previewActive = false;
    }

    if (event.scope === 'FreeTransform' && event.event === 'openSession:created') {
      sessionOwner = 'transform';
    } else if (event.scope === 'FreeTransform' && event.event === 'clearSession:start') {
      sessionOwner = null;
    }
  }

  let lastClearReason: string | null = null;
  let lastFallbackReason: string | null = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (!entry) continue;
    if (lastClearReason === null && entry.event === 'clearGpuTransformPreview') {
      lastClearReason = getStringPayloadField(entry.payload, 'reason');
    }
    if (
      lastFallbackReason === null &&
      (entry.event === 'handleGpuTransformFallback' || entry.event === 'notifyGpuFallback')
    ) {
      lastFallbackReason = getStringPayloadField(entry.payload, 'reason');
    }
    if (lastClearReason !== null && lastFallbackReason !== null) break;
  }

  return {
    enabled: syncEnabledFromWindow(),
    count: history.length,
    nextSeq: seq,
    previewActive,
    lastClearReason,
    lastFallbackReason,
    sessionOwner,
    events: history.slice(),
  };
}
