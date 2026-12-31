import { trackCanvasDirtyTiles, CANVAS_DIRTY_TILE_SIZE } from '@/stores/canvasDirtyTiles';
import { GPU_TILE_SIZE } from '../canvasRuntime/shared';
import { clearTiles, type ClearRegion } from './clearSelectionCpu';
import type { UseLayerOperationsParams } from './types';

// New layers are transparent outside the staged rectangle. Existing layers
// need a verified baseline before a partial upload can replace a full refresh.
export function uploadPlacement(
  id: string,
  region: ClearRegion,
  runtime: Pick<UseLayerOperationsParams, 'markLayerDirty' | 'clearRuntime'>,
  fresh = false
) {
  trackCanvasDirtyTiles(id, clearTiles(region, CANVAS_DIRTY_TILE_SIZE));
  try {
    if (runtime.clearRuntime?.upload(id, clearTiles(region, GPU_TILE_SIZE), fresh)) return;
  } catch (error) {
    console.error('[Placement] Using full refresh after tile upload failure', id, error);
  }
  runtime.markLayerDirty(id);
}
