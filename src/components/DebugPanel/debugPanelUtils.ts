import type { GpuBrushCommitMetricsSnapshot, GpuBrushCommitReadbackMode } from '@/gpu';
import type { KritaPressureGateResult } from '@/engine/kritaParityInput/testing/gateRunner';
import type { FixedStrokeCaptureLoadResult } from '../../test';
import type {
  DebugPanelWindow,
  GpuBrushDiagnosticsSnapshot,
  GpuLayerStackCacheStatsSnapshot,
  M4ParityGateResult,
  Phase6B3CaptureResult,
  Phase6B3ModeAggregate,
  Phase6B3RoundResult,
  RAfFrameSamplingSummary,
  RAfFrameSlice,
} from './types';

export const DEFAULT_MANUAL_GATE_CHECKLIST = {
  noThinStart: false,
  noMissingOrDisappear: false,
  noTailDab: false,
} as const;

export const PHASE6B_TARGET_DURATION_MS = 30_000;
export const PILOT_BASELINE_A_TOTAL_MS = 62.27;
export const PILOT_READBACK_NEAR_ZERO_MS = 2;
export const PHASE6B3_READBACK_SEQUENCE: GpuBrushCommitReadbackMode[] = [
  'enabled',
  'disabled',
  'disabled',
  'enabled',
];
export const FIXED_CAPTURE_MISSING_MESSAGE =
  'Fixed capture not found. Please click "Start Recording" and then "Stop & Save Fixed Case".';

export function asGpuDiagnosticsSnapshot(value: unknown): GpuBrushDiagnosticsSnapshot {
  if (!value || typeof value !== 'object') {
    return {};
  }
  return value as GpuBrushDiagnosticsSnapshot;
}

export function asGpuBrushCommitMetricsSnapshot(
  value: unknown
): GpuBrushCommitMetricsSnapshot | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as GpuBrushCommitMetricsSnapshot;
}

export function asGpuLayerStackCacheStatsSnapshot(
  value: unknown
): GpuLayerStackCacheStatsSnapshot | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as GpuLayerStackCacheStatsSnapshot;
}

export function asM4ParityGateResult(value: unknown): M4ParityGateResult | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as M4ParityGateResult;
}

export function asKritaPressureGateResult(value: unknown): KritaPressureGateResult | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as KritaPressureGateResult;
}

