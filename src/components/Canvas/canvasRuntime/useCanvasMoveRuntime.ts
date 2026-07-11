import { useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import {
  hasFloatingSelectionSession as hasFloatingSelectionSessionStore,
  invalidateFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import type { SelectionSnapshot } from '@/stores/selection';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { useMoveTool } from '../useMoveTool';
import type {
  CommitMoveSelectionGpuParams,
  CommitMoveSelectionGpuResult,
  PrepareMoveSelectionGpuPreviewParams,
  RenderMoveSelectionGpuPreviewParams,
} from './useCanvasGpuMovePreviewPipeline';

export interface CanvasMoveGpuPreviewHandlers {
  prepareMoveSelectionGpuPreview: (
    params: PrepareMoveSelectionGpuPreviewParams
  ) => { sessionId: string; sourceId: string } | null;
  renderMoveSelectionGpuPreview: (params: RenderMoveSelectionGpuPreviewParams) => boolean;
  commitMoveSelectionGpu: (
    params: CommitMoveSelectionGpuParams
  ) => CommitMoveSelectionGpuResult | null;
  discardMoveSelectionGpuCommit: (entryId: string) => void;
  clearMoveSelectionGpuPreview: (sourceIds?: readonly string[], reason?: string) => void;
  destroyMoveSelectionTileSnapshot: (
    snapshot: NonNullable<CommitMoveSelectionGpuParams['previousDestBeforeTiles']>
  ) => void;
}

interface UseCanvasMoveRuntimeParams {
  layerRendererRef: RefObject<LayerRenderer | null>;
  currentTool: ToolType;
  layers: Layer[];
  activeLayerId: string | null;
  width: number;
  height: number;
  displayScale: number;
  offsetX: number;
  offsetY: number;
  containerRef: RefObject<HTMLDivElement | null>;
  setActiveLayer: (layerId: string) => void;
  syncAllPendingGpuLayersToCpu: () => Promise<number>;
  captureBeforeImage: (
    preferGpuHistory?: boolean,
    captureCpuBackupForGpu?: boolean,
    cpuEntryIdPrefix?: string
  ) => Promise<void>;
  discardCapturedStrokeHistory: () => void;
  useGpuSelectionMovePreview: boolean;
  moveGpuPreview: CanvasMoveGpuPreviewHandlers;
  saveStrokeToHistory: (options?: {
    selectionBefore?: SelectionSnapshot;
    selectionAfter?: SelectionSnapshot;
  }) => void;
  markLayerDirty: (dirtyLayerIds?: string | string[]) => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  updateThumbnail: (layerId: string) => void;
  finalizeFloatingSelectionSessionRef: MutableRefObject<(reason?: string) => void>;
  hasFloatingSelectionSessionRef: MutableRefObject<() => boolean>;
}

function waitForMovePreviewPaint(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(fallbackId);
      resolve();
    };
    const fallbackId = window.setTimeout(finish, 50);
    window.requestAnimationFrame(() => {
      window.setTimeout(finish, 0);
    });
  });
}

export function useCanvasMoveRuntime({
  layerRendererRef,
  currentTool,
  layers,
  activeLayerId,
  width,
  height,
  displayScale,
  offsetX,
  offsetY,
  containerRef,
  setActiveLayer,
  syncAllPendingGpuLayersToCpu,
  captureBeforeImage,
  discardCapturedStrokeHistory,
  useGpuSelectionMovePreview,
  moveGpuPreview,
  saveStrokeToHistory,
  markLayerDirty,
  compositeAndRender,
  updateThumbnail,
  finalizeFloatingSelectionSessionRef,
  hasFloatingSelectionSessionRef,
}: UseCanvasMoveRuntimeParams) {
  const {
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
    finalizeFloatingSelectionSession,
    hasFloatingSelectionSession,
  } = useMoveTool({
    layerRendererRef,
    currentTool,
    layers,
    activeLayerId,
    width,
    height,
    setActiveLayer,
    syncAllPendingGpuLayersToCpu,
    captureBeforeImage,
    discardCapturedStrokeHistory,
    waitForMovePreviewPaint,
    useGpuSelectionMovePreview,
    prepareMoveSelectionGpuPreview: moveGpuPreview.prepareMoveSelectionGpuPreview,
    renderMoveSelectionGpuPreview: moveGpuPreview.renderMoveSelectionGpuPreview,
    commitMoveSelectionGpu: moveGpuPreview.commitMoveSelectionGpu,
    discardMoveSelectionGpuCommit: moveGpuPreview.discardMoveSelectionGpuCommit,
    clearMoveSelectionGpuPreview: moveGpuPreview.clearMoveSelectionGpuPreview,
    destroyMoveSelectionTileSnapshot: moveGpuPreview.destroyMoveSelectionTileSnapshot,
    saveStrokeToHistory,
    markLayerDirty,
    compositeAndRender,
    updateThumbnail,
    getVisibleCanvasRect: () => {
      const container = containerRef.current;
      if (!container || displayScale <= 0) return null;
      const rect = container.getBoundingClientRect();
      const left = Math.max(0, -offsetX / displayScale);
      const top = Math.max(0, -offsetY / displayScale);
      const right = Math.min(width, (rect.width - offsetX) / displayScale);
      const bottom = Math.min(height, (rect.height - offsetY) / displayScale);
      if (left >= right || top >= bottom) return null;
      return { left, top, right, bottom };
    },
  });

  finalizeFloatingSelectionSessionRef.current = finalizeFloatingSelectionSession;
  hasFloatingSelectionSessionRef.current = hasFloatingSelectionSession;

  const observedFloatingSessionLayerRef = useRef<string | null>(null);
  const observedFloatingSessionSizeRef = useRef<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const previousLayerId = observedFloatingSessionLayerRef.current;
    if (previousLayerId === null) {
      observedFloatingSessionLayerRef.current = activeLayerId;
      return;
    }
    if (previousLayerId !== activeLayerId && hasFloatingSelectionSessionRef.current()) {
      finalizeFloatingSelectionSessionRef.current('active-layer-changed');
    }
    observedFloatingSessionLayerRef.current = activeLayerId;
  }, [activeLayerId, finalizeFloatingSelectionSessionRef, hasFloatingSelectionSessionRef]);

  useEffect(() => {
    const previousSize = observedFloatingSessionSizeRef.current;
    if (!previousSize) {
      observedFloatingSessionSizeRef.current = { width, height };
      return;
    }
    const didSizeChange = previousSize.width !== width || previousSize.height !== height;
    if (didSizeChange && hasFloatingSelectionSessionStore()) {
      invalidateFloatingSelectionSession('canvas-size-changed');
    }
    observedFloatingSessionSizeRef.current = { width, height };
  }, [height, width]);

  return {
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
  };
}
