import { useHistoryStore } from './history';
import {
  notifyWebDraftSaveIssue,
  notifyWebDraftRestoreFailure,
  notifyWebDraftRestored,
  resetDraftNotifications,
} from './webDraftNotifications';
import {
  registerRecoveryCheckpoint,
  retryBackgroundCheckpoint,
  bindLayerCheckpoint,
  layerPreviewActive,
} from '@/document/layerRecovery';
import {
  documentTarget,
  committedSnapshotCurrent,
  documentWriteActive,
} from '@/document/transactions';
import { notePaintStrokeActive } from '@/stores/canvasContentActivity';
import { create } from 'zustand';
import { exists, getRuntimeAdapterKind, invoke, save, open, writeFile } from '@/platform/adapter';
import { useAppExitStore } from './appExit';
import { useDocumentStore, FileFormat, Layer } from './document';
import { hasFloatingSelectionSession } from './floatingSelectionSession';
import { useTransformToolbarStore } from './transformToolbar';
import { useSettingsStore } from './settings';
import { useToastStore } from './toast';
import { t } from '@/i18n';
import {
  loadProjectFromFile,
  pickWebProjectFiles,
  saveProjectToBytes,
} from '@/platform/formats/service';
import type { LayerDataV2, ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import {
  getCanvasFlattenedImageBytes,
  getCanvasLayerBitmapRevision,
  getCanvasLayerImageBytes,
  getCanvasThumbnailBytes,
  loadCanvasLayerImagesWhenReady,
  prepareCanvasSnapshot,
} from './fileCanvasExport';
import {
  enqueueDesktopPersistTask,
  isDesktopPersistBusy,
  resetDesktopPersistenceQueueForTests,
} from './desktopPersistenceQueue';
import {
  nextDesktopWorkspaceRequestId,
  recordDesktopWorkspaceSaveMetrics,
  resetDesktopWorkspaceMetricsForTests,
  type DesktopWorkspaceSaveMetrics,
} from './desktopWorkspaceMetrics';
import {
  captureRasterLayerContentVersions,
  computeDesktopDocumentFingerprint,
  getDocumentSessionEpoch,
  getLastCleanFileFingerprint,
  getLastRecoverableCheckpointFingerprint,
  resetDesktopWorkspaceStateForTests,
  setLastCleanFileFingerprint,
  setLastRecoverableCheckpointFingerprint,
} from './desktopWorkspaceState';
import { loadPersistedWebCanvasDraft, persistWebCanvasDraft } from './webCanvasDraftPersistence';
import { enqueueWebDraftSave, resetWebDraftSaveQueue } from './webDraftSaveQueue';
import { useViewportStore } from './viewport';
import { useArtboardStore } from './artboard';
import {
  type OpenPathOptions,
  resolveLoadedDocumentFilePath,
  resolveLoadedDocumentFileFormat,
  ensureRequiredBytes,
  getDisplayNameFromPath,
  getReusableWebDraftRasterBytes,
  hasLayerImagePayload,
  hasSamePathOrder,
  layerDataV2ToLayer,
  layerToLayerDataV2,
  layerV2ToLoadImagePayload,
  normalizeOpenPathOptions,
  resolveSaveTarget,
  resolveWebDraftFormatHint,
} from './fileStoreUtils';
import {
  listDesktopWorkspaceCheckpoints,
  loadDesktopWorkspaceCheckpoint,
  loadDesktopWorkspaceRecovery,
  resetDesktopWorkspaceCheckpointTransportForTests,
} from './desktopWorkspacePersistence';
import type { WorkspaceCheckpointSummary } from '@/platform/workspace/types';
import {
  buildDesktopWorkspaceSnapshot,
  computeDesktopMetadataKey,
  createWorkspaceDocumentDescriptor,
  hasDesktopDocumentDrifted,
  persistDesktopWorkspaceSnapshotWithMetrics,
  toDesktopDocumentFingerprintInput,
} from './fileDesktopWorkspace';
import {
  getLegacyTempAutosavePath,
  readAutosaveSessionData,
  updateAutosaveSessionData,
} from './fileSessionPersistence';
import {
  canUseRawDesktopSave,
  createManualSaveWorkspaceCheckpoint,
  saveDesktopProjectWithRawFallback,
} from './fileRawSave';

interface SaveTargetResult {
  success: boolean;
  error?: string;
}

interface SaveTargetOptions {
  documentEpoch: number;
  updateDocumentPath?: boolean;
  markDocumentClean?: boolean;
  includeThumbnail?: boolean;
  includeFlattenedImage?: boolean;
}

export type WebDraftSaveTrigger =
  | 'idle'
  | 'beforeunload'
  | 'pagehide'
  | 'visibilitychange'
  | 'flush'
  | 'unknown';

interface WebDraftLayerExportCacheEntry {
  layerId: string;
  bitmapRevision: number;
  pngBytes: number[];
}

interface WebDraftSnapshotBuildMetrics {
  exportedRasterLayerCount: number;
  reusedRasterLayerCount: number;
}

export {
  WEB_DRAFT_IDLE_DELAY_MS,
  WEB_DRAFT_MAX_DIRTY_WINDOW_MS,
  resolveWebDraftAutosaveDelayMs,
} from './webDraftSchedule';
export const AUTOSAVE_INPUT_IDLE_MS = 2_000;

let lastWebDraftSaveAt = 0;
let webDraftStrokeActive = false;
let paintGeneration = 0;
class SnapshotSuperseded extends Error {}
let lastPaintInputAtMs = 0;
// The recovery head belongs to the workspace, so it survives document switches.
let observedRecoveryId: string | null = null;
const webDraftLayerExportCache = new Map<string, WebDraftLayerExportCacheEntry>();

export type FileLoadingPhase = 'opening' | 'decoding' | 'preparing' | 'rendering';

interface FileState {
  isSaving: boolean;
  isLoading: boolean;
  loadingPhase: FileLoadingPhase | null;
  error: string | null;
  webDraftStrokeActive: boolean;
  save: (saveAs?: boolean) => Promise<boolean>;
  open: () => Promise<boolean>;
  openPath: (path: string, options?: OpenPathOptions) => Promise<boolean>;
  pruneMissingRecentFiles: () => Promise<void>;
  runAutoSaveTick: (
    trigger?: WebDraftSaveTrigger,
    force?: boolean,
    requestedAt?: number,
    recoveryEpoch?: number
  ) => Promise<boolean>;
  flushWebDraftNow: (trigger?: WebDraftSaveTrigger) => Promise<boolean>;
  restoreOnStartup: () => Promise<boolean>;
  listDesktopWorkspaceCheckpoints: () => Promise<WorkspaceCheckpointSummary[]>;
  openDesktopWorkspaceCheckpoint: (checkpointId: string) => Promise<boolean>;
  setWebDraftStrokeActive: (active: boolean) => void;
  invalidateWebDraftLayerExportCache: (layerIds?: string | string[]) => void;
  reset: () => void;
}

function clearWebDraftLayerExportCache(): void {
  webDraftLayerExportCache.clear();
}

function toWebDraftLayerIdList(layerIds?: string | string[]): string[] | null {
  if (!layerIds) {
    return null;
  }
  return typeof layerIds === 'string' ? [layerIds] : layerIds;
}

function invalidateWebDraftLayerExportCacheEntries(layerIds?: string | string[]): void {
  const normalizedLayerIds = toWebDraftLayerIdList(layerIds);
  if (!normalizedLayerIds) {
    clearWebDraftLayerExportCache();
    return;
  }

  for (const layerId of normalizedLayerIds) {
    webDraftLayerExportCache.delete(layerId);
  }
}

function reconcileWebDraftLayerExportCache(layers: Layer[]): void {
  const liveRasterLayerIds = new Set(
    layers.filter((layer) => layer.type === 'raster').map((layer) => layer.id)
  );
  for (const layerId of webDraftLayerExportCache.keys()) {
    if (!liveRasterLayerIds.has(layerId)) {
      webDraftLayerExportCache.delete(layerId);
    }
  }
}

export function getLastWebDraftSaveAtMs(): number {
  return lastWebDraftSaveAt;
}

export function getWebDraftAutosaveMinIntervalMs(): number {
  return Math.max(1, useSettingsStore.getState().general.webDraftAutosaveIntervalSeconds) * 1000;
}

interface ProjectSnapshotOptions {
  backgroundRead?: () => boolean;
  includeThumbnail: boolean;
  includeFlattenedImage: boolean;
  forceRasterLayerExport?: boolean;
  includeLayerPngBytes?: boolean;
}

async function buildLayerSnapshotData(
  layer: Layer,
  options: ProjectSnapshotOptions,
  metrics: WebDraftSnapshotBuildMetrics
): Promise<LayerDataV2> {
  if (layer.type !== 'raster' || options.includeLayerPngBytes === false) {
    return layerToLayerDataV2(layer, undefined);
  }

  const bitmapRevision = getCanvasLayerBitmapRevision(layer.id);
  const cachedEntry = webDraftLayerExportCache.get(layer.id);
  const reusablePngBytes = getReusableWebDraftRasterBytes({
    forceRasterLayerExport: options.forceRasterLayerExport,
    bitmapRevision,
    cachedEntry,
  });

  if (reusablePngBytes) {
    metrics.reusedRasterLayerCount += 1;
    return layerToLayerDataV2(layer, reusablePngBytes);
  }

  const layerPngBytes = await getCanvasLayerImageBytes(
    layer.id,
    options.backgroundRead ? 'recovery' : undefined
  );
  if (
    options.backgroundRead &&
    (!options.backgroundRead() || getCanvasLayerBitmapRevision(layer.id) !== bitmapRevision)
  )
    throw new SnapshotSuperseded();
  ensureRequiredBytes(layerPngBytes, `[file] Missing layer bytes for raster layer: ${layer.id}`);

  if (bitmapRevision === null) {
    webDraftLayerExportCache.delete(layer.id);
  } else {
    webDraftLayerExportCache.set(layer.id, {
      layerId: layer.id,
      bitmapRevision,
      pngBytes: layerPngBytes,
    });
  }

  metrics.exportedRasterLayerCount += 1;
  return layerToLayerDataV2(layer, layerPngBytes);
}

function isBackgroundAutosaveBlockedByEdit(): boolean {
  return (
    documentWriteActive() ||
    layerPreviewActive() ||
    webDraftStrokeActive ||
    hasFloatingSelectionSession() ||
    useTransformToolbarStore.getState().isActive
  );
}

async function buildProjectDataSnapshotV2(
  options: ProjectSnapshotOptions
): Promise<{ snapshot: ProjectDataV2; metrics: WebDraftSnapshotBuildMetrics }> {
  if (!options.backgroundRead) await prepareCanvasSnapshot();
  const docStore = useDocumentStore.getState();
  reconcileWebDraftLayerExportCache(docStore.layers);
  const metrics: WebDraftSnapshotBuildMetrics = {
    exportedRasterLayerCount: 0,
    reusedRasterLayerCount: 0,
  };
  const layers = await Promise.all(
    docStore.layers.map((layer) => buildLayerSnapshotData(layer, options, metrics))
  );

  const [thumbnailPngBytes, flattenedPngBytes] = await Promise.all([
    options.includeThumbnail ? getCanvasThumbnailBytes() : Promise.resolve(undefined),
    options.includeFlattenedImage ? getCanvasFlattenedImageBytes() : Promise.resolve(undefined),
  ]);

  if (options.includeThumbnail) {
    ensureRequiredBytes(thumbnailPngBytes, '[file] Missing thumbnail bytes for save payload');
  }
  if (options.includeFlattenedImage) {
    ensureRequiredBytes(flattenedPngBytes, '[file] Missing flattened image bytes for save payload');
  }

  return {
    snapshot: {
      width: docStore.width,
      height: docStore.height,
      dpi: docStore.dpi,
      metadata: docStore.metadata,
      layers,
      flattenedPngBytes,
      thumbnailPngBytes,
    },
    metrics,
  };
}

// Fences file picker/decode work against edits, device loss and newer open requests.
let openSerial = 0;
function reserveOpen() {
  const ticket = ++openSerial,
    origin = documentTarget(),
    layers = useDocumentStore.getState().layers;
  return () =>
    ticket === openSerial &&
    committedSnapshotCurrent(origin) &&
    layers === useDocumentStore.getState().layers &&
    !isBackgroundAutosaveBlockedByEdit();
}
async function loadProjectDataIntoDocument(
  filePath: string,
  projectData: ProjectDataV2,
  options: OpenPathOptions,
  runtime: 'web' | 'tauri',
  set: (partial: Partial<FileState>) => void
): Promise<boolean> {
  const loadedLayers = projectData.layers.map(layerDataV2ToLayer);
  clearWebDraftLayerExportCache();
  useDocumentStore.getState().reset();
  useHistoryStore.getState().clear();
  const loadEpoch = getDocumentSessionEpoch();
  const activeLayerId = loadedLayers[loadedLayers.length - 1]?.id ?? null;
  const resolvedFilePath = resolveLoadedDocumentFilePath(filePath, options);
  const resolvedFileFormat = resolveLoadedDocumentFileFormat(filePath, options);

  const recordCleanFileBaselineIfEligible = (): void => {
    if (
      runtime !== 'tauri' ||
      options.asUntitled ||
      options.markDocumentDirty ||
      resolvedFilePath === null
    ) {
      return;
    }
    const currentDoc = useDocumentStore.getState();
    if (
      getDocumentSessionEpoch() !== loadEpoch ||
      currentDoc.isDirty ||
      currentDoc.filePath !== resolvedFilePath
    ) {
      return;
    }
    const cleanFingerprint = computeDesktopDocumentFingerprint(
      toDesktopDocumentFingerprintInput(currentDoc),
      loadEpoch
    );
    setLastCleanFileFingerprint(cleanFingerprint);
  };

  useDocumentStore.setState({
    width: projectData.width,
    height: projectData.height,
    dpi: projectData.dpi,
    metadata: { documentKind: projectData.metadata?.documentKind ?? 'canvas' },
    layers: loadedLayers,
    activeLayerId,
    selectedLayerIds: activeLayerId ? [activeLayerId] : [],
    layerSelectionAnchorId: activeLayerId,
    filePath: resolvedFilePath,
    fileFormat: resolvedFileFormat,
    isDirty: options.markDocumentDirty,
  });

  set({ loadingPhase: 'preparing' });

  useViewportStore.getState().requestFitOnNextLayoutIfNeeded(projectData.width, projectData.height);

  // Hidden WebViews can suspend animation frames before the canvas mounts.
  // This wait only yields to layout. Pixel hydration has its own readiness gate.
  if (typeof document === 'undefined' || !document.hidden)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 500);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        })
      );
    });
  await new Promise<void>((resolve) => setTimeout(resolve, 100));

  const stale = () => {
    if (getDocumentSessionEpoch() === loadEpoch) return false;
    set({ isLoading: false, loadingPhase: null });
    return true;
  };
  if (stale()) return false;
  let hydrationStatus: 'loaded' | 'deferred' | 'none' = 'none';
  if (hasLayerImagePayload(projectData.layers)) {
    set({ loadingPhase: 'rendering' });
    hydrationStatus = await loadCanvasLayerImagesWhenReady(
      projectData.layers.map(layerV2ToLoadImagePayload),
      runtime === 'tauri' ? projectData.benchmark?.sessionId : undefined,
      {
        onDeferredHydrated: recordCleanFileBaselineIfEligible,
        isCurrentDocument: () => getDocumentSessionEpoch() === loadEpoch,
        // Startup must return before React can mount the canvas. Keep the deferred
        // pixel upload in the queue so an immediate close cannot capture blank layers.
        scheduleHydration:
          runtime === 'tauri' ? (hydrate) => enqueueDesktopPersistTask('load', hydrate) : undefined,
      }
    );
  }

  if (stale()) return false;
  set({ isLoading: false, loadingPhase: null });

  if (runtime === 'tauri') {
    if (hydrationStatus !== 'deferred') {
      recordCleanFileBaselineIfEligible();
    }

    if (options.rememberAsLastSaved) {
      await updateAutosaveSessionData((prev) => ({
        ...prev,
        lastSavedPath: filePath,
        hasUnsavedTemp: options.clearUnsavedTemp ? false : prev.hasUnsavedTemp,
      }));
    } else if (options.clearUnsavedTemp) {
      await updateAutosaveSessionData((prev) => ({ ...prev, hasUnsavedTemp: false }));
    }

    if (!options.asUntitled && options.trackRecent) {
      useSettingsStore.getState().addRecentFile(filePath);
    }
  }

  return true;
}

