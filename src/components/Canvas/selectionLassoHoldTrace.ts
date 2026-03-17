import { logTabletTrace } from '@/utils/tabletTrace';
import type { SelectionPoint } from '@/stores/selection';

export type PointerPositionEventLike =
  | Pick<PointerEvent, 'clientX' | 'clientY'>
  | Pick<React.PointerEvent, 'clientX' | 'clientY'>;

export function resolvePointerPhysicalPosition(
  event: PointerPositionEventLike | null | undefined
): { physicalXPx?: number; physicalYPx?: number } {
  const clientX = Number.isFinite(event?.clientX) ? event!.clientX : null;
  const clientY = Number.isFinite(event?.clientY) ? event!.clientY : null;
  if (clientX === null || clientY === null) {
    return {};
  }

  const dpr =
    typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
  return {
    physicalXPx: clientX * dpr,
    physicalYPx: clientY * dpr,
  };
}

export function summarizeSelectionPath(path: SelectionPoint[]): Record<string, unknown> {
  const first = path[0] ?? null;
  const last = path[path.length - 1] ?? null;
  return {
    point_count: path.length,
    first_x: first?.x ?? null,
    first_y: first?.y ?? null,
    last_x: last?.x ?? null,
    last_y: last?.y ?? null,
    endpoint_distance_px: first && last ? Math.hypot(last.x - first.x, last.y - first.y) : null,
  };
}

export function logLassoHoldConvertSkipped(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_convert_skipped', payload);
}

export function logLassoHoldTrigger(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_trigger', payload);
}

export function logLassoHoldSessionResult(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_session_result', payload);
}

export function logLassoHoldSessionFailed(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_session_failed', payload);
}

export function logLassoHoldTimeoutSkipped(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_timeout_skipped', payload);
}

export function logLassoHoldTimeoutArm(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_timeout_arm', payload);
}

export function logLassoHoldTimeoutFire(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_timeout_fire', payload);
}

export function logLassoHoldProbe(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_hold_probe', payload);
}

export function logLassoSplineSessionStart(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_spline_session_start', payload);
}

export function logLassoSplineSessionRejected(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_spline_session_rejected', payload);
}

export function logLassoSplineSessionReady(payload: Record<string, unknown>): void {
  logTabletTrace('frontend.selection.lasso_spline_session_ready', payload);
}
