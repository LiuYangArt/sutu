import { useSelectionStore, type SelectionSnapshot } from '@/stores/selection';
import { useSelectionMovePreviewStore } from '@/stores/selectionMovePreview';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  invalidateFloatingSelectionSession as invalidateFloatingSelectionSessionStore,
  peekFloatingSelectionSession,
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
  sharedGpuSourceId: string | null;
  historyEntryId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
}

export interface PrepareSelectionMoveSessionArgs {
  sessionId: string;
  layerId: string;
  layerCanvas: HTMLCanvasElement;
  canvasX: number;
  canvasY: number;
  width: number;
  height: number;
  gpuAuthoritative?: boolean;
}

export function prepareSelectionMoveSession({
  sessionId,
  layerId,
  layerCanvas,
  canvasX,
  canvasY,
  width,
  height,
  gpuAuthoritative = false,
}: PrepareSelectionMoveSessionArgs): SelectionMovePreparedSession | null {
  const selectionStore = useSelectionStore.getState();
  const selectionMask = selectionStore.hasSelection ? selectionStore.selectionMask : null;
  if (!selectionMask) {
    clearFloatingSelectionSession();
    return null;
  }

  const currentSharedSession = peekFloatingSelectionSession();
  const sharedSession = currentSharedSession
    ? measureMoveSelectionPerfPhase('floating-session-bind', { sessionId, layerId, bytes: 0 }, () =>
        bindFloatingSelectionSession({
          sessionId: currentSharedSession.sessionId,
          layerId,
          revision: selectionStore.selectionMaskBuildId,
        })
      )
    : null;
  if (sharedSession) {
    const maskCanvas = createCanvasFromImageData(sharedSession.mask);
    const sharedSelectionData: SelectionPreviewData | null = maskCanvas
      ? {
          bounds: {
            left: sharedSession.sourceBounds.x,
            top: sharedSession.sourceBounds.y,
            right: sharedSession.sourceBounds.x + sharedSession.sourceBounds.width,
            bottom: sharedSession.sourceBounds.y + sharedSession.sourceBounds.height,
          },
          maskCanvas,
          floatingCanvas: sharedSession.floatingCanvas,
        }
      : null;
    const sharedBaseCanvas = sharedSelectionData
      ? gpuAuthoritative
        ? layerCanvas
        : buildSelectionAnchorBaseCanvas({
            sourceCanvas: layerCanvas,
            selection: sharedSelectionData,
            width,
            height,
          })
      : null;
    if (sharedBaseCanvas && sharedSelectionData) {
      const anchorOffsetX = roundDelta(sharedSession.offsetX);
      const anchorOffsetY = roundDelta(sharedSession.offsetY);
      selectionStore.beginMove({ x: canvasX, y: canvasY, type: 'freehand' });
      useSelectionMovePreviewStore.getState().beginPreview(sessionId, anchorOffsetX, anchorOffsetY);
      return {
        mode: 'selection',
        sourceCanvas: sharedBaseCanvas,
        selectionData: sharedSelectionData,
        anchorOffsetX,
        anchorOffsetY,
        deltaX: anchorOffsetX,
        deltaY: anchorOffsetY,
        selectionBefore: useSelectionStore.getState().createSnapshot(),
        usesSharedSelectionSession: true,
        sharedGpuSourceId: sharedSession.sourceId,
        historyEntryId: sharedSession.historyEntryId,
        historySnapshotMode: sharedSession.historySnapshotMode,
        cpuBeforeImage: sharedSession.cpuBeforeImage,
      };
    }
    invalidateFloatingSelectionSessionStore('move-bind-invalid-local-owner');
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
        extractPixels: !gpuAuthoritative,
      })
  );
  if (!selectionData) {
    clearFloatingSelectionSession();
    return null;
  }

  if (!gpuAuthoritative) {
    logMoveSelectionPerfDiag('base-build-start', {
      sessionId,
      layerId,
      bytes: estimateCanvasBytes(layerCanvas),
    });
  }
  const baseCanvas = gpuAuthoritative
    ? layerCanvas
    : measureMoveSelectionPerfPhase(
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
    sharedGpuSourceId: null,
    historyEntryId: null,
    historySnapshotMode: 'gpu',
    cpuBeforeImage: null,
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
