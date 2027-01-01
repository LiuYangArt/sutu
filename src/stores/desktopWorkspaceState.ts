import { getLayerContentVersion } from '@/stores/canvasContentActivity';

export interface DesktopDocumentFingerprintLayerInput {
  id: string;
  name: string;
  type: 'raster' | 'group' | 'adjustment';
  visible: boolean;
  locked: boolean;
  opacity: number;
  blendMode: string;
  isBackground?: boolean;
  offsetX?: number;
  offsetY?: number;
}

export interface DesktopDocumentFingerprintInput {
  width: number;
  height: number;
  dpi: number;
  documentKind?: string;
  sourceIccHex?: string;
  filePath: string | null;
  fileFormat: string | null;
  layers: readonly DesktopDocumentFingerprintLayerInput[];
}

export interface DesktopLayerPngCacheEntry {
  sessionEpoch: number;
  layerId: string;
  width: number;
  height: number;
  contentVersion: number;
  pngBytes: Uint8Array;
}

let documentSessionEpoch = 1;
// Resize invalidates async work, but retains the undo chain and its GPU resources.
let historyOwner = 1;
export function getHistoryOwner() {
  return historyOwner;
}
const retirement = new Set<() => void>();
export function onDocumentRetired(release: () => void) {
  retirement.add(release);
  return () => {
    retirement.delete(release);
  };
}

const desktopLayerPngCache = new Map<string, DesktopLayerPngCacheEntry>();
let lastRecoverableCheckpointFingerprint: string | null = null;
let lastCleanFileFingerprint: string | null = null;

export function getDocumentSessionEpoch(): number {
  return documentSessionEpoch;
}

export function bumpDocumentSessionEpoch(reason: 'replace' | 'resize' = 'replace'): number {
  if (reason === 'replace') {
    historyOwner++;
    for (const release of retirement) release();
  }
  documentSessionEpoch += 1;
  desktopLayerPngCache.clear();
  lastRecoverableCheckpointFingerprint = null;
  lastCleanFileFingerprint = null;
  return documentSessionEpoch;
}

export function clearDesktopWorkspaceLayerPngCache(): void {
  desktopLayerPngCache.clear();
}

export function deleteDesktopLayerPngCacheEntry(layerId: string): void {
  desktopLayerPngCache.delete(layerId);
}

export function clearDesktopWorkspaceBaselineFingerprints(): void {
  lastRecoverableCheckpointFingerprint = null;
  lastCleanFileFingerprint = null;
}

export function reconcileDesktopLayerPngCache(
  layers: readonly Pick<DesktopDocumentFingerprintLayerInput, 'id' | 'type'>[]
): void {
  const liveRasterLayerIds = new Set(
    layers.filter((layer) => layer.type === 'raster').map((layer) => layer.id)
  );
  for (const layerId of desktopLayerPngCache.keys()) {
    if (!liveRasterLayerIds.has(layerId)) {
      desktopLayerPngCache.delete(layerId);
    }
  }
}

export function getReusableDesktopLayerPng(args: {
  sessionEpoch: number;
  layerId: string;
  width: number;
  height: number;
  contentVersion: number | null;
}): Uint8Array | null {
  const { sessionEpoch, layerId, width, height, contentVersion } = args;
  if (contentVersion === null) {
    return null;
  }
  const entry = desktopLayerPngCache.get(layerId);
  if (!entry) {
    return null;
  }
  if (
    entry.sessionEpoch !== sessionEpoch ||
    entry.width !== width ||
    entry.height !== height ||
    entry.contentVersion !== contentVersion ||
    entry.pngBytes.byteLength === 0
  ) {
    return null;
  }
  return entry.pngBytes;
}

