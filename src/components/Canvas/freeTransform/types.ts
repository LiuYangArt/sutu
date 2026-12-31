import type { GpuTransformRenderParams } from '@/gpu';
import type { FloatingSelectionTransformHandoff } from '../moveTool/floatingSelectionTransformHandoff';
import type { TransformBounds, TransformMode, TransformPoint, WarpState } from '@/types/transform';
import type { TransformHandleKind } from '../transformMath';
import type { PreviewSelectionPaths } from './freeTransformSessionUtils';

export interface TransformLayerSource {
  cpuOnly?: boolean;
  lease?: import('./transformSourceLease').SourceLease;
  readOnly?: boolean;
  beforeImage: ImageData;
  baseImage: ImageData | null;
  floatingImage: ImageData | null;
  gpuSourceCanvas: HTMLCanvasElement | null;
  gpuSourceTextureOrigin: readonly [number, number];
  gpuBaseCanvas: HTMLCanvasElement | null;
  gpuBaseImage: ImageData | null;
  cpuWarpPreviewImage: ImageData | null;
  cpuWarpPreviewDirtyRect: TransformBounds | null;
  floatingSessionId: string | null;
  transformHandoff: FloatingSelectionTransformHandoff | null;
}

export interface DragState {
  pointerId: number;
  handle: TransformHandleKind;
  mode: TransformMode;
  startPoint: TransformPoint;
  startQuad: TransformPoint[];
  startWarp: WarpState;
  startPivot: TransformPoint;
  startSelectionPreviewPaths: PreviewSelectionPaths | null;
  shiftKey: boolean;
  altKey: boolean;
  constrainedSkew: boolean;
  softWarpDeformationIndex: number | null;
  proportionalScaleAxis: 'x' | 'y' | null;
}

export interface OpenSessionOptions {
  skipSetTool?: boolean;
}

export interface FreeTransformGpuPreviewPayload {
  activeLayerId: string | null;
  transforms: GpuTransformRenderParams[];
  selectionMask?: ImageData | null;
}

export interface TransformCommitTransaction {
  leases?: Map<string, import('./transformSourceLease').SourceLease | undefined>;
  isCurrent?: () => boolean;
  metrics?: { historyBytes: number; foreground: number; background: number };
  entryId: string;
  prepareCpu: () => void;
  result?: {
    mode: 'gpu';
    tiles: { x: number; y: number }[];
    publish: () => void;
    track: () => void;
    rollback: () => Promise<void>;
  };
  selectionBounds?: TransformBounds | null;
}
export interface HandoffCheckpoint {
  rollback?: () => Promise<void>;
  publish?: () => void;
  release?: () => void;
}
export interface FreeTransformGpuCommitPayload {
  checkpoint?: HandoffCheckpoint;
  transaction?: TransformCommitTransaction;
  group?: GpuTransformRenderParams[];
  layerId: string;
  transform: GpuTransformRenderParams;
  baseLayerCanvas: HTMLCanvasElement | null;
  historyEntryId?: string | null;
  historySnapshotMode?: 'gpu' | 'cpu';
  additionalAffectedRect?: GpuTransformRenderParams['dirtyRect'];
  borrowedSourceId?: string | null;
  finalizeHistoryEntry?: boolean;
  selectionMask?: ImageData | null;
}
