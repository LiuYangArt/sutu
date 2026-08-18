import type React from 'react';
import type { SelectionMode, SelectionPoint, SelectionSnapshot } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';
import type { SkysphereSelectionContext } from './selectionSkysphereCommit';

export const DEFAULT_SPLINE_HOLD_DURATION_MS = 1000;
export const LASSO_HOLD_STATIONARY_RADIUS_PX = 6;
export const LASSO_ALT_DRAG_THRESHOLD_PX = 5;

export type LassoCreationMode = 'freehand' | 'polygonal';
export type SelectionPointerEndReason = 'pointerup' | 'pointercancel' | 'lostpointercapture';
export type LassoTextureCancelReason =
  | Exclude<SelectionPointerEndReason, 'pointerup'>
  | 'insufficient-points'
  | 'spline-conversion'
  | 'tool-change';

export interface LassoTextureSessionIdentity {
  sessionId: number;
  pointerId: number | null;
  layerId: string;
}

export interface LassoTextureSessionStartedPayload extends LassoTextureSessionIdentity {
  point: SelectionPoint;
  mode: SelectionMode;
  selectionBefore: SelectionSnapshot;
}

export interface LassoTextureSessionPathPayload extends LassoTextureSessionIdentity {
  path: SelectionPoint[];
}

export interface LassoTextureSessionCancelledPayload extends LassoTextureSessionIdentity {
  reason: LassoTextureCancelReason;
}

export interface LassoTextureLifecycleCallbacks {
  started: (payload: LassoTextureSessionStartedPayload) => void;
  updated: (payload: LassoTextureSessionPathPayload) => void;
  finished: (payload: LassoTextureSessionPathPayload) => boolean | Promise<boolean>;
  cancelled: (payload: LassoTextureSessionCancelledPayload) => void;
}

export interface UseSelectionHandlerProps {
  currentTool: ToolType;
  scale: number;
  splineHoldDurationMs?: number;
  startLassoSplineSession?: (path: SelectionPoint[]) => Promise<boolean> | boolean;
  isLassoSplineEditingActive?: () => boolean;
  onBeforeSelectionMutation?: () => void;
  lassoTextureLayerId?: string | null;
  lassoTextureLifecycle?: LassoTextureLifecycleCallbacks;
  onSelectionCommitStart?: (payload: { path: SelectionPoint[]; mode: SelectionMode }) => void;
  onSelectionCommitted?: (payload: {
    before: SelectionSnapshot;
    after: SelectionSnapshot;
    mode: SelectionMode;
  }) => boolean | Promise<boolean>;
  skysphereSelectionContext?: SkysphereSelectionContext;
}

export interface SelectionHandlerResult {
  handleSelectionPointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;

  handleSelectionPointerMove: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;

  handleSelectionPointerUp: (
    canvasX: number,
    canvasY: number,
    completion?: { reason: SelectionPointerEndReason; pointerId: number }
  ) => void;

  handleSelectionDoubleClick: (canvasX: number, canvasY: number) => void;

  isSelectionToolActive: boolean;

  isCreatingSelection: boolean;

  isMovingSelection: boolean;

  effectiveLassoMode: LassoCreationMode;

  commitSelectionCreationPath: (path: SelectionPoint[]) => Promise<boolean>;
  restoreSelectionCreationPath: (path: SelectionPoint[]) => void;
}

export function isSelectionTool(tool: ToolType): boolean {
  return tool === 'select' || tool === 'lasso';
}

export function isAltKey(code: string): boolean {
  return code === 'AltLeft' || code === 'AltRight';
}