export function updateDesktopLayerPngCacheEntry(args: {
  sessionEpoch: number;
  layerId: string;
  width: number;
  height: number;
  contentVersion: number | null;
  source: 'gpu' | 'cpu';
  pngBytes: Uint8Array;
}): void {
  const { sessionEpoch, layerId, width, height, contentVersion, source, pngBytes } = args;
  if (source !== 'gpu' || contentVersion === null || pngBytes.byteLength === 0) {
    desktopLayerPngCache.delete(layerId);
    return;
  }
  desktopLayerPngCache.set(layerId, {
    sessionEpoch,
    layerId,
    width,
    height,
    contentVersion,
    pngBytes,
  });
}

export function captureRasterLayerContentVersions(
  layers: readonly Pick<DesktopDocumentFingerprintLayerInput, 'id' | 'type'>[]
): Map<string, number | null> {
  const versions = new Map<string, number | null>();
  for (const layer of layers) {
    if (layer.type === 'raster') {
      versions.set(layer.id, getLayerContentVersion(layer.id));
    }
  }
  return versions;
}

export function haveRasterLayerContentVersionsChanged(
  before: ReadonlyMap<string, number | null>,
  layers: readonly Pick<DesktopDocumentFingerprintLayerInput, 'id' | 'type'>[]
): boolean {
  let rasterCount = 0;
  for (const layer of layers) {
    if (layer.type !== 'raster') continue;
    rasterCount += 1;
    if (!before.has(layer.id)) return true;
    if (getLayerContentVersion(layer.id) !== before.get(layer.id)) return true;
  }
  return rasterCount !== before.size;
}

/**
 * Computes a deterministic fingerprint for the current desktop document state.
 *
 * Returns `null` if any raster layer has an unknown (`null`) content version so
 * short-circuiting is forbidden whenever pixel tracking is incomplete. Documents
 * with zero raster layers still produce a deterministic metadata fingerprint.
 */
export function computeDesktopDocumentFingerprint(
  doc: DesktopDocumentFingerprintInput,
  sessionEpoch: number = documentSessionEpoch,
  preCapturedRasterVersions?: ReadonlyMap<string, number | null>
): string | null {
  const layerTuples: Array<
    [
      string,
      string,
      string,
      boolean,
      boolean,
      number,
      string,
      boolean,
      number,
      number,
      number | null,
    ]
  > = [];

  for (const layer of doc.layers) {
    let contentVersion: number | null = null;
    if (layer.type === 'raster') {
      contentVersion = preCapturedRasterVersions
        ? (preCapturedRasterVersions.get(layer.id) ?? null)
        : getLayerContentVersion(layer.id);
      if (contentVersion === null) {
        return null;
      }
    }
    layerTuples.push([
      layer.id,
      layer.name,
      layer.type,
      layer.visible,
      layer.locked,
      layer.opacity,
      layer.blendMode,
      Boolean(layer.isBackground),
      layer.offsetX ?? 0,
      layer.offsetY ?? 0,
      contentVersion,
    ]);
  }

  return JSON.stringify({
    sessionEpoch,
    width: doc.width,
    height: doc.height,
    dpi: doc.dpi,
    documentKind: doc.documentKind ?? 'canvas',
    sourceIccHex: doc.sourceIccHex,
    filePath: doc.filePath,
    fileFormat: doc.fileFormat,
    layers: layerTuples,
  });
}

export function getLastRecoverableCheckpointFingerprint(): string | null {
  return lastRecoverableCheckpointFingerprint;
}

export function setLastRecoverableCheckpointFingerprint(fingerprint: string | null): void {
  lastRecoverableCheckpointFingerprint = fingerprint;
}

export function getLastCleanFileFingerprint(): string | null {
  return lastCleanFileFingerprint;
}

export function setLastCleanFileFingerprint(fingerprint: string | null): void {
  lastCleanFileFingerprint = fingerprint;
}

export function resetDesktopWorkspaceStateForTests(): void {
  documentSessionEpoch = 1;
  historyOwner = 1;
  desktopLayerPngCache.clear();
  lastRecoverableCheckpointFingerprint = null;
  lastCleanFileFingerprint = null;
}
