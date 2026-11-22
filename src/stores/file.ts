import { notePaintStrokeActive } from '@/stores/canvasContentActivity';
import { create } from 'zustand';
import { exists, getRuntimeAdapterKind, invoke, save, open, writeFile } from '@/platform/adapter';
import { useDocumentStore, FileFormat, Layer } from './document';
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
  loadPersistedWebCanvasDraft,
  persistWebCanvasDraft,
  type WebCanvasDraftRepositoryErrorCode,
} from './webCanvasDraftPersistence';
import { enqueueWebDraftSave, resetWebDraftSaveQueue } from './webDraftSaveQueue';
import { useViewportStore } from './viewport';
import { useArtboardStore } from './artboard';
import {
  detectFileFormatFromPath,
  ensureRequiredBytes,
  getDisplayNameFromPath,
  getReusableWebDraftRasterBytes,
  getWebDraftRestoreIssueMessageKey,
  getWebDraftSaveIssueMessageKey,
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
} from './desktopWorkspacePersistence';
import type { WorkspaceCheckpointSummary } from '@/platform/workspace/types';
import {
  createWorkspaceDocumentDescriptor,
  persistDesktopWorkspaceSnapshot,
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

interface OpenPathOptions {
  asUntitled?: boolean;
  rememberAsLastSaved?: boolean;
  clearUnsavedTemp?: boolean;
  suppressErrorLog?: boolean;
  trackRecent?: boolean;
  markDocumentDirty?: boolean;
  filePathOverride?: string | null;
  fileFormatOverride?: FileFormat | null;
}

interface SaveTargetOptions {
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

export const WEB_DRAFT_IDLE_DELAY_MS = 1_500;
export const WEB_DRAFT_MAX_DIRTY_WINDOW_MS = 20_000;
export const AUTOSAVE_INPUT_IDLE_MS = 2_000;
const WEB_DRAFT_TOAST_COOLDOWN_MS = 60_000;

let lastWebDraftSaveAt = 0;
let lastWebDraftToast: { code: string; at: number } | null = null;
let webDraftStrokeActive = false;
let lastPaintInputAtMs = 0;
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
  runAutoSaveTick: (trigger?: WebDraftSaveTrigger, force?: boolean) => Promise<boolean>;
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

function resolveLoadedDocumentFilePath(filePath: string, options: OpenPathOptions): string | null {
  if (options.filePathOverride !== undefined) {
    return options.filePathOverride;
  }
  if (options.asUntitled) {
    return null;
  }
  return filePath;
}

function resolveLoadedDocumentFileFormat(
  filePath: string,
  options: OpenPathOptions
): FileFormat | null {
  if (options.fileFormatOverride !== undefined) {
    return options.fileFormatOverride;
  }
  if (options.asUntitled) {
    return null;
  }
  return detectFileFormatFromPath(filePath) ?? 'ora';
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

export function resolveWebDraftAutosaveDelayMs(args: {
  now: number;
  lastSaveAt: number;
  dirtySinceAt: number | null;
  minIntervalMs: number;
  idleDelayMs?: number;
  maxDirtyWindowMs?: number;
}): number {
  const idleDelayMs = args.idleDelayMs ?? WEB_DRAFT_IDLE_DELAY_MS;
  const maxDirtyWindowMs = args.maxDirtyWindowMs ?? WEB_DRAFT_MAX_DIRTY_WINDOW_MS;
  const remainingIntervalMs = Math.max(0, args.lastSaveAt + args.minIntervalMs - args.now);
  const idleEligibleDelayMs = Math.max(idleDelayMs, remainingIntervalMs);
  if (args.dirtySinceAt === null) {
    return idleEligibleDelayMs;
  }
  const dirtyAgeMs = Math.max(0, args.now - args.dirtySinceAt);
  if (dirtyAgeMs >= maxDirtyWindowMs) {
    return 0;
  }
  const remainingDirtyWindowMs = Math.max(0, maxDirtyWindowMs - dirtyAgeMs);
  return Math.min(idleEligibleDelayMs, remainingDirtyWindowMs);
}

function shouldShowWebDraftToast(code: string): boolean {
  const now = Date.now();
  if (
    lastWebDraftToast &&
    lastWebDraftToast.code === code &&
    now - lastWebDraftToast.at < WEB_DRAFT_TOAST_COOLDOWN_MS
  ) {
    return false;
  }
  lastWebDraftToast = { code, at: now };
  return true;
}

function notifyWebDraftSaveIssue(code: WebCanvasDraftRepositoryErrorCode): void {
  if (!shouldShowWebDraftToast(`save:${code}`)) {
    return;
  }

  useToastStore.getState().pushToast(t(getWebDraftSaveIssueMessageKey(code)), {
    variant: 'error',
  });
}

function notifyWebDraftRestoreFailure(code: WebCanvasDraftRepositoryErrorCode): void {
  if (!shouldShowWebDraftToast(`restore:${code}`)) {
    return;
  }

  useToastStore.getState().pushToast(t(getWebDraftRestoreIssueMessageKey(code)), {
    variant: 'error',
  });
}

function notifyWebDraftRestored(sourceName: string | null): void {
  if (!shouldShowWebDraftToast(`restored:${sourceName ?? 'untitled'}`)) {
    return;
  }

  const message = sourceName
    ? t('fileStore.webDraft.toast.restoredNamed', { name: sourceName })
    : t('fileStore.webDraft.toast.restoredUntitled');
  useToastStore.getState().pushToast(message, { variant: 'info' });
}

interface ProjectSnapshotOptions {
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

  const layerPngBytes = await getCanvasLayerImageBytes(layer.id);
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

async function buildProjectDataSnapshotV2(
  options: ProjectSnapshotOptions
): Promise<{ snapshot: ProjectDataV2; metrics: WebDraftSnapshotBuildMetrics }> {
  await prepareCanvasSnapshot();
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

async function loadProjectDataIntoDocument(
  filePath: string,
  projectData: ProjectDataV2,
  options: OpenPathOptions,
  runtime: 'web' | 'tauri',
  set: (partial: Partial<FileState>) => void
): Promise<boolean> {
  clearWebDraftLayerExportCache();
  const loadedLayers = projectData.layers.map(layerDataV2ToLayer);
  const activeLayerId = loadedLayers[loadedLayers.length - 1]?.id ?? null;
  const resolvedFilePath = resolveLoadedDocumentFilePath(filePath, options);
  const resolvedFileFormat = resolveLoadedDocumentFileFormat(filePath, options);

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

  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 100));

  if (hasLayerImagePayload(projectData.layers)) {
    set({ loadingPhase: 'rendering' });
    await loadCanvasLayerImagesWhenReady(
      projectData.layers.map(layerV2ToLoadImagePayload),
      runtime === 'tauri' ? projectData.benchmark?.sessionId : undefined
    );
  }

  set({ isLoading: false, loadingPhase: null });

  if (runtime === 'tauri') {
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
  if (!docStore.isDirty) return false;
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
      forceRasterLayerExport: options?.force === true,
    });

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

  set({ isLoading: true, loadingPhase: 'opening', error: null });

  try {
    const docStore = useDocumentStore.getState();
    docStore.reset();

    set({ loadingPhase: 'decoding' });
    const ipcStart = performance.now();
    const projectData = await invoke<ProjectDataV2>('load_project_v2', { path: filePath });
    const ipcTransferMs = performance.now() - ipcStart;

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
  set({ isSaving: true, error: null });

  try {
    const includeThumbnail = options.includeThumbnail ?? targetFormat === 'ora';
    const includeFlattenedImage = options.includeFlattenedImage ?? targetFormat === 'psd';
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
    });

    if (runtime === 'tauri') {
      const v2Result = await saveDesktopProjectWithRawFallback({
        payload: {
          path: targetPath,
          format: targetFormat,
          project: projectDataV2,
          workspaceCheckpoint: createManualSaveWorkspaceCheckpoint(targetPath, targetFormat),
        },
        useRaw: wantsRawSave,
        buildJsonFallbackProject: async () =>
          (await buildProjectDataSnapshotV2({ includeThumbnail, includeFlattenedImage })).snapshot,
      });
      if (!v2Result.success) {
        const message = v2Result.error || t('fileStore.error.unknownSaveError');
        set({ isSaving: false, error: message });
        return { success: false, error: message };
      }
    } else {
      const bytes = await saveProjectToBytes(targetFormat as ProjectFormat, projectDataV2);
      await writeFile(targetPath, bytes);
    }

    applySaveSuccess();
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    set({ isSaving: false, error: errorMessage });
    console.error('Save failed:', error);
    return { success: false, error: errorMessage };
  }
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

    const runtime = getRuntimeAdapterKind();
    const docStore = useDocumentStore.getState();
    const hadExistingPath = !!docStore.filePath;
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
        updateDocumentPath: true,
        markDocumentClean: true,
      },
      set
    );

    if (!saveResult.success) {
      return false;
    }

    if (runtime === 'tauri') {
      await updateAutosaveSessionData((prev) => ({
        ...prev,
        lastSavedPath: targetPath,
        hasUnsavedTemp: false,
      }));

      if (!hadExistingPath) {
        const tempAutosavePath = await getLegacyTempAutosavePath();
        await invoke('delete_file_if_exists', { path: tempAutosavePath }).catch(() => undefined);
      }
    }

    return true;
  },

  open: async () => {
    const runtime = getRuntimeAdapterKind();
    if (runtime === 'web') {
      const files = await pickWebProjectFiles('.ora,.psd');
      const file = files[0];
      if (!file) return false;

      const openOptions = normalizeOpenPathOptions({
        asUntitled: false,
        rememberAsLastSaved: false,
        clearUnsavedTemp: false,
        trackRecent: false,
      });
      set({ isLoading: true, loadingPhase: 'opening', error: null });

      try {
        useDocumentStore.getState().reset();
        const projectData = await loadProjectFromFile(file);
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

  runAutoSaveTick: async (trigger = 'unknown', force = false) => {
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
    if (fileState.isSaving || fileState.isLoading) return false;
    if (
      !force &&
      (webDraftStrokeActive ||
        (lastPaintInputAtMs > 0 && Date.now() - lastPaintInputAtMs < AUTOSAVE_INPUT_IDLE_MS))
    )
      return false;

    const docStore = useDocumentStore.getState();
    if (!docStore.isDirty && force !== true) return false;
    try {
      const { snapshot } = await buildProjectDataSnapshotV2({
        includeThumbnail: false,
        includeFlattenedImage: false,
      });
      await persistDesktopWorkspaceSnapshot(snapshot, 'autosave', {
        sourceFilePath: docStore.filePath,
        sourceFormatHint: resolveWebDraftFormatHint(docStore.filePath, docStore.fileFormat),
        clearRecoverable: false,
        keepAutosaveCount: useSettingsStore.getState().general.desktopWorkspaceCheckpointLimit,
      });
      await updateAutosaveSessionData((prev) => ({
        ...prev,
        lastSavedPath: docStore.filePath ?? prev.lastSavedPath,
        hasUnsavedTemp: false,
      }));
      set({ error: null });
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      set({ error: errorMessage });
      console.error('[file] Desktop workspace autosave failed:', error);
      return false;
    }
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
        return await loadWorkspacePayloadIntoDocument(workspaceRecovery, set);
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

    set({ isLoading: true, loadingPhase: 'opening', error: null });
    try {
      const payload = await loadDesktopWorkspaceCheckpoint(checkpointId);
      if (!payload) {
        set({
          isLoading: false,
          loadingPhase: null,
          error: '[file] Workspace checkpoint not found',
        });
        return false;
      }
      return await loadWorkspacePayloadIntoDocument(payload, set);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, loadingPhase: null, error: errorMessage });
      console.error('[file] Failed to open workspace checkpoint', error);
      return false;
    }
  },

  setWebDraftStrokeActive: (active) => {
    const shouldMarkPaintInput = active || webDraftStrokeActive;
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
    lastWebDraftToast = null;
    webDraftStrokeActive = false;
    clearWebDraftLayerExportCache();
    resetWebDraftSaveQueue();
    set({
      isSaving: false,
      isLoading: false,
      loadingPhase: null,
      error: null,
      webDraftStrokeActive: false,
    });
  },
}));
