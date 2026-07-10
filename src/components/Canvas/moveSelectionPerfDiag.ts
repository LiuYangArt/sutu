const DIAG_HISTORY_LIMIT = 1000;

export const MOVE_SELECTION_PERF_EVENT_NAMES = [
  'session-start',
  'history-ready',
  'gpu-prepare-start',
  'gpu-prepare-success',
  'gpu-prepare-fail',
  'preview-frame',
  'base-upload',
  'source-upload',
  'readback',
  'commit-start',
  'commit-success',
  'commit-fail',
  'session-cancel',
  'session-cleanup',
] as const;

export type MoveSelectionPerfEventName = (typeof MOVE_SELECTION_PERF_EVENT_NAMES)[number];

export interface MoveSelectionPerfEventPayload {
  sessionId?: string;
  cpuDurationMs?: number;
  backend?: string;
  dirtyTileCount?: number;
  bytes?: number;
  [key: string]: unknown;
}

export interface MoveSelectionPerfEvent {
  seq: number;
  atMs: number;
  event: MoveSelectionPerfEventName;
  payload?: MoveSelectionPerfEventPayload;
}

export interface MoveSelectionFrameSummary {
  sampleCount: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  dirtyTileCount: number;
  maxDirtyTileCount: number;
  backendCounts: Record<string, number>;
}

export interface MoveSelectionTransferSummary {
  count: number;
  bytes: number;
}

export interface MoveSelectionPerfDiagSnapshot {
  enabled: boolean;
  count: number;
  nextSeq: number;
  eventCounts: Record<MoveSelectionPerfEventName, number>;
  frame: MoveSelectionFrameSummary;
  upload: {
    total: MoveSelectionTransferSummary;
    base: MoveSelectionTransferSummary;
    source: MoveSelectionTransferSummary;
  };
  readback: MoveSelectionTransferSummary;
  events: MoveSelectionPerfEvent[];
}

interface MoveSelectionPerfDiagWindow {
  __moveSelectionPerfDiagEnabled?: boolean;
}

let enabled = false;
let seq = 1;
const history: MoveSelectionPerfEvent[] = [];

function getWindowRef(): (Window & MoveSelectionPerfDiagWindow) | null {
  if (typeof window === 'undefined') return null;
  return window as Window & MoveSelectionPerfDiagWindow;
}

function syncEnabledFromWindow(): boolean {
  const win = getWindowRef();
  if (win && typeof win.__moveSelectionPerfDiagEnabled === 'boolean') {
    enabled = win.__moveSelectionPerfDiagEnabled;
  }
  return enabled;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function percentile(sortedValues: number[], ratio: number): number {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(sortedValues.length * ratio) - 1)
  );
  return sortedValues[index] ?? 0;
}

function createEventCounts(): Record<MoveSelectionPerfEventName, number> {
  return Object.fromEntries(MOVE_SELECTION_PERF_EVENT_NAMES.map((event) => [event, 0])) as Record<
    MoveSelectionPerfEventName,
    number
  >;
}

function addTransfer(
  summary: MoveSelectionTransferSummary,
  payload?: MoveSelectionPerfEventPayload
) {
  summary.count += 1;
  summary.bytes += finiteNonNegative(payload?.bytes);
}

export function isMoveSelectionPerfDiagEnabled(): boolean {
  return syncEnabledFromWindow();
}

export function setMoveSelectionPerfDiagEnabled(next: boolean): boolean {
  enabled = Boolean(next);
  const win = getWindowRef();
  if (win) win.__moveSelectionPerfDiagEnabled = enabled;
  return enabled;
}

export function enableMoveSelectionPerfDiag(next = true): boolean {
  return setMoveSelectionPerfDiagEnabled(next);
}

export function logMoveSelectionPerfDiag(
  event: MoveSelectionPerfEventName,
  payload?: MoveSelectionPerfEventPayload
): void {
  if (!syncEnabledFromWindow()) return;
  history.push({ seq, atMs: performance.now(), event, payload });
  seq += 1;
  if (history.length > DIAG_HISTORY_LIMIT) {
    history.splice(0, history.length - DIAG_HISTORY_LIMIT);
  }
}

export function getMoveSelectionPerfDiagEvents(): MoveSelectionPerfEvent[] {
  return history.slice();
}

export function resetMoveSelectionPerfDiagEvents(): boolean {
  history.length = 0;
  seq = 1;
  return true;
}

export function getMoveSelectionPerfDiagSnapshot(): MoveSelectionPerfDiagSnapshot {
  const eventCounts = createEventCounts();
  const frameDurations: number[] = [];
  const backendCounts: Record<string, number> = {};
  let dirtyTileCount = 0;
  let maxDirtyTileCount = 0;
  const base = { count: 0, bytes: 0 };
  const source = { count: 0, bytes: 0 };
  const readback = { count: 0, bytes: 0 };

  for (const entry of history) {
    eventCounts[entry.event] += 1;
    if (entry.event === 'preview-frame') {
      frameDurations.push(finiteNonNegative(entry.payload?.cpuDurationMs));
      const backend =
        typeof entry.payload?.backend === 'string' && entry.payload.backend.length > 0
          ? entry.payload.backend
          : 'unknown';
      backendCounts[backend] = (backendCounts[backend] ?? 0) + 1;
      const tiles = finiteNonNegative(entry.payload?.dirtyTileCount);
      dirtyTileCount += tiles;
      maxDirtyTileCount = Math.max(maxDirtyTileCount, tiles);
    } else if (entry.event === 'base-upload') {
      addTransfer(base, entry.payload);
    } else if (entry.event === 'source-upload') {
      addTransfer(source, entry.payload);
    } else if (entry.event === 'readback') {
      addTransfer(readback, entry.payload);
    }
  }

  frameDurations.sort((a, b) => a - b);

  return {
    enabled: syncEnabledFromWindow(),
    count: history.length,
    nextSeq: seq,
    eventCounts,
    frame: {
      sampleCount: frameDurations.length,
      p50Ms: percentile(frameDurations, 0.5),
      p95Ms: percentile(frameDurations, 0.95),
      p99Ms: percentile(frameDurations, 0.99),
      dirtyTileCount,
      maxDirtyTileCount,
      backendCounts,
    },
    upload: {
      total: { count: base.count + source.count, bytes: base.bytes + source.bytes },
      base,
      source,
    },
    readback,
    events: history.slice(),
  };
}
