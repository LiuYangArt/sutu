/**
 * File operations store for save/load/autosave/startup-restore functionality
 */
import { create } from 'zustand';
import {
  BaseDirectory,
  exists,
  getRuntimeAdapterKind,
  invoke,
  join,
  mkdir,
  readTextFile,
  save,
  open,
  tempDir,
  writeFile,
  writeTextFile,
} from '@/platform/adapter';
import { useDocumentStore, FileFormat, Layer } from './document';
import { useSettingsStore } from './settings';
import { useToastStore } from './toast';
import { appHyphenStorageKey } from '@/constants/appMeta';
import { t } from '@/i18n';
import {
  loadProjectFromFile,
  pickWebProjectFiles,
  saveProjectToBytes,
} from '@/platform/formats/service';
import type {
  LayerDataV2,
  LayerImageLoadPayload,
  ProjectDataV2,
  ProjectFormat,
} from '@/platform/formats/types';
import {
  loadPersistedWebCanvasDraft,
  persistWebCanvasDraft,
  type WebCanvasDraftRepositoryErrorCode,
} from './webCanvasDraftPersistence';
import { enqueueWebDraftSave, resetWebDraftSaveQueue } from './webDraftSaveQueue';
import { useViewportStore } from './viewport';

const SESSION_FILE = 'autosave-session.json';
const TEMP_AUTOSAVE_FILE_NAME = `${appHyphenStorageKey('autosave')}.ora`;

interface FileOperationResult {
  success: boolean;
  path?: string;
  error?: string;
}

interface AutosaveSessionData {
  lastSavedPath: string | null;
  hasUnsavedTemp: boolean;
}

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
}

interface SaveTargetOptions {
  updateDocumentPath?: boolean;
  markDocumentClean?: boolean;
  includeThumbnail?: boolean;
  includeFlattenedImage?: boolean;
}

const AUTOSAVE_PRIMARY_TARGET_OPTIONS: SaveTargetOptions = {
  updateDocumentPath: false,
  markDocumentClean: true,
  includeThumbnail: false,
};

const AUTOSAVE_TEMP_TARGET_OPTIONS: SaveTargetOptions = {
  updateDocumentPath: false,
  markDocumentClean: true,
  includeThumbnail: false,
  includeFlattenedImage: false,
};

type CanvasExportWindow = Window & {
  __getThumbnailBytes?: () => Promise<number[] | undefined>;
  __getFlattenedImageBytes?: () => Promise<number[] | undefined>;
  __getLayerImageBytes?: (layerId: string) => Promise<number[] | undefined>;
  __getLayerBitmapRevision?: (layerId: string) => number | undefined;
};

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
const WEB_DRAFT_TOAST_COOLDOWN_MS = 60_000;

let lastWebDraftSaveAt = 0;
let lastWebDraftToast: { code: string; at: number } | null = null;
let webDraftStrokeActive = false;
const webDraftLayerExportCache = new Map<string, WebDraftLayerExportCacheEntry>();

interface FileState {
  isSaving: boolean;
  isLoading: boolean;
  error: string | null;
  webDraftStrokeActive: boolean;

  // Actions
  save: (saveAs?: boolean) => Promise<boolean>;
  open: () => Promise<boolean>;
  openPath: (path: string, options?: OpenPathOptions) => Promise<boolean>;
  pruneMissingRecentFiles: () => Promise<void>;
  runAutoSaveTick: (trigger?: WebDraftSaveTrigger) => Promise<boolean>;
  flushWebDraftNow: (trigger?: WebDraftSaveTrigger) => Promise<boolean>;
  restoreOnStartup: () => Promise<boolean>;
  setWebDraftStrokeActive: (active: boolean) => void;
  invalidateWebDraftLayerExportCache: (layerIds?: string | string[]) => void;
  reset: () => void;
}

const DEFAULT_SESSION: AutosaveSessionData = {
  lastSavedPath: null,
  hasUnsavedTemp: false,
};

function getCanvasExportWindow(): CanvasExportWindow {
  return window as CanvasExportWindow;
}

