import type { RefObject } from 'react';
import type { SelectionSnapshot } from '@/stores/selection';
import type { Layer, ResizeCanvasOptions } from '@/stores/document';
import type { GradientPoint, GradientRenderConfig } from '@/utils/gradientRenderer';
import type { Rect } from '@/utils/strokeBuffer';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type {
  useHistoryStore,
  LayerPropsChange,
  StrokeEntry,
  StrokeSnapshotMode,
} from '@/stores/history';

export interface UseLayerOperationsParams {
  clearRuntime?: {
    commit?: (request: {
      id: string;
      entryId: string;
      mask: ImageData;
      revision: number;
      region: import('./clearSelectionCpu').ClearRegion;
      binary: boolean;
      valid: () => boolean;
    }) => false | { x: number; y: number }[];
    replay?: (
      id: string,
      key: string,
      direction: 'undo' | 'redo'
    ) => { tiles: { x: number; y: number }[]; sync: boolean } | null;
    finish: () => Promise<void>;
    busy: () => boolean;
    upload: (id: string, tiles: { x: number; y: number }[], fresh?: boolean) => boolean;
  };
  layerRendererRef: RefObject<LayerRenderer | null>;
  activeLayerId: string | null;
  layers: Layer[];
  width: number;
  height: number;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  hasPendingGpuCpuSyncTiles?: (layerId: string) => boolean;
  syncGpuLayerForHistory?: (layerId: string) => Promise<boolean>;
  resizeGpuCanvasAndUploadLayers?: (width: number, height: number, layerIds: string[]) => void;
  gpuHistoryEnabled?: boolean;
  beginGpuStrokeHistory?: (
    layerId: string,
    options?: { expectedBytes?: number; forceCpu?: boolean }
  ) =>
    | { entryId: string; snapshotMode: StrokeSnapshotMode }
    | Promise<{ entryId: string; snapshotMode: StrokeSnapshotMode } | null>
    | null;
  applyGpuStrokeHistory?: (
    entryId: string,
    direction: 'undo' | 'redo',
    layerId: string,
    group?: { layerId: string; entryId: string }[]
  ) => Promise<boolean>;
  applyGpuSelectionFillToActiveLayer?: (
    params: ApplyGpuSelectionFillToActiveLayerParams
  ) => Promise<boolean>;
  onBeforeCanvasMutation?: (reason?: string) => void;
}

export interface LayerSelectionStateSnapshot {
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layerSelectionAnchorId: string | null;
}

export interface RemovedLayerSnapshot {
  layerId: string;
  layerMeta: Layer;
  layerIndex: number;
  imageData: ImageData;
}

export type PendingStrokeHistory =
  | {
      layerId: string;
      entryId: string;
      snapshotMode: 'cpu';
      beforeImage: ImageData;
      snapshotRegion?: StrokeEntry['snapshotRegion'];
    }
  | {
      layerId: string;
      entryId: string;
      snapshotMode: 'gpu';
      beforeImage?: ImageData;
    };

export interface SaveStrokeHistoryOptions {
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
}

export interface CapturedStrokeHistoryMeta {
  layerId: string;
  entryId: string;
  snapshotMode: StrokeSnapshotMode;
}

export interface ApplyGradientToActiveLayerParams extends GradientRenderConfig {
  start: GradientPoint;
  end: GradientPoint;
}

export interface ApplySelectionAutoFillToActiveLayerParams {
  color: string;
  opacity: number;
  selectionBefore: SelectionSnapshot;
  selectionAfter: SelectionSnapshot;
  beforeComposite?: (() => void) | null;
}

export interface ApplyGpuSelectionFillToActiveLayerParams {
  layerId: string;
  color: string;
  opacity: number;
  selectionMask: ImageData;
  dirtyRect: Rect;
  historyMeta: CapturedStrokeHistoryMeta | null;
}

export interface ImportAnchorPoint {
  x: number;
  y: number;
}

export interface ImportImageOptions {
  anchorPoint?: ImportAnchorPoint | null;
}

export interface PasteImageOptions extends ImportImageOptions {
  clipboardData?: DataTransfer | null;
  allowSystemClipboardRead?: boolean;
}

export interface DecodedImageSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

export type LayerPropsChangeMap = Map<string, LayerPropsChange>;

export type LayerStrokeHistoryEntry = {
  entryId: string;
  snapshotMode: StrokeSnapshotMode;
};

export type ResizeCanvasHandler = (options: ResizeCanvasOptions) => void;

export interface UseLayerHistoryNavigationParams {
  resizeGpuCanvasAndUploadLayers?: UseLayerOperationsParams['resizeGpuCanvasAndUploadLayers'];
  clearRuntime?: UseLayerOperationsParams['clearRuntime'];
  hasPendingGpuCpuSyncTiles?: (id: string) => boolean;
  undo: ReturnType<typeof useHistoryStore.getState>['undo'];
  redo: ReturnType<typeof useHistoryStore.getState>['redo'];
  layers: Layer[];
  onBeforeCanvasMutation?: (reason?: string) => void;
  layerRendererRef: RefObject<LayerRenderer | null>;
  applyGpuStrokeHistory?: (
    entryId: string,
    direction: 'undo' | 'redo',
    layerId: string,
    group?: { layerId: string; entryId: string }[]
  ) => Promise<boolean>;
  markLayerDirty: (layerIds?: string | string[]) => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  updateThumbnail: (layerId: string) => void;
  updateThumbnailWithSize: (layerId: string, docWidth: number, docHeight: number) => void;
  syncGpuLayerForHistory?: (layerId: string) => Promise<boolean>;
}
