import { updateWhenLayerReady } from './gpuBackgroundSyncScheduler';

import { useSelectionStore } from '@/stores/selection';
import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import { floatingEditSessionStore } from '../floatingEdit/public';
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

type OpenFreeTransformHandler = () => boolean | Promise<boolean>;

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
  onBeforeCanvasMutation?: (reason?: string) => void;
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
  restoreFloatingSelectionSession?: (
    handoff: import('../moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
  releaseFloatingSelectionSession?: (
    handoff: import('../moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
  renderFloatingSelectionSession?: (
    handoff: import('../moveTool/floatingSelectionTransformHandoff').FloatingSelectionTransformHandoff
  ) => boolean;
  openFreeTransformRef: MutableRefObject<OpenFreeTransformHandler>;
  activeGpuTransformPreviewRef: MutableRefObject<FreeTransformGpuPreviewPayload | null>;
  syncGpuLayerToCpu?: (layerId: string) => Promise<boolean>;
  hasPendingGpuCpuSyncTiles?: (layerId: string) => boolean;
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
  restoreFloatingSelectionSession,
  releaseFloatingSelectionSession,
  renderFloatingSelectionSession,
  openFreeTransformRef,
  activeGpuTransformPreviewRef,
  syncGpuLayerToCpu,
  hasPendingGpuCpuSyncTiles,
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

  const readOnlyPreview =
    typeof window !== 'undefined' &&
    !Reflect.get(window, '__disableReadOnlyTransform') &&
    gpuDisplayActive &&
    gpuTransformPipelineV1Enabled &&
    gpuTransformWarpV1Enabled;
  const preparePendingSource = useCallback(
    (id: string) => {
      if (!hasPendingGpuCpuSyncTiles?.(id)) return;
      if (!syncGpuLayerToCpu) throw new Error('Missing transform synchronization');
      return syncGpuLayerToCpu(id).then(() => {
        if (hasPendingGpuCpuSyncTiles(id)) throw new Error('Transform source is still pending');
      });
    },
    [hasPendingGpuCpuSyncTiles, syncGpuLayerToCpu]
  );
  const freeTransform = useFreeTransformTool({
    readOnlyPreview,
    preparePendingSource,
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
    updateThumbnail: (id) =>
      updateWhenLayerReady(layerRendererRef, id, hasPendingGpuCpuSyncTiles, updateThumbnail),
    gpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    renderGpuTransformPreview,
    commitGpuTransform,
    clearGpuTransformPreview,
    transformGpuSelectionMask,
    onGpuTransformFallback,
    restoreFloatingSelectionSession,
    releaseFloatingSelectionSession,
    renderFloatingSelectionSession,
  });

  const resolveOpenSyncLayerIds = useCallback((): string[] => {
    if (!hasPendingGpuCpuSyncTiles) return [];
    const candidateIds =
      selectedLayerIds.length > 0 ? selectedLayerIds : activeLayerId ? [activeLayerId] : [];
    const seen = new Set<string>();
    const layerById = new Map(layers.map((layer) => [layer.id, layer]));
    const layerIds: string[] = [];
    for (const layerId of candidateIds) {
      if (seen.has(layerId)) continue;
      const layer = layerById.get(layerId);
      if (!layer || !layer.visible || layer.locked || layer.type !== 'raster') continue;
      seen.add(layerId);
      if (hasPendingGpuCpuSyncTiles(layerId)) {
        layerIds.push(layerId);
      }
    }
    if (!seen.size && activeLayerId) {
      const active = layerById.get(activeLayerId);
      if (
        active?.visible &&
        !active.locked &&
        active.type === 'raster' &&
        hasPendingGpuCpuSyncTiles(activeLayerId)
      )
        layerIds.push(activeLayerId);
    }
    return layerIds;
  }, [activeLayerId, hasPendingGpuCpuSyncTiles, layers, selectedLayerIds]);

  const syncPendingGpuTargetsBeforeOpen = useCallback(async (): Promise<boolean> => {
    if (!syncGpuLayerToCpu || !hasPendingGpuCpuSyncTiles) return true;
    const layerIds = resolveOpenSyncLayerIds();
    if (layerIds.length <= 0) return true;

    if (floatingEditSessionStore.peek()?.ownerTool === 'move') return true;
    const selection = useSelectionStore.getState();
    if (
      readOnlyPreview &&
      selection.hasSelection &&
      selection.selectionMask &&
      !selection.selectionMaskPending &&
      layerIds.length === 1 &&
      activeLayerId === layerIds[0] &&
      (!selectedLayerIds.length ||
        (selectedLayerIds.length === 1 && selectedLayerIds[0] === activeLayerId)) &&
      layerRendererRef.current?.getLayer(activeLayerId)
    ) {
      logGpuTransformDiag('FreeTransform', 'openSession:pending-gpu-source', { layerIds });
      return true;
    }

    logGpuTransformDiag('FreeTransform', 'openSession:sync-pending-gpu-cpu:start', {
      layerIds,
    });
    for (const layerId of layerIds) {
      await syncGpuLayerToCpu(layerId);
    }

    const stillPending = layerIds.filter((layerId) => hasPendingGpuCpuSyncTiles(layerId));
    if (stillPending.length > 0) {
      logGpuTransformDiag('FreeTransform', 'openSession:sync-pending-gpu-cpu:fail', {
        layerIds: stillPending,
      });
      onGpuTransformFallback('free-transform-open-pending-gpu-cpu-sync');
      return false;
    }

    logGpuTransformDiag('FreeTransform', 'openSession:sync-pending-gpu-cpu:success', {
      layerIds,
    });
    return true;
  }, [
    hasPendingGpuCpuSyncTiles,
    onGpuTransformFallback,
    readOnlyPreview,
    activeLayerId,
    selectedLayerIds,
    layerRendererRef,
    resolveOpenSyncLayerIds,
    syncGpuLayerToCpu,
  ]);

  const openVersion = useRef(0);
  useEffect(
    () => () => {
      openVersion.current++;
    },
    [width, height, activeLayerId, selectedLayerIds, layerRendererRef]
  );
  const openFreeTransformSession = useCallback(async (): Promise<boolean> => {
    const request = ++openVersion.current;
    const selectionId = useSelectionStore.getState().selectionMaskBuildId;
    const source = layerRendererRef.current;
    const handoff = floatingEditSessionStore.peek()?.sessionId;
    logGpuTransformDiag('FreeTransform', 'openSession:request');
    if (!freeTransform.isActive) {
      try {
        const synced = await syncPendingGpuTargetsBeforeOpen();
        if (
          !synced ||
          request !== openVersion.current ||
          selectionId !== useSelectionStore.getState().selectionMaskBuildId ||
          layerRendererRef.current !== source ||
          handoff !== floatingEditSessionStore.peek()?.sessionId
        )
          return false;
      } catch (error) {
        logGpuTransformDiag('FreeTransform', 'openSession:sync-pending-gpu-cpu:exception', {
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        onGpuTransformFallback('free-transform-open-gpu-cpu-sync-exception', error);
        return false;
      }
    }
    return freeTransform.openSession();
  }, [freeTransform, layerRendererRef, onGpuTransformFallback, syncPendingGpuTargetsBeforeOpen]);

  useEffect(() => {
    openFreeTransformRef.current = openFreeTransformSession;
  }, [openFreeTransformRef, openFreeTransformSession]);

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
    openFreeTransform: openFreeTransformSession,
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
    logGpuTransformDiag('FreeTransform', 'openSession:request');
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