async function getLayerImageBytes(layerId: string): Promise<number[] | undefined> {
  const win = getCanvasExportWindow();
  return win.__getLayerImageBytes?.(layerId);
}

async function getThumbnailBytes(): Promise<number[] | undefined> {
  const win = getCanvasExportWindow();
  return win.__getThumbnailBytes?.();
}

async function getFlattenedImageBytes(): Promise<number[] | undefined> {
  const win = getCanvasExportWindow();
  return win.__getFlattenedImageBytes?.();
}

function getLayerBitmapRevision(layerId: string): number | null {
  const win = getCanvasExportWindow();
  const revision = win.__getLayerBitmapRevision?.(layerId);
  return typeof revision === 'number' && Number.isFinite(revision) ? revision : null;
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

function detectFileFormatFromPath(path: string): FileFormat | null {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith('.psd')) return 'psd';
  if (lowerPath.endsWith('.ora')) return 'ora';
  return null;
}

function toProjectFormatHint(format: FileFormat | null | undefined): ProjectFormat | null {
  if (format === 'ora' || format === 'psd') {
    return format;
  }
  return null;
}

function getDisplayNameFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const normalized = path.replace(/\\/g, '/').trim();
  if (!normalized) return null;
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

function resolveWebDraftFormatHint(
  filePath: string | null,
  fileFormat: FileFormat | null
): ProjectFormat | null {
  if (fileFormat) {
    return toProjectFormatHint(fileFormat);
  }
  if (!filePath) {
    return null;
  }
  return toProjectFormatHint(detectFileFormatFromPath(filePath));
}

function getWebDraftSaveIssueMessageKey(code: WebCanvasDraftRepositoryErrorCode): string {
  if (code === 'quota-exceeded') {
    return 'fileStore.webDraft.toast.saveQuotaExceeded';
  }
  return 'fileStore.webDraft.toast.saveFailed';
}

