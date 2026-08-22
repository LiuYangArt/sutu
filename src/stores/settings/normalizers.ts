import {
  compressPressureCurvePoints,
  getPressureCurvePresetPoints,
  normalizePressureCurvePoints,
  type PressureCurveControlPoint,
  type PressureCurvePreset,
} from '@/utils/pressureCurve';
import { normalizeLanguageMode } from '@/i18n/localePreference';
import { isToolTextureId, type ToolTextureId } from '@/stores/toolTextures';
import type {
  QuickExportBackgroundPreset,
  QuickExportFormat,
  QuickExportSettings,
} from '@/utils/quickExport';
import {
  cloneAiGenerationSettings,
  isLegacyAiGenerationShape,
  mergeLoadedAiGenerationSettings,
  normalizeAiGenerationDebugSettings,
  normalizeAiGenerationMode,
  normalizeAiImg2ImgExport,
  normalizeAiProviderConfig,
  normalizeAiResolution,
  normalizeProviderKind,
} from './aiSettings';
import {
  DEFAULT_BRIDGE_SETTINGS,
  DEFAULT_BRUSH_SPEED_SMOOTHING_SAMPLES,
  DEFAULT_CURSOR_LOD_DEBUG_SETTINGS,
  DEFAULT_MAX_BRUSH_SPEED_PX_PER_MS,
  DEFAULT_QUICK_EXPORT_SETTINGS,
  DEFAULT_SPLINE_HOLD_TO_EDIT_DURATION_SEC,
  MAX_BRUSH_SPEED_SMOOTHING_SAMPLES,
  MAX_CURSOR_LOD_PATH_LEN_LIMIT,
  MAX_MAX_BRUSH_SPEED_PX_PER_MS,
  MAX_RECENT_FILES,
  MAX_SPLINE_HOLD_TO_EDIT_DURATION_SEC,
  MIN_BRUSH_SPEED_SMOOTHING_SAMPLES,
  MIN_CURSOR_LOD_PATH_LEN_LIMIT,
  MIN_MAX_BRUSH_SPEED_PX_PER_MS,
  MIN_SPLINE_HOLD_TO_EDIT_DURATION_SEC,
  cloneDefaultNewFileSettings,
  createDefaultPersistedSettings,
  resolveDefaultTabletBackend,
  resolvePlatformKind,
} from './defaults';
import type {
  BrushLibrarySettings,
  BridgeSettings,
  CursorLodDebugSettings,
  LassoResultMode,
  NewFileSettings,
  PersistedSettings,
  TabletSettings,
} from './schema';

export function normalizeLassoResultMode(value: unknown): LassoResultMode {
  return value === 'solid' ? 'solid' : 'selection';
}

export function normalizeTextureLassoTextureId(value: unknown): ToolTextureId {
  return isToolTextureId(value) ? value : 'radial-grain';
}

export function clampTextureLassoSize(value: number): number {
  if (!Number.isFinite(value)) return 200;
  return Math.max(1, Math.min(1000, Math.round(value)));
}

function parseTabletBackend(value: unknown): TabletSettings['backend'] | null {
  if (value === 'wintab') return 'wintab';
  if (value === 'macnative') return 'macnative';
  if (value === 'pointerevent') return 'pointerevent';
  return null;
}

function isLegacyAutoTabletBackend(value: unknown): boolean {
  return value === 'auto';
}

export function normalizeTabletBackend(value: unknown): TabletSettings['backend'] {
  const parsedBackend = parseTabletBackend(value);
  const resolved = parsedBackend ?? resolveDefaultTabletBackend();
  const platform = resolvePlatformKind();
  if (platform === 'windows') {
    return resolved === 'macnative' ? 'wintab' : resolved;
  }
  if (platform === 'macos') {
    return resolved === 'wintab' ? 'macnative' : resolved;
  }
  return 'pointerevent';
}

