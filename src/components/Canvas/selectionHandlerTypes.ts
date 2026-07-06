import type React from 'react';
import type { SelectionMode, SelectionPoint, SelectionSnapshot } from '@/stores/selection';
import type { ToolType } from '@/stores/tool';
import type { SkysphereSelectionContext } from './selectionSkysphereCommit';

export const DEFAULT_SPLINE_HOLD_DURATION_MS = 1000;
export const LASSO_HOLD_STATIONARY_RADIUS_PX = 6;
export const LASSO_ALT_DRAG_THRESHOLD_PX = 5;

export type TemporaryLassoMode = 'freehand' | 'polygonal';

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface TemporaryLassoPointerHandlers {
  resolveTemporaryLassoMode?: (
    event: React.PointerEvent<HTMLDivElement>
  ) => TemporaryLassoMode | null;
  eventToCanvasPoint?: (event: React.PointerEvent<HTMLDivElement>) => CanvasPoint | null;
  beginTemporaryLasso?: (
    point: CanvasPoint,
    mode: TemporaryLassoMode,
    event: React.PointerEvent<HTMLDivElement>
  ) => boolean;
  moveTemporaryLasso?: (point: CanvasPoint, event: React.PointerEvent<HTMLDivElement>) => void;
  endTemporaryLasso?: (point: CanvasPoint, event: React.PointerEvent<HTMLDivElement>) => void;
  cancelTemporaryLasso?: () => void;
}

export interface UseSelectionHandlerProps {
  currentTool: ToolType;
  scale: number;
  splineHoldDurationMs?: number;
  startLassoSplineSession?: (path: SelectionPoint[]) => Promise<boolean> | boolean;
  isLassoSplineEditingActive?: () => boolean;
  onBeforeSelectionMutation?: () => void;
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

  handleSelectionPointerUp: (canvasX: number, canvasY: number) => void;

  beginTemporaryLasso: (
    canvasX: number,
    canvasY: number,
    mode: TemporaryLassoMode,
    e: PointerEvent | React.PointerEvent
  ) => boolean;

  moveTemporaryLasso: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;

  endTemporaryLasso: (canvasX: number, canvasY: number) => void;

  cancelTemporaryLasso: () => void;

  handleSelectionDoubleClick: (canvasX: number, canvasY: number) => void;

  isSelectionToolActive: boolean;

  isCreatingSelection: boolean;

  isMovingSelection: boolean;

  effectiveLassoMode: TemporaryLassoMode;

  commitSelectionCreationPath: (path: SelectionPoint[]) => Promise<boolean>;
  restoreSelectionCreationPath: (path: SelectionPoint[]) => void;
}

export function isSelectionTool(tool: ToolType): boolean {
  return tool === 'select' || tool === 'lasso';
}

export function isAltKey(code: string): boolean {
  return code === 'AltLeft' || code === 'AltRight';
}
