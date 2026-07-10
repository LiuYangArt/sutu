import { useSelectionStore } from '@/stores/selection';
import {
  buildSelectionAnchorBaseCanvas,
  buildSelectionPreviewData,
  type SelectionPreviewData,
} from '../moveToolSelectionPreview';
import {
  estimateCanvasBytes,
  estimateImageDataBytes,
  logMoveSelectionPerfDiag,
  measureMoveSelectionPerfPhase,
} from './moveSelectionPerfTracking';

export interface RefreshedSelectionMoveSource {
  selectionData: SelectionPreviewData;
  sourceCanvas: HTMLCanvasElement;
}

interface RefreshSelectionMoveSourceAfterGpuSyncArgs {
  sessionId: string;
  layerId: string;
  layerCanvas: HTMLCanvasElement;
  width: number;
  height: number;
}

export function refreshSelectionMoveSourceAfterGpuSync({
  sessionId,
  layerId,
  layerCanvas,
  width,
  height,
}: RefreshSelectionMoveSourceAfterGpuSyncArgs): RefreshedSelectionMoveSource {
  const currentSelectionMask = useSelectionStore.getState().selectionMask;
  if (!currentSelectionMask) {
    throw new Error('Selection mask disappeared during move preparation');
  }

  logMoveSelectionPerfDiag('selection-extract-start', {
    sessionId,
    layerId,
    source: 'post-gpu-sync',
    bytes: estimateImageDataBytes(currentSelectionMask),
  });
  const selectionData = measureMoveSelectionPerfPhase(
    'selection-extract-end',
    {
      sessionId,
      layerId,
      source: 'post-gpu-sync',
      bytes: estimateImageDataBytes(currentSelectionMask),
    },
    () =>
      buildSelectionPreviewData({
        sourceCanvas: layerCanvas,
        selectionMask: currentSelectionMask,
        bounds: useSelectionStore.getState().bounds,
        width,
        height,
      })
  );
  if (!selectionData) {
    throw new Error('Failed to rebuild selection preview after GPU-to-CPU sync');
  }

  logMoveSelectionPerfDiag('base-build-start', {
    sessionId,
    layerId,
    source: 'post-gpu-sync',
    bytes: estimateCanvasBytes(layerCanvas),
  });
  const sourceCanvas = measureMoveSelectionPerfPhase(
    'base-build-end',
    {
      sessionId,
      layerId,
      source: 'post-gpu-sync',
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
  if (!sourceCanvas) {
    throw new Error('Failed to rebuild selection base after GPU-to-CPU sync');
  }

  return { selectionData, sourceCanvas };
}