async function persistCurrentWebDraft(
  set: (partial: Partial<FileState>) => void,
  options?: { force?: boolean; trigger?: WebDraftSaveTrigger }
): Promise<boolean> {
  if (getRuntimeAdapterKind() !== 'web') {
    return false;
  }

  const fileState = useFileStore.getState();
  if (fileState.isSaving || fileState.isLoading) return false;

  const docStore = useDocumentStore.getState();
  if (
    !docStore.isDirty ||
    documentWriteActive() ||
    layerPreviewActive() ||
    (!options?.force && isBackgroundAutosaveBlockedByEdit())
  )
    return false;
  const target = documentTarget();
  const paint = paintGeneration;
  const backgroundRead = options?.force
    ? undefined
    : () =>
        paint === paintGeneration &&
        committedSnapshotCurrent(target) &&
        !isBackgroundAutosaveBlockedByEdit() &&
        useDocumentStore.getState().layers === docStore.layers;
  if (!options?.force && !useSettingsStore.getState().general.enableContinuousWebDraftAutosave) {
    return false;
  }

  const now = Date.now();
  const minIntervalMs = getWebDraftAutosaveMinIntervalMs();
  if (!options?.force && now - lastWebDraftSaveAt < minIntervalMs) {
    return false;
  }

  try {
    const startedAt = performance.now();
    const { snapshot, metrics } = await buildProjectDataSnapshotV2({
      includeThumbnail: false,
      includeFlattenedImage: false,
      backgroundRead,
      forceRasterLayerExport: options?.force === true,
    });

    if (backgroundRead && !backgroundRead()) return false;
    const persistResult = await persistWebCanvasDraft({
      snapshot,
      sourceName: getDisplayNameFromPath(docStore.filePath),
      fileFormatHint: resolveWebDraftFormatHint(docStore.filePath, docStore.fileFormat),
    });

    if (!persistResult.ok) {
      set({ error: persistResult.issue.message });
      notifyWebDraftSaveIssue(persistResult.issue.code);
      return false;
    }

    lastWebDraftSaveAt = now;
    set({ error: null });
    if (import.meta.env.DEV) {
      console.info('[WebDraftAutosave]', {
        trigger: options?.trigger ?? 'unknown',
        exportedRasterLayerCount: metrics.exportedRasterLayerCount,
        reusedRasterLayerCount: metrics.reusedRasterLayerCount,
        durationMs: performance.now() - startedAt,
      });
    }
    return true;
  } catch (error) {
    if (error instanceof SnapshotSuperseded || (backgroundRead && !backgroundRead())) return false;
    const errorMessage = error instanceof Error ? error.message : String(error);
    set({ error: errorMessage });
    notifyWebDraftSaveIssue('corrupt-data');
    console.error('Web draft save failed:', error);
    return false;
  }
}