function normalizeBackendMigrationMarker(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function normalizeTabletPressureCurve(value: unknown): TabletSettings['pressureCurve'] {
  return value === 'soft' || value === 'hard' || value === 'scurve' ? value : 'linear';
}

function parsePressureCurvePoints(value: unknown): PressureCurveControlPoint[] | null {
  if (!Array.isArray(value)) return null;
  const points: PressureCurveControlPoint[] = [];
  for (const rawPoint of value) {
    if (!rawPoint || typeof rawPoint !== 'object') continue;
    const x = (rawPoint as { x?: unknown }).x;
    const y = (rawPoint as { y?: unknown }).y;
    if (typeof x !== 'number' || typeof y !== 'number') continue;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    points.push({ x, y });
  }
  return points.length < 2 ? null : points;
}

export function clampTabletMaxBrushSpeedPxPerMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_BRUSH_SPEED_PX_PER_MS;
  return Math.max(
    MIN_MAX_BRUSH_SPEED_PX_PER_MS,
    Math.min(MAX_MAX_BRUSH_SPEED_PX_PER_MS, Math.round(value))
  );
}

export function clampTabletBrushSpeedSmoothingSamples(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BRUSH_SPEED_SMOOTHING_SAMPLES;
  return Math.max(
    MIN_BRUSH_SPEED_SMOOTHING_SAMPLES,
    Math.min(MAX_BRUSH_SPEED_SMOOTHING_SAMPLES, Math.round(value))
  );
}

function normalizeTabletPressureCurvePoints(
  points: unknown,
  fallbackPreset: PressureCurvePreset
): PressureCurveControlPoint[] {
  const parsed = parsePressureCurvePoints(points);
  if (!parsed) {
    return getPressureCurvePresetPoints(fallbackPreset);
  }
  return compressPressureCurvePoints(normalizePressureCurvePoints(parsed));
}

function shouldAutoMigrateMacBackend(loadedTablet: unknown): boolean {
  if (resolvePlatformKind() !== 'macos') return false;
  if (!loadedTablet || typeof loadedTablet !== 'object') return false;
  const partial = loadedTablet as Partial<TabletSettings>;
  const hasMarkerField = Object.prototype.hasOwnProperty.call(
    partial,
    'backendMigratedToMacNativeAt'
  );
  return partial.backend === 'pointerevent' && !hasMarkerField;
}

export function mergeLoadedNewFileSettings(loadedNewFile: unknown): NewFileSettings {
  const defaults = cloneDefaultNewFileSettings();
  if (!loadedNewFile || typeof loadedNewFile !== 'object') {
    return defaults;
  }
  const partial = loadedNewFile as Partial<NewFileSettings>;
  return {
    customSizePresets: Array.isArray(partial.customSizePresets)
      ? partial.customSizePresets
      : defaults.customSizePresets,
    lastUsed: {
      ...defaults.lastUsed,
      ...(partial.lastUsed ?? {}),
    },
  };
}

function normalizeQuickExportFormat(value: unknown): QuickExportFormat {
  return value === 'jpg' || value === 'webp' ? value : 'png';
}

function normalizeQuickExportBackgroundPreset(value: unknown): QuickExportBackgroundPreset {
  return value === 'white' || value === 'black' || value === 'current-bg' ? value : 'current-bg';
}

function normalizePositiveDimension(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  return fallback;
}

export function mergeLoadedQuickExportSettings(loadedQuickExport: unknown): QuickExportSettings {
  const defaults = { ...DEFAULT_QUICK_EXPORT_SETTINGS };
  if (!loadedQuickExport || typeof loadedQuickExport !== 'object') {
    return defaults;
  }

  const partial = loadedQuickExport as Partial<QuickExportSettings> & {
    lastWidth?: unknown;
    lastHeight?: unknown;
  };
  const legacyWidth = normalizePositiveDimension(partial.lastWidth, 0);
  const legacyHeight = normalizePositiveDimension(partial.lastHeight, 0);
  const legacyMaxSize = Math.max(legacyWidth, legacyHeight);

  return {
    lastPath: typeof partial.lastPath === 'string' ? partial.lastPath : defaults.lastPath,
    lastFormat: normalizeQuickExportFormat(partial.lastFormat),
    maxSize: normalizePositiveDimension(
      partial.maxSize,
      legacyMaxSize > 0 ? legacyMaxSize : defaults.maxSize
    ),
    transparentBackground:
      typeof partial.transparentBackground === 'boolean'
        ? partial.transparentBackground
        : defaults.transparentBackground,
    backgroundPreset: normalizeQuickExportBackgroundPreset(partial.backgroundPreset),
  };
}

