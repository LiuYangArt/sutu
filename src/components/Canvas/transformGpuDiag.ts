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
  events: GpuTransformDiagEvent[];
}

let enabled = false;
let seq = 1;
const history: GpuTransformDiagEvent[] = [];

interface TransformDiagWindow {
  __gpuTransformDiagEnabled?: boolean;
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

export function isGpuTransformDiagEnabled(): boolean {
  return syncEnabledFromWindow();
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
  if (!syncEnabledFromWindow()) return;
  const entry: GpuTransformDiagEvent = {
    seq,
    atMs: performance.now(),
    scope,
    event,
    payload,
  };
  seq += 1;
  history.push(entry);
  if (history.length > DIAG_HISTORY_LIMIT) {
    history.splice(0, history.length - DIAG_HISTORY_LIMIT);
  }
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
  return {
    enabled: syncEnabledFromWindow(),
    count: history.length,
    nextSeq: seq,
    events: history.slice(),
  };
}
