import { canvasContentRegistry } from '@/artboard/content/canvasContentRegistry';
import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import { useDocumentStore } from '@/stores/document';
import { getCanvasLayerPng } from '@/stores/fileCanvasExport';
import { hasFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import { useTransformToolbarStore } from '@/stores/transformToolbar';

/**
 * Reuse of layer PNGs between captures of one mounted canvas (plan §5.10). A capture
 * records the content version of every layer it read from the GPU; the next capture of
 * the same canvas reuses the PNG of a layer whose version did not change since.
 *
 * Reuse requires all of:
 * - the same board, canvas, registry epoch, hydration session and document size;
 * - the registry still holds the snapshot the previous capture committed (a load or any
 *   other commit replaces it);
 * - the layer was read from the GPU (the CPU fallback is not tracked) and has a version;
 * - no floating selection or free transform is open when the capture starts: committing
 *   it is part of the capture, and only a real read waits for that commit.
 * The version is read before the layer is read back, so a write during the read-back makes
 * the recorded version older than the pixels and the next capture reads it again.
 */
export interface LayerPngReuseScope {
  boardId: string;
  itemId: string;
  epoch: number;
  hydrationSessionId: string | null;
}

interface CapturedLayerVersions {
  key: string;
  registryVersion: number;
  versions: ReadonlyMap<string, number>;
}

let lastCapture: CapturedLayerVersions | null = null;

function scopeKey(scope: LayerPngReuseScope): string {
  const doc = useDocumentStore.getState();
  return [
    scope.boardId,
    scope.itemId,
    scope.epoch,
    scope.hydrationSessionId ?? '',
    `${doc.width}x${doc.height}`,
  ].join(':');
}

export interface LayerPngReader {
  read: (layerId: string) => Promise<Uint8Array | undefined>;
  /** Call after the capture was committed as `registryVersion`. */
  remember: (registryVersion: number) => void;
  readonly stats: { read: number; reused: number };
}

export function createLayerPngReader(scope: LayerPngReuseScope): LayerPngReader {
  const key = scopeKey(scope);
  const entry = canvasContentRegistry.get(scope.itemId);
  const editInProgress =
    hasFloatingSelectionSession() || useTransformToolbarStore.getState().isActive;
  const previous =
    !editInProgress && lastCapture?.key === key && entry?.version === lastCapture.registryVersion
      ? lastCapture
      : null;
  const previousLayers = previous ? (entry?.snapshot?.layers ?? []) : [];
  const versions = new Map<string, number>();
  const stats = { read: 0, reused: 0 };

  return {
    stats,
    async read(layerId) {
      const version = getLayerContentVersion(layerId);
      if (previous && version !== null && previous.versions.get(layerId) === version) {
        const layer = previousLayers.find((candidate) => candidate.id === layerId);
        if (layer?.rasterContent === 'bytes' && layer.layerPngBytes) {
          versions.set(layerId, version);
          stats.reused += 1;
          return layer.layerPngBytes;
        }
      }
      const png = await getCanvasLayerPng(layerId);
      if (!png) return undefined;
      stats.read += 1;
      if (png.source === 'gpu' && version !== null) versions.set(layerId, version);
      return png.bytes;
    },
    remember(registryVersion) {
      lastCapture = { key, registryVersion, versions };
    },
  };
}

export function resetLayerPngReuseForTests(): void {
  lastCapture = null;
}
