import type { SelectionSnapshot } from '@/stores/selection';

export type TransformMode =
  | 'auto'
  | 'scale'
  | 'rotate'
  | 'skew'
  | 'distort'
  | 'perspective'
  | 'warp';

export interface TransformPoint {
  x: number;
  y: number;
}

export interface TransformBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type WarpCornerId = 'tl' | 'tr' | 'br' | 'bl';

export type WarpHandleSide = 'in' | 'out';

export type WarpHandleId = `warp-handle-${WarpCornerId}-${WarpHandleSide}`;

export interface WarpCornerState {
  anchor: TransformPoint;
  handleIn: TransformPoint;
  handleOut: TransformPoint;
  smooth: boolean;
}

export type WarpSoftFalloff = 'gaussian' | 'smooth';

export interface WarpSoftDeformation {
  centerUv: TransformPoint;
  deltaCanvas: TransformPoint;
  radiusUv: number;
  falloff: WarpSoftFalloff;
  strength: number;
}

export interface WarpSoftFieldState {
  deformations: WarpSoftDeformation[];
  defaultRadiusUv: number;
  defaultFalloff: WarpSoftFalloff;
  defaultStrength: number;
  maxDeformations: number;
}

export interface WarpState {
  gridSize: number;
  anchors: TransformPoint[];
  corners: Record<WarpCornerId, WarpCornerState>;
  softField?: WarpSoftFieldState;
}

export interface TransformSnapshot {
  quad: TransformPoint[];
  warp: WarpState;
  /**
   * @deprecated Compatibility field kept for one migration cycle.
   */
  warpControlPoints?: TransformPoint[];
  pivot: TransformPoint;
  modeLock: TransformMode;
}

export interface TransformLayerSource {
  layerId: string;
  beforeImage: ImageData;
}

export type TransformSelectionProfile = 'hard-rect' | 'soft-irregular';

export interface TransformSessionState {
  sessionId: string;
  targetLayerIds: string[];
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
  warp: WarpState;
  /**
   * @deprecated Compatibility field kept for one migration cycle.
   */
  warpControlPoints?: TransformPoint[];
  pivot: TransformPoint;
  modeLock: TransformMode;
  linkEnabled: boolean;
  undoStack: TransformSnapshot[];
  redoStack: TransformSnapshot[];
  selectionProfile: TransformSelectionProfile;
  originalSelection?: SelectionSnapshot;
  selectionBefore: SelectionSnapshot | null;
  entryTool: string | null;
}

export interface TransformCommitPayload {
  entryId: string;
  layers: Array<{ layerId: string; beforeImage: ImageData; afterImage?: ImageData }>;
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
  timestamp: number;
}