function normalizePresetId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function mergeLoadedBrushLibrarySettings(loadedBrushLibrary: unknown): BrushLibrarySettings {
  const defaults = createDefaultPersistedSettings().brushLibrary;
  if (!loadedBrushLibrary || typeof loadedBrushLibrary !== 'object') {
    return {
      selectedPresetByTool: { ...defaults.selectedPresetByTool },
    };
  }
  const partial = loadedBrushLibrary as Partial<BrushLibrarySettings>;
  const selected = partial.selectedPresetByTool;
  return {
    selectedPresetByTool: {
      brush: normalizePresetId(selected?.brush),
      eraser: normalizePresetId(selected?.eraser),
    },
  };
}

export function normalizeBridgePort(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535) {
    return value;
  }
  return DEFAULT_BRIDGE_SETTINGS.port;
}

export function mergeLoadedBridgeSettings(loadedBridge: unknown): BridgeSettings {
  if (!loadedBridge || typeof loadedBridge !== 'object') {
    return { ...DEFAULT_BRIDGE_SETTINGS };
  }
  const partial = loadedBridge as Partial<BridgeSettings>;
  return {
    port: normalizeBridgePort(partial.port),
    enableConnection:
      typeof partial.enableConnection === 'boolean'
        ? partial.enableConnection
        : DEFAULT_BRIDGE_SETTINGS.enableConnection,
    websocketUrl:
      typeof partial.websocketUrl === 'string' && partial.websocketUrl.trim().length > 0
        ? partial.websocketUrl.trim()
        : DEFAULT_BRIDGE_SETTINGS.websocketUrl,
  };
}

export function clampAutosaveIntervalMinutes(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.max(1, Math.floor(value));
}

export function clampDesktopWorkspaceCheckpointLimit(value: number): number {
  if (!Number.isFinite(value)) return 3;
  return Math.max(1, Math.min(10, Math.floor(value)));
}

export function clampWebDraftAutosaveIntervalSeconds(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.max(1, Math.floor(value));
}

export function clampSelectionFeatherRadiusPx(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, Math.round(value)));
}

export function clampSelectionAutoFillOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

function normalizeRecentFilePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function normalizeRecentFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const sanitized: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const normalized = normalizeRecentFilePath(item);
    if (!normalized) continue;
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    sanitized.push(normalized);
    if (sanitized.length >= MAX_RECENT_FILES) break;
  }
  return sanitized;
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeLanguage(value: unknown): string {
  if (typeof value !== 'string') return 'en-US';
  const normalized = value.trim();
  return normalized.length === 0 ? 'en-US' : normalized;
}

export function buildRecentFilesWith(path: string, current: string[]): string[] {
  const normalizedPath = normalizeRecentFilePath(path);
  if (!normalizedPath) {
    return normalizeRecentFiles(current);
  }
  return normalizeRecentFiles([normalizedPath, ...current]);
}

export function buildRecentFilesWithout(path: string, current: string[]): string[] {
  const normalizedPath = normalizeRecentFilePath(path);
  if (!normalizedPath) {
    return normalizeRecentFiles(current);
  }
  const removeKey = normalizedPath.toLowerCase();
  return normalizeRecentFiles(current.filter((item) => item.toLowerCase() !== removeKey));
}

function clampCursorLodPathLenLimit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(
    MIN_CURSOR_LOD_PATH_LEN_LIMIT,
    Math.min(MAX_CURSOR_LOD_PATH_LEN_LIMIT, Math.round(value))
  );
}

export function normalizeCursorLodDebugSettings(
  value: unknown,
  fallback: CursorLodDebugSettings = DEFAULT_CURSOR_LOD_DEBUG_SETTINGS
): CursorLodDebugSettings {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<CursorLodDebugSettings>;
  return {
    lod0PathLenSoftLimit: clampCursorLodPathLenLimit(
      Number(partial.lod0PathLenSoftLimit),
      fallback.lod0PathLenSoftLimit
    ),
    lod1PathLenLimit: clampCursorLodPathLenLimit(
      Number(partial.lod1PathLenLimit),
      fallback.lod1PathLenLimit
    ),
    lod2PathLenLimit: clampCursorLodPathLenLimit(
      Number(partial.lod2PathLenLimit),
      fallback.lod2PathLenLimit
    ),
  };
}

