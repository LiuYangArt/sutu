/**
 * Machine-readable performance diagnostics for the layer-alpha selection
 * pipeline (issue #241). Records are kept in a bounded in-memory history for
 * benchmarks and tests; nothing is logged unless the window flag
 * `__layerAlphaSelectionPerfDiagEnabled` is set, so production stays quiet.
 */
export interface LayerAlphaSelectionPerfRecord {
  requestId: number;
  layerId: string;
  sourceMode: 'gpu' | 'cpu';
  documentWidth: number;
  documentHeight: number;
  startedAt: number;
  /** Ctrl/Cmd-click -> layer pixels available on the main thread. */
  readbackMs: number | null;
  /** Click -> exact selection mask committed to the store (phase A). */
  maskReadyMs: number | null;
  /** Synchronous store commit + history push duration for phase A. */
  applyMs: number | null;
  /** Click -> display marching ants LODs landed in the store (phase B). */
  outlineReadyMs: number | null;
  status: string | null;
  workerPrepMs: number | null;
  workerOutlineMs: number | null;
  thresholdPixelCount: number | null;
  outlinePointCount: number | null;
  outlineDroppedContourCount: number | null;
  error: string | null;
}

export type LayerAlphaSelectionPerfPatch = Partial<
  Omit<LayerAlphaSelectionPerfRecord, 'requestId'>
>;

interface LayerAlphaSelectionPerfDiagWindow {
  __layerAlphaSelectionPerfDiagEnabled?: boolean;
}

const MAX_HISTORY = 64;
const records = new Map<number, LayerAlphaSelectionPerfRecord>();
const history: LayerAlphaSelectionPerfRecord[] = [];

function isDiagEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    (window as Window & LayerAlphaSelectionPerfDiagWindow).__layerAlphaSelectionPerfDiagEnabled ===
    true
  );
}

function logIfEnabled(record: LayerAlphaSelectionPerfRecord): void {
  if (!isDiagEnabled()) return;
  console.info('[LayerAlphaSelectionPerf]', { ...record });
}

export function beginLayerAlphaSelectionPerf(init: {
  requestId: number;
  layerId: string;
  sourceMode: 'gpu' | 'cpu';
  documentWidth: number;
  documentHeight: number;
}): void {
  const record: LayerAlphaSelectionPerfRecord = {
    ...init,
    startedAt: performance.now(),
    readbackMs: null,
    maskReadyMs: null,
    applyMs: null,
    outlineReadyMs: null,
    status: null,
    workerPrepMs: null,
    workerOutlineMs: null,
    thresholdPixelCount: null,
    outlinePointCount: null,
    outlineDroppedContourCount: null,
    error: null,
  };
  records.set(init.requestId, record);
  history.push(record);
  if (history.length > MAX_HISTORY) {
    const removed = history.shift();
    if (removed && removed.status === null) {
      records.delete(removed.requestId);
    }
  }
}

/**
 * Patch a record. `*-Ms` timing fields are measured from record start when
 * passed as `{ fromStart: true }` via {@link markLayerAlphaSelectionPerfAt}.
 */
export function markLayerAlphaSelectionPerf(
  requestId: number,
  patch: LayerAlphaSelectionPerfPatch
): void {
  const record = records.get(requestId);
  if (!record) return;
  Object.assign(record, patch);
  if (patch.status && patch.status !== 'stale') {
    logIfEnabled(record);
  }
}

/** Convenience: set a timing field to (now - record start). */
export function markLayerAlphaSelectionPerfAt(
  requestId: number,
  field: 'readbackMs' | 'maskReadyMs' | 'applyMs' | 'outlineReadyMs'
): void {
  const record = records.get(requestId);
  if (!record) return;
  record[field] = performance.now() - record.startedAt;
  if (field === 'outlineReadyMs') {
    logIfEnabled(record);
  }
}

export function getLayerAlphaSelectionPerfHistory(): readonly LayerAlphaSelectionPerfRecord[] {
  return history;
}

export function clearLayerAlphaSelectionPerfHistory(): void {
  records.clear();
  history.length = 0;
}
