import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  invalidateFloatingSelectionSession as invalidateFloatingSelectionSessionStore,
} from '@/stores/floatingSelectionSession';
import type { Layer } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';
import {
  buildSelectionAnchorBaseCanvas,
  buildSelectionPreviewData,
  createCanvasFromImageData,
  type SelectionPreviewData,
} from '../moveToolSelectionPreview';
import { roundDelta } from '../moveToolRect';
import { persistSharedSelectionSession } from './persistSharedSelectionSession';
import {
  estimateCanvasBytes,
  estimateImageDataBytes,
  logMoveSelectionPerfDiag,
  measureMoveSelectionPerfPhase,
} from './moveSelectionPerfTracking';

export interface SelectionMovePreparedSession {
  mode: 'selection';
  sourceCanvas: HTMLCanvasElement;
  selectionData: SelectionPreviewData;
  anchorOffsetX: number;
  anchorOffsetY: number;
  deltaX: number;
  deltaY: number;
  selectionBefore: SelectionSnapshot;
  usesSharedSelectionSession: boolean;
}

export interface PrepareSelectionMoveSessionArgs {
  sessionId: string;
  layerId: string;
  layerCanvas: HTMLCanvasElement;
  canvasX: number;
  canvasY: number;
  width: number;
  height: number;
}

export function prepareSelectionMoveSession({
  sessionId,
  layerId,
  layerCanvas,
  canvasX,
  canvasY,
  width,
  height,
}: PrepareSelectionMoveSessionArgs): SelectionMovePreparedSession | null {
  const selectionStore = useSelectionStore.getState();
  const selectionMask = selectionStore.hasSelection ? selectionStore.selectionMask : null;
  if (!selectionMask) {
    clearFloatingSelectionSession();
    return null;
  }

  const sharedSession = measureMoveSelectionPerfPhase(
    'floating-session-bind',
    {
      sessionId,
      layerId,
      bytes: estimateImageDataBytes(selectionMask),
    },
    () => bindFloatingSelectionSession(layerId, selectionMask)
  );
  if (sharedSession) {
    const sharedBaseCanvas = measureMoveSelectionPerfPhase(
      'floating-session-clone',
      {
        sessionId,
        layerId,
        phase: 'shared-base-canvas',
        bytes: estimateImageDataBytes(sharedSession.baseImage),
      },
      () => createCanvasFromImageData(sharedSession.baseImage)
    );
    const sharedFloatingCanvas = measureMoveSelectionPerfPhase(
      'floating-session-clone',
      {
        sessionId,
        layerId,
        phase: 'shared-floating-canvas',
        bytes: estimateImageDataBytes(sharedSession.floatingImage),
      },
      () => createCanvasFromImageData(sharedSession.floatingImage)
    );
    if (sharedBaseCanvas && sharedFloatingCanvas) {
      const sharedSelectionData = measureMoveSelectionPerfPhase(
        'selection-extract-end',
        {
          sessionId,
          layerId,
          source: 'shared-session',
          bytes: estimateImageDataBytes(selectionMask),
        },
        () =>
          buildSelectionPreviewData({
            sourceCanvas: sharedFloatingCanvas,
            selectionMask,
            bounds: selectionStore.bounds,
            width,
            height,
          })
      );
      if (sharedSelectionData) {
        const anchorOffsetX = roundDelta(sharedSession.offsetX);
        const anchorOffsetY = roundDelta(sharedSession.offsetY);
        selectionStore.beginMove({ x: canvasX, y: canvasY, type: 'freehand' });
        useSelectionMovePreviewStore.getState().beginPreview(sessionId);
        return {
          mode: 'selection',
          sourceCanvas: sharedBaseCanvas,
          selectionData: sharedSelectionData,
          anchorOffsetX,
          anchorOffsetY,
          deltaX: anchorOffsetX,
          deltaY: anchorOffsetY,
          selectionBefore: selectionStore.createSnapshot(),
          usesSharedSelectionSession: true,
        };
      }
      invalidateFloatingSelectionSessionStore('move-bind-empty-selection');
    } else {
      invalidateFloatingSelectionSessionStore('move-bind-invalid-images');
    }
  }

  logMoveSelectionPerfDiag('selection-extract-start', {
    sessionId,
    layerId,
    source: 'layer-canvas',
    bytes: estimateImageDataBytes(selectionMask),
  });
  const selectionData = measureMoveSelectionPerfPhase(
    'selection-extract-end',
    {
      sessionId,
      layerId,
      source: 'layer-canvas',
      bytes: estimateImageDataBytes(selectionMask),
    },
    () =>
      buildSelectionPreviewData({
        sourceCanvas: layerCanvas,
        selectionMask,
        bounds: selectionStore.bounds,
        width,
        height,
      })
  );
  if (!selectionData) {
    clearFloatingSelectionSession();
    return null;
  }

  logMoveSelectionPerfDiag('base-build-start', {
    sessionId,
    layerId,
    bytes: estimateCanvasBytes(layerCanvas),
  });
  const baseCanvas = measureMoveSelectionPerfPhase(
    'base-build-end',
    {
      sessionId,
      layerId,
      source: 'selection-anchor-base',
      bytes: estimateCanvasBytes(layerCanvas),
    },
    () =>
      buildSelectionAnchorBaseCanvas({
        sourceCanvas: layerCanvas,
        selection: selectionData,
        width,
        height,
      })
  );
  if (!baseCanvas) {
    clearFloatingSelectionSession();
    return null;
  }

  selectionStore.beginMove({ x: canvasX, y: canvasY, type: 'freehand' });
  useSelectionMovePreviewStore.getState().beginPreview(sessionId);
  persistSharedSelectionSession({
    sessionId,
    layerId,
    selectionMask,
    baseCanvas,
    selection: selectionData,
    offsetX: 0,
    offsetY: 0,
    width,
    height,
  });

  return {
    mode: 'selection',
    sourceCanvas: baseCanvas,
    selectionData,
    anchorOffsetX: 0,
    anchorOffsetY: 0,
    deltaX: 0,
    deltaY: 0,
    selectionBefore: selectionStore.createSnapshot(),
    usesSharedSelectionSession: false,
  };
}

export interface PickLayerByPixelArgs {
  canvasX: number;
  canvasY: number;
  width: number;
  height: number;
  layers: Layer[];
  renderer: LayerRenderer;
  setActiveLayer: (id: string) => void;
}

export function pickLayerByPixelFromRenderer({
  canvasX,
  canvasY,
  width,
  height,
  layers,
  renderer,
  setActiveLayer,
}: PickLayerByPixelArgs): void {
  const x = Math.floor(canvasX);
  const y = Math.floor(canvasY);
  if (x < 0 || x >= width || y < 0 || y >= height) return;

  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layerMeta = layers[i];
    if (!layerMeta || !layerMeta.visible || layerMeta.opacity <= 0) continue;
    const layer = renderer.getLayer(layerMeta.id);
    if (!layer) continue;
    const pixel = layer.ctx.getImageData(x, y, 1, 1).data;
    if ((pixel[3] ?? 0) > 0) {
      setActiveLayer(layerMeta.id);
      return;
    }
  }
}
