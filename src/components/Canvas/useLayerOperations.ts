import { captureStrokeOwner } from './layerOperations/strokeWrite';
import { registerStackActions } from '@/document/stackActions';
import { editStack } from './layerOperations/stackTransaction';
import { registerPlacement } from '@/document/patch';
import { requestPlacement } from './layerOperations/placeImage';
import { requestFill } from './layerOperations/fillLayer';
import { commitLayerProperties } from '@/document/layerProperties';
import { beginLayerEdit, setLayerPreview } from '@/document/layerRecovery';
import { documentWriteActive, documentTarget, sameDocument } from '@/document/transactions';
import { waitForCanvasEdits } from './layerOperations/canvasEditOrder';
import type { WriteTarget } from '@/document/transactions';
import { updateWhenLayerReady } from './canvasRuntime/gpuBackgroundSyncScheduler';
import { useCallback, useRef, useEffect } from 'react';
import { useSelectionStore } from '@/stores/selection';
import { requestClear } from './layerOperations/clearSelectionRuntime';
import { useDocumentStore, type Layer, type ResizeCanvasOptions } from '@/stores/document';
import { createHistoryEntryId, useHistoryStore } from '@/stores/history';
import { isZeroLengthGradient, renderGradientToImageData } from '@/utils/gradientRenderer';
import { useToastStore } from '@/stores/toast';
import type {
  ApplyGradientToActiveLayerParams,
  ApplySelectionAutoFillToActiveLayerParams,
  CapturedStrokeHistoryMeta,
  PendingStrokeHistory,
  SaveStrokeHistoryOptions,
  UseLayerOperationsParams,
} from './layerOperations/types';
import {
  resolveSelectionFillDirtyRect,
  snapshotLayers,
  toPushStrokeParams,
  updateLayerThumbnailWithRenderer,
} from './layerOperations/shared';
import { useLayerAssetOperations } from './layerOperations/useLayerAssetOperations';
import { useLayerHistoryNavigation } from './layerOperations/useLayerHistoryNavigation';
import { useLayerStackOperations } from './layerOperations/useLayerStackOperations';
import { GPU_TILE_SIZE } from './canvasRuntime/shared';
import { computeTileDrawRegion } from '@/gpu/layers/dirtyTileClip';
import type { Rect } from '@/utils/strokeBuffer';

function resolveGpuHistoryExpectedBytes(
  dirtyRect: Rect | undefined,
  width: number,
  height: number
): number {
  const left = dirtyRect ? Math.max(0, Math.floor(dirtyRect.left)) : 0;
  const top = dirtyRect ? Math.max(0, Math.floor(dirtyRect.top)) : 0;
  const right = dirtyRect ? Math.min(width, Math.ceil(dirtyRect.right)) : width;
  const bottom = dirtyRect ? Math.min(height, Math.ceil(dirtyRect.bottom)) : height;
  if (right <= left || bottom <= top) return 0;
  const tileColumns = Math.ceil(right / GPU_TILE_SIZE) - Math.floor(left / GPU_TILE_SIZE);
  const tileRows = Math.ceil(bottom / GPU_TILE_SIZE) - Math.floor(top / GPU_TILE_SIZE);
  return tileColumns * tileRows * 2 * GPU_TILE_SIZE * GPU_TILE_SIZE * 4;
}

export type {
  ApplyGpuSelectionFillToActiveLayerParams,
  ApplyGradientToActiveLayerParams,
} from './layerOperations/types';