function getWebDraftRestoreIssueMessageKey(code: WebCanvasDraftRepositoryErrorCode): string {
  if (code === 'origin-mismatch') {
    return 'fileStore.webDraft.toast.originMismatch';
  }
  if (code === 'corrupt-data') {
    return 'fileStore.webDraft.toast.corruptData';
  }
  if (code === 'quota-exceeded') {
    return 'fileStore.webDraft.toast.saveQuotaExceeded';
  }
  return 'fileStore.webDraft.toast.restoreFailed';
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

function resolveSaveTarget(path: string): { path: string; format: FileFormat } {
  const detectedFormat = detectFileFormatFromPath(path);
  if (detectedFormat) {
    return { path, format: detectedFormat };
  }

  // Default to PSD if no recognized extension
  return { path: `${path}.psd`, format: 'psd' };
}

function normalizeImageDataToDataUrl(imageData?: string): string | undefined {
  if (!imageData) return undefined;
  if (imageData.startsWith('data:')) return imageData;
  return `data:image/png;base64,${imageData}`;
}

function normalizeOpenPathOptions(options?: OpenPathOptions): OpenPathOptions {
  return {
    asUntitled: false,
    rememberAsLastSaved: false,
    clearUnsavedTemp: false,
    suppressErrorLog: false,
    trackRecent: true,
    ...options,
  };
}

function hasSamePathOrder(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}

function parseSessionData(raw: string): AutosaveSessionData {
  try {
    const parsed = JSON.parse(raw) as Partial<AutosaveSessionData>;
    return {
      lastSavedPath: typeof parsed.lastSavedPath === 'string' ? parsed.lastSavedPath : null,
      hasUnsavedTemp: parsed.hasUnsavedTemp === true,
    };
  } catch {
    return { ...DEFAULT_SESSION };
  }
}

async function ensureAppConfigDir(): Promise<void> {
  await mkdir('', { baseDir: BaseDirectory.AppConfig, recursive: true });
}

async function readSessionData(): Promise<AutosaveSessionData> {
  try {
    const sessionExists = await exists(SESSION_FILE, { baseDir: BaseDirectory.AppConfig });
    if (!sessionExists) return { ...DEFAULT_SESSION };
    const raw = await readTextFile(SESSION_FILE, { baseDir: BaseDirectory.AppConfig });
    return parseSessionData(raw);
  } catch {
    return { ...DEFAULT_SESSION };
  }
}

async function writeSessionData(data: AutosaveSessionData): Promise<void> {
  try {
    await ensureAppConfigDir();
    await writeTextFile(SESSION_FILE, JSON.stringify(data, null, 2), {
      baseDir: BaseDirectory.AppConfig,
    });
  } catch {
    // Session persistence is best-effort.
  }
}

async function updateSessionData(
  updater: (prev: AutosaveSessionData) => AutosaveSessionData
): Promise<AutosaveSessionData> {
  const prev = await readSessionData();
  const next = updater(prev);
  await writeSessionData(next);
  return next;
}

async function getTempAutosavePath(): Promise<string> {
  const tempRoot = await tempDir();
  return join(tempRoot, TEMP_AUTOSAVE_FILE_NAME);
}

function layerToLayerDataV2(layer: Layer, layerPngBytes?: number[]): LayerDataV2 {
  return {
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible,
    locked: layer.locked,
    opacity: layer.opacity / 100,
    blendMode: layer.blendMode,
    isBackground: layer.isBackground,
    offsetX: 0,
    offsetY: 0,
    layerPngBytes,
  };
}

function layerDataV2ToLayer(data: LayerDataV2): Layer {
  return {
    id: data.id,
    name: data.name,
    type: data.type as 'raster' | 'group' | 'adjustment',
    visible: data.visible,
    locked: data.locked,
    opacity: Math.round(data.opacity * 100),
    blendMode: data.blendMode as Layer['blendMode'],
    isBackground: data.isBackground,
    thumbnail: normalizeImageDataToDataUrl(data.legacyImageDataBase64),
  };
}

function layerV2ToLoadImagePayload(layer: LayerDataV2): LayerImageLoadPayload {
  return {
    id: layer.id,
    imageData: normalizeImageDataToDataUrl(layer.legacyImageDataBase64),
    pngBytes: layer.layerPngBytes,
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
  };
}

interface ProjectSnapshotOptions {
  includeThumbnail: boolean;
  includeFlattenedImage: boolean;
  forceRasterLayerExport?: boolean;
}

function ensureRequiredBytes(
  bytes: number[] | undefined,
  message: string
): asserts bytes is number[] {
  if (!bytes) {
    throw new Error(message);
  }
}

function getReusableWebDraftRasterBytes(args: {
  forceRasterLayerExport?: boolean;
  bitmapRevision: number | null;
  cachedEntry?: WebDraftLayerExportCacheEntry;
}): number[] | null {
  const { forceRasterLayerExport, bitmapRevision, cachedEntry } = args;
  if (
    forceRasterLayerExport !== true &&
    bitmapRevision !== null &&
    cachedEntry &&
    cachedEntry.bitmapRevision === bitmapRevision &&
    cachedEntry.pngBytes.length > 0
  ) {
    return cachedEntry.pngBytes;
  }
  return null;
}

async function buildLayerSnapshotData(
  layer: Layer,
  options: ProjectSnapshotOptions,
  metrics: WebDraftSnapshotBuildMetrics
): Promise<LayerDataV2> {
  if (layer.type !== 'raster') {
    return layerToLayerDataV2(layer, undefined);
  }

  const bitmapRevision = getLayerBitmapRevision(layer.id);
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

  const layerPngBytes = await getLayerImageBytes(layer.id);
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
    options.includeThumbnail ? getThumbnailBytes() : Promise.resolve(undefined),
    options.includeFlattenedImage ? getFlattenedImageBytes() : Promise.resolve(undefined),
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
  const detectedFormat = detectFileFormatFromPath(filePath) ?? 'ora';

  useDocumentStore.setState({
    width: projectData.width,
    height: projectData.height,
    dpi: projectData.dpi,
    layers: loadedLayers,
    activeLayerId,
    selectedLayerIds: activeLayerId ? [activeLayerId] : [],
    layerSelectionAnchorId: activeLayerId,
    filePath: options.asUntitled ? null : filePath,
    fileFormat: options.asUntitled ? null : detectedFormat,
    isDirty: false,
  });

  set({ isLoading: false });

  useViewportStore.getState().requestCenterOnNextLayout(projectData.width, projectData.height);

  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 100));

  const win = window as Window & {
    __loadLayerImages?: (
      layers: LayerImageLoadPayload[],
      benchmarkSessionId?: string
    ) => Promise<void>;
  };
  if (win.__loadLayerImages) {
    await win.__loadLayerImages(
      projectData.layers.map(layerV2ToLoadImagePayload),
      runtime === 'tauri' ? projectData.benchmark?.sessionId : undefined
    );
  }

  if (runtime === 'tauri') {
    if (options.rememberAsLastSaved) {
      await updateSessionData((prev) => ({
        ...prev,
        lastSavedPath: filePath,
        hasUnsavedTemp: options.clearUnsavedTemp ? false : prev.hasUnsavedTemp,
      }));
    } else if (options.clearUnsavedTemp) {
      await updateSessionData((prev) => ({ ...prev, hasUnsavedTemp: false }));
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

  set({ isLoading: true, error: null });

  try {
    const docStore = useDocumentStore.getState();
    docStore.reset();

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
    set({ isLoading: false, error: errorMessage });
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

    const { snapshot: projectDataV2 } = await buildProjectDataSnapshotV2({
      includeThumbnail,
      includeFlattenedImage,
    });

    if (runtime === 'tauri') {
      const v2Result = await invoke<FileOperationResult>('save_project_v2', {
        path: targetPath,
        format: targetFormat,
        project: projectDataV2,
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
  error: null,
  webDraftStrokeActive,

  save: async (saveAs = false) => {
    const runtime = getRuntimeAdapterKind();
    const docStore = useDocumentStore.getState();
    const hadExistingPath = !!docStore.filePath;
    let targetPath = docStore.filePath;
    let targetFormat = docStore.fileFormat;

    // If no path or saveAs requested, show save dialog
    if (!targetPath || saveAs) {
      const result = await save({
        title: t('fileStore.dialog.saveProject.title'),
        filters: [
          { name: t('fileStore.dialog.filter.photoshop'), extensions: ['psd'] },
          { name: t('fileStore.dialog.filter.openRaster'), extensions: ['ora'] },
          // TIFF layer support disabled - see docs/postmortem/tiff-layer-support.md
        ],
        defaultPath: targetPath || t('fileStore.dialog.saveProject.defaultPath'),
      });

      if (!result) {
        return false; // User cancelled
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
      await updateSessionData((prev) => ({
        ...prev,
        lastSavedPath: targetPath,
        hasUnsavedTemp: false,
      }));

      if (!hadExistingPath) {
        try {
          const tempAutosavePath = await getTempAutosavePath();
          await invoke('delete_file_if_exists', { path: tempAutosavePath });
        } catch {
          // Temp file cleanup is best-effort.
        }
      }
    }

    return true;
  },

  open: async () => {
    const runtime = getRuntimeAdapterKind();
    if (runtime === 'web') {
      const files = await pickWebProjectFiles();
      const file = files[0];
      if (!file) return false;

      const openOptions = normalizeOpenPathOptions({
        asUntitled: false,
        rememberAsLastSaved: false,
        clearUnsavedTemp: false,
        trackRecent: false,
      });
      set({ isLoading: true, error: null });

      try {
        useDocumentStore.getState().reset();
        const projectData = await loadProjectFromFile(file);
        return await loadProjectDataIntoDocument(file.name, projectData, openOptions, 'web', set);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        set({ isLoading: false, error: errorMessage });
        console.error('Open failed:', error);
        return false;
      }
    }

    const result = await open({
      title: t('fileStore.dialog.openProject.title'),
      filters: [
        { name: t('fileStore.dialog.filter.allSupported'), extensions: ['ora', 'psd'] },
        { name: t('fileStore.dialog.filter.openRaster'), extensions: ['ora'] },
        { name: t('fileStore.dialog.filter.photoshop'), extensions: ['psd'] },
      ],
      multiple: false,
    });
    if (!result) return false;

    const filePath = Array.isArray(result) ? result[0] : result;
    if (!filePath) return false;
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

  runAutoSaveTick: async (trigger = 'unknown') => {
    if (getRuntimeAdapterKind() === 'web') {
      return await enqueueWebDraftSave(
        {
          force: false,
          trigger,
          schedule: 'background',
        },
        (options) => persistCurrentWebDraft(set, options)
      );
    }

    const fileState = get();
    if (fileState.isSaving || fileState.isLoading) return false;

    const docStore = useDocumentStore.getState();
    if (!docStore.isDirty) return false;

    const tempAutosavePath = await getTempAutosavePath();

    if (docStore.filePath) {
      const targetFormat =
        docStore.fileFormat ?? detectFileFormatFromPath(docStore.filePath) ?? 'ora';
      const primarySave = await saveProjectToTarget(
        docStore.filePath,
        targetFormat,
        AUTOSAVE_PRIMARY_TARGET_OPTIONS,
        set
      );

      if (primarySave.success) {
        await updateSessionData((prev) => ({
          ...prev,
          lastSavedPath: docStore.filePath,
          hasUnsavedTemp: false,
        }));
        return true;
      }

      const fallbackSave = await saveProjectToTarget(
        tempAutosavePath,
        'ora',
        AUTOSAVE_TEMP_TARGET_OPTIONS,
        set
      );
      if (fallbackSave.success) {
        await updateSessionData((prev) => ({
          ...prev,
          hasUnsavedTemp: true,
          lastSavedPath: docStore.filePath,
        }));
        return true;
      }
      return false;
    }

    const tempSave = await saveProjectToTarget(
      tempAutosavePath,
      'ora',
      AUTOSAVE_TEMP_TARGET_OPTIONS,
      set
    );
    if (tempSave.success) {
      await updateSessionData((prev) => ({
        ...prev,
        hasUnsavedTemp: true,
      }));
      return true;
    }
    return false;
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

      set({ isLoading: true, error: null });

      const restored = await loadPersistedWebCanvasDraft();
      if (restored.kind === 'empty') {
        set({ isLoading: false });
        return false;
      }

      if (restored.kind !== 'success') {
        set({ isLoading: false, error: restored.issue.message });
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

    const { openLastFileOnStartup } = useSettingsStore.getState().general;
    if (!openLastFileOnStartup) {
      return false;
    }

    const session = await readSessionData();

    if (session.hasUnsavedTemp) {
      const tempAutosavePath = await getTempAutosavePath();
      const restoredTemp = await get().openPath(tempAutosavePath, {
        asUntitled: true,
        rememberAsLastSaved: false,
        clearUnsavedTemp: false,
        suppressErrorLog: true,
      });
      if (restoredTemp) return true;
      await updateSessionData((prev) => ({ ...prev, hasUnsavedTemp: false }));
      try {
        await invoke('delete_file_if_exists', { path: tempAutosavePath });
      } catch {
        // Temp file cleanup is best-effort.
      }
    }

    if (session.lastSavedPath) {
      const restoredLast = await get().openPath(session.lastSavedPath, {
        asUntitled: false,
        rememberAsLastSaved: true,
        clearUnsavedTemp: true,
        suppressErrorLog: true,
      });
      if (restoredLast) return true;
    }

    return false;
  },

  setWebDraftStrokeActive: (active) => {
    webDraftStrokeActive = active;
    set({ webDraftStrokeActive: active });
  },

  invalidateWebDraftLayerExportCache: (layerIds) => {
    invalidateWebDraftLayerExportCacheEntries(layerIds);
  },

  reset: () => {
    lastWebDraftSaveAt = 0;
    lastWebDraftToast = null;
    webDraftStrokeActive = false;
    clearWebDraftLayerExportCache();
    resetWebDraftSaveQueue();
    set({
      isSaving: false,
      isLoading: false,
      error: null,
      webDraftStrokeActive: false,
    });
  },
}));
