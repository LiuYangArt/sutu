import { updateWhenLayerReady } from './canvasRuntime/gpuBackgroundSyncScheduler';
import { useCallback, useRef } from 'react';
import { useSelectionStore } from '@/stores/selection';
import { toNativeImageData } from '@/stores/compactSelectionMask';
import { useDocumentStore, type Layer, type ResizeCanvasOptions } from '@/stores/document';
import { createHistoryEntryId, type LayerPropsChange, useHistoryStore } from '@/stores/history';
import { isZeroLengthGradient, renderGradientToImageData } from '@/utils/gradientRenderer';
import { useToastStore } from '@/stores/toast';
import type {
  ApplyGradientToActiveLayerParams,
  ApplyLayerPropsOptions,
  ApplySelectionAutoFillToActiveLayerParams,
  CapturedStrokeHistoryMeta,
  PendingStrokeHistory,
  SaveStrokeHistoryOptions,
  UseLayerOperationsParams,
} from './layerOperations/types';
import {
  clampNumber,
  fillWithMask,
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
    pushMergeLayers,
    pushLayerProps,
    pushResizeCanvas,
    patchAddLayerImage,
    undo,
    redo,
  } = useHistoryStore();

  // Store beforeImage when stroke starts
  const beforeImageRef = useRef<PendingStrokeHistory | null>(null);
  const copiedImageBlobRef = useRef<Blob | null>(null);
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

      const expectedBytes = dirtyRect
        ? resolveGpuHistoryExpectedBytes(dirtyRect, width, height)
        : 0;
      const gpuEntry =
        preferGpuHistory && gpuHistoryEnabled && beginGpuStrokeHistory
          ? await beginGpuStrokeHistory(activeLayerId, {
              expectedBytes,
            })
          : null;
      if (gpuEntry?.snapshotMode === 'gpu') {
        if (captureCpuBackupForGpu) {
          await syncGpuLayerForHistory?.(activeLayerId);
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

      pushStroke({
        ...toPushStrokeParams(pending),
        selectionBefore: options?.selectionBefore,
        selectionAfter: options?.selectionAfter,
      });
      beforeImageRef.current = null;
      setDocumentDirty(true);
    },
    [pushStroke, setDocumentDirty]
  );

  const discardCapturedStrokeHistory = useCallback(() => {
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
    if (!pending) return null;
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

  // Fill active layer with a color (Alt+Backspace shortcut)
  const fillActiveLayer = useCallback(
    (color: string) => {
      if (!activeLayerId) return;
      void (async () => {
        await syncGpuLayerForHistory?.(activeLayerId);

        const renderer = layerRendererRef.current;
        if (!renderer) return;

        // Check if layer is locked
        const layerState = layers.find((l) => l.id === activeLayerId);
        if (!layerState || layerState.locked) return;

        const layer = renderer.getLayer(activeLayerId);
        if (!layer) return;

        onBeforeCanvasMutation?.();

        // Capture before image for undo
        const beforeImage = renderer.getLayerImageData(activeLayerId);
        if (!beforeImage) return;

        // Check for active selection
        const { hasSelection, selectionMask } = useSelectionStore.getState();

        const isSelectionFill = hasSelection && !!selectionMask;
        if (isSelectionFill && selectionMask) {
          fillWithMask(layer.ctx, selectionMask, color, width, height);
        } else if (!hasSelection) {
          // Only fill if NO selection. If hasSelection is true but no mask (shouldn't happen), do nothing safely
          // Fill the entire layer
          layer.ctx.fillStyle = color;
          layer.ctx.fillRect(0, 0, width, height);
        }

        // Save to history
        pushCpuStrokeHistory(
          activeLayerId,
          beforeImage,
          createHistoryEntryId(isSelectionFill ? 'fill-selection' : 'fill-layer')
        );
        setDocumentDirty(true);

        // Update thumbnail and re-render
        markLayerDirty(activeLayerId);
        updateThumbnail(activeLayerId);
        compositeAndRender();
      })();
    },
    [
      activeLayerId,
      layers,
      width,
      height,
      pushCpuStrokeHistory,
      markLayerDirty,
      updateThumbnail,
      compositeAndRender,
      syncGpuLayerForHistory,
      layerRendererRef,
      onBeforeCanvasMutation,
      setDocumentDirty,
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
  const handleClearSelection = useCallback(() => {
    if (!activeLayerId) return;
    void (async () => {
      await syncGpuLayerForHistory?.(activeLayerId);

      const renderer = layerRendererRef.current;
      if (!renderer) return;

      // Check if layer is locked
      const layerState = layers.find((l) => l.id === activeLayerId);
      if (!layerState || layerState.locked) return;

      const layer = renderer.getLayer(activeLayerId);
      if (!layer) return;

      onBeforeCanvasMutation?.();

      // Check for active selection
      const { hasSelection, selectionMask } = useSelectionStore.getState();
      if (!hasSelection || !selectionMask) return;

      // Capture before image for undo
      const beforeImage = renderer.getLayerImageData(activeLayerId);
      if (!beforeImage) return;

      // Create temp canvas for the mask
      const maskCanvas = document.createElement('canvas');
      maskCanvas.width = width;
      maskCanvas.height = height;
      const maskCtx = maskCanvas.getContext('2d');
      if (!maskCtx) return;

      // Put the mask data
      maskCtx.putImageData(toNativeImageData(selectionMask), 0, 0);

      // Composite: Destination-Out to erase where mask is defined
      const ctx = layer.ctx;
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.drawImage(maskCanvas, 0, 0);
      ctx.restore();

      // Save to history
      pushCpuStrokeHistory(activeLayerId, beforeImage, createHistoryEntryId('clear-selection'));
      setDocumentDirty(true);

      // Update thumbnail and re-render
      markLayerDirty(activeLayerId);
      updateThumbnail(activeLayerId);
      compositeAndRender();
    })();
  }, [
    activeLayerId,
    layers,
    width,
    height,
    pushCpuStrokeHistory,
    markLayerDirty,
    updateThumbnail,
    compositeAndRender,
    syncGpuLayerForHistory,
    layerRendererRef,
    onBeforeCanvasMutation,
    syncGpuLayerForHistory,
    setDocumentDirty,
  ]);

  const updateHistoryThumbnail = useCallback(
    (id: string) =>
      updateWhenLayerReady(layerRendererRef, id, hasPendingGpuCpuSyncTiles, updateThumbnail),
    [layerRendererRef, hasPendingGpuCpuSyncTiles, updateThumbnail]
  );
  const { handleUndo, handleRedo, jumpToHistoryIndex } = useLayerHistoryNavigation({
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
      pushMergeLayers,
      pushToast,
    });

  const applyLayerProps = useCallback(
    (
      layerIds: string[],
      next: { opacity?: number; blendMode?: Layer['blendMode'] },
      options: ApplyLayerPropsOptions = {}
    ): LayerPropsChange[] => {
      const {
        pushHistory = true,
        markDirty = true,
        notifyBeforeCanvasMutation = pushHistory || markDirty,
        render = true,
        markLayerDirty: shouldMarkLayerDirty = true,
      } = options;
      const uniqueIds = Array.from(new Set(layerIds));
      if (uniqueIds.length === 0) return [];

      const changes: LayerPropsChange[] = [];
      const currentLayers = useDocumentStore.getState().layers;
      const currentLayerMap = new Map(currentLayers.map((layer) => [layer.id, layer] as const));

      for (const layerId of uniqueIds) {
        const layer = currentLayerMap.get(layerId);
        if (!layer) continue;
        const nextOpacity =
          next.opacity === undefined ? layer.opacity : clampNumber(next.opacity, 0, 100);
        const nextBlendMode = next.blendMode ?? layer.blendMode;

        if (nextOpacity === layer.opacity && nextBlendMode === layer.blendMode) continue;

        changes.push({
          layerId,
          beforeOpacity: layer.opacity,
          beforeBlendMode: layer.blendMode,
          afterOpacity: nextOpacity,
          afterBlendMode: nextBlendMode,
        });
      }

      if (changes.length === 0) return [];

      if (notifyBeforeCanvasMutation) {
        onBeforeCanvasMutation?.();
      }

      const changeMap = new Map(changes.map((change) => [change.layerId, change]));
      useDocumentStore.setState((state) => ({
        layers: state.layers.map((layer) => {
          const change = changeMap.get(layer.id);
          if (!change) return layer;
          return {
            ...layer,
            opacity: change.afterOpacity,
            blendMode: change.afterBlendMode,
          };
        }),
        isDirty: markDirty ? true : state.isDirty,
      }));

      const renderer = layerRendererRef.current;
      if (renderer) {
        for (const change of changes) {
          renderer.updateLayer(change.layerId, {
            opacity: change.afterOpacity,
            blendMode: change.afterBlendMode,
          });
        }
      }

      if (pushHistory) {
        pushLayerProps(changes);
      }
      if (render) {
        compositeAndRender();
      }
      if (shouldMarkLayerDirty) {
        markLayerDirty(changes.map((change) => change.layerId));
      }
      return changes;
    },
    [compositeAndRender, layerRendererRef, markLayerDirty, onBeforeCanvasMutation, pushLayerProps]
  );

  const handleClearLayerBlendModePreview = useCallback(
    (render = true): number => {
      const baselineMap = blendModePreviewBaselineRef.current;
      if (!baselineMap || baselineMap.size === 0) {
        blendModePreviewBaselineRef.current = null;
        return 0;
      }

      const currentLayers = useDocumentStore.getState().layers;
      const currentLayerMap = new Map(currentLayers.map((layer) => [layer.id, layer] as const));
      const changes: LayerPropsChange[] = [];
      for (const [layerId, baselineBlendMode] of baselineMap.entries()) {
        const layer = currentLayerMap.get(layerId);
        if (!layer) continue;
        if (layer.blendMode === baselineBlendMode) continue;
        changes.push({
          layerId,
          beforeOpacity: layer.opacity,
          beforeBlendMode: layer.blendMode,
          afterOpacity: layer.opacity,
          afterBlendMode: baselineBlendMode,
        });
      }

      blendModePreviewBaselineRef.current = null;
      if (changes.length === 0) return 0;

      const changeMap = new Map(changes.map((change) => [change.layerId, change]));
      useDocumentStore.setState((state) => ({
        layers: state.layers.map((layer) => {
          const change = changeMap.get(layer.id);
          if (!change) return layer;
          return {
            ...layer,
            blendMode: change.afterBlendMode,
          };
        }),
        isDirty: state.isDirty,
      }));

      const renderer = layerRendererRef.current;
      if (renderer) {
        for (const change of changes) {
          renderer.updateLayer(change.layerId, {
            blendMode: change.afterBlendMode,
          });
        }
      }

      if (render) {
        compositeAndRender();
      }
      markLayerDirty(changes.map((change) => change.layerId));
      return changes.length;
    },
    [compositeAndRender, layerRendererRef, markLayerDirty]
  );

  const handlePreviewLayerBlendMode = useCallback(
    (layerIds: string[], blendMode: Layer['blendMode']): number => {
      const uniqueIds = Array.from(new Set(layerIds));
      if (uniqueIds.length === 0) return 0;

      const baselineMap =
        blendModePreviewBaselineRef.current ?? new Map<string, Layer['blendMode']>();
      const currentLayers = useDocumentStore.getState().layers;
      const currentLayerMap = new Map(currentLayers.map((layer) => [layer.id, layer] as const));
      for (const layerId of uniqueIds) {
        const layer = currentLayerMap.get(layerId);
        if (!layer) continue;
        if (!baselineMap.has(layerId)) {
          baselineMap.set(layerId, layer.blendMode);
        }
      }
      blendModePreviewBaselineRef.current = baselineMap;

      return applyLayerProps(
        uniqueIds,
        { blendMode },
        {
          pushHistory: false,
          markDirty: false,
          notifyBeforeCanvasMutation: false,
        }
      ).length;
    },
    [applyLayerProps]
  );

  const handleSetLayerOpacity = useCallback(
    (layerIds: string[], opacity: number): number => {
      handleClearLayerBlendModePreview(false);
      return applyLayerProps(layerIds, { opacity }).length;
    },
    [applyLayerProps, handleClearLayerBlendModePreview]
  );

  const handleSetLayerBlendMode = useCallback(
    (layerIds: string[], blendMode: Layer['blendMode']): number => {
      handleClearLayerBlendModePreview(false);
      return applyLayerProps(layerIds, { blendMode }).length;
    },
    [applyLayerProps, handleClearLayerBlendModePreview]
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