async function loadProjectIntoDocument(
  filePath: string,
  options: OpenPathOptions,
  set: (partial: Partial<FileState>) => void
): Promise<boolean> {
  const runtime = getRuntimeAdapterKind();
  if (runtime !== 'tauri') {
    const message = '[file] openPath is unavailable in web runtime';
    set({ error: message });
    return false;
  }

  const owns = reserveOpen();
  return await enqueueDesktopPersistTask('load', async ({ markLoadFailure }) => {
    if (!owns()) return false;
    set({ isLoading: true, loadingPhase: 'opening', error: null });

    try {
      set({ loadingPhase: 'decoding' });
      const ipcStart = performance.now();
      const projectData = await invoke<ProjectDataV2>('load_project_v2', { path: filePath });
      const ipcTransferMs = performance.now() - ipcStart;
      if (!owns()) {
        set({ isLoading: false, loadingPhase: null });
        return false;
      }

      if (projectData.benchmark?.sessionId) {
        invoke('report_benchmark', {
          sessionId: projectData.benchmark.sessionId,
          phase: 'ipc_transfer',
          durationMs: ipcTransferMs,
        });
      }
      return await loadProjectDataIntoDocument(filePath, projectData, options, 'tauri', set);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      markLoadFailure(errorMessage);
      set({ isLoading: false, loadingPhase: null, error: errorMessage });
      if (!options.suppressErrorLog) {
        console.error('Open failed:', error);
      }

      if (options.trackRecent) {
        try {
          const stillExists = await exists(filePath);
          if (!stillExists) {
            useSettingsStore.getState().removeRecentFile(filePath);
          }
        } catch {
          // Keep recent entry when file existence cannot be verified.
        }
      }

      return false;
    }
  });
}

