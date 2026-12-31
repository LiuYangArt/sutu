import type { RefObject } from 'react';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import type { SelectionSnapshot } from '@/stores/selection';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { CanvasRect } from '../moveToolRect';
import type { SelectionPreviewData } from '../moveToolSelectionPreview';
import type {
  AnchorMoveSelectionGpuParams,
  AnchorMoveSelectionGpuResult,
  DiscardMoveSelectionGpuCommitResult,
  PrepareMoveSelectionGpuPreviewParams,
  PrepareMoveSelectionGpuPreviewResult,
  RenderMoveSelectionGpuPreviewParams,
} from '../canvasRuntime/useCanvasGpuMovePreviewPipeline';

export interface SaveMoveHistoryOptions {
  selectionBefore?: SelectionSnapshot;
  selectionAfter?: SelectionSnapshot;
}

interface MovePreviewPayload {
  layerId: string;
  canvas: HTMLCanvasElement;
  dirtyRect?: CanvasRect | null;
}

interface MoveCompositeRenderOptions {
  clipRect?: CanvasRect | null;
  forceCpu?: boolean;
  movePreview?: MovePreviewPayload | null;
}

export interface UseMoveToolParams {
  layerRendererRef: RefObject<LayerRenderer | null>;
  currentTool: ToolType;
  layers: Layer[];
  activeLayerId: string | null;
  width: number;
  height: number;
  setActiveLayer: (id: string) => void;
  syncAllPendingGpuLayersToCpu: () => Promise<number>;
  captureBeforeImage: (preferGpuHistory?: boolean) => Promise<void>;
  discardCapturedStrokeHistory: () => void;
  waitForMovePreviewPaint?: () => Promise<void>;
  useGpuSelectionMovePreview?: boolean;
  saveStrokeToHistory: (options?: SaveMoveHistoryOptions) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  compositeAndRender: (options?: MoveCompositeRenderOptions) => void;
  updateThumbnail: (layerId: string) => void;
  getVisibleCanvasRect?: () => CanvasRect | null;
  prepareMoveSelectionGpuPreview?: (
    params: PrepareMoveSelectionGpuPreviewParams
  ) =>
    | PrepareMoveSelectionGpuPreviewResult
    | Promise<PrepareMoveSelectionGpuPreviewResult | null>
    | null;
  renderMoveSelectionGpuPreview?: (params: RenderMoveSelectionGpuPreviewParams) => boolean;
  anchorMoveSelectionGpu?: (
    params: AnchorMoveSelectionGpuParams
  ) => AnchorMoveSelectionGpuResult | null;
  discardMoveSelectionGpuCommit?: (entryId: string) => DiscardMoveSelectionGpuCommitResult;

  clearMoveSelectionGpuPreview?: (sourceIds?: readonly string[], reason?: string) => void;
}

export interface MoveDownEventLike {
  ctrlKey: boolean;
  pointerId: number;
}

export interface MovePointerEventLike {
  pointerId: number;
  type?: string;
}

export interface PendingMovePointer {
  pointerId: number;
  startX: number;
  startY: number;
}

type MoveMode = 'full' | 'selection';

export interface MoveSession {
  write?: ReturnType<typeof import('./moveWrite').bindMoveWrite>;
  pointerId: number;
  sessionId: string;
  layerId: string;
  mode: MoveMode;
  startX: number;
  startY: number;
  latestX: number;
  latestY: number;
  deltaX: number;
  deltaY: number;
  renderedDeltaX: number;
  renderedDeltaY: number;
  moved: boolean;
  cancelled: boolean;
  sourceCanvas: HTMLCanvasElement;
  layerCtx: CanvasRenderingContext2D;
  previewCanvas: HTMLCanvasElement;
  previewCtx: CanvasRenderingContext2D;
  selectionData: SelectionPreviewData | null;
  anchorOffsetX: number;
  anchorOffsetY: number;
  selectionBefore?: SelectionSnapshot;
  historyPromise: Promise<void>;
  historyError: Error | null;
  previewBackend: 'gpu-translation' | 'cpu-canvas';
  gpuSourceId: string | null;
  gpuHistoryEntryId: string | null;
  gpuReady: boolean;
  usesSharedSelectionSession: boolean;
  sharedGpuSourceId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
}
