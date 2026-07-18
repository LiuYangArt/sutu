import {
  appConfigDir,
  getRuntimeAdapterKind,
  join,
  mkdir,
  writeTextFile,
} from '@/platform/adapter';

interface ArtboardPerfPayload {
  [key: string]: unknown;
}

interface ArtboardFlowRecord {
  kind: string;
  startedAtMs: number;
  lastEventAtMs: number;
  payload: ArtboardPerfPayload | undefined;
}

interface ArtboardPerfRecord extends ArtboardPerfPayload {
  label: string;
}

const activeArtboardFlowIds = new Map<string, string>();
const artboardFlows = new Map<string, ArtboardFlowRecord>();
let nextArtboardFlowId = 0;
let perfLogWriteQueue: Promise<void> = Promise.resolve();
let perfLogPathPromise: Promise<string | null> | null = null;
let perfLogWriteFailed = false;
const perfLogSessionId = createPerfLogSessionId();

function createPerfLogSessionId(): string {
  return new Date().toISOString().replace(/[.:]/g, '-');
}

function roundPerfMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function isTauriPerfLogEnabled(): boolean {
  return typeof window !== 'undefined' && getRuntimeAdapterKind() === 'tauri';
}

function serializePerfRecord(record: ArtboardPerfRecord): string {
  return JSON.stringify({
    session_id: perfLogSessionId,
    recorded_at: new Date().toISOString(),
    ...record,
  });
}

async function resolveArtboardPerfLogPath(): Promise<string | null> {
  if (!isArtboardPerfEnabled() || !isTauriPerfLogEnabled()) {
    return null;
  }
  if (!perfLogPathPromise) {
    perfLogPathPromise = (async () => {
      const configDir = await appConfigDir();
      const logsDir = await join(configDir, 'logs');
      await mkdir(logsDir, { recursive: true });
      const path = await join(logsDir, `artboard-perf-${perfLogSessionId}.ndjson`);
      (
        window as Window & { __SUTU_ARTBOARD_PERF_LOG_FILE__?: string }
      ).__SUTU_ARTBOARD_PERF_LOG_FILE__ = path;
      return path;
    })().catch((error) => {
      perfLogPathPromise = null;
      if (!perfLogWriteFailed) {
        perfLogWriteFailed = true;
        console.warn('[artboard-perf] failed to initialize log file', error);
      }
      return null;
    });
  }
  return perfLogPathPromise;
}

function queueArtboardPerfLog(record: ArtboardPerfRecord): void {
  if (!isTauriPerfLogEnabled()) {
    return;
  }
  const line = `${serializePerfRecord(record)}\n`;
  perfLogWriteQueue = perfLogWriteQueue
    .then(async () => {
      const path = await resolveArtboardPerfLogPath();
      if (!path) {
        return;
      }
      await writeTextFile(path, line, { append: true, create: true });
    })
    .catch((error) => {
      if (!perfLogWriteFailed) {
        perfLogWriteFailed = true;
        console.warn('[artboard-perf] failed to append log file', error);
      }
    });
}

export function isArtboardPerfEnabled(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return (
      (window as Window & { __SUTU_ARTBOARD_PERF__?: boolean }).__SUTU_ARTBOARD_PERF__ === true ||
      window.localStorage.getItem('sutu.artboardPerf') === '1'
    );
  } catch {
    return false;
  }
}

export function logArtboardPerf(label: string, payload?: ArtboardPerfPayload): void {
  if (!isArtboardPerfEnabled()) {
    return;
  }
  const record = {
    label,
    ...(payload ?? {}),
  } satisfies ArtboardPerfRecord;
  console.info('[artboard-perf]', record);
  queueArtboardPerfLog(record);
}

export function startArtboardPerf(
  label: string,
  payload?: ArtboardPerfPayload
): (extra?: ArtboardPerfPayload) => number {
  const start = performance.now();
  return (extra?: ArtboardPerfPayload) => {
    const durationMs = performance.now() - start;
    logArtboardPerf(label, {
      duration_ms: roundPerfMs(durationMs),
      ...(payload ?? {}),
      ...(extra ?? {}),
    });
    return durationMs;
  };
}

export function startArtboardFlow(kind: string, payload?: ArtboardPerfPayload): string {
  const startedAtMs = performance.now();
  const flowId = `${kind}-${++nextArtboardFlowId}`;
  artboardFlows.set(flowId, {
    kind,
    startedAtMs,
    lastEventAtMs: startedAtMs,
    payload,
  });
  activeArtboardFlowIds.set(kind, flowId);
  logArtboardPerf('artboard flow', {
    flow_kind: kind,
    flow_id: flowId,
    event: 'started',
    since_start_ms: 0,
    step_ms: 0,
    ...(payload ?? {}),
  });
  return flowId;
}

export function getActiveArtboardFlowId(kind: string): string | null {
  return activeArtboardFlowIds.get(kind) ?? null;
}

export function markArtboardFlow(
  flowId: string | null | undefined,
  event: string,
  payload?: ArtboardPerfPayload
): void {
  if (!flowId) {
    return;
  }
  const flow = artboardFlows.get(flowId);
  if (!flow) {
    return;
  }
  const now = performance.now();
  logArtboardPerf('artboard flow', {
    flow_kind: flow.kind,
    flow_id: flowId,
    event,
    since_start_ms: roundPerfMs(now - flow.startedAtMs),
    step_ms: roundPerfMs(now - flow.lastEventAtMs),
    ...(flow.payload ?? {}),
    ...(payload ?? {}),
  });
  flow.lastEventAtMs = now;
}

export function finishArtboardFlow(
  flowId: string | null | undefined,
  event: string,
  payload?: ArtboardPerfPayload
): void {
  if (!flowId) {
    return;
  }
  const flow = artboardFlows.get(flowId);
  if (!flow) {
    return;
  }
  markArtboardFlow(flowId, event, payload);
  artboardFlows.delete(flowId);
  if (activeArtboardFlowIds.get(flow.kind) === flowId) {
    activeArtboardFlowIds.delete(flow.kind);
  }
}

function waitForAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export async function finishActiveArtboardFlowAfterPaint(
  kind: string,
  label: string,
  payload?: ArtboardPerfPayload,
  options?: { finish?: boolean }
): Promise<void> {
  const flowId = getActiveArtboardFlowId(kind);
  if (!flowId) return;
  const flow = artboardFlows.get(flowId);
  if (!flow) return;
  await waitForAnimationFrame();
  await waitForAnimationFrame();
  const durationMs = performance.now() - flow.startedAtMs;
  logArtboardPerf(label, {
    duration_ms: roundPerfMs(durationMs),
    flow_kind: kind,
    flow_id: flowId,
    ...(flow.payload ?? {}),
    ...(payload ?? {}),
  });
  if (options?.finish !== false) {
    finishArtboardFlow(flowId, 'painted', payload);
  } else {
    markArtboardFlow(flowId, 'painted', payload);
  }
}