export function clampSplineHoldToEditDurationSec(
  value: number,
  fallback: number = DEFAULT_SPLINE_HOLD_TO_EDIT_DURATION_SEC
): number {
  if (!Number.isFinite(value)) return fallback;
  const stepped = Math.round(value * 10) / 10;
  return Math.max(
    MIN_SPLINE_HOLD_TO_EDIT_DURATION_SEC,
    Math.min(MAX_SPLINE_HOLD_TO_EDIT_DURATION_SEC, stepped)
  );
}

export function mergeLoadedSettings(loaded: Partial<PersistedSettings>): {
  settings: PersistedSettings;
  needsSaveAfterMigration: boolean;
} {
  const defaults = createDefaultPersistedSettings();
  const settings: PersistedSettings = {
    ...defaults,
    newFile: mergeLoadedNewFileSettings(loaded.newFile),
    quickExport: mergeLoadedQuickExportSettings(loaded.quickExport),
    brushLibrary: mergeLoadedBrushLibrarySettings(loaded.brushLibrary),
    bridge: mergeLoadedBridgeSettings(loaded.bridge),
    aiGeneration: mergeLoadedAiGenerationSettings(loaded.aiGeneration, defaults.aiGeneration),
  };
  let needsSaveAfterMigration = isLegacyAiGenerationShape(loaded.aiGeneration);

  if (loaded.appearance) {
    settings.appearance = { ...defaults.appearance, ...loaded.appearance };
  }

  if (loaded.tablet) {
    const rawTablet = loaded.tablet as Partial<TabletSettings> & { backpressureMode?: unknown };
    const { backpressureMode: legacyBackpressureMode, ...loadedTabletWithoutLegacyKey } = rawTablet;
    const mergedTablet = {
      ...defaults.tablet,
      ...loadedTabletWithoutLegacyKey,
    };
    const rawBackend = (loaded.tablet as Partial<Record<'backend', unknown>>).backend;
    const hasLegacyAutoBackend = isLegacyAutoTabletBackend(rawBackend);
    const shouldMigrateToMacNative = shouldAutoMigrateMacBackend(loaded.tablet);
    const backendMigratedToMacNativeAt = shouldMigrateToMacNative
      ? new Date().toISOString()
      : normalizeBackendMigrationMarker(mergedTablet.backendMigratedToMacNativeAt);
    const normalizedBackend = shouldMigrateToMacNative
      ? 'macnative'
      : normalizeTabletBackend(mergedTablet.backend);
    if (hasLegacyAutoBackend || shouldMigrateToMacNative || legacyBackpressureMode !== undefined) {
      needsSaveAfterMigration = true;
    }
    const normalizedPressureCurve = normalizeTabletPressureCurve(mergedTablet.pressureCurve);
    settings.tablet = {
      ...mergedTablet,
      backend: normalizedBackend,
      backendMigratedToMacNativeAt,
      pressureCurve: normalizedPressureCurve,
      pressureCurvePoints: normalizeTabletPressureCurvePoints(
        mergedTablet.pressureCurvePoints,
        normalizedPressureCurve
      ),
      maxBrushSpeedPxPerMs: clampTabletMaxBrushSpeedPxPerMs(mergedTablet.maxBrushSpeedPxPerMs),
      brushSpeedSmoothingSamples: clampTabletBrushSpeedSmoothingSamples(
        mergedTablet.brushSpeedSmoothingSamples
      ),
      pressureInputGuaranteesDab: normalizeBoolean(
        mergedTablet.pressureInputGuaranteesDab,
        defaults.tablet.pressureInputGuaranteesDab
      ),
    };
  }

  if (loaded.brush) {
    settings.brush = {
      renderMode: loaded.brush.renderMode ?? defaults.brush.renderMode,
      gpuRenderScaleMode: loaded.brush.gpuRenderScaleMode ?? defaults.brush.gpuRenderScaleMode,
      forceDomCursorDebug: normalizeBoolean(
        loaded.brush.forceDomCursorDebug,
        defaults.brush.forceDomCursorDebug
      ),
      cursorLodDebug: normalizeCursorLodDebugSettings(
        loaded.brush.cursorLodDebug,
        defaults.brush.cursorLodDebug
      ),
      splineHoldToEditDurationSec: clampSplineHoldToEditDurationSec(
        Number(loaded.brush.splineHoldToEditDurationSec),
        defaults.brush.splineHoldToEditDurationSec
      ),
    };
  }

  if (loaded.general) {
    settings.general = {
      ...defaults.general,
      language: normalizeLanguage(loaded.general.language ?? defaults.general.language),
      languageMode: normalizeLanguageMode(
        loaded.general.languageMode,
        typeof loaded.general.language === 'string' ? 'manual' : defaults.general.languageMode
      ),
      autosaveIntervalMinutes: clampAutosaveIntervalMinutes(
        loaded.general.autosaveIntervalMinutes ?? defaults.general.autosaveIntervalMinutes
      ),
      desktopWorkspaceCheckpointLimit: clampDesktopWorkspaceCheckpointLimit(
        loaded.general.desktopWorkspaceCheckpointLimit ??
          defaults.general.desktopWorkspaceCheckpointLimit
      ),
      enableSutuInternalCheckpoints: normalizeBoolean(
        loaded.general.enableSutuInternalCheckpoints,
        defaults.general.enableSutuInternalCheckpoints
      ),
      enableContinuousWebDraftAutosave: normalizeBoolean(
        loaded.general.enableContinuousWebDraftAutosave,
        defaults.general.enableContinuousWebDraftAutosave
      ),
      webDraftAutosaveIntervalSeconds: clampWebDraftAutosaveIntervalSeconds(
        loaded.general.webDraftAutosaveIntervalSeconds ??
          defaults.general.webDraftAutosaveIntervalSeconds
      ),
      openLastFileOnStartup: normalizeBoolean(
        loaded.general.openLastFileOnStartup,
        defaults.general.openLastFileOnStartup
      ),
      recentFiles: normalizeRecentFiles(loaded.general.recentFiles),
      selectionAutoFillEnabled: normalizeBoolean(
        loaded.general.selectionAutoFillEnabled,
        defaults.general.selectionAutoFillEnabled
      ),
      selectionAutoFillOpacity: clampSelectionAutoFillOpacity(
        loaded.general.selectionAutoFillOpacity ?? defaults.general.selectionAutoFillOpacity
      ),
      selectionFeatherRadiusPx: clampSelectionFeatherRadiusPx(
        loaded.general.selectionFeatherRadiusPx ?? defaults.general.selectionFeatherRadiusPx
      ),
      lassoResultMode: normalizeLassoResultMode(loaded.general.lassoResultMode),
      textureLassoTextureId: normalizeTextureLassoTextureId(loaded.general.textureLassoTextureId),
      textureLassoSize: clampTextureLassoSize(
        Number(loaded.general.textureLassoSize ?? defaults.general.textureLassoSize)
      ),
      textureLassoJitter: clampSelectionAutoFillOpacity(
        loaded.general.textureLassoJitter ?? defaults.general.textureLassoJitter
      ),
      textureLassoColorStroke: clampSelectionAutoFillOpacity(
        loaded.general.textureLassoColorStroke ?? defaults.general.textureLassoColorStroke
      ),
      textureLassoOpacity: clampSelectionAutoFillOpacity(
        loaded.general.textureLassoOpacity ?? defaults.general.textureLassoOpacity
      ),
      textureLassoConstrainToLasso: normalizeBoolean(
        loaded.general.textureLassoConstrainToLasso,
        defaults.general.textureLassoConstrainToLasso
      ),
    };
  }

  return { settings, needsSaveAfterMigration };
}

export {
  cloneAiGenerationSettings,
  isLegacyAiGenerationShape,
  mergeLoadedAiGenerationSettings,
  normalizeAiGenerationDebugSettings,
  normalizeAiGenerationMode,
  normalizeAiImg2ImgExport,
  normalizeAiProviderConfig,
  normalizeAiResolution,
  normalizeProviderKind,
};