export function useLayerOperations({
  clearRuntime,
  layerRendererRef,
  activeLayerId,
  layers,
  width,
  height,
  compositeAndRender,
  markLayerDirty,
  syncGpuLayerForHistory,
  hasPendingGpuCpuSyncTiles,
  resizeGpuCanvasAndUploadLayers,
  gpuHistoryEnabled = false,
  beginGpuStrokeHistory,
  applyGpuStrokeHistory,
  applyGpuSelectionFillToActiveLayer,
  onBeforeCanvasMutation,
}: UseLayerOperationsParams) {
  const pushToast = useToastStore((s) => s.pushToast);
  const updateLayerThumbnail = useDocumentStore((s) => s.updateLayerThumbnail);
  const setDocumentDirty = useDocumentStore((s) => s.setDirty);
  const {
    pushStroke,
    pushRemoveLayer,
    pushRemoveLayers,
    pushResizeCanvas,
    patchAddLayerImage,
    undo,
    redo,
  } = useHistoryStore();

  // Store beforeImage when stroke starts
  const captureOwner = useRef<ReturnType<typeof captureStrokeOwner> | null>(null);
  const beforeImageRef = useRef<PendingStrokeHistory | null>(null);
  const copiedImageBlobRef = useRef<Blob | null>(null);
  const previewTarget = useRef<ReturnType<typeof documentTarget> | null>(null);
  const blendModePreviewBaselineRef = useRef<Map<string, Layer['blendMode']> | null>(null);

  const pushCpuStrokeHistory = useCallback(
    (layerId: string, beforeImage: ImageData, entryId: string = createHistoryEntryId()) => {
      pushStroke({
        layerId,
        entryId,
        snapshotMode: 'cpu',
        beforeImage,
      });
    },
    [pushStroke]
  );

  // Update layer thumbnail
  const updateThumbnailWithSize = useCallback(
    (layerId: string, docWidth: number, docHeight: number) => {
      updateLayerThumbnailWithRenderer(
        layerRendererRef,
        updateLayerThumbnail,
        layerId,
        docWidth,
        docHeight
      );
    },
    [updateLayerThumbnail, layerRendererRef]
  );

  const updateThumbnail = useCallback(
    (layerId: string) => updateThumbnailWithSize(layerId, width, height),
    [width, height, updateThumbnailWithSize]
  );

  // 起笔前保存 beforeImage。
  // no-readback 下必须先同步待刷新的 GPU tiles，否则一次撤销会跨越多笔。
  const captureBeforeImage = useCallback(
    async (
      preferGpuHistory = true,
      captureCpuBackupForGpu = false,
      cpuEntryIdPrefix = 'stroke',
      dirtyRect?: Rect
    ): Promise<void> => {
      const renderer = layerRendererRef.current;
      if (!renderer || !activeLayerId) return;

      const owner = captureStrokeOwner(layerRendererRef, activeLayerId);
      captureOwner.current = owner;
      beforeImageRef.current = null;
      const valid = () => captureOwner.current === owner && owner.current();
      const expectedBytes = dirtyRect
        ? resolveGpuHistoryExpectedBytes(dirtyRect, width, height)
        : 0;
      const gpuEntry =
        preferGpuHistory && gpuHistoryEnabled && beginGpuStrokeHistory
          ? await beginGpuStrokeHistory(activeLayerId, {
              expectedBytes,
            })
          : null;
      if (!valid()) return;
      if (gpuEntry?.snapshotMode === 'gpu') {
        if (captureCpuBackupForGpu) {
          await syncGpuLayerForHistory?.(activeLayerId);
          if (!valid()) return;
          const imageData = renderer.getLayerImageData(activeLayerId);
          beforeImageRef.current = imageData
            ? {
                layerId: activeLayerId,
                entryId: gpuEntry.entryId,
                snapshotMode: 'gpu',
                beforeImage: imageData,
              }
            : {
                layerId: activeLayerId,
                entryId: gpuEntry.entryId,
                snapshotMode: 'gpu',
              };
          return;
        }
        beforeImageRef.current = {
          layerId: activeLayerId,
          entryId: gpuEntry.entryId,
          snapshotMode: 'gpu',
        };
        return;
      }

      await syncGpuLayerForHistory?.(activeLayerId);
      if (!valid()) return;

      const imageData = renderer.getLayerImageData(activeLayerId);
      if (imageData) {
        beforeImageRef.current = {
          layerId: activeLayerId,
          entryId: gpuEntry?.entryId ?? createHistoryEntryId(cpuEntryIdPrefix),
          snapshotMode: 'cpu',
          beforeImage: imageData,
        };
      }
    },
    [
      activeLayerId,
      beginGpuStrokeHistory,
      gpuHistoryEnabled,
      layerRendererRef,
      syncGpuLayerForHistory,
      width,
      height,
    ]
  );

  // Push stroke to history using beforeImage
  const saveStrokeToHistory = useCallback(
    (options?: SaveStrokeHistoryOptions) => {
      const pending = beforeImageRef.current;
      if (!pending) return;

      const owner = captureOwner.current;
      captureOwner.current = null;
      beforeImageRef.current = null;
      owner?.publish(() => {
        pushStroke({
          ...toPushStrokeParams(pending),
          selectionBefore: options?.selectionBefore,
          selectionAfter: options?.selectionAfter,
        });

        setDocumentDirty(true);
      });
    },
    [pushStroke, setDocumentDirty]
  );

  const discardCapturedStrokeHistory = useCallback(() => {
    captureOwner.current = null;
    beforeImageRef.current = null;
  }, []);

  const downgradeCapturedStrokeHistoryToCpu = useCallback(
    async (layerId: string, entryId: string, dirtyRect?: Rect): Promise<boolean> => {
      const renderer = layerRendererRef.current;
      if (!renderer) return false;
      const pending = beforeImageRef.current;
      if (!pending || pending.layerId !== layerId || pending.entryId !== entryId) {
        return false;
      }
      if (pending.snapshotMode === 'cpu') {
        return true;
      }
      if (pending?.beforeImage) {
        beforeImageRef.current = {
          layerId,
          entryId,
          snapshotMode: 'cpu',
          beforeImage: pending.beforeImage,
        };
        return true;
      }
      await syncGpuLayerForHistory?.(layerId);
      if (beforeImageRef.current !== pending || !captureOwner.current?.current()) return false;
      // Match the exact integer clip used by commitStroke, including canvas edges.
      const snapshotRegion = dirtyRect
        ? (computeTileDrawRegion({ originX: 0, originY: 0, width, height }, dirtyRect) ?? undefined)
        : undefined;
      const imageData = renderer.getLayerImageData(layerId, snapshotRegion);
      if (!imageData) {
        beforeImageRef.current = null;
        return false;
      }
      beforeImageRef.current = {
        layerId,
        entryId,
        snapshotMode: 'cpu',
        beforeImage: imageData,
        snapshotRegion,
      };
      return true;
    },
    [height, layerRendererRef, syncGpuLayerForHistory, width]
  );

  const getCapturedStrokeHistoryMeta = useCallback((): CapturedStrokeHistoryMeta | null => {
    const pending = beforeImageRef.current;
    if (!pending || !captureOwner.current?.current()) return null;
    return {
      layerId: pending.layerId,
      entryId: pending.entryId,
      snapshotMode: pending.snapshotMode,
    };
  }, []);

  // Resize canvas with history support
  const handleResizeCanvas = useCallback(
    (options: ResizeCanvasOptions) => {
      void (async () => {
        const renderer = layerRendererRef.current;
        if (!renderer) return;

        const docState = useDocumentStore.getState();
        const beforeWidth = docState.width;
        const beforeHeight = docState.height;

        if (options.width === beforeWidth && options.height === beforeHeight) return;

        await Promise.all(docState.layers.map((layer) => syncGpuLayerForHistory?.(layer.id)));

        const beforeLayers = snapshotLayers(renderer, docState.layers);
        if (!beforeLayers) return;

        onBeforeCanvasMutation?.('resize-canvas');
        pushResizeCanvas(beforeWidth, beforeHeight, beforeLayers);
        useSelectionStore.getState().deselectAll();

        renderer.resizeWithOptions(options);
        const layerIds = docState.layers.map((layer) => layer.id);
        useDocumentStore.setState({ width: options.width, height: options.height });
        setDocumentDirty(true);
        markLayerDirty(layerIds);
        resizeGpuCanvasAndUploadLayers?.(options.width, options.height, layerIds);

        for (const layer of docState.layers) {
          updateThumbnailWithSize(layer.id, options.width, options.height);
        }

        compositeAndRender();
      })();
    },
    [
      compositeAndRender,
      markLayerDirty,
      layerRendererRef,
      pushResizeCanvas,
      updateThumbnailWithSize,
      onBeforeCanvasMutation,
      setDocumentDirty,
      syncGpuLayerForHistory,
      resizeGpuCanvasAndUploadLayers,
    ]
  );

  useEffect(
    () =>
      registerStackActions((action) =>
        editStack(
          {
            layerRendererRef,
            clearRuntime,
            hasPendingGpuCpuSyncTiles,
            syncGpuLayerForHistory,
            markLayerDirty,
            compositeAndRender,
            updateThumbnail,
            onBeforeCanvasMutation,
          },
          action
        )
      ),
    [
      layerRendererRef,
      clearRuntime,
      hasPendingGpuCpuSyncTiles,
      syncGpuLayerForHistory,
      markLayerDirty,
      compositeAndRender,
      updateThumbnail,
      onBeforeCanvasMutation,
    ]
  );
  // Fill active layer with a color (Alt+Backspace shortcut)
  useEffect(
    () =>
      registerPlacement((p) =>
        requestPlacement(
          {
            layerRendererRef,
            clearRuntime,
            hasPendingGpuCpuSyncTiles,
            syncGpuLayerForHistory,
            markLayerDirty,
            compositeAndRender,
            updateThumbnail,
          },
          p
        )
      ),
    [
      layerRendererRef,
      clearRuntime,
      hasPendingGpuCpuSyncTiles,
      syncGpuLayerForHistory,
      markLayerDirty,
      compositeAndRender,
      updateThumbnail,
    ]
  );
  const fillActiveLayer = useCallback(
    (color: string) =>
      requestFill(
        {
          clearRuntime,
          layerRendererRef,
          markLayerDirty,
          compositeAndRender,
          syncGpuLayerForHistory,
          hasPendingGpuCpuSyncTiles,
          onBeforeCanvasMutation,
          updateThumbnail,
        },
        color
      ),
    [
      clearRuntime,
      layerRendererRef,
      markLayerDirty,
      compositeAndRender,
      syncGpuLayerForHistory,
      hasPendingGpuCpuSyncTiles,
      onBeforeCanvasMutation,
      updateThumbnail,
    ]
  );

  const applySelectionAutoFillToActiveLayer = useCallback(
    async ({
      color,
      opacity,
      selectionBefore,
      selectionAfter,
      beforeComposite,
    }: ApplySelectionAutoFillToActiveLayerParams): Promise<boolean> => {
      if (!activeLayerId) return false;
      if (
        !selectionAfter.hasSelection ||
        !selectionAfter.selectionMask ||
        selectionAfter.selectionMaskPending
      ) {
        console.warn('[SelectionAutoFill] invalid selection snapshot for auto fill', {
          layerId: activeLayerId,
          hasSelection: selectionAfter.hasSelection,
          hasMask: !!selectionAfter.selectionMask,
          selectionMaskPending: selectionAfter.selectionMaskPending,
        });
        return false;
      }
      if (!applyGpuSelectionFillToActiveLayer) {
        pushToast('GPU_SELECTION_FILL_FAILED: GPU selection fill handler unavailable.', {
          variant: 'error',
        });
        return false;
      }

      const layerState = layers.find((layer) => layer.id === activeLayerId);
      if (!layerState || layerState.locked || !layerState.visible) return false;

      onBeforeCanvasMutation?.();

      const dirtyRect = resolveSelectionFillDirtyRect(width, height, selectionAfter);
      await captureBeforeImage(true, true, 'selection-fill', dirtyRect);
      const historyMeta = getCapturedStrokeHistoryMeta();

      try {
        const applied = await applyGpuSelectionFillToActiveLayer({
          layerId: activeLayerId,
          color,
          opacity,
          selectionMask: selectionAfter.selectionMask,
          dirtyRect,
          historyMeta,
        });
        if (!applied) {
          discardCapturedStrokeHistory();
          console.warn('[SelectionAutoFill] GPU selection fill commit returned false', {
            layerId: activeLayerId,
            dirtyRect,
          });
          pushToast('GPU_SELECTION_FILL_FAILED: GPU selection fill commit failed.', {
            variant: 'error',
          });
          return false;
        }
      } catch (error) {
        discardCapturedStrokeHistory();
        pushToast('GPU_SELECTION_FILL_FAILED: GPU selection fill threw an error.', {
          variant: 'error',
        });
        throw Object.assign(new Error('GPU selection fill failed'), { cause: error });
      }

      saveStrokeToHistory({ selectionBefore, selectionAfter });
      setDocumentDirty(true);

      beforeComposite?.();
      markLayerDirty(activeLayerId);
      updateThumbnail(activeLayerId);
      compositeAndRender();
      return true;
    },
    [
      activeLayerId,
      applyGpuSelectionFillToActiveLayer,
      captureBeforeImage,
      compositeAndRender,
      discardCapturedStrokeHistory,
      getCapturedStrokeHistoryMeta,
      height,
      layers,
      markLayerDirty,
      onBeforeCanvasMutation,
      pushToast,
      saveStrokeToHistory,
      setDocumentDirty,
      updateThumbnail,
      width,
    ]
  );

  const applyGradientToActiveLayer = useCallback(
    async (params: ApplyGradientToActiveLayerParams): Promise<boolean> => {
      if (!activeLayerId) return false;
      if (isZeroLengthGradient(params.start, params.end)) return false;

      await syncGpuLayerForHistory?.(activeLayerId);

      const renderer = layerRendererRef.current;
      if (!renderer) return false;

      const layerState = layers.find((layer) => layer.id === activeLayerId);
      if (!layerState || layerState.locked || !layerState.visible) return false;

      const selectionState = useSelectionStore.getState();
      if (selectionState.selectionMaskPending) return false;

      const layer = renderer.getLayer(activeLayerId);
      if (!layer) return false;

      const beforeImage = renderer.getLayerImageData(activeLayerId);
      if (!beforeImage) return false;

      const hasSelection = selectionState.hasSelection;
      const selectionMask = hasSelection ? selectionState.selectionMask : null;
      if (hasSelection && !selectionMask) return false;

      onBeforeCanvasMutation?.();

      const nextImage = renderGradientToImageData({
        ...params,
        width,
        height,
        dstImageData: beforeImage,
        selectionMask,
      });

      renderer.setLayerImageData(activeLayerId, nextImage);

      pushCpuStrokeHistory(activeLayerId, beforeImage, createHistoryEntryId('gradient'));
      setDocumentDirty(true);

      markLayerDirty(activeLayerId);
      updateThumbnail(activeLayerId);
      compositeAndRender();
      return true;
    },
    [
      activeLayerId,
      compositeAndRender,
      height,
      layerRendererRef,
      layers,
      markLayerDirty,
      onBeforeCanvasMutation,
      pushCpuStrokeHistory,
      setDocumentDirty,
      syncGpuLayerForHistory,
      updateThumbnail,
      width,
    ]
  );

  // Clear selection content from active layer
  const updateHistoryThumbnail = useCallback(
    (id: string) =>
      updateWhenLayerReady(layerRendererRef, id, hasPendingGpuCpuSyncTiles, updateThumbnail),
    [layerRendererRef, hasPendingGpuCpuSyncTiles, updateThumbnail]
  );
  const handleClearSelection = useCallback(
    (target?: Readonly<WriteTarget>) =>
      requestClear(
        {
          layerRendererRef,
          clearRuntime,
          markLayerDirty,
          compositeAndRender,
          onBeforeCanvasMutation,
          syncGpuLayerForHistory,
          hasPendingGpuCpuSyncTiles,
          updateThumbnail: updateHistoryThumbnail,
        },
        target
      ),
    [
      layerRendererRef,
      clearRuntime,
      markLayerDirty,
      compositeAndRender,
      onBeforeCanvasMutation,
      syncGpuLayerForHistory,
      hasPendingGpuCpuSyncTiles,
      updateHistoryThumbnail,
    ]
  );
  const { handleUndo, handleRedo, jumpToHistoryIndex } = useLayerHistoryNavigation({
    clearRuntime,
    hasPendingGpuCpuSyncTiles,
    undo,
    redo,
    layers,
    onBeforeCanvasMutation,
    layerRendererRef,
    applyGpuStrokeHistory,
    markLayerDirty,
    compositeAndRender,
    updateThumbnail: updateHistoryThumbnail,
    updateThumbnailWithSize,
    syncGpuLayerForHistory,
  });

  const {
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyActiveLayerImage,
    handlePasteImageAsNewLayer,
    handleImportImageFiles,
    handleDuplicateActiveLayer,
  } = useLayerAssetOperations({
    activeLayerId,
    width,
    height,
    layerRendererRef,
    compositeAndRender,
    markLayerDirty,
    updateThumbnail,
    onBeforeCanvasMutation,
    syncGpuLayerForHistory,
    setDocumentDirty,
    captureBeforeImage,
    saveStrokeToHistory,
    patchAddLayerImage,
    pushToast,
    copiedImageBlobRef,
  });

  const { handleRemoveLayer, handleRemoveLayers, handleMergeSelectedLayers, handleMergeAllLayers } =
    useLayerStackOperations({
      width,
      height,
      layerRendererRef,
      compositeAndRender,
      markLayerDirty,
      updateThumbnail,
      onBeforeCanvasMutation,
      setDocumentDirty,
      pushRemoveLayer,
      pushRemoveLayers,
      syncGpuLayerForHistory,
      hasPendingGpuCpuSyncTiles,
      pushToast,
    });

  const previewModes = useCallback(
    (modes: Map<string, Layer['blendMode']>, render = true) => {
      const finish = beginLayerEdit();
      const ids: string[] = [];
      const layers = useDocumentStore.getState().layers.map((layer) => {
        const blendMode = modes.get(layer.id);
        if (!blendMode || layer.blendMode === blendMode) return layer;
        ids.push(layer.id);
        layerRendererRef.current?.updateLayer(layer.id, { blendMode });
        return { ...layer, blendMode };
      });
      if (!ids.length) return 0;
      useDocumentStore.setState({ layers });
      if (render) compositeAndRender();
      markLayerDirty(ids);
      finish?.();
      return ids.length;
    },
    [layerRendererRef, compositeAndRender, markLayerDirty]
  );

  const handleClearLayerBlendModePreview = useCallback(
    (render = true) => {
      const baseline = blendModePreviewBaselineRef.current;
      const owner = previewTarget.current;
      previewTarget.current = null;
      blendModePreviewBaselineRef.current = null;
      if (!owner || !sameDocument(owner) || !baseline) return 0;
      try {
        return previewModes(baseline, render);
      } finally {
        setLayerPreview(false);
      }
    },
    [previewModes]
  );

  const handlePreviewLayerBlendMode = useCallback(
    (ids: string[], mode: Layer['blendMode']) => {
      if (documentWriteActive() || waitForCanvasEdits(layerRendererRef)) return 0;
      if (!previewTarget.current || !sameDocument(previewTarget.current)) {
        previewTarget.current = documentTarget();
        blendModePreviewBaselineRef.current = new Map();
      }
      const baseline = blendModePreviewBaselineRef.current!;
      const modes = new Map<string, Layer['blendMode']>();
      for (const layer of useDocumentStore.getState().layers) {
        if (!ids.includes(layer.id) || layer.locked) continue;
        if (!baseline.has(layer.id)) baseline.set(layer.id, layer.blendMode);
        modes.set(layer.id, mode);
      }
      if (!modes.size) return 0;
      setLayerPreview(true);
      return previewModes(modes);
    },
    [previewModes, layerRendererRef]
  );

  const edit = useCallback(
    (ids: string[], patch: { opacity: number } | { blendMode: Layer['blendMode'] }) => {
      handleClearLayerBlendModePreview(false);
      return commitLayerProperties(ids, patch, {
        renderer: layerRendererRef.current,
        busy: () => !!waitForCanvasEdits(layerRendererRef),
        before: onBeforeCanvasMutation,
        refresh: (changed) => {
          compositeAndRender();
          markLayerDirty(changed);
        },
      });
    },
    [
      layerRendererRef,
      onBeforeCanvasMutation,
      compositeAndRender,
      markLayerDirty,
      handleClearLayerBlendModePreview,
    ]
  );
  const handleSetLayerOpacity = useCallback(
    (ids: string[], opacity: number) => edit(ids, { opacity }),
    [edit]
  );
  const handleSetLayerBlendMode = useCallback(
    (ids: string[], blendMode: Layer['blendMode']) => edit(ids, { blendMode }),
    [edit]
  );

  return {
    updateThumbnail,
    captureBeforeImage,
    getCapturedStrokeHistoryMeta,
    saveStrokeToHistory,
    discardCapturedStrokeHistory,
    downgradeCapturedStrokeHistoryToCpu,
    fillActiveLayer,
    applySelectionAutoFillToActiveLayer,
    applyGradientToActiveLayer,
    handleClearSelection,
    handleUndo,
    handleRedo,
    jumpToHistoryIndex,
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyActiveLayerImage,
    handlePasteImageAsNewLayer,
    handleImportImageFiles,
    handlePreviewLayerBlendMode,
    handleClearLayerBlendModePreview,
    handleSetLayerOpacity,
    handleSetLayerBlendMode,
    handleDuplicateActiveLayer,
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers,
    handleMergeAllLayers,
    handleResizeCanvas,
  };
}
