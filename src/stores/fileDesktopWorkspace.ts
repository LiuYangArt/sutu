import { getRuntimeAdapterKind } from '@/platform/adapter';
import { t } from '@/i18n';
import type { LayerDataV2, ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import type {
  WorkspaceCheckpointReason,
  WorkspaceCheckpointSaveResult,
  WorkspaceRecoveryPayload,
} from '@/platform/workspace/types';
import { getLayerContentVersion } from '@/stores/canvasContentActivity';
import {
  saveDesktopWorkspaceCheckpointWithMetrics,
  type DesktopWorkspaceCheckpointSaveOutcome,
  type DesktopWorkspaceCheckpointTransport,
} from './desktopWorkspacePersistence';
import {
  captureRasterLayerContentVersions,
  computeDesktopDocumentFingerprint,
  deleteDesktopLayerPngCacheEntry,
  getDocumentSessionEpoch,
  getReusableDesktopLayerPng,
  haveRasterLayerContentVersionsChanged,
  reconcileDesktopLayerPngCache,
  updateDesktopLayerPngCacheEntry,
  type DesktopDocumentFingerprintInput,
} from './desktopWorkspaceState';
import { useDocumentStore, type FileFormat } from './document';
import { getCanvasLayerPng, prepareCanvasSnapshot } from './fileCanvasExport';
import { layerToLayerDataV2, projectFormatHintToFileFormat } from './fileStoreUtils';

interface PersistDesktopWorkspaceSnapshotOptions {
  clearRecoverable: boolean;
  keepAutosaveCount: number;
  sourceFilePath: string | null;
  sourceFormatHint: ProjectFormat | null;
  transport?: DesktopWorkspaceCheckpointTransport;
}

export interface WorkspaceDocumentDescriptor {
  fileFormat: FileFormat | null;
  filePath: string;
  filePathOverride: string | null;
  isUntitled: boolean;
}

export interface DesktopSnapshotCaptureMetrics {
  reusedLayerCount: number;
  readbackLayerCount: number;
  allocatedTileCount: number;
  gpuReadbackMs: number;
  imageBitmapMs: number;
  pngEncodeMs: number;
}

export interface DesktopWorkspaceSnapshotCapture {
  snapshot: ProjectDataV2;
  captureMetrics: DesktopSnapshotCaptureMetrics;
  capturedFingerprint: string | null;
  capturedEpoch: number;
  capturedVersions: Map<string, number | null>;
  capturedMetadataKey: string;
}

export type BuildDesktopWorkspaceSnapshotResult =
  | ({ status: 'captured' } & DesktopWorkspaceSnapshotCapture)
  | { status: 'aborted-by-edit' };

export function toDesktopDocumentFingerprintInput(
  docStore: ReturnType<typeof useDocumentStore.getState>
): DesktopDocumentFingerprintInput {
  return {
    width: docStore.width,
    height: docStore.height,
    dpi: docStore.dpi,
    documentKind: docStore.metadata.documentKind,
    sourceIccHex: docStore.metadata.sourceIccHex,
    filePath: docStore.filePath,
    fileFormat: docStore.fileFormat,
    layers: docStore.layers,
  };
}

export function computeDesktopMetadataKey(doc: DesktopDocumentFingerprintInput): string {
  return JSON.stringify({
    width: doc.width,
    height: doc.height,
    dpi: doc.dpi,
    documentKind: doc.documentKind ?? 'canvas',
    sourceIccHex: doc.sourceIccHex,
    filePath: doc.filePath,
    fileFormat: doc.fileFormat,
    layers: doc.layers.map((layer) => [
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
    ]),
  });
}

export function hasDesktopDocumentDrifted(args: {
  capturedEpoch: number;
  capturedMetadataKey: string;
  capturedVersions: ReadonlyMap<string, number | null>;
}): boolean {
  if (getDocumentSessionEpoch() !== args.capturedEpoch) {
    return true;
  }
  const currentDoc = useDocumentStore.getState();
  if (
    computeDesktopMetadataKey(toDesktopDocumentFingerprintInput(currentDoc)) !==
    args.capturedMetadataKey
  ) {
    return true;
  }
  return haveRasterLayerContentVersionsChanged(args.capturedVersions, currentDoc.layers);
}

async function buildDesktopWorkspaceSnapshotOnce(
  shouldAbort?: () => boolean
): Promise<DesktopWorkspaceSnapshotCapture | null> {
  const docStore = useDocumentStore.getState();
  const capturedEpoch = getDocumentSessionEpoch();
  const beforeInput = toDesktopDocumentFingerprintInput(docStore);
  const capturedMetadataKey = computeDesktopMetadataKey(beforeInput);
  const capturedVersions = captureRasterLayerContentVersions(docStore.layers);
  reconcileDesktopLayerPngCache(docStore.layers);

  const captureMetrics: DesktopSnapshotCaptureMetrics = {
    reusedLayerCount: 0,
    readbackLayerCount: 0,
    allocatedTileCount: 0,
    gpuReadbackMs: 0,
    imageBitmapMs: 0,
    pngEncodeMs: 0,
  };

  const layers: LayerDataV2[] = [];
  let allRasterSourcesTracked = true;
  for (const layer of docStore.layers) {
    if (shouldAbort?.()) return null;
    if (layer.type !== 'raster') {
      layers.push(layerToLayerDataV2(layer, undefined));
      continue;
    }

    const versionBeforeRead = getLayerContentVersion(layer.id);
    const cachedBytes = getReusableDesktopLayerPng({
      sessionEpoch: capturedEpoch,
      layerId: layer.id,
      width: docStore.width,
      height: docStore.height,
      contentVersion: versionBeforeRead,
    });

    if (cachedBytes) {
      captureMetrics.reusedLayerCount += 1;
      layers.push(layerToLayerDataV2(layer, cachedBytes));
      continue;
    }

    const png = await getCanvasLayerPng(layer.id, 'recovery');
    if (!png || png.bytes.byteLength === 0) {
      throw new Error(`[file] Missing PNG bytes for raster layer: ${layer.id}`);
    }

    captureMetrics.readbackLayerCount += 1;
    if (png.source !== 'gpu') allRasterSourcesTracked = false;
    captureMetrics.gpuReadbackMs += png.timing?.gpuReadbackMs ?? 0;
    captureMetrics.imageBitmapMs += png.timing?.imageBitmapMs ?? 0;
    captureMetrics.pngEncodeMs += png.timing?.pngEncodeMs ?? 0;
    captureMetrics.allocatedTileCount += png.timing?.allocatedTileCount ?? 0;

    // Never cache PNG bytes if the layer or document session mutated mid-readback.
    const layerStillClean =
      getDocumentSessionEpoch() === capturedEpoch &&
      versionBeforeRead !== null &&
      getLayerContentVersion(layer.id) === versionBeforeRead;
    if (layerStillClean) {
      updateDesktopLayerPngCacheEntry({
        sessionEpoch: capturedEpoch,
        layerId: layer.id,
        width: docStore.width,
        height: docStore.height,
        contentVersion: versionBeforeRead,
        source: png.source,
        pngBytes: png.bytes,
      });
    } else {
      deleteDesktopLayerPngCacheEntry(layer.id);
    }

    layers.push(layerToLayerDataV2(layer, png.bytes));
  }

  const capturedFingerprint = allRasterSourcesTracked
    ? computeDesktopDocumentFingerprint(beforeInput, capturedEpoch, capturedVersions)
    : null;

  return {
    snapshot: {
      width: docStore.width,
      height: docStore.height,
      dpi: docStore.dpi,
      metadata: docStore.metadata,
      layers,
    },
    captureMetrics,
    capturedFingerprint,
    capturedEpoch,
    capturedVersions,
    capturedMetadataKey,
  };
}

export async function buildDesktopWorkspaceSnapshot(options: {
  force: boolean;
  isBackgroundEditActive: () => boolean;
}): Promise<BuildDesktopWorkspaceSnapshotResult> {
  if (!options.force) {
    const result = await buildDesktopWorkspaceSnapshotOnce(options.isBackgroundEditActive);
    if (!result || options.isBackgroundEditActive() || hasDesktopDocumentDrifted(result)) {
      return { status: 'aborted-by-edit' };
    }
    return { status: 'captured', ...result };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await buildDesktopWorkspaceSnapshotOnce();
    if (result && !hasDesktopDocumentDrifted(result)) {
      return { status: 'captured', ...result };
    }
    if (attempt === 0) {
      await prepareCanvasSnapshot();
    }
  }
  throw new Error('[file] Document changed while capturing workspace recovery snapshot');
}

export function createWorkspaceDocumentDescriptor(
  payload: Pick<WorkspaceRecoveryPayload, 'sourceFilePath' | 'sourceFormatHint'>
): WorkspaceDocumentDescriptor {
  return {
    fileFormat: projectFormatHintToFileFormat(payload.sourceFormatHint),
    filePath: payload.sourceFilePath ?? t('fileStore.dialog.saveProject.defaultPath'),
    filePathOverride: payload.sourceFilePath,
    isUntitled: payload.sourceFilePath === null,
  };
}

export async function persistDesktopWorkspaceSnapshotWithMetrics(
  snapshot: ProjectDataV2,
  reason: WorkspaceCheckpointReason,
  options: PersistDesktopWorkspaceSnapshotOptions
): Promise<DesktopWorkspaceCheckpointSaveOutcome | null> {
  if (getRuntimeAdapterKind() !== 'tauri') {
    return null;
  }

  return await saveDesktopWorkspaceCheckpointWithMetrics(
    {
      project: snapshot,
      reason,
      sourceFilePath: options.sourceFilePath,
      sourceFormatHint: options.sourceFormatHint,
      clearRecoverable: options.clearRecoverable,
      keepAutosaveCount: options.keepAutosaveCount,
    },
    { transport: options.transport }
  );
}

export async function persistDesktopWorkspaceSnapshot(
  snapshot: ProjectDataV2,
  reason: WorkspaceCheckpointReason,
  options: PersistDesktopWorkspaceSnapshotOptions
): Promise<WorkspaceCheckpointSaveResult | null> {
  const outcome = await persistDesktopWorkspaceSnapshotWithMetrics(snapshot, reason, options);
  return outcome?.result ?? null;
}
