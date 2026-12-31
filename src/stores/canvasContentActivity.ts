/**
 * Canvas content activity read by artboard captures (plan §5.5 and §5.10).
 *
 * Layer content versions: every write to layer pixels calls
 * {@link markLayerContentChanged}. It is called from three implementations, not from the
 * call sites, so new call sites are covered:
 * - `markLayerDirty` (CPU pixels changed, re-upload to the GPU), `undefined` = all layers;
 * - `useCanvasDirtyTileStore.markLayerTiles` (GPU commits: stroke, fill, gradient, curves,
 *   move, transform);
 * - `GpuCanvasRenderer.bumpLayerContentGeneration` (every GPU layer texture write: uploads
 *   from the CPU canvas, which includes layer loads, commits and GPU undo/redo).
 * `canvasContentActivity.test.ts` lists these entry points. Marking too often only costs a
 * read-back; a missed mark would reuse stale pixels.
 *
 * Versions come from one counter, so a value is never repeated for any layer, renderer or
 * document. A layer that was never marked has no version and must be read.
 */
let changeCounter = 0;
// Full GPU baseline uploads mirror CPU writes already counted by markLayerDirty.
let editCounter = 0;
export function getCanvasEditCount() {
  return editCounter;
}
let allLayersVersion = 0;
const layerVersions = new Map<string, number>();

let strokeActive = false;
let lastPaintInputAtMs = 0;

export function markLayerContentChanged(
  layerIds?: string | readonly string[],
  baselineUpload = false
): void {
  if (!baselineUpload && layerIds?.length !== 0) editCounter++;
  if (layerIds === undefined) {
    changeCounter += 1;
    allLayersVersion = changeCounter;
    return;
  }
  const ids = typeof layerIds === 'string' ? [layerIds] : layerIds;
  if (ids.length === 0) return;
  changeCounter += 1;
  for (const layerId of ids) layerVersions.set(layerId, changeCounter);
}

/** The version of the last write to `layerId`, or null when it was never written. */
export function getLayerContentVersion(layerId: string): number | null {
  const version = Math.max(layerVersions.get(layerId) ?? 0, allLayersVersion);
  return version === 0 ? null : version;
}

/** Grows with every pixel write to any layer. */
export function getCanvasContentChangeCount(): number {
  return changeCounter;
}

/** Called when a paint stroke starts and ends (`useFileStore.setWebDraftStrokeActive`). */
export function notePaintStrokeActive(active: boolean): void {
  if (active || strokeActive) lastPaintInputAtMs = Date.now();
  strokeActive = active;
}

export function getPaintInputActivity(): { strokeActive: boolean; lastPaintInputAtMs: number } {
  return { strokeActive, lastPaintInputAtMs };
}

export function resetCanvasContentActivityForTests(): void {
  changeCounter = 0;
  editCounter = 0;
  allLayersVersion = 0;
  layerVersions.clear();
  strokeActive = false;
  lastPaintInputAtMs = 0;
}
