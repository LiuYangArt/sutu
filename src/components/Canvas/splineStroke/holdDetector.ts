import type { StrokeCapturePhase } from './types';

export interface HoldDetectorPoint {
  phase: StrokeCapturePhase;
  x: number;
  y: number;
  timestampMs?: number;
  physicalXPx?: number;
  physicalYPx?: number;
}

export interface HoldDetectorOptions {
  holdDurationMs?: number;
  stationaryRadiusPx?: number;
  nowMs?: () => number;
}

export interface HoldDetectorDecision {
  triggered: boolean;
  holding: boolean;
  heldDurationMs: number;
  displacementPx: number;
}

const DEFAULT_HOLD_DURATION_MS = 1000;

function resolveNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function resolveTimestampMs(point: HoldDetectorPoint, nowMs: () => number): number {
  const ts = point.timestampMs;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts;
  }
  return nowMs();
}

function resolvePointPosition(point: HoldDetectorPoint): { x: number; y: number } {
  const physicalX = point.physicalXPx;
  const physicalY = point.physicalYPx;
  if (typeof physicalX === 'number' && typeof physicalY === 'number') {
    if (Number.isFinite(physicalX) && Number.isFinite(physicalY)) {
      return { x: physicalX, y: physicalY };
    }
  }
  return { x: point.x, y: point.y };
}

export function createHoldDetector({
  holdDurationMs = DEFAULT_HOLD_DURATION_MS,
  stationaryRadiusPx,
  nowMs = resolveNowMs,
}: HoldDetectorOptions = {}) {
  const radius =
    typeof stationaryRadiusPx === 'number' && Number.isFinite(stationaryRadiusPx)
      ? Math.max(0, stationaryRadiusPx)
      : 0;
  const holdMs = Math.max(0, holdDurationMs);

  let anchor: { x: number; y: number } | null = null;
  let holdStartMs: number | null = null;
  let triggered = false;

  const reset = (): void => {
    anchor = null;
    holdStartMs = null;
    triggered = false;
  };

  const push = (point: HoldDetectorPoint): HoldDetectorDecision => {
    if (point.phase === 'hover') {
      return {
        triggered: false,
        holding: false,
        heldDurationMs: 0,
        displacementPx: 0,
      };
    }

    if (point.phase === 'up') {
      reset();
      return {
        triggered: false,
        holding: false,
        heldDurationMs: 0,
        displacementPx: 0,
      };
    }

    const ts = resolveTimestampMs(point, nowMs);
    const pos = resolvePointPosition(point);

    if (point.phase === 'down' || anchor === null || holdStartMs === null) {
      anchor = pos;
      holdStartMs = ts;
      triggered = false;
      return {
        triggered: false,
        holding: true,
        heldDurationMs: 0,
        displacementPx: 0,
      };
    }

    const displacementPx = Math.hypot(pos.x - anchor.x, pos.y - anchor.y);
    if (displacementPx > radius) {
      anchor = pos;
      holdStartMs = ts;
      triggered = false;
      return {
        triggered: false,
        holding: true,
        heldDurationMs: 0,
        displacementPx,
      };
    }

    const heldDurationMs = Math.max(0, ts - holdStartMs);
    if (!triggered && heldDurationMs >= holdMs) {
      triggered = true;
      return {
        triggered: true,
        holding: false,
        heldDurationMs,
        displacementPx,
      };
    }

    return {
      triggered: false,
      holding: true,
      heldDurationMs,
      displacementPx,
    };
  };

  return {
    push,
    reset,
  };
}