async function loadWorkspacePayloadIntoDocument(
  payload: {
    sourceFilePath: string | null;
    sourceFormatHint: ProjectFormat | null;
    project: ProjectDataV2;
  },
  set: (partial: Partial<FileState>) => void
): Promise<boolean> {
  const descriptor = createWorkspaceDocumentDescriptor(payload);
  return await loadProjectDataIntoDocument(
    descriptor.filePath,
    payload.project,
    {
      asUntitled: descriptor.isUntitled,
      rememberAsLastSaved: false,
      clearUnsavedTemp: false,
      suppressErrorLog: true,
      trackRecent: false,
      markDocumentDirty: true,
      filePathOverride: descriptor.filePathOverride,
      fileFormatOverride: descriptor.fileFormat,
    },
    'tauri',
    set
  );
}

async function saveProjectToTarget(
  targetPath: string,
  targetFormat: FileFormat,
  options: SaveTargetOptions,
  set: (partial: Partial<FileState>) => void
): Promise<SaveTargetResult> {
  const runtime = getRuntimeAdapterKind();
  const executeSave = async (): Promise<SaveTargetResult> => {
    if (runtime === 'tauri' && options.documentEpoch !== getDocumentSessionEpoch()) {
      const error = '[file] Document changed before the queued save could start';
      set({ error });
      return { success: false, error };
    }
    set({ isSaving: true, error: null });

    try {
      const includeThumbnail = options.includeThumbnail ?? targetFormat === 'ora';
      const includeFlattenedImage = options.includeFlattenedImage ?? targetFormat === 'psd';
      const preparingEpoch = getDocumentSessionEpoch();
      await prepareCanvasSnapshot();
      if (preparingEpoch !== getDocumentSessionEpoch())
        throw Error('[file] Document changed during preparation');
      if (documentWriteActive() || layerPreviewActive())
        throw Error('[file] Layer edit in progress');
      const preSaveEpoch = getDocumentSessionEpoch();
      const saveOrigin = documentTarget();
      const preSaveDoc = useDocumentStore.getState();
      const preSaveVersions = captureRasterLayerContentVersions(preSaveDoc.layers);
      const capturedMetadataKey = computeDesktopMetadataKey(
        toDesktopDocumentFingerprintInput(preSaveDoc)
      );

      const applySaveSuccess = () => {
        const docStore = useDocumentStore.getState();
        if (options.updateDocumentPath) {
          docStore.setFilePath(targetPath, targetFormat);
        }
        if (!options.updateDocumentPath && options.markDocumentClean) {
          docStore.setDirty(false);
        }
        set({ isSaving: false });
      };

      const wantsRawSave = canUseRawDesktopSave(runtime, targetFormat);
      const { snapshot: projectDataV2 } = await buildProjectDataSnapshotV2({
        includeThumbnail,
        includeFlattenedImage: wantsRawSave ? false : includeFlattenedImage,
        includeLayerPngBytes: !wantsRawSave,
        forceRasterLayerExport: runtime === 'tauri',
      });

      const verifySnapshot = () => {
        if (!committedSnapshotCurrent(saveOrigin) || layerPreviewActive())
          throw Error('[file] Snapshot changed during encoding');
      };
      verifySnapshot();
      let workspaceSynced: boolean | undefined;
      if (runtime === 'tauri') {
        const v2Result = await saveDesktopProjectWithRawFallback({
          payload: {
            path: targetPath,
            format: targetFormat,
            project: projectDataV2,
            workspaceCheckpoint: createManualSaveWorkspaceCheckpoint(targetPath, targetFormat),
          },
          useRaw: wantsRawSave,
          buildJsonFallbackProject: async () => {
            verifySnapshot();
            const fallback = (
              await buildProjectDataSnapshotV2({
                includeThumbnail,
                includeFlattenedImage,
                forceRasterLayerExport: true,
              })
            ).snapshot;
            verifySnapshot();
            return fallback;
          },
        });
        if (!v2Result.success) {
          const message = v2Result.error || t('fileStore.error.unknownSaveError');
          set({ isSaving: false, error: message });
          return { success: false, error: message };
        }
        workspaceSynced = v2Result.workspaceSynced;
      } else {
        const bytes = await saveProjectToBytes(targetFormat as ProjectFormat, projectDataV2);
        verifySnapshot();
        await writeFile(targetPath, bytes);
      }

      if (preSaveEpoch !== getDocumentSessionEpoch()) {
        set({ isSaving: false });
        return { success: true };
      }
      if (runtime === 'tauri') {
        setLastRecoverableCheckpointFingerprint(null);
        setLastCleanFileFingerprint(null);
        if (workspaceSynced !== false) {
          observedRecoveryId = null;
          bindLayerCheckpoint(null);
        }

        const changed = hasDesktopDocumentDrifted({
          capturedEpoch: preSaveEpoch,
          capturedMetadataKey,
          capturedVersions: preSaveVersions,
        });
        applySaveSuccess();
        if (changed) useDocumentStore.getState().setDirty(true);
        const cleanFingerprint =
          changed || workspaceSynced === false
            ? null
            : computeDesktopDocumentFingerprint(
                toDesktopDocumentFingerprintInput(useDocumentStore.getState()),
                preSaveEpoch,
                preSaveVersions
              );
        await updateAutosaveSessionData((prev) => ({
          ...prev,
          lastSavedPath: targetPath,
          hasUnsavedTemp: false,
        }));
        if (getDocumentSessionEpoch() === preSaveEpoch) {
          setLastCleanFileFingerprint(cleanFingerprint);
          if (workspaceSynced === false) {
            const message = t('fileStore.error.recoveryPending');
            set({ error: message });
            useToastStore.getState().pushToast(message, { variant: 'error' });
            retryBackgroundCheckpoint();
          }
        }
        if (!preSaveDoc.filePath) {
          const tempAutosavePath = await getLegacyTempAutosavePath();
          await invoke('delete_file_if_exists', { path: tempAutosavePath }).catch(() => undefined);
        }
      } else {
        applySaveSuccess();
      }
      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      set({ isSaving: false, error: errorMessage });
      console.error('Save failed:', error);
      return { success: false, error: errorMessage };
    }
  };

  if (runtime === 'tauri') {
    return await enqueueDesktopPersistTask('manual-save', async () => executeSave());
  }
  return await executeSave();
}

