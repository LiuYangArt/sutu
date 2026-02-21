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

export interface TransformSnapshot {
  quad: TransformPoint[];
  warpControlPoints: TransformPoint[];
  pivot: TransformPoint;
  modeLock: TransformMode;
}

export interface TransformLayerSource {
  layerId: string;
  beforeImage: ImageData;
}

export interface TransformSessionState {
  sessionId: string;
  targetLayerIds: string[];
  sourceBounds: TransformBounds;
  quad: TransformPoint[];
  warpControlPoints: TransformPoint[];
  pivot: TransformPoint;
  modeLock: TransformMode;
  linkEnabled: boolean;
  undoStack: TransformSnapshot[];
  redoStack: TransformSnapshot[];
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
