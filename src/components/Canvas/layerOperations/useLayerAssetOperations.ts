import { useCallback } from 'react';
import { useSelectionStore } from '@/stores/selection';
import { toNativeImageData } from '@/stores/compactSelectionMask';
import { useDocumentStore } from '@/stores/document';
import type { ToastVariant } from '@/stores/toast';
import { useToolStore } from '@/stores/tool';
import type { LayerRenderer } from '@/utils/layerRenderer';
import {
  applyLayerDuplicateContent,
  canvasToBlob,
  clampToCanvasBounds,
  decodeImageBlob,
  getDuplicateSelectionMask,
  getFileLayerBaseName,
  getImportedPlacement,
  getMaskBounds,
  getNextPastedLayerName,
  getUniqueLayerName,
  isImageFile,
  nextAnimationFrame,
  readImageBlobFromClipboard,
  readImageBlobFromDataTransfer,
  writeImageBlobToClipboard,
} from './shared';
import type { DecodedImageSource, ImportImageOptions, PasteImageOptions } from './types';

interface UseLayerAssetOperationsParams {
  activeLayerId: string | null;
  width: number;
  height: number;
  layerRendererRef: React.RefObject<LayerRenderer | null>;
  compositeAndRender: (options?: { forceCpu?: boolean }) => void;
  markLayerDirty: (layerIds?: string | string[]) => void;
  updateThumbnail: (layerId: string) => void;
  onBeforeCanvasMutation?: (reason?: string) => void;
  syncGpuLayerForHistory?: (layerId: string) => Promise<boolean>;
  setDocumentDirty: (dirty: boolean) => void;
  captureBeforeImage: (
    preferGpuHistory?: boolean,
    captureCpuBackupForGpu?: boolean,
    cpuEntryIdPrefix?: string
  ) => Promise<void>;
  saveStrokeToHistory: () => void;
  patchAddLayerImage: (layerId: string, imageData: ImageData) => void;
  pushToast: (message: string, options?: { variant?: ToastVariant; durationMs?: number }) => string;
  copiedImageBlobRef: React.MutableRefObject<Blob | null>;
}