export function isGpuBrushCommitReadbackMode(value: unknown): value is GpuBrushCommitReadbackMode {
  return value === 'enabled' || value === 'disabled';
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboardApi = (
    navigator as Navigator & {
      clipboard?: { writeText?: (value: string) => Promise<void> };
    }
  ).clipboard;

  if (clipboardApi?.writeText) {
    try {
      await clipboardApi.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function percentile(sortedValues: number[], ratio: number): number {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil(sortedValues.length * ratio) - 1)
  );
  return sortedValues[index] ?? 0;
}

export function summarizeRafFrames(
  frameTimes: number[],
  frameCount: number
): RAfFrameSamplingSummary {
  if (frameCount === 0) {
    return {
      sampleCount: 0,
      avgMs: 0,
      p95Ms: 0,
      p99Ms: 0,
      droppedFrames: 0,
    };
  }

  if (frameTimes.length === 0) {
    return {
      sampleCount: frameCount,
      avgMs: 0,
      p95Ms: 0,
      p99Ms: 0,
      droppedFrames: 0,
    };
  }

  const sorted = [...frameTimes].sort((a, b) => a - b);
  const sum = frameTimes.reduce((acc, value) => acc + value, 0);

  return {
    sampleCount: frameCount,
    avgMs: sum / frameTimes.length,
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    droppedFrames: frameTimes.filter((value) => value > 33).length,
  };
}

export function mergeRafFrameSlices(slices: RAfFrameSlice[]): RAfFrameSamplingSummary {
  const frameTimes: number[] = [];
  let frameCount = 0;
  for (const slice of slices) {
    frameCount += slice.frameCount;
    frameTimes.push(...slice.frameTimes);
  }
  return summarizeRafFrames(frameTimes, frameCount);
}

export async function waitForAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export async function loadFixedCaptureFromGlobalApi(): Promise<Phase6B3CaptureResult | null> {
  const loader = (
    window as Window & {
      __strokeCaptureLoadFixed?: () => Promise<FixedStrokeCaptureLoadResult | null>;
    }
  ).__strokeCaptureLoadFixed;
  if (typeof loader !== 'function') {
    throw new Error('Missing API: window.__strokeCaptureLoadFixed');
  }
  const loaded = await loader();
  if (!loaded) return null;
  return {
    capture: loaded.capture,
    name: loaded.name,
    source: loaded.source,
    path: loaded.path,
  };
}

export async function sampleRafFramesDuringReplay<T>(
  replayAction: () => Promise<T>
): Promise<{ result: T; frameSlice: RAfFrameSlice }> {
  let active = true;
  const frameTimes: number[] = [];
  let frameCount = 0;
  let lastMs: number | null = null;

  const loopPromise = (async (): Promise<void> => {
    while (active) {
      await waitForAnimationFrame();
      frameCount += 1;
      const now = performance.now();
      if (lastMs !== null) {
        frameTimes.push(now - lastMs);
      }
      lastMs = now;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  })();

  const result = await replayAction();
  active = false;
  await loopPromise;

  return {
    result,
    frameSlice: {
      frameTimes,
      frameCount,
    },
  };
}

function createEmptyCommitSnapshot(
  mode: GpuBrushCommitReadbackMode
): GpuBrushCommitMetricsSnapshot {
  return {
    readbackMode: mode,
    attemptCount: 0,
    committedCount: 0,
    avgPrepareMs: 0,
    avgCommitMs: 0,
    readbackBypassedCount: 0,
    avgReadbackMs: 0,
    avgTotalMs: 0,
    maxTotalMs: 0,
    totalDirtyTiles: 0,
    avgDirtyTiles: 0,
    maxDirtyTiles: 0,
    lastCommitAtMs: null,
  };
}

function aggregateCommitSnapshots(
  mode: GpuBrushCommitReadbackMode,
  snapshots: Array<GpuBrushCommitMetricsSnapshot | null>
): GpuBrushCommitMetricsSnapshot {
  const valid = snapshots.filter(
    (snapshot): snapshot is GpuBrushCommitMetricsSnapshot => snapshot !== null
  );
  if (valid.length === 0) {
    return createEmptyCommitSnapshot(mode);
  }

  return {
    readbackMode: mode,
    attemptCount: valid.reduce((sum, snapshot) => sum + snapshot.attemptCount, 0),
    committedCount: valid.reduce((sum, snapshot) => sum + snapshot.committedCount, 0),
    avgPrepareMs: valid.reduce((sum, snapshot) => sum + snapshot.avgPrepareMs, 0) / valid.length,
    avgCommitMs: valid.reduce((sum, snapshot) => sum + snapshot.avgCommitMs, 0) / valid.length,
    readbackBypassedCount: valid.reduce((sum, snapshot) => sum + snapshot.readbackBypassedCount, 0),
    avgReadbackMs: valid.reduce((sum, snapshot) => sum + snapshot.avgReadbackMs, 0) / valid.length,
    avgTotalMs: valid.reduce((sum, snapshot) => sum + snapshot.avgTotalMs, 0) / valid.length,
    maxTotalMs: valid.reduce((max, snapshot) => Math.max(max, snapshot.maxTotalMs), 0),
    totalDirtyTiles: valid.reduce((sum, snapshot) => sum + snapshot.totalDirtyTiles, 0),
    avgDirtyTiles: valid.reduce((sum, snapshot) => sum + snapshot.avgDirtyTiles, 0) / valid.length,
    maxDirtyTiles: valid.reduce((max, snapshot) => Math.max(max, snapshot.maxDirtyTiles), 0),
    lastCommitAtMs: valid.reduce<number | null>(
      (latest, snapshot) =>
        snapshot.lastCommitAtMs === null
          ? latest
          : latest === null
            ? snapshot.lastCommitAtMs
            : Math.max(latest, snapshot.lastCommitAtMs),
      null
    ),
  };
}

export function aggregatePhase6B3ModeResults(
  mode: GpuBrushCommitReadbackMode,
  rounds: Phase6B3RoundResult[]
): Phase6B3ModeAggregate {
  return {
    mode,
    rounds: rounds.length,
    replayElapsedMs: rounds.reduce((sum, round) => sum + round.replayElapsedMs, 0),
    clearElapsedMs: rounds.reduce((sum, round) => sum + round.clearElapsedMs, 0),
    frameSummary: mergeRafFrameSlices(rounds.map((round) => round.frameSlice)),
    commitSnapshot: aggregateCommitSnapshots(
      mode,
      rounds.map((round) => round.commitSnapshot ?? null)
    ),
    uncapturedErrors: rounds.reduce((sum, round) => sum + round.uncapturedErrors.length, 0),
    deviceLost: rounds.some((round) => round.deviceLost),
  };
}

export function startRafFrameSampler(): { stop: () => Promise<RAfFrameSamplingSummary> } {
  let active = true;
  const frameTimes: number[] = [];
  let frameCount = 0;
  let lastMs: number | null = null;
  let stopPromise: Promise<RAfFrameSamplingSummary> | null = null;

  const loopPromise = (async (): Promise<RAfFrameSamplingSummary> => {
    while (active) {
      await waitForAnimationFrame();
      frameCount += 1;
      const now = performance.now();
      if (lastMs !== null) {
        frameTimes.push(now - lastMs);
      }
      lastMs = now;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    return summarizeRafFrames(frameTimes, frameCount);
  })();

  return {
    stop: () => {
      if (stopPromise) return stopPromise;
      active = false;
      stopPromise = loopPromise;
      return stopPromise;
    },
  };
}

export function getDebugPanelWindow(): DebugPanelWindow | null {
  if (typeof window === 'undefined') return null;
  return window as DebugPanelWindow;
}

export function readDebugRectsFlag(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.__gpuBrushDebugRects);
}

export function readBatchUnionFlag(): boolean {
  if (typeof window === 'undefined') return true;
  const flag = window.__gpuBrushUseBatchUnionRect;
  return typeof flag === 'boolean' ? flag : true;
}

export function readTabletInputTraceFlag(): boolean {
  const getter = getDebugPanelWindow()?.__tabletInputTraceGet;
  return typeof getter === 'function' ? Boolean(getter()) : false;
}