export const useFileStore = create<FileState>((set, get) => ({
  isSaving: false,
  isLoading: false,
  loadingPhase: null,
  error: null,
  webDraftStrokeActive,

  save: async (saveAs = false) => {
    if (useArtboardStore.getState().appMode === 'artboard-browse') {
      return await useArtboardStore.getState().saveCurrentBoard(saveAs, 'all', 'explicit');
    }

    const docStore = useDocumentStore.getState();
    const documentEpoch = getDocumentSessionEpoch();
    let targetPath = docStore.filePath;
    let targetFormat = docStore.fileFormat;

    if (!targetPath || saveAs) {
      const result = await save({
        title: t('fileStore.dialog.saveProject.title'),
        filters: [
          { name: t('fileStore.dialog.filter.photoshop'), extensions: ['psd'] },
          { name: t('fileStore.dialog.filter.openRaster'), extensions: ['ora'] },
        ],
        defaultPath: targetPath || t('fileStore.dialog.saveProject.defaultPath'),
      });

      if (!result) {
        return false;
      }

      const resolvedTarget = resolveSaveTarget(result);
      targetPath = resolvedTarget.path;
      targetFormat = resolvedTarget.format;
    }

    if (!targetPath || !targetFormat) return false;

    const saveResult = await saveProjectToTarget(
      targetPath,
      targetFormat,
      {
        documentEpoch,
        updateDocumentPath: true,
        markDocumentClean: true,
      },
      set
    );

    return saveResult.success;
  },

  open: async () => {
    const runtime = getRuntimeAdapterKind();
    if (runtime === 'web') {
      const files = await pickWebProjectFiles('.ora,.psd');
      const file = files[0];
      if (!file) return false;
      const owns = reserveOpen(),
        serial = openSerial;

      const openOptions = normalizeOpenPathOptions({
        asUntitled: false,
        rememberAsLastSaved: false,
        clearUnsavedTemp: false,
        trackRecent: false,
      });
      set({ isLoading: true, loadingPhase: 'opening', error: null });

      try {
        const projectData = await loadProjectFromFile(file);
        if (!owns()) {
          if (serial === openSerial) set({ isLoading: false, loadingPhase: null });
          return false;
        }
        return await loadProjectDataIntoDocument(file.name, projectData, openOptions, 'web', set);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        set({ isLoading: false, loadingPhase: null, error: errorMessage });
        console.error('Open failed:', error);
        return false;
      }
    }

    const result = await open({
      title: t('fileStore.dialog.openProject.title'),
      filters: [
        {
          name: t('fileStore.dialog.filter.allSupported'),
          extensions: ['ora', 'psd', 'sutu'],
        },
        { name: 'Sutu Workspace', extensions: ['sutu'] },
        { name: t('fileStore.dialog.filter.openRaster'), extensions: ['ora'] },
        { name: t('fileStore.dialog.filter.photoshop'), extensions: ['psd'] },
      ],
      multiple: false,
    });
    if (!result) return false;

    const filePath = Array.isArray(result) ? result[0] : result;
    if (!filePath) return false;
    if (filePath.toLowerCase().endsWith('.sutu')) {
      return await useArtboardStore.getState().openBoardFromPath(filePath);
    }
    return get().openPath(filePath, {
      asUntitled: false,
      rememberAsLastSaved: true,
      clearUnsavedTemp: true,
    });
  },
  openPath: async (path: string, options?: OpenPathOptions) => {
    const openOptions = normalizeOpenPathOptions(options);
    return loadProjectIntoDocument(path, openOptions, set);
  },

  pruneMissingRecentFiles: async () => {
    const { recentFiles } = useSettingsStore.getState().general;
    if (getRuntimeAdapterKind() === 'web') {
      if (recentFiles.length > 0) {
        useSettingsStore.getState().setRecentFiles([]);
      }
      return;
    }
    if (recentFiles.length === 0) {
      return;
    }

    const checked = await Promise.all(
      recentFiles.map(async (recentPath) => {
        try {
          const fileExists = await exists(recentPath);
          return fileExists ? recentPath : null;
        } catch {
          // Keep entry when filesystem check is unavailable.
          return recentPath;
        }
      })
    );

    const nextRecentFiles = checked.filter((value): value is string => value !== null);
    if (hasSamePathOrder(nextRecentFiles, recentFiles)) {
      return;
    }

    useSettingsStore.getState().setRecentFiles(nextRecentFiles);
  },

  runAutoSaveTick: async (
    trigger = 'unknown',
    force = false,
    requestedAt = performance.now(),
    recoveryEpoch?: number
  ) => {
    if (getRuntimeAdapterKind() === 'web') {
      return await enqueueWebDraftSave(
        {
          force,
          trigger,
          schedule: force ? 'immediate' : 'background',
        },
        (options) => persistCurrentWebDraft(set, options)
      );
    }

    const fileState = get();
    if (!force) {
      if (useAppExitStore.getState().phase === 'saving') return false;
      if (isDesktopPersistBusy() || fileState.isSaving || fileState.isLoading) return false;
      if (
        isBackgroundAutosaveBlockedByEdit() ||
        (lastPaintInputAtMs > 0 && Date.now() - lastPaintInputAtMs < AUTOSAVE_INPUT_IDLE_MS)
      ) {
        return false;
      }
      if (!useDocumentStore.getState().isDirty) return false;
    }

    const taskKind = force ? 'exit-autosave' : 'autosave';
    return await enqueueDesktopPersistTask(
      taskKind,
      async () => {
        if (documentWriteActive() || layerPreviewActive()) return false;
        if (
          recoveryEpoch !== undefined &&
          (recoveryEpoch !== getDocumentSessionEpoch() ||
            get().isLoading ||
            isBackgroundAutosaveBlockedByEdit())
        )
          return false;
        const currentFileState = get();
        if (!force) {
          if (useAppExitStore.getState().phase === 'saving') return false;
          if (currentFileState.isSaving || currentFileState.isLoading) return false;
          if (
            isBackgroundAutosaveBlockedByEdit() ||
            (lastPaintInputAtMs > 0 && Date.now() - lastPaintInputAtMs < AUTOSAVE_INPUT_IDLE_MS)
          ) {
            return false;
          }
          if (!useDocumentStore.getState().isDirty) return false;
        }

        const captureEpoch = getDocumentSessionEpoch();
        const totalStart = requestedAt;
        const waitQueueMs = Math.max(0, performance.now() - totalStart);
        const requestId = nextDesktopWorkspaceRequestId();

        try {
          let prepareSnapshotMs = 0;
          if (force) {
            const prepareStart = performance.now();
            await prepareCanvasSnapshot();
            prepareSnapshotMs = Math.max(0, performance.now() - prepareStart);
          }

          if (
            recoveryEpoch !== undefined &&
            (recoveryEpoch !== getDocumentSessionEpoch() || isBackgroundAutosaveBlockedByEdit())
          )
            return false;
          if (captureEpoch !== getDocumentSessionEpoch() || documentWriteActive()) return false;
          const checkpointTarget = documentTarget();
          const docStore = useDocumentStore.getState();
          const currentFingerprint = computeDesktopDocumentFingerprint(
            toDesktopDocumentFingerprintInput(docStore)
          );

          const alreadyRecoverable =
            currentFingerprint !== null &&
            currentFingerprint === getLastRecoverableCheckpointFingerprint();
          const cleanFile =
            docStore.filePath !== null &&
            !docStore.isDirty &&
            currentFingerprint !== null &&
            currentFingerprint === getLastCleanFileFingerprint();
          if (alreadyRecoverable || cleanFile) {
            let ipcMs = 0;
            if (cleanFile && observedRecoveryId) {
              const start = performance.now();
              await invoke('dismiss_workspace_recovery', { checkpointId: observedRecoveryId });
              observedRecoveryId = null;
              bindLayerCheckpoint(null);
              setLastRecoverableCheckpointFingerprint(null);
              ipcMs = performance.now() - start;
            }
            const metrics: DesktopWorkspaceSaveMetrics = {
              requestId,
              trigger,
              transport: cleanFile ? 'short-circuit-clean-file' : 'short-circuit-recoverable',
              width: docStore.width,
              height: docStore.height,
              layerCount: docStore.layers.length,
              reusedLayerCount: 0,
              readbackLayerCount: 0,
              allocatedTileCount: 0,
              waitQueueMs,
              prepareSnapshotMs,
              gpuReadbackMs: 0,
              imageBitmapMs: 0,
              pngEncodeMs: 0,
              framePackMs: 0,
              payloadBytes: 0,
              ipcMs,
              sessionUpdateMs: 0,
              totalMs: Math.max(0, performance.now() - totalStart),
            };
            await recordDesktopWorkspaceSaveMetrics(metrics);
            if (
              force &&
              currentFingerprint !==
                computeDesktopDocumentFingerprint(
                  toDesktopDocumentFingerprintInput(useDocumentStore.getState())
                )
            ) {
              throw new Error('[file] Document changed while confirming workspace recovery');
            }
            set({ error: null });
            return true;
          }

          const captureResult = await buildDesktopWorkspaceSnapshot({
            force,
            isBackgroundEditActive: isBackgroundAutosaveBlockedByEdit,
          });
          if (captureResult.status === 'aborted-by-edit') {
            return false;
          }

          const { snapshot, captureMetrics, capturedFingerprint } = captureResult;

          if (!committedSnapshotCurrent(checkpointTarget)) return false;
          const currentDocAfterCapture = useDocumentStore.getState();
          const outcome = await persistDesktopWorkspaceSnapshotWithMetrics(snapshot, 'autosave', {
            sourceFilePath: currentDocAfterCapture.filePath,
            sourceFormatHint: resolveWebDraftFormatHint(
              currentDocAfterCapture.filePath,
              currentDocAfterCapture.fileFormat
            ),
            clearRecoverable: false,
            keepAutosaveCount: useSettingsStore.getState().general.desktopWorkspaceCheckpointLimit,
          });

          if (outcome?.result?.recoverable !== true || !outcome.result.checkpointId) {
            throw new Error('[file] Workspace did not confirm a recoverable checkpoint');
          }
          if (captureEpoch !== getDocumentSessionEpoch()) return false;
          observedRecoveryId = outcome.result.checkpointId;
          setLastRecoverableCheckpointFingerprint(null);

          const sessionStart = performance.now();
          await updateAutosaveSessionData((prev) => ({
            ...prev,
            lastSavedPath: currentDocAfterCapture.filePath ?? prev.lastSavedPath,
            hasUnsavedTemp: false,
          }));
          const sessionUpdateMs = Math.max(0, performance.now() - sessionStart);

          const metrics: DesktopWorkspaceSaveMetrics = {
            requestId,
            trigger,
            transport: outcome.ipcMetrics.transport,
            width: snapshot.width,
            height: snapshot.height,
            layerCount: snapshot.layers.length,
            reusedLayerCount: captureMetrics.reusedLayerCount,
            readbackLayerCount: captureMetrics.readbackLayerCount,
            allocatedTileCount: captureMetrics.allocatedTileCount,
            waitQueueMs,
            prepareSnapshotMs,
            gpuReadbackMs: captureMetrics.gpuReadbackMs,
            imageBitmapMs: captureMetrics.imageBitmapMs,
            pngEncodeMs: captureMetrics.pngEncodeMs,
            framePackMs: outcome.ipcMetrics.framePackMs,
            payloadBytes: outcome.ipcMetrics.payloadBytes,
            ipcMs: outcome.ipcMetrics.ipcMs,
            sessionUpdateMs,
            totalMs: Math.max(0, performance.now() - totalStart),
          };
          await recordDesktopWorkspaceSaveMetrics(metrics);
          if (captureEpoch !== getDocumentSessionEpoch()) return false;
          if (
            committedSnapshotCurrent(checkpointTarget) &&
            !hasDesktopDocumentDrifted(captureResult)
          ) {
            setLastRecoverableCheckpointFingerprint(capturedFingerprint);
            bindLayerCheckpoint(outcome.result.checkpointId);
          } else if (force) {
            throw new Error('[file] Document changed while committing workspace recovery');
          } else return false;
          set({ error: null });
          return true;
        } catch (error) {
          if (captureEpoch !== getDocumentSessionEpoch()) return false;
          const errorMessage = error instanceof Error ? error.message : String(error);
          set({ error: errorMessage });
          if (!force && captureEpoch === getDocumentSessionEpoch()) retryBackgroundCheckpoint();
          console.error('[file] Desktop workspace autosave failed:', error);
          return false;
        }
      },
      { skippedValue: false }
    );
  },

  flushWebDraftNow: async (trigger = 'flush') => {
    if (getRuntimeAdapterKind() === 'web') {
      return await enqueueWebDraftSave(
        {
          force: true,
          trigger,
          schedule: 'immediate',
        },
        (options) => persistCurrentWebDraft(set, options)
      );
    }

    return await get().runAutoSaveTick(trigger);
  },

  restoreOnStartup: async () => {
    if (getRuntimeAdapterKind() === 'web') {
      const { openLastFileOnStartup } = useSettingsStore.getState().general;
      if (!openLastFileOnStartup) {
        return false;
      }

      set({ isLoading: true, loadingPhase: 'opening', error: null });

      const restored = await loadPersistedWebCanvasDraft();
      if (restored.kind === 'empty') {
        set({ isLoading: false, loadingPhase: null });
        return false;
      }

      if (restored.kind !== 'success') {
        set({ isLoading: false, loadingPhase: null, error: restored.issue.message });
        notifyWebDraftRestoreFailure(restored.issue.code);
        return false;
      }

      const restoredDraft = await loadProjectDataIntoDocument(
        restored.draft.sourceName ?? t('fileStore.dialog.saveProject.defaultPath'),
        restored.draft.snapshot,
        {
          asUntitled: true,
          rememberAsLastSaved: false,
          clearUnsavedTemp: false,
          suppressErrorLog: true,
          trackRecent: false,
        },
        'web',
        set
      );

      if (restoredDraft) {
        notifyWebDraftRestored(restored.draft.sourceName);
        return true;
      }

      return false;
    }

    await get().pruneMissingRecentFiles();

    try {
      const workspaceRecovery = await loadDesktopWorkspaceRecovery();
      if (workspaceRecovery) {
        observedRecoveryId = workspaceRecovery.checkpointId;
        return await enqueueDesktopPersistTask('load', async () =>
          loadWorkspacePayloadIntoDocument(workspaceRecovery, set)
        );
      }
    } catch (error) {
      console.error('[file] Failed to restore desktop workspace recovery', error);
    }

    const { openLastFileOnStartup } = useSettingsStore.getState().general;
    if (!openLastFileOnStartup) {
      return false;
    }

    const session = await readAutosaveSessionData();

    if (session.hasUnsavedTemp) {
      const tempAutosavePath = await getLegacyTempAutosavePath();
      const restoredTemp = await get().openPath(tempAutosavePath, {
        asUntitled: true,
        rememberAsLastSaved: false,
        clearUnsavedTemp: false,
        suppressErrorLog: true,
      });
      if (restoredTemp) return true;
      await updateAutosaveSessionData((prev) => ({ ...prev, hasUnsavedTemp: false }));
      try {
        await invoke('delete_file_if_exists', { path: tempAutosavePath });
      } catch {
        // Temp file cleanup is best-effort.
      }
    }

    if (session.lastSavedPath) {
      const shouldRestoreLastSavedPath = await exists(session.lastSavedPath).catch(() => true);
      if (!shouldRestoreLastSavedPath) {
        useSettingsStore.getState().removeRecentFile(session.lastSavedPath);
        await updateAutosaveSessionData((prev) => ({ ...prev, lastSavedPath: null }));
      } else {
        const restoredLast = await get().openPath(session.lastSavedPath, {
          asUntitled: false,
          rememberAsLastSaved: true,
          clearUnsavedTemp: true,
          suppressErrorLog: true,
        });
        if (restoredLast) return true;
      }
    }

    return false;
  },

  listDesktopWorkspaceCheckpoints: async () => {
    if (getRuntimeAdapterKind() !== 'tauri') {
      return [];
    }
    return await listDesktopWorkspaceCheckpoints();
  },

  openDesktopWorkspaceCheckpoint: async (checkpointId) => {
    if (getRuntimeAdapterKind() !== 'tauri') {
      return false;
    }

    return await enqueueDesktopPersistTask('load', async ({ markLoadFailure }) => {
      set({ isLoading: true, loadingPhase: 'opening', error: null });
      try {
        const payload = await loadDesktopWorkspaceCheckpoint(checkpointId);
        if (!payload) {
          const message = '[file] Workspace checkpoint not found';
          markLoadFailure(message);
          set({
            isLoading: false,
            loadingPhase: null,
            error: message,
          });
          return false;
        }
        return await loadWorkspacePayloadIntoDocument(payload, set);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        markLoadFailure(errorMessage);
        set({ isLoading: false, loadingPhase: null, error: errorMessage });
        console.error('[file] Failed to open workspace checkpoint', error);
        return false;
      }
    });
  },

  setWebDraftStrokeActive: (active) => {
    const shouldMarkPaintInput = active || webDraftStrokeActive;
    if (active) paintGeneration++;
    webDraftStrokeActive = active;
    notePaintStrokeActive(active);
    if (shouldMarkPaintInput) lastPaintInputAtMs = Date.now();
    set({ webDraftStrokeActive: active });
  },

  invalidateWebDraftLayerExportCache: (layerIds) => {
    invalidateWebDraftLayerExportCacheEntries(layerIds);
  },

  reset: () => {
    lastWebDraftSaveAt = 0;
    lastPaintInputAtMs = 0;
    resetDraftNotifications();
    webDraftStrokeActive = false;
    clearWebDraftLayerExportCache();
    resetWebDraftSaveQueue();
    resetDesktopWorkspaceStateForTests();
    observedRecoveryId = null;
    bindLayerCheckpoint(null);
    resetDesktopWorkspaceMetricsForTests();
    resetDesktopPersistenceQueueForTests();
    resetDesktopWorkspaceCheckpointTransportForTests();
    set({
      isSaving: false,
      isLoading: false,
      loadingPhase: null,
      error: null,
      webDraftStrokeActive: false,
    });
  },
}));

registerRecoveryCheckpoint(async () => {
  if (getRuntimeAdapterKind() !== 'tauri') return true;
  return useFileStore
    .getState()
    .runAutoSaveTick('idle', true, performance.now(), getDocumentSessionEpoch());
});