export function useLayerAssetOperations({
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
}: UseLayerAssetOperationsParams) {
  const handleClearLayer = useCallback(() => {
    if (!activeLayerId) return;
    void (async () => {
      const renderer = layerRendererRef.current;
      if (!renderer) return;

      onBeforeCanvasMutation?.();
      await captureBeforeImage(false, false, 'clear-layer');

      const backgroundColor = useToolStore.getState().backgroundColor;
      renderer.clearLayer(activeLayerId, backgroundColor);
      setDocumentDirty(true);
      compositeAndRender();
      saveStrokeToHistory();
      markLayerDirty(activeLayerId);
      updateThumbnail(activeLayerId);
    })();
  }, [
    activeLayerId,
    captureBeforeImage,
    saveStrokeToHistory,
    compositeAndRender,
    markLayerDirty,
    updateThumbnail,
    layerRendererRef,
    onBeforeCanvasMutation,
    setDocumentDirty,
  ]);

  const handleDuplicateLayer = useCallback(
    (fromId: string, toId: string, options?: { selectionOnly?: boolean }) => {
      onBeforeCanvasMutation?.();

      const tryCopy = (): boolean => {
        const renderer = layerRendererRef.current;
        if (!renderer) return false;

        const sourceLayer = renderer.getLayer(fromId);
        const targetLayer = renderer.getLayer(toId);
        if (!sourceLayer || !targetLayer) return false;

        const selectionMask = getDuplicateSelectionMask(options?.selectionOnly, width, height);
        applyLayerDuplicateContent(
          sourceLayer.canvas,
          targetLayer.ctx,
          width,
          height,
          selectionMask
        );
        setDocumentDirty(true);
        compositeAndRender();
        markLayerDirty(toId);
        updateThumbnail(toId);
        const duplicatedImage = renderer.getLayerImageData(toId);
        if (duplicatedImage) {
          patchAddLayerImage(toId, duplicatedImage);
        }
        return true;
      };

      if (tryCopy()) return;
      window.requestAnimationFrame(() => {
        void tryCopy();
      });
    },
    [
      compositeAndRender,
      height,
      markLayerDirty,
      updateThumbnail,
      width,
      layerRendererRef,
      onBeforeCanvasMutation,
      patchAddLayerImage,
      setDocumentDirty,
    ]
  );

  const insertImageAsNewLayer = useCallback(
    async (
      source: CanvasImageSource,
      sourceWidth: number,
      sourceHeight: number,
      requestedName: string,
      options?: ImportImageOptions
    ): Promise<string | null> => {
      const docState = useDocumentStore.getState();
      const layerName = getUniqueLayerName(requestedName, docState.layers);

      onBeforeCanvasMutation?.();
      docState.addLayer({ name: layerName, type: 'raster', placement: 'top' });

      const newLayerId = useDocumentStore.getState().activeLayerId;
      if (!newLayerId) return null;

      const placement = getImportedPlacement(
        width,
        height,
        sourceWidth,
        sourceHeight,
        options?.anchorPoint ?? null
      );

      for (let attempt = 0; attempt < 4; attempt += 1) {
        const renderer = layerRendererRef.current;
        const targetLayer = renderer?.getLayer(newLayerId);
        if (!renderer || !targetLayer) {
          await nextAnimationFrame();
          continue;
        }

        targetLayer.ctx.clearRect(0, 0, width, height);
        targetLayer.ctx.drawImage(
          source,
          placement.x,
          placement.y,
          placement.width,
          placement.height
        );

        setDocumentDirty(true);
        compositeAndRender();
        markLayerDirty(newLayerId);
        updateThumbnail(newLayerId);

        const imageData = renderer.getLayerImageData(newLayerId);
        if (imageData) {
          patchAddLayerImage(newLayerId, imageData);
        }

        return newLayerId;
      }

      return null;
    },
    [
      compositeAndRender,
      height,
      markLayerDirty,
      onBeforeCanvasMutation,
      patchAddLayerImage,
      setDocumentDirty,
      updateThumbnail,
      width,
      layerRendererRef,
    ]
  );

  const handleCopyActiveLayerImage = useCallback(async (): Promise<void> => {
    onBeforeCanvasMutation?.('copy-active-layer');
    if (activeLayerId) {
      await syncGpuLayerForHistory?.(activeLayerId);
    }
    const renderer = layerRendererRef.current;
    if (!renderer || !activeLayerId) {
      pushToast('No active layer to copy.', { variant: 'error' });
      return;
    }

    const sourceLayer = renderer.getLayer(activeLayerId);
    if (!sourceLayer) {
      pushToast('No active layer to copy.', { variant: 'error' });
      return;
    }

    let copyCanvas: HTMLCanvasElement | null = null;
    const selectionState = useSelectionStore.getState();
    if (selectionState.hasSelection) {
      if (selectionState.selectionMaskPending) {
        pushToast('Selection is still building. Try again in a moment.', { variant: 'error' });
        return;
      }

      const selectionMask = getDuplicateSelectionMask(true, width, height);
      if (!selectionMask) {
        pushToast('No selected pixels to copy.', { variant: 'error' });
        return;
      }

      const fallbackBounds = getMaskBounds(selectionMask);
      const boundedSelection = clampToCanvasBounds(
        selectionState.bounds ?? fallbackBounds ?? { x: 0, y: 0, width: 0, height: 0 },
        width,
        height
      );
      if (!boundedSelection) {
        pushToast('No selected pixels to copy.', { variant: 'error' });
        return;
      }

      copyCanvas = document.createElement('canvas');
      copyCanvas.width = boundedSelection.width;
      copyCanvas.height = boundedSelection.height;
      const copyCtx = copyCanvas.getContext('2d');
      if (!copyCtx) {
        pushToast('Copy failed: cannot access canvas context.', { variant: 'error' });
        return;
      }

      copyCtx.drawImage(
        sourceLayer.canvas,
        boundedSelection.x,
        boundedSelection.y,
        boundedSelection.width,
        boundedSelection.height,
        0,
        0,
        boundedSelection.width,
        boundedSelection.height
      );

      const maskCanvas = document.createElement('canvas');
      maskCanvas.width = boundedSelection.width;
      maskCanvas.height = boundedSelection.height;
      const maskCtx = maskCanvas.getContext('2d');
      if (!maskCtx) {
        pushToast('Copy failed: cannot access selection mask.', { variant: 'error' });
        return;
      }
      maskCtx.putImageData(
        toNativeImageData(selectionMask),
        -boundedSelection.x,
        -boundedSelection.y
      );
      copyCtx.save();
      copyCtx.globalCompositeOperation = 'destination-in';
      copyCtx.drawImage(maskCanvas, 0, 0);
      copyCtx.restore();
    } else {
      copyCanvas = document.createElement('canvas');
      copyCanvas.width = width;
      copyCanvas.height = height;
      const copyCtx = copyCanvas.getContext('2d');
      if (!copyCtx) {
        pushToast('Copy failed: cannot access canvas context.', { variant: 'error' });
        return;
      }
      copyCtx.drawImage(sourceLayer.canvas, 0, 0);
    }

    const blob = await canvasToBlob(copyCanvas, 'image/png');
    if (!blob) {
      pushToast('Copy failed: unable to encode image.', { variant: 'error' });
      return;
    }

    copiedImageBlobRef.current = blob;
    await writeImageBlobToClipboard(blob);
  }, [
    activeLayerId,
    height,
    layerRendererRef,
    onBeforeCanvasMutation,
    pushToast,
    syncGpuLayerForHistory,
    width,
    copiedImageBlobRef,
  ]);

  const handlePasteImageAsNewLayer = useCallback(
    async (options?: PasteImageOptions): Promise<void> => {
      const fromPasteEvent = readImageBlobFromDataTransfer(options?.clipboardData);
      const allowSystemClipboardRead = options?.allowSystemClipboardRead ?? !fromPasteEvent;
      const fromSystemClipboard = allowSystemClipboardRead
        ? await readImageBlobFromClipboard()
        : null;
      const imageBlob = fromPasteEvent ?? fromSystemClipboard ?? copiedImageBlobRef.current;
      if (!imageBlob) {
        pushToast('Clipboard has no image data.', { variant: 'error' });
        return;
      }

      const anchorPoint = options?.anchorPoint ?? null;
      let decoded: DecodedImageSource | null = null;
      try {
        decoded = await decodeImageBlob(imageBlob);
        const layerName = getNextPastedLayerName(useDocumentStore.getState().layers);
        const inserted = await insertImageAsNewLayer(
          decoded.source,
          decoded.width,
          decoded.height,
          layerName,
          { anchorPoint }
        );
        if (!inserted) {
          pushToast('Paste failed: could not create target layer.', { variant: 'error' });
        }
      } catch {
        pushToast('Paste failed: unsupported clipboard image.', { variant: 'error' });
      } finally {
        decoded?.cleanup();
      }
    },
    [insertImageAsNewLayer, pushToast, copiedImageBlobRef]
  );

  const handleImportImageFiles = useCallback(
    async (files: File[], options?: ImportImageOptions): Promise<void> => {
      if (files.length === 0) return;

      const anchorPoint = options?.anchorPoint ?? null;
      let imported = 0;
      let skipped = 0;

      for (const file of files) {
        if (!isImageFile(file)) {
          skipped += 1;
          continue;
        }

        let decoded: DecodedImageSource | null = null;
        try {
          decoded = await decodeImageBlob(file);
          const layerName = getUniqueLayerName(
            getFileLayerBaseName(file.name),
            useDocumentStore.getState().layers
          );
          const inserted = await insertImageAsNewLayer(
            decoded.source,
            decoded.width,
            decoded.height,
            layerName,
            { anchorPoint }
          );
          if (inserted) {
            imported += 1;
          } else {
            skipped += 1;
          }
        } catch {
          skipped += 1;
        } finally {
          decoded?.cleanup();
        }
      }

      if (imported === 0) {
        pushToast('No image files were imported.', { variant: 'error' });
        return;
      }
      if (skipped > 0) {
        pushToast(`Imported ${imported} image layer(s), skipped ${skipped}.`, { variant: 'info' });
      }
    },
    [insertImageAsNewLayer, pushToast]
  );

  const handleDuplicateActiveLayer = useCallback(() => {
    if (!activeLayerId) return;
    const { duplicateLayer } = useDocumentStore.getState();
    const newLayerId = duplicateLayer(activeLayerId);
    if (!newLayerId) return;

    const { hasSelection } = useSelectionStore.getState();
    handleDuplicateLayer(activeLayerId, newLayerId, { selectionOnly: hasSelection });
  }, [activeLayerId, handleDuplicateLayer]);

  return {
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyActiveLayerImage,
    handlePasteImageAsNewLayer,
    handleImportImageFiles,
    handleDuplicateActiveLayer,
  };
}
