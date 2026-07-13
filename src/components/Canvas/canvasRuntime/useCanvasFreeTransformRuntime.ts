import { useEffect, type MutableRefObject, type RefObject } from 'react';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { GpuTransformRenderParams } from '@/gpu';
import {
  useFreeTransformTool,
  type FreeTransformGpuCommitPayload,
  type FreeTransformGpuPreviewPayload,
} from '../useFreeTransformTool';
import { useCanvasDebugBridge } from '../canvasSession/useCanvasDebugBridge';
import {
  logGpuTransformDiag,
  type GpuTransformDiagEvent,
  type GpuTransformDiagSnapshot,
} from '../transformGpuDiag';

interface GpuTransformMetricsSnapshot {
  previewFrames: number;
  previewTotalMs: number;
  commitCount: number;
  commitTotalMs: number;
  fallbackCount: number;
  lastFallbackReason: string | null;
}

interface UseCanvasFreeTransformRuntimeParams {
  currentTool: ToolType;
  setTool: (tool: ToolType) => void;
  activeLayerId: string | null;
  selectedLayerIds: string[];
  layers: Layer[];
  width: number;
  height: number;
  displayScale: number;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuDisplayActive: boolean;
  onBeforeCanvasMutation?: () => void;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (dirtyLayerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
  gpuTransformPipelineV1Enabled: boolean;
  gpuTransformWarpV1Enabled: boolean;
  renderGpuTransformPreview: (payload: FreeTransformGpuPreviewPayload) => boolean;
  commitGpuTransform: (params: FreeTransformGpuCommitPayload) => Promise<boolean>;
  clearGpuTransformPreview: (sourceIds?: readonly string[], reason?: string) => void;
  transformGpuSelectionMask: (params: {
    selectionMask: ImageData;
    transform: GpuTransformRenderParams;
  }) => ImageData | null;
  onGpuTransformFallback: (reason: string, error?: unknown) => void;
  openFreeTransformRef: MutableRefObject<() => void>;
  activeGpuTransformPreviewRef: MutableRefObject<FreeTransformGpuPreviewPayload | null>;
  onBeforeSelectionMutation: (reason?: string) => void;
  gpuSelectionPipelineV2Enabled: boolean;
  setGpuSelectionPipelineV2Enabled: (enabled: boolean) => void;
  setGpuTransformPipelineV1Enabled: (enabled: boolean) => void;
  setGpuTransformWarpV1Enabled: (enabled: boolean) => void;
  gpuTransformMetricsRef: MutableRefObject<GpuTransformMetricsSnapshot>;
  isGpuTransformDiagEnabled: () => boolean;
  setGpuTransformDiagEnabled: (enabled: boolean) => boolean;
  getGpuTransformDiagEvents: () => GpuTransformDiagEvent[];
  getGpuTransformDiagSnapshot: () => GpuTransformDiagSnapshot;
  resetGpuTransformDiagEvents: () => boolean;
}

export function useCanvasFreeTransformRuntime({
  currentTool,
  setTool,
  activeLayerId,
  selectedLayerIds,
  layers,
  width,
  height,
  displayScale,
  layerRendererRef,
  gpuDisplayActive,
  onBeforeCanvasMutation,
  compositeAndRender,
  markLayerDirty,
  updateThumbnail,
  gpuTransformPipelineV1Enabled,
  gpuTransformWarpV1Enabled,
  renderGpuTransformPreview,
  commitGpuTransform,
  clearGpuTransformPreview,
  transformGpuSelectionMask,
  onGpuTransformFallback,
  openFreeTransformRef,
  activeGpuTransformPreviewRef,
  onBeforeSelectionMutation,
  gpuSelectionPipelineV2Enabled,
  setGpuSelectionPipelineV2Enabled,
  setGpuTransformPipelineV1Enabled,
  setGpuTransformWarpV1Enabled,
  gpuTransformMetricsRef,
  isGpuTransformDiagEnabled,
  setGpuTransformDiagEnabled,
  getGpuTransformDiagEvents,
  getGpuTransformDiagSnapshot,
  resetGpuTransformDiagEvents,
}: UseCanvasFreeTransformRuntimeParams) {
  const setTransformToolbarSnapshot = useTransformToolbarStore((s) => s.setSnapshot);
  const setTransformToolbarHandlers = useTransformToolbarStore((s) => s.setHandlers);
  const resetTransformToolbar = useTransformToolbarStore((s) => s.reset);

  const freeTransform = useFreeTransformTool({
    currentTool,
    setTool,
    activeLayerId,
    selectedLayerIds,
    layers,
    width,
    height,
    scale: displayScale,
    layerRendererRef,
    gpuDisplayActive,
    onBeforeCanvasMutation,
    compositeAndRender,
    markLayerDirty,
    updateThumbnail,
    gpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    renderGpuTransformPreview,
    commitGpuTransform,
    clearGpuTransformPreview,
    transformGpuSelectionMask,
    onGpuTransformFallback,
  });

  useEffect(() => {
    openFreeTransformRef.current = () => {
      freeTransform.openSession();
    };
  }, [freeTransform, openFreeTransformRef]);

  useEffect(() => {
    setTransformToolbarHandlers({
      onUndoLocal: freeTransform.handleLocalUndo,
      onRedoLocal: freeTransform.handleLocalRedo,
      onSetModeLock: freeTransform.setModeLock,
      onSetLinkEnabled: freeTransform.setLinkEnabled,
      onUpdateProperties: freeTransform.updateProperties,
      onCommit: () => {
        void freeTransform.commitSession({ restorePreviousTool: true });
      },
      onCancel: () => {
        freeTransform.cancelSession({ restorePreviousTool: true });
      },
    });
  }, [
    freeTransform,
    freeTransform.cancelSession,
    freeTransform.commitSession,
    freeTransform.handleLocalRedo,
    freeTransform.handleLocalUndo,
    freeTransform.setLinkEnabled,
    freeTransform.setModeLock,
    freeTransform.updateProperties,
    setTransformToolbarHandlers,
  ]);

  useCanvasDebugBridge({
    onBeforeSelectionMutation,
    gpuSelectionPipelineV2Enabled,
    setGpuSelectionPipelineV2Enabled,
    gpuTransformPipelineV1Enabled,
    setGpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    setGpuTransformWarpV1Enabled,
    gpuTransformMetricsRef,
    isGpuTransformDiagEnabled,
    setGpuTransformDiagEnabled,
    getGpuTransformDiagEvents,
    getGpuTransformDiagSnapshot,
    resetGpuTransformDiagEvents,
    openFreeTransform: freeTransform.openSession,
    isFreeTransformActive: freeTransform.isActive,
    commitFreeTransformSession: freeTransform.commitSession,
  });

  useEffect(() => {
    setTransformToolbarSnapshot({
      isActive: freeTransform.isActive,
      modeLock: freeTransform.session?.modeLock ?? 'auto',
      linkEnabled: freeTransform.session?.linkEnabled ?? true,
      displayBounds: freeTransform.displayBounds
        ? {
            x: freeTransform.displayBounds.x,
            y: freeTransform.displayBounds.y,
            width: freeTransform.displayBounds.width,
            height: freeTransform.displayBounds.height,
          }
        : null,
      displayAngleDeg: freeTransform.displayAngleDeg,
      canLocalUndo: freeTransform.canLocalUndo,
      canLocalRedo: freeTransform.canLocalRedo,
    });
  }, [
    freeTransform.canLocalRedo,
    freeTransform.canLocalUndo,
    freeTransform.displayAngleDeg,
    freeTransform.displayBounds,
    freeTransform.isActive,
    freeTransform.session,
    setTransformToolbarSnapshot,
  ]);

  useEffect(() => {
    if (!freeTransform.isActive) {
      if (activeGpuTransformPreviewRef.current) {
        logGpuTransformDiag('Canvas', 'clear-active-transform-preview:on-transform-inactive');
      }
      activeGpuTransformPreviewRef.current = null;
    }
  }, [activeGpuTransformPreviewRef, freeTransform.isActive]);

  useEffect(() => {
    return () => {
      resetTransformToolbar();
    };
  }, [resetTransformToolbar]);

  return freeTransform;
}
