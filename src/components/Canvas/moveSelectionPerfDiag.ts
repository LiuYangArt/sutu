const DIAG_HISTORY_LIMIT = 1000;

export const MOVE_SELECTION_PERF_EVENT_NAMES = [
  'pointerdown-enter',
  'session-start',
  'selection-extract-start',
  'selection-extract-end',
  'base-build-start',
  'base-build-end',
  'source-build-end',
  'floating-session-bind',
  'floating-session-upsert',
  'floating-session-clone',
  'gpu-sync-start',
  'gpu-sync-end',
  'history-capture-start',
  'history-capture-end',
  'history-ready',
  'gpu-prepare-start',
  'gpu-prepare-success',
  'gpu-prepare-fail',
  'gpu-preview-mask-mode',
  'gpu-preview-first-submit',
  'first-preview-painted',
  'preview-frame',
  'present-frame',
  'present-overlay-missing',
  'base-upload',
  'source-upload',
  'readback',
  'commit-start',
  'commit-success',
  'commit-fail',
  'session-cancel',
  'session-cleanup',
  'memory-sample',
  'undo-start',
  'undo-end',
  'redo-start',
  'redo-end',
  'undo-gpu-apply-start',
  'undo-gpu-apply-end',
  'redo-gpu-apply-start',
  'redo-gpu-apply-end',
  'undo-cpu-read-start',
  'undo-cpu-read-end',
  'redo-cpu-read-start',
  'redo-cpu-read-end',
  'undo-cpu-write-start',
  'undo-cpu-write-end',
  'redo-cpu-write-start',
  'redo-cpu-write-end',
  'undo-gpu-upload-start',
  'undo-gpu-upload-end',
  'redo-gpu-upload-start',
  'redo-gpu-upload-end',
  'undo-selection-apply-start',
  'undo-selection-apply-end',
  'redo-selection-apply-start',
  'redo-selection-apply-end',
  'undo-thumbnail-start',
  'undo-thumbnail-end',
  'redo-thumbnail-start',
  'redo-thumbnail-end',
  'undo-render-start',
  'undo-render-end',
  'redo-render-start',
  'redo-render-end',
  'flatten-forced',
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

export interface MoveSelectionPhaseSummary {
  count: number;
  totalMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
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
  phases: Record<string, MoveSelectionPhaseSummary>;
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

function summarizePhaseSamples(
  samples: Record<string, { durations: number[]; bytes: number }>
): Record<string, MoveSelectionPhaseSummary> {
  const phases: Record<string, MoveSelectionPhaseSummary> = {};
  for (const [name, sample] of Object.entries(samples)) {
    const durations = [...sample.durations].sort((a, b) => a - b);
    phases[name] = {
      count: durations.length,
      totalMs: durations.reduce((sum, value) => sum + value, 0),
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      p99Ms: percentile(durations, 0.99),
      maxMs: durations[durations.length - 1] ?? 0,
      bytes: sample.bytes,
    };
  }
  return phases;
}

function phaseNameForEvent(
  event: MoveSelectionPerfEventName,
  payload?: MoveSelectionPerfEventPayload
): string | null {
  if (
    event === 'commit-success' ||
    event === 'commit-fail' ||
    (event === 'session-cleanup' && payload?.cpuDurationMs !== undefined)
  ) {
    return 'commit';
  }
  if (!event.endsWith('-end')) return null;
  return event.slice(0, -'-end'.length);
}

function addDerivedLatency(
  samples: Record<string, { durations: number[]; bytes: number }>,
  name: string,
  start: MoveSelectionPerfEvent | undefined,
  end: MoveSelectionPerfEvent | undefined
): void {
  if (!start || !end || end.atMs < start.atMs) return;
  const phase = (samples[name] ??= { durations: [], bytes: 0 });
  phase.durations.push(end.atMs - start.atMs);
}

function addDerivedPhaseSamples(
  samples: Record<string, { durations: number[]; bytes: number }>,
  events: readonly MoveSelectionPerfEvent[]
): void {
  const first = (event: MoveSelectionPerfEventName) =>
    events.find((entry) => entry.event === event);
  const last = (event: MoveSelectionPerfEventName) =>
    [...events].reverse().find((entry) => entry.event === event);
  const firstPainted = first('first-preview-painted') ?? first('preview-frame');

  addDerivedLatency(
    samples,
    'pointerdown-to-first-painted',
    first('pointerdown-enter'),
    firstPainted
  );
  addDerivedLatency(
    samples,
    'pointerup-to-stable',
    first('commit-start'),
    first('commit-success') ?? first('session-cleanup')
  );
  addDerivedLatency(samples, 'undo-to-stable', first('undo-start'), first('undo-render-end'));
  addDerivedLatency(samples, 'redo-to-stable', first('redo-start'), last('redo-render-end'));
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
  const phaseSamples: Record<string, { durations: number[]; bytes: number }> = {};

  for (const entry of history) {
    eventCounts[entry.event] += 1;
    const phaseName = phaseNameForEvent(entry.event, entry.payload);
    const duration = finiteNonNegative(entry.payload?.cpuDurationMs);
    if (phaseName && duration > 0) {
      const phase = (phaseSamples[phaseName] ??= { durations: [], bytes: 0 });
      phase.durations.push(duration);
      phase.bytes += finiteNonNegative(entry.payload?.bytes);
    }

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
  addDerivedPhaseSamples(phaseSamples, history);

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
    phases: summarizePhaseSamples(phaseSamples),
    events: history.slice(),
  };
}
