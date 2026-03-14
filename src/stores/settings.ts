import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { BaseDirectory, exists, mkdir, readTextFile, writeTextFile } from '@/platform/adapter';
import {
  type QuickExportBackgroundPreset,
  type QuickExportFormat,
  type QuickExportSettings,
} from '@/utils/quickExport';
import { detectPlatformKind, type PlatformKind } from '@/utils/platform';
import {
  compressPressureCurvePoints,
  type PressureCurveControlPoint,
  type PressureCurvePreset,
  getPressureCurvePresetPoints,
  normalizePressureCurvePoints,
} from '@/utils/pressureCurve';
import { usePanelStore } from '@/stores/panel';
import { normalizeLanguageMode, type LanguageMode } from '@/i18n/localePreference';
import {
  AI_DEFAULT_GENERATION_DEBUG_SETTINGS,
  AI_DEFAULT_IMG2IMG_EXPORT_SETTINGS,
  AI_GENERATION_MODES,
  AI_IMG2IMG_MAX_SIZE_RANGE,
  AI_IMG2IMG_QUALITY_RANGE,
  AI_PROVIDER_KINDS,
  AI_PROVIDER_TEMPLATE_MAP,
  AI_RESOLUTIONS,
  DEFAULT_AI_GENERATION_SETTINGS,
  createDefaultProviderConfigs,
  type AiGenerationMode,
  type AiGenerationDebugSettings,
  type AiGenerationSettings,
  type AiImg2ImgExportSettings,
  type AiPromptPreset,
  type AiProviderConfig,
  type AiResolution,
  type ProviderKind,
} from '@/types/ai';
// Settings file path (relative to app config directory)
const SETTINGS_FILE = 'settings.json';
// Accent color presets - add more colors here as needed
export const ACCENT_COLORS = [
  { id: 'blue', value: '#137fec', label: 'Blue' },
  { id: 'purple', value: '#8b5cf6', label: 'Purple' },
  { id: 'pink', value: '#ec4899', label: 'Pink' },
  { id: 'red', value: '#ef4444', label: 'Red' },
  { id: 'orange', value: '#f97316', label: 'Orange' },
  { id: 'yellow', value: '#eab308', label: 'Yellow' },
  { id: 'green', value: '#22c55e', label: 'Green' },
  { id: 'teal', value: '#14b8a6', label: 'Teal' },
  // Row 2 - Placeholder colors (customize as needed)
  { id: 'indigo', value: '#6366f1', label: 'Indigo' },
  { id: 'violet', value: '#a855f7', label: 'Violet' },
  { id: 'rose', value: '#f43f5e', label: 'Rose' },
  { id: 'amber', value: '#f59e0b', label: 'Amber' },
  { id: 'lime', value: '#84cc16', label: 'Lime' },
  { id: 'emerald', value: '#10b981', label: 'Emerald' },
  { id: 'cyan', value: '#06b6d4', label: 'Cyan' },
  { id: 'sky', value: '#0ea5e9', label: 'Sky' },
] as const;
// Panel background color presets - add more colors here as needed
export const PANEL_BG_COLORS = [
  { id: 'dark', value: 'rgba(20, 20, 25, 0.8)', solid: '#14141a', label: 'Dark' },
  { id: 'darker', value: 'rgba(10, 10, 15, 0.85)', solid: '#0a0a0f', label: 'Darker' },
  { id: 'charcoal', value: 'rgba(30, 30, 35, 0.75)', solid: '#1e1e23', label: 'Charcoal' },
  { id: 'slate', value: 'rgba(40, 45, 55, 0.7)', solid: '#282d37', label: 'Slate' },
  // Row 2 - Placeholder colors (customize as needed)
  { id: 'midnight', value: 'rgba(15, 23, 42, 0.85)', solid: '#0f172a', label: 'Midnight' },
  { id: 'graphite', value: 'rgba(55, 55, 60, 0.75)', solid: '#37373c', label: 'Graphite' },
  { id: 'neutral', value: 'rgba(45, 45, 50, 0.8)', solid: '#2d2d32', label: 'Neutral' },
  { id: 'warm', value: 'rgba(40, 35, 30, 0.8)', solid: '#28231e', label: 'Warm' },
] as const;
// Canvas background color presets
export const CANVAS_BG_COLORS = [
  { id: 'black', value: '#000000', label: 'Black' },
  { id: 'dark-gray', value: '#2e2e2e', label: 'Dark Gray' }, // 18% gray (approx)
  { id: 'gray', value: '#808080', label: 'Gray' }, // 50% gray
  { id: 'white', value: '#ffffff', label: 'White' },
] as const;
export type AccentColorId = (typeof ACCENT_COLORS)[number]['id'];
export type PanelBgColorId = (typeof PANEL_BG_COLORS)[number]['id'];
export type CanvasBgColorId = (typeof CANVAS_BG_COLORS)[number]['id'];
export interface AppearanceSettings {
  accentColor: AccentColorId;
  panelBgColor: PanelBgColorId;
  canvasBgColor: CanvasBgColorId;
  enableBlur: boolean;
}
export interface TabletSettings {
  backend: 'wintab' | 'macnative' | 'pointerevent';
  backendMigratedToMacNativeAt: string | null;
  pollingRate: number;
  pressureCurve: 'linear' | 'soft' | 'hard' | 'scurve';
  pressureCurvePoints: PressureCurveControlPoint[];
  maxBrushSpeedPxPerMs: number;
  brushSpeedSmoothingSamples: number;
  pressureInputGuaranteesDab: boolean;
  autoStart: boolean;
}
/**
 * Render mode - controls which backend to use for brush rendering
 */
export type RenderMode = 'gpu' | 'cpu';
/**
 * GPU render scale mode - controls dynamic downsampling
 */
export type GPURenderScaleMode = 'auto' | 'off';
export interface CursorLodDebugSettings {
  lod0PathLenSoftLimit: number;
  lod1PathLenLimit: number;
  lod2PathLenLimit: number;
}
export type CursorLodPathLenLimitKey = keyof CursorLodDebugSettings;
export const DEFAULT_CURSOR_LOD_DEBUG_SETTINGS: CursorLodDebugSettings = {
  lod0PathLenSoftLimit: 160000,
  lod1PathLenLimit: 60000,
  lod2PathLenLimit: 8000,
};
export interface BrushSettings {
  renderMode: RenderMode;
  gpuRenderScaleMode: GPURenderScaleMode;
  forceDomCursorDebug: boolean;
  cursorLodDebug: CursorLodDebugSettings;
  splineHoldToEditDurationSec: number;
}
export type NewFileBackgroundPreset = 'transparent' | 'white' | 'black' | 'current-bg';
export type NewFileOrientation = 'portrait' | 'landscape';
export interface CustomSizePreset {
  id: string;
  name: string;
  width: number;
  height: number;
}
export interface NewFileLastUsedSettings {
  width: number;
  height: number;
  backgroundPreset: NewFileBackgroundPreset;
  presetId: string | null;
  orientation: NewFileOrientation;
}
export interface NewFileSettings {
  customSizePresets: CustomSizePreset[];
  lastUsed: NewFileLastUsedSettings;
}
export interface GeneralSettings {
  language: string;
  languageMode: LanguageMode;
  autosaveIntervalMinutes: number;
  enableContinuousWebDraftAutosave: boolean;
  webDraftAutosaveIntervalSeconds: number;
  openLastFileOnStartup: boolean;
  recentFiles: string[];
  selectionAutoFillEnabled: boolean;
  selectionAutoFillOpacity: number;
}
export type BrushPresetSelectionTool = 'brush' | 'eraser';
export interface BrushPresetSelectionByTool {
  brush: string | null;
  eraser: string | null;
}
export interface BrushLibrarySettings {
  selectedPresetByTool: BrushPresetSelectionByTool;
}
export interface BridgeSettings {
  port: number;
  enableConnection: boolean;
  websocketUrl: string;
}
interface PersistedSettings {
  appearance: AppearanceSettings;
  tablet: TabletSettings;
  brush: BrushSettings;
  newFile: NewFileSettings;
  general: GeneralSettings;
  quickExport: QuickExportSettings;
  brushLibrary: BrushLibrarySettings;
  bridge: BridgeSettings;
  aiGeneration: AiGenerationSettings;
}
interface SettingsState extends PersistedSettings {
  // Settings panel visibility
  isOpen: boolean;
  activeTab: string;
  // Loading state
  isLoaded: boolean;
  // Actions
  openSettings: () => void;
  closeSettings: () => void;
  syncSettingsPanelOpen: (open: boolean) => void;
  setActiveTab: (tab: string) => void;
  // Appearance actions
  setAccentColor: (color: AccentColorId) => void;
  setPanelBgColor: (color: PanelBgColorId) => void;
  setCanvasBgColor: (color: CanvasBgColorId) => void;
  setEnableBlur: (enabled: boolean) => void;
  // Tablet actions
  setTabletBackend: (backend: TabletSettings['backend']) => void;
  setPollingRate: (rate: number) => void;
  setPressureCurve: (curve: TabletSettings['pressureCurve']) => void;
  setPressureCurvePoints: (points: PressureCurveControlPoint[]) => void;
  setMaxBrushSpeedPxPerMs: (value: number) => void;
  setBrushSpeedSmoothingSamples: (value: number) => void;
  setPressureInputGuaranteesDab: (enabled: boolean) => void;
  setAutoStart: (enabled: boolean) => void;
  // Brush/Renderer actions
  setRenderMode: (mode: RenderMode) => void;
  setGpuRenderScaleMode: (mode: GPURenderScaleMode) => void;
  setForceDomCursorDebug: (enabled: boolean) => void;
  setCursorLodPathLenLimit: (key: CursorLodPathLenLimitKey, value: number) => void;
  resetCursorLodDebugDefaults: () => void;
  setSplineHoldToEditDurationSec: (seconds: number) => void;
  // New file preset actions
  addCustomSizePreset: (preset: { name: string; width: number; height: number }) => string;
  removeCustomSizePreset: (id: string) => void;
  setNewFileLastUsed: (lastUsed: NewFileLastUsedSettings) => void;
  // General actions
  setLanguage: (language: string) => void;
  setLanguageMode: (mode: LanguageMode) => void;
  setAutosaveIntervalMinutes: (minutes: number) => void;
  setEnableContinuousWebDraftAutosave: (enabled: boolean) => void;
  setWebDraftAutosaveIntervalSeconds: (seconds: number) => void;
  setOpenLastFileOnStartup: (enabled: boolean) => void;
  setSelectionAutoFillEnabled: (enabled: boolean) => void;
  setSelectionAutoFillOpacity: (opacity: number) => void;
  addRecentFile: (path: string) => void;
  setRecentFiles: (paths: string[]) => void;
  removeRecentFile: (path: string) => void;
  // Quick export actions
  setQuickExport: (patch: Partial<QuickExportSettings>) => void;
  setBrushLibrarySelectedPreset: (tool: BrushPresetSelectionTool, id: string | null) => void;
  setBrushLibrarySelection: (selection: BrushPresetSelectionByTool) => void;
  setBridge: (patch: Partial<BridgeSettings>) => void;
  setAiGeneration: (patch: Partial<AiGenerationSettings>) => void;
  setAiActiveProviderKind: (kind: ProviderKind) => void;
  setAiProviderConfig: (kind: ProviderKind, patch: Partial<AiProviderConfig>) => void;
  setAiCurrentProviderConfig: (patch: Partial<AiProviderConfig>) => void;
  setAiPresets: (presets: AiPromptPreset[]) => void;
  setAiMode: (mode: AiGenerationMode) => void;
  setAiResolution: (resolution: AiResolution) => void;
  setAiSelectionMode: (enabled: boolean) => void;
  setAiLastPrompt: (prompt: string) => void;
  setAiImg2ImgExport: (patch: Partial<AiImg2ImgExportSettings>) => void;
  setAiDebugEnabled: (enabled: boolean) => void;

  // Persistence
  _loadSettings: () => Promise<void>;
  _saveSettings: () => Promise<void>;
}

export const DEFAULT_NEW_FILE_SETTINGS: NewFileSettings = {
  customSizePresets: [],
  lastUsed: {
    width: 1920,
    height: 1080,
    backgroundPreset: 'white',
    presetId: 'device-1080p',
    orientation: 'landscape',
  },
};

export const DEFAULT_QUICK_EXPORT_SETTINGS: QuickExportSettings = {
  lastPath: '',
  lastFormat: 'png',
  maxSize: 0,
  transparentBackground: true,
  backgroundPreset: 'current-bg',
};

export const DEFAULT_BRIDGE_SETTINGS: BridgeSettings = {
  port: 30121,
  enableConnection: false,
  websocketUrl: 'ws://127.0.0.1:30122',
};

function resolvePlatformKind(): PlatformKind {
  return detectPlatformKind();
}

function resolveDefaultTabletBackend(): TabletSettings['backend'] {
  const platform = resolvePlatformKind();
  if (platform === 'windows') return 'wintab';
  if (platform === 'macos') return 'macnative';
  return 'pointerevent';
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

function normalizeTabletBackend(value: unknown): TabletSettings['backend'] {
  const parsedBackend = parseTabletBackend(value);
  const resolved = parsedBackend ?? resolveDefaultTabletBackend();

  const platform = resolvePlatformKind();
  if (platform === 'windows') {
    if (resolved === 'macnative') return 'wintab';
    return resolved;
  }
  if (platform === 'macos') {
    if (resolved === 'wintab') return 'macnative';
    return resolved;
  }

  return 'pointerevent';
}

function normalizeBackendMigrationMarker(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function normalizeTabletPressureCurve(value: unknown): TabletSettings['pressureCurve'] {
  if (value === 'soft' || value === 'hard' || value === 'scurve') return value;
  return 'linear';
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

  if (points.length < 2) return null;
  return points;
}

const MIN_MAX_BRUSH_SPEED_PX_PER_MS = 1;
const MAX_MAX_BRUSH_SPEED_PX_PER_MS = 100;
const DEFAULT_MAX_BRUSH_SPEED_PX_PER_MS = 30;

const MIN_BRUSH_SPEED_SMOOTHING_SAMPLES = 3;
const MAX_BRUSH_SPEED_SMOOTHING_SAMPLES = 100;
const DEFAULT_BRUSH_SPEED_SMOOTHING_SAMPLES = 3;

export const TABLET_MAX_BRUSH_SPEED_RANGE = {
  min: MIN_MAX_BRUSH_SPEED_PX_PER_MS,
  max: MAX_MAX_BRUSH_SPEED_PX_PER_MS,
} as const;

export const TABLET_BRUSH_SPEED_SMOOTHING_RANGE = {
  min: MIN_BRUSH_SPEED_SMOOTHING_SAMPLES,
  max: MAX_BRUSH_SPEED_SMOOTHING_SAMPLES,
} as const;

function clampTabletMaxBrushSpeedPxPerMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_BRUSH_SPEED_PX_PER_MS;
  return Math.max(
    MIN_MAX_BRUSH_SPEED_PX_PER_MS,
    Math.min(MAX_MAX_BRUSH_SPEED_PX_PER_MS, Math.round(value))
  );
}

function clampTabletBrushSpeedSmoothingSamples(value: number): number {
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

function cloneDefaultNewFileSettings(): NewFileSettings {
  return {
    customSizePresets: [...DEFAULT_NEW_FILE_SETTINGS.customSizePresets],
    lastUsed: { ...DEFAULT_NEW_FILE_SETTINGS.lastUsed },
  };
}

function mergeLoadedNewFileSettings(loadedNewFile: unknown): NewFileSettings {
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
  if (value === 'jpg' || value === 'webp') return value;
  return 'png';
}

function normalizeQuickExportBackgroundPreset(value: unknown): QuickExportBackgroundPreset {
  if (value === 'white' || value === 'black' || value === 'current-bg') {
    return value;
  }
  return 'current-bg';
}

function normalizePositiveDimension(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  return fallback;
}

function mergeLoadedQuickExportSettings(loadedQuickExport: unknown): QuickExportSettings {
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

function mergeLoadedBrushLibrarySettings(loadedBrushLibrary: unknown): BrushLibrarySettings {
  const defaults = defaultSettings.brushLibrary;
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

function normalizeBridgePort(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535) {
    return value;
  }
  return DEFAULT_BRIDGE_SETTINGS.port;
}

function mergeLoadedBridgeSettings(loadedBridge: unknown): BridgeSettings {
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

function clampAutosaveIntervalMinutes(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.max(1, Math.floor(value));
}

function clampWebDraftAutosaveIntervalSeconds(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.max(1, Math.floor(value));
}

function clampSelectionAutoFillOpacity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

const MAX_RECENT_FILES = 10;

function normalizeRecentFilePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

function normalizeRecentFiles(value: unknown): string[] {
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
  if (typeof value === 'boolean') return value;
  return fallback;
}

function normalizeLanguage(value: unknown): string {
  if (typeof value !== 'string') return 'en-US';
  const normalized = value.trim();
  if (normalized.length === 0) return 'en-US';
  return normalized;
}

function normalizeProviderKind(value: unknown, fallback: ProviderKind = 'gemini'): ProviderKind {
  if (typeof value !== 'string') return fallback;
  if (AI_PROVIDER_KINDS.includes(value as ProviderKind)) {
    return value as ProviderKind;
  }
  return fallback;
}

function normalizeAiResolution(value: unknown, fallback: AiResolution = '1K'): AiResolution {
  if (typeof value !== 'string') return fallback;
  if (AI_RESOLUTIONS.includes(value as AiResolution)) {
    return value as AiResolution;
  }
  return fallback;
}

function normalizeAiGenerationMode(
  value: unknown,
  fallback: AiGenerationMode = 'text2img'
): AiGenerationMode {
  if (typeof value !== 'string') return fallback;
  if (AI_GENERATION_MODES.includes(value as AiGenerationMode)) {
    return value as AiGenerationMode;
  }
  return fallback;
}

function clampAiImg2ImgMaxSize(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(
    AI_IMG2IMG_MAX_SIZE_RANGE.min,
    Math.min(AI_IMG2IMG_MAX_SIZE_RANGE.max, Math.round(value))
  );
}

function clampAiImg2ImgQuality(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(
    AI_IMG2IMG_QUALITY_RANGE.min,
    Math.min(AI_IMG2IMG_QUALITY_RANGE.max, Math.round(value))
  );
}

function clampAiPayloadSoftLimit(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(512_000, Math.min(16_000_000, Math.round(value)));
}

function normalizeAiImg2ImgExport(
  value: unknown,
  fallback: AiImg2ImgExportSettings = AI_DEFAULT_IMG2IMG_EXPORT_SETTINGS
): AiImg2ImgExportSettings {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<AiImg2ImgExportSettings>;
  return {
    maxSize: clampAiImg2ImgMaxSize(partial.maxSize, fallback.maxSize),
    quality: clampAiImg2ImgQuality(partial.quality, fallback.quality),
    payloadSoftLimitBytes: clampAiPayloadSoftLimit(
      partial.payloadSoftLimitBytes,
      fallback.payloadSoftLimitBytes
    ),
  };
}

function normalizeAiGenerationDebugSettings(
  value: unknown,
  fallback: AiGenerationDebugSettings = AI_DEFAULT_GENERATION_DEBUG_SETTINGS
): AiGenerationDebugSettings {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<AiGenerationDebugSettings>;
  return {
    enabled: normalizeBoolean(partial.enabled, fallback.enabled),
  };
}

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeAiProviderConfig(
  value: unknown,
  kind: ProviderKind,
  fallback: AiProviderConfig
): AiProviderConfig {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<AiProviderConfig>;
  return {
    apiKey: typeof partial.apiKey === 'string' ? partial.apiKey : fallback.apiKey,
    baseUrl: hasNonEmptyText(partial.baseUrl)
      ? String(partial.baseUrl).trim()
      : AI_PROVIDER_TEMPLATE_MAP[kind].baseUrl,
    model: hasNonEmptyText(partial.model)
      ? String(partial.model).trim()
      : AI_PROVIDER_TEMPLATE_MAP[kind].model,
  };
}

interface LegacyProviderCandidate {
  kind: ProviderKind;
  id: string | null;
  config: AiProviderConfig;
  rank: 0 | 1 | 2;
}

function normalizeLegacyProviderCandidate(
  value: unknown,
  index: number
): LegacyProviderCandidate | null {
  if (!value || typeof value !== 'object') return null;
  const partial = value as {
    id?: unknown;
    kind?: unknown;
    apiKey?: unknown;
    baseUrl?: unknown;
    model?: unknown;
  };
  const kind = normalizeProviderKind(partial.kind);
  const template = AI_PROVIDER_TEMPLATE_MAP[kind];
  const apiKey = typeof partial.apiKey === 'string' ? partial.apiKey : '';
  const hasApiKey = hasNonEmptyText(partial.apiKey);
  const hasBaseUrl = hasNonEmptyText(partial.baseUrl);
  const hasModel = hasNonEmptyText(partial.model);
  const rank: 0 | 1 | 2 =
    hasApiKey && hasBaseUrl && hasModel ? 2 : hasApiKey || hasBaseUrl || hasModel ? 1 : 0;
  return {
    kind,
    id:
      typeof partial.id === 'string' && partial.id.trim().length > 0
        ? partial.id.trim()
        : `legacy_provider_${kind}_${index}`,
    config: {
      apiKey,
      baseUrl: hasBaseUrl ? String(partial.baseUrl).trim() : template.baseUrl,
      model: hasModel ? String(partial.model).trim() : template.model,
    },
    rank,
  };
}

function buildMigratedProviderConfigs(
  legacyProviders: unknown[],
  fallback: Record<ProviderKind, AiProviderConfig>
): Record<ProviderKind, AiProviderConfig> {
  const bestByKind = new Map<ProviderKind, LegacyProviderCandidate>();

  legacyProviders.forEach((item, index) => {
    const candidate = normalizeLegacyProviderCandidate(item, index);
    if (!candidate) return;
    const current = bestByKind.get(candidate.kind);
    if (!current || candidate.rank > current.rank) {
      bestByKind.set(candidate.kind, candidate);
    }
  });

  const result = createDefaultProviderConfigs();
  AI_PROVIDER_KINDS.forEach((kind) => {
    const selected = bestByKind.get(kind);
    const fallbackConfig = fallback[kind] ?? result[kind];
    result[kind] = selected ? selected.config : { ...fallbackConfig };
  });
  return result;
}

function resolveLegacyActiveProviderKind(
  activeProviderId: unknown,
  legacyProviders: unknown[],
  fallback: ProviderKind
): ProviderKind {
  if (typeof activeProviderId !== 'string' || activeProviderId.trim().length === 0) {
    return fallback;
  }
  const match = legacyProviders
    .map((item, index) => normalizeLegacyProviderCandidate(item, index))
    .find(
      (provider): provider is LegacyProviderCandidate =>
        provider !== null && provider.id === activeProviderId
    );
  return match?.kind ?? fallback;
}

function normalizeAiPromptPreset(value: unknown, index: number): AiPromptPreset | null {
  if (!value || typeof value !== 'object') return null;
  const partial = value as Partial<AiPromptPreset>;
  const name =
    typeof partial.name === 'string' && partial.name.trim().length > 0 ? partial.name.trim() : null;
  const prompt = typeof partial.prompt === 'string' ? partial.prompt : '';
  if (!name) return null;
  const id =
    typeof partial.id === 'string' && partial.id.trim().length > 0
      ? partial.id.trim()
      : `legacy_ai_preset_${index}`;
  const updatedAt =
    typeof partial.updatedAt === 'string' && partial.updatedAt.trim().length > 0
      ? partial.updatedAt
      : new Date(0).toISOString();
  return {
    id,
    name,
    prompt,
    updatedAt,
  };
}

function cloneAiGenerationSettings(base: AiGenerationSettings): AiGenerationSettings {
  const providerConfigs = createDefaultProviderConfigs();
  AI_PROVIDER_KINDS.forEach((kind) => {
    providerConfigs[kind] = {
      ...base.providerConfigs[kind],
    };
  });
  return {
    activeProviderKind: base.activeProviderKind,
    providerConfigs,
    presets: base.presets.map((preset) => ({ ...preset })),
    lastPrompt: base.lastPrompt,
    lastMode: base.lastMode,
    selectionMode: base.selectionMode,
    resolution: base.resolution,
    img2imgExport: { ...base.img2imgExport },
    debug: { ...base.debug },
  };
}

function mergeLoadedAiGenerationSettings(
  loadedAiGeneration: unknown,
  fallback: AiGenerationSettings
): AiGenerationSettings {
  if (!loadedAiGeneration || typeof loadedAiGeneration !== 'object') {
    return cloneAiGenerationSettings(fallback);
  }
  const partial = loadedAiGeneration as Partial<
    AiGenerationSettings & {
      providers?: unknown[];
      activeProviderId?: unknown;
      lastRatio?: unknown;
      providerConfigs?: Record<string, unknown>;
    }
  >;

  const providerConfigs = createDefaultProviderConfigs();
  const loadedProviderConfigs = partial.providerConfigs;
  if (loadedProviderConfigs && typeof loadedProviderConfigs === 'object') {
    AI_PROVIDER_KINDS.forEach((kind) => {
      providerConfigs[kind] = normalizeAiProviderConfig(
        loadedProviderConfigs[kind],
        kind,
        fallback.providerConfigs[kind]
      );
    });
  } else {
    const legacyProviders = Array.isArray(partial.providers) ? partial.providers : [];
    const migrated = buildMigratedProviderConfigs(legacyProviders, fallback.providerConfigs);
    AI_PROVIDER_KINDS.forEach((kind) => {
      providerConfigs[kind] = migrated[kind];
    });
  }

  let activeProviderKind = normalizeProviderKind(
    partial.activeProviderKind,
    fallback.activeProviderKind
  );
  if (!(partial.providerConfigs && typeof partial.providerConfigs === 'object')) {
    activeProviderKind = resolveLegacyActiveProviderKind(
      partial.activeProviderId,
      Array.isArray(partial.providers) ? partial.providers : [],
      activeProviderKind
    );
  }

  const presetsRaw = Array.isArray(partial.presets) ? partial.presets : fallback.presets;
  const presets = presetsRaw
    .map((item, index) => normalizeAiPromptPreset(item, index))
    .filter((preset): preset is AiPromptPreset => preset !== null);
  return {
    activeProviderKind,
    providerConfigs,
    presets,
    lastPrompt: typeof partial.lastPrompt === 'string' ? partial.lastPrompt : fallback.lastPrompt,
    lastMode: normalizeAiGenerationMode(partial.lastMode, fallback.lastMode),
    selectionMode: normalizeBoolean(partial.selectionMode, fallback.selectionMode),
    resolution: normalizeAiResolution(partial.resolution, fallback.resolution),
    img2imgExport: normalizeAiImg2ImgExport(partial.img2imgExport, fallback.img2imgExport),
    debug: normalizeAiGenerationDebugSettings(partial.debug, fallback.debug),
  };
}

function isLegacyAiGenerationShape(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const partial = value as {
    activeProviderId?: unknown;
    providers?: unknown;
    lastRatio?: unknown;
    providerConfigs?: unknown;
  };
  if (Array.isArray(partial.providers)) return true;
  if (typeof partial.activeProviderId === 'string') return true;
  if (Object.prototype.hasOwnProperty.call(partial, 'lastRatio')) return true;
  return !partial.providerConfigs;
}

function buildRecentFilesWith(path: string, current: string[]): string[] {
  const normalizedPath = normalizeRecentFilePath(path);
  if (!normalizedPath) {
    return normalizeRecentFiles(current);
  }
  const next = [normalizedPath, ...current];
  return normalizeRecentFiles(next);
}

function buildRecentFilesWithout(path: string, current: string[]): string[] {
  const normalizedPath = normalizeRecentFilePath(path);
  if (!normalizedPath) {
    return normalizeRecentFiles(current);
  }
  const removeKey = normalizedPath.toLowerCase();
  const filtered = current.filter((item) => item.toLowerCase() !== removeKey);
  return normalizeRecentFiles(filtered);
}

const MIN_CURSOR_LOD_PATH_LEN_LIMIT = 512;
const MAX_CURSOR_LOD_PATH_LEN_LIMIT = 2_000_000;
const MIN_SPLINE_HOLD_TO_EDIT_DURATION_SEC = 0.1;
const MAX_SPLINE_HOLD_TO_EDIT_DURATION_SEC = 2;
const DEFAULT_SPLINE_HOLD_TO_EDIT_DURATION_SEC = 1;

function clampCursorLodPathLenLimit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(
    MIN_CURSOR_LOD_PATH_LEN_LIMIT,
    Math.min(MAX_CURSOR_LOD_PATH_LEN_LIMIT, Math.round(value))
  );
}

function normalizeCursorLodDebugSettings(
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

function clampSplineHoldToEditDurationSec(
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

// Default settings
const defaultSettings: PersistedSettings = {
  appearance: {
    accentColor: 'blue',
    panelBgColor: 'dark',
    canvasBgColor: 'dark-gray',
    enableBlur: true,
  },
  tablet: {
    backend: resolveDefaultTabletBackend(),
    backendMigratedToMacNativeAt: null,
    pollingRate: 200,
    pressureCurve: 'linear',
    pressureCurvePoints: getPressureCurvePresetPoints('linear'),
    maxBrushSpeedPxPerMs: DEFAULT_MAX_BRUSH_SPEED_PX_PER_MS,
    brushSpeedSmoothingSamples: DEFAULT_BRUSH_SPEED_SMOOTHING_SAMPLES,
    pressureInputGuaranteesDab: false,
    autoStart: true,
  },
  brush: {
    renderMode: 'gpu',
    gpuRenderScaleMode: 'off',
    forceDomCursorDebug: false,
    cursorLodDebug: { ...DEFAULT_CURSOR_LOD_DEBUG_SETTINGS },
    splineHoldToEditDurationSec: DEFAULT_SPLINE_HOLD_TO_EDIT_DURATION_SEC,
  },
  newFile: cloneDefaultNewFileSettings(),
  general: {
    language: 'en-US',
    languageMode: 'auto',
    autosaveIntervalMinutes: 10,
    enableContinuousWebDraftAutosave: true,
    webDraftAutosaveIntervalSeconds: 10,
    openLastFileOnStartup: true,
    recentFiles: [],
    selectionAutoFillEnabled: false,
    selectionAutoFillOpacity: 1,
  },
  quickExport: { ...DEFAULT_QUICK_EXPORT_SETTINGS },
  brushLibrary: {
    selectedPresetByTool: {
      brush: null,
      eraser: null,
    },
  },
  bridge: { ...DEFAULT_BRIDGE_SETTINGS },
  aiGeneration: cloneAiGenerationSettings(DEFAULT_AI_GENERATION_SETTINGS),
};

function createCustomSizePresetId(): string {
  return `custom_size_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// Apply CSS variables based on settings
function applyAppearanceSettings(appearance: AppearanceSettings): void {
  const root = document.documentElement;

  // Find accent color
  const accent = ACCENT_COLORS.find((c) => c.id === appearance.accentColor);
  if (accent) {
    root.style.setProperty('--primary', accent.value);
    root.style.setProperty('--accent', accent.value);
    // Generate hover/active variants
    root.style.setProperty('--primary-hover', adjustBrightness(accent.value, 15));
    root.style.setProperty('--primary-active', adjustBrightness(accent.value, -15));
    root.style.setProperty('--primary-bg', hexToRgba(accent.value, 0.2));
    root.style.setProperty('--primary-border', hexToRgba(accent.value, 0.4));
  }

  // Find panel background
  const panelBg = PANEL_BG_COLORS.find((c) => c.id === appearance.panelBgColor);
  if (panelBg) {
    if (appearance.enableBlur) {
      root.style.setProperty('--mica-bg', panelBg.value);
      root.style.setProperty('--mica-blur', 'blur(20px) saturate(120%)');
    } else {
      root.style.setProperty('--mica-bg', panelBg.solid);
      root.style.setProperty('--mica-blur', 'none');
    }
    root.style.setProperty('--mica-bg-solid', panelBg.solid);
  }

  // Find canvas background
  const canvasBg = CANVAS_BG_COLORS.find((c) => c.id === appearance.canvasBgColor);
  if (canvasBg) {
    root.style.setProperty('--app-bg', canvasBg.value);
  }
}

// Helper: Adjust hex color brightness
function adjustBrightness(hex: string, percent: number): string {
  const num = parseInt(hex.replace('#', ''), 16);
  const amt = Math.round(2.55 * percent);
  const R = Math.min(255, Math.max(0, (num >> 16) + amt));
  const G = Math.min(255, Math.max(0, ((num >> 8) & 0x00ff) + amt));
  const B = Math.min(255, Math.max(0, (num & 0x0000ff) + amt));
  return `#${((1 << 24) | (R << 16) | (G << 8) | B).toString(16).slice(1)}`;
}

// Helper: Convert hex to rgba
function hexToRgba(hex: string, alpha: number): string {
  const num = parseInt(hex.replace('#', ''), 16);
  const R = (num >> 16) & 0xff;
  const G = (num >> 8) & 0xff;
  const B = num & 0xff;
  return `rgba(${R}, ${G}, ${B}, ${alpha})`;
}

// Debounce save to avoid too frequent writes
let saveTimeout: ReturnType<typeof setTimeout> | null = null;
function debouncedSave(saveFn: () => Promise<void>): void {
  if (saveTimeout) {
    clearTimeout(saveTimeout);
  }
  saveTimeout = setTimeout(() => {
    saveFn();
    saveTimeout = null;
  }, 500);
}

export const useSettingsStore = create<SettingsState>()(
  immer((set, get) => ({
    // Initial state
    isOpen: false,
    activeTab: 'appearance',
    isLoaded: false,

    ...defaultSettings,

    // Panel actions
    openSettings: () => {
      set((state) => {
        state.isOpen = true;
      });
      usePanelStore.getState().openPanel('settings-panel');
    },
    closeSettings: () => {
      set((state) => {
        state.isOpen = false;
      });
      usePanelStore.getState().closePanel('settings-panel');
    },
    syncSettingsPanelOpen: (open) => {
      set((state) => {
        if (state.isOpen === open) return;
        state.isOpen = open;
      });
    },
    setActiveTab: (tab) => set({ activeTab: tab }),

    // Appearance actions
    setAccentColor: (color) => {
      set((state) => {
        state.appearance.accentColor = color;
      });
      applyAppearanceSettings(get().appearance);
      debouncedSave(() => get()._saveSettings());
    },

    setPanelBgColor: (color) => {
      set((state) => {
        state.appearance.panelBgColor = color;
      });
      applyAppearanceSettings(get().appearance);
      debouncedSave(() => get()._saveSettings());
    },

    setCanvasBgColor: (color) => {
      set((state) => {
        state.appearance.canvasBgColor = color;
      });
      applyAppearanceSettings(get().appearance);
      debouncedSave(() => get()._saveSettings());
    },

    setEnableBlur: (enabled) => {
      set((state) => {
        state.appearance.enableBlur = enabled;
      });
      applyAppearanceSettings(get().appearance);
      debouncedSave(() => get()._saveSettings());
    },

    // Tablet actions
    setTabletBackend: (backend) => {
      set((state) => {
        state.tablet.backend = normalizeTabletBackend(backend);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setPollingRate: (rate) => {
      set((state) => {
        state.tablet.pollingRate = rate;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setPressureCurve: (curve) => {
      set((state) => {
        state.tablet.pressureCurve = normalizeTabletPressureCurve(curve);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setPressureCurvePoints: (points) => {
      set((state) => {
        state.tablet.pressureCurvePoints = normalizePressureCurvePoints(points);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setMaxBrushSpeedPxPerMs: (value) => {
      set((state) => {
        state.tablet.maxBrushSpeedPxPerMs = clampTabletMaxBrushSpeedPxPerMs(value);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setBrushSpeedSmoothingSamples: (value) => {
      set((state) => {
        state.tablet.brushSpeedSmoothingSamples = clampTabletBrushSpeedSmoothingSamples(value);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setPressureInputGuaranteesDab: (enabled) => {
      set((state) => {
        state.tablet.pressureInputGuaranteesDab = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAutoStart: (enabled) => {
      set((state) => {
        state.tablet.autoStart = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    // Brush/Renderer actions
    setRenderMode: (mode) => {
      set((state) => {
        state.brush.renderMode = mode;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setGpuRenderScaleMode: (mode) => {
      set((state) => {
        state.brush.gpuRenderScaleMode = mode;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setForceDomCursorDebug: (enabled) => {
      set((state) => {
        state.brush.forceDomCursorDebug = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setCursorLodPathLenLimit: (key, value) => {
      set((state) => {
        const fallback = state.brush.cursorLodDebug[key];
        state.brush.cursorLodDebug[key] = clampCursorLodPathLenLimit(value, fallback);
      });
      debouncedSave(() => get()._saveSettings());
    },

    resetCursorLodDebugDefaults: () => {
      set((state) => {
        state.brush.cursorLodDebug = { ...DEFAULT_CURSOR_LOD_DEBUG_SETTINGS };
      });
      debouncedSave(() => get()._saveSettings());
    },

    setSplineHoldToEditDurationSec: (seconds) => {
      set((state) => {
        state.brush.splineHoldToEditDurationSec = clampSplineHoldToEditDurationSec(
          seconds,
          state.brush.splineHoldToEditDurationSec
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    addCustomSizePreset: ({ name, width, height }) => {
      const id = createCustomSizePresetId();
      set((state) => {
        state.newFile.customSizePresets.push({
          id,
          name,
          width,
          height,
        });
      });
      debouncedSave(() => get()._saveSettings());
      return id;
    },

    removeCustomSizePreset: (id) => {
      set((state) => {
        state.newFile.customSizePresets = state.newFile.customSizePresets.filter(
          (preset) => preset.id !== id
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setNewFileLastUsed: (lastUsed) => {
      set((state) => {
        state.newFile.lastUsed = lastUsed;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setLanguage: (language) => {
      const normalized = normalizeLanguage(language);
      set((state) => {
        state.general.language = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setLanguageMode: (mode) => {
      const normalized = normalizeLanguageMode(mode);
      set((state) => {
        state.general.languageMode = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAutosaveIntervalMinutes: (minutes) => {
      const normalized = clampAutosaveIntervalMinutes(minutes);
      set((state) => {
        state.general.autosaveIntervalMinutes = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setEnableContinuousWebDraftAutosave: (enabled) => {
      set((state) => {
        state.general.enableContinuousWebDraftAutosave = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setWebDraftAutosaveIntervalSeconds: (seconds) => {
      const normalized = clampWebDraftAutosaveIntervalSeconds(seconds);
      set((state) => {
        state.general.webDraftAutosaveIntervalSeconds = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setOpenLastFileOnStartup: (enabled) => {
      set((state) => {
        state.general.openLastFileOnStartup = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setSelectionAutoFillEnabled: (enabled) => {
      set((state) => {
        state.general.selectionAutoFillEnabled = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setSelectionAutoFillOpacity: (opacity) => {
      const normalized = clampSelectionAutoFillOpacity(opacity);
      set((state) => {
        state.general.selectionAutoFillOpacity = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    addRecentFile: (path) => {
      set((state) => {
        state.general.recentFiles = buildRecentFilesWith(path, state.general.recentFiles);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setRecentFiles: (paths) => {
      const normalized = normalizeRecentFiles(paths);
      set((state) => {
        state.general.recentFiles = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    removeRecentFile: (path) => {
      set((state) => {
        state.general.recentFiles = buildRecentFilesWithout(path, state.general.recentFiles);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setQuickExport: (patch) => {
      set((state) => {
        state.quickExport = { ...state.quickExport, ...patch };
      });
      debouncedSave(() => get()._saveSettings());
    },

    setBrushLibrarySelectedPreset: (tool, id) => {
      set((state) => {
        state.brushLibrary.selectedPresetByTool[tool] = id;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setBrushLibrarySelection: (selection) => {
      set((state) => {
        state.brushLibrary.selectedPresetByTool = {
          brush: normalizePresetId(selection.brush),
          eraser: normalizePresetId(selection.eraser),
        };
      });
      debouncedSave(() => get()._saveSettings());
    },

    setBridge: (patch) => {
      set((state) => {
        state.bridge = {
          port: patch.port === undefined ? state.bridge.port : normalizeBridgePort(patch.port),
          enableConnection:
            patch.enableConnection === undefined
              ? state.bridge.enableConnection
              : patch.enableConnection,
          websocketUrl:
            patch.websocketUrl === undefined
              ? state.bridge.websocketUrl
              : patch.websocketUrl.trim() || DEFAULT_BRIDGE_SETTINGS.websocketUrl,
        };
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiGeneration: (patch) => {
      set((state) => {
        state.aiGeneration = mergeLoadedAiGenerationSettings(
          {
            ...state.aiGeneration,
            ...patch,
          },
          state.aiGeneration
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiActiveProviderKind: (kind) => {
      set((state) => {
        state.aiGeneration.activeProviderKind = normalizeProviderKind(
          kind,
          state.aiGeneration.activeProviderKind
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiProviderConfig: (kind, patch) => {
      set((state) => {
        const normalizedKind = normalizeProviderKind(kind, state.aiGeneration.activeProviderKind);
        const current = state.aiGeneration.providerConfigs[normalizedKind];
        const next = normalizeAiProviderConfig(
          {
            ...current,
            ...patch,
          },
          normalizedKind,
          current
        );
        state.aiGeneration.providerConfigs[normalizedKind] = next;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiCurrentProviderConfig: (patch) => {
      set((state) => {
        const kind = state.aiGeneration.activeProviderKind;
        const current = state.aiGeneration.providerConfigs[kind];
        const next = normalizeAiProviderConfig(
          {
            ...current,
            ...patch,
          },
          kind,
          current
        );
        state.aiGeneration.providerConfigs[kind] = next;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiPresets: (presets) => {
      set((state) => {
        state.aiGeneration = mergeLoadedAiGenerationSettings(
          {
            ...state.aiGeneration,
            presets,
          },
          state.aiGeneration
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiMode: (mode) => {
      set((state) => {
        state.aiGeneration.lastMode = normalizeAiGenerationMode(mode, state.aiGeneration.lastMode);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiResolution: (resolution) => {
      set((state) => {
        state.aiGeneration.resolution = normalizeAiResolution(
          resolution,
          state.aiGeneration.resolution
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiSelectionMode: (enabled) => {
      set((state) => {
        state.aiGeneration.selectionMode = enabled;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiLastPrompt: (prompt) => {
      set((state) => {
        state.aiGeneration.lastPrompt = prompt;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiImg2ImgExport: (patch) => {
      set((state) => {
        state.aiGeneration.img2imgExport = normalizeAiImg2ImgExport(
          {
            ...state.aiGeneration.img2imgExport,
            ...patch,
          },
          state.aiGeneration.img2imgExport
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiDebugEnabled: (enabled) => {
      set((state) => {
        state.aiGeneration.debug = normalizeAiGenerationDebugSettings(
          {
            ...state.aiGeneration.debug,
            enabled,
          },
          state.aiGeneration.debug
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    // Load settings from file
    _loadSettings: async () => {
      try {
        const fileExists = await exists(SETTINGS_FILE, { baseDir: BaseDirectory.AppConfig });

        if (fileExists) {
          const content = await readTextFile(SETTINGS_FILE, { baseDir: BaseDirectory.AppConfig });
          const loaded = JSON.parse(content) as Partial<PersistedSettings>;
          let needsSaveAfterMigration = false;
          if (isLegacyAiGenerationShape((loaded as Partial<PersistedSettings>).aiGeneration)) {
            needsSaveAfterMigration = true;
          }

          set((state) => {
            // Merge with defaults to handle missing fields
            if (loaded.appearance) {
              state.appearance = { ...defaultSettings.appearance, ...loaded.appearance };
            }
            if (loaded.tablet) {
              const rawTablet = loaded.tablet as Partial<TabletSettings> & {
                backpressureMode?: unknown;
              };
              const { backpressureMode: legacyBackpressureMode, ...loadedTabletWithoutLegacyKey } =
                rawTablet;
              const mergedTablet = {
                ...defaultSettings.tablet,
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
              if (hasLegacyAutoBackend || shouldMigrateToMacNative) {
                needsSaveAfterMigration = true;
              }
              const normalizedPressureCurve = normalizeTabletPressureCurve(
                mergedTablet.pressureCurve
              );
              const pressureCurvePoints = normalizeTabletPressureCurvePoints(
                mergedTablet.pressureCurvePoints,
                normalizedPressureCurve
              );
              if (legacyBackpressureMode !== undefined) {
                needsSaveAfterMigration = true;
              }
              state.tablet = {
                ...mergedTablet,
                backend: normalizedBackend,
                backendMigratedToMacNativeAt,
                pressureCurve: normalizedPressureCurve,
                pressureCurvePoints,
                maxBrushSpeedPxPerMs: clampTabletMaxBrushSpeedPxPerMs(
                  mergedTablet.maxBrushSpeedPxPerMs
                ),
                brushSpeedSmoothingSamples: clampTabletBrushSpeedSmoothingSamples(
                  mergedTablet.brushSpeedSmoothingSamples
                ),
                pressureInputGuaranteesDab: normalizeBoolean(
                  mergedTablet.pressureInputGuaranteesDab,
                  defaultSettings.tablet.pressureInputGuaranteesDab
                ),
              };
            }
            if (loaded.brush) {
              state.brush = {
                renderMode: loaded.brush.renderMode ?? defaultSettings.brush.renderMode,
                gpuRenderScaleMode:
                  loaded.brush.gpuRenderScaleMode ?? defaultSettings.brush.gpuRenderScaleMode,
                forceDomCursorDebug: normalizeBoolean(
                  loaded.brush.forceDomCursorDebug,
                  defaultSettings.brush.forceDomCursorDebug
                ),
                cursorLodDebug: normalizeCursorLodDebugSettings(
                  loaded.brush.cursorLodDebug,
                  defaultSettings.brush.cursorLodDebug
                ),
                splineHoldToEditDurationSec: clampSplineHoldToEditDurationSec(
                  Number(loaded.brush.splineHoldToEditDurationSec),
                  defaultSettings.brush.splineHoldToEditDurationSec
                ),
              };
            }
            state.newFile = mergeLoadedNewFileSettings(loaded.newFile);
            if (loaded.general) {
              state.general = {
                ...defaultSettings.general,
                ...loaded.general,
                language: normalizeLanguage(
                  loaded.general.language ?? defaultSettings.general.language
                ),
                languageMode: normalizeLanguageMode(
                  loaded.general.languageMode,
                  typeof loaded.general.language === 'string'
                    ? 'manual'
                    : defaultSettings.general.languageMode
                ),
                autosaveIntervalMinutes: clampAutosaveIntervalMinutes(
                  loaded.general.autosaveIntervalMinutes ??
                    defaultSettings.general.autosaveIntervalMinutes
                ),
                enableContinuousWebDraftAutosave: normalizeBoolean(
                  loaded.general.enableContinuousWebDraftAutosave,
                  defaultSettings.general.enableContinuousWebDraftAutosave
                ),
                webDraftAutosaveIntervalSeconds: clampWebDraftAutosaveIntervalSeconds(
                  loaded.general.webDraftAutosaveIntervalSeconds ??
                    defaultSettings.general.webDraftAutosaveIntervalSeconds
                ),
                openLastFileOnStartup: normalizeBoolean(
                  loaded.general.openLastFileOnStartup,
                  defaultSettings.general.openLastFileOnStartup
                ),
                recentFiles: normalizeRecentFiles(loaded.general.recentFiles),
                selectionAutoFillEnabled: normalizeBoolean(
                  loaded.general.selectionAutoFillEnabled,
                  defaultSettings.general.selectionAutoFillEnabled
                ),
                selectionAutoFillOpacity: clampSelectionAutoFillOpacity(
                  loaded.general.selectionAutoFillOpacity ??
                    defaultSettings.general.selectionAutoFillOpacity
                ),
              };
            } else {
              state.general = { ...defaultSettings.general };
            }
            state.quickExport = mergeLoadedQuickExportSettings(
              (loaded as Partial<PersistedSettings>).quickExport
            );
            state.brushLibrary = mergeLoadedBrushLibrarySettings(
              (loaded as Partial<PersistedSettings>).brushLibrary
            );
            state.bridge = mergeLoadedBridgeSettings((loaded as Partial<PersistedSettings>).bridge);
            state.aiGeneration = mergeLoadedAiGenerationSettings(
              (loaded as Partial<PersistedSettings>).aiGeneration,
              defaultSettings.aiGeneration
            );
            state.isLoaded = true;
          });

          if (needsSaveAfterMigration) {
            await get()._saveSettings();
          }
        } else {
          // No settings file, use defaults and save
          set({ isLoaded: true });
          await get()._saveSettings();
        }
      } catch {
        // Load failed - use defaults (non-critical, app works fine with defaults)
        set({ isLoaded: true });
      }

      // Apply appearance after loading
      applyAppearanceSettings(get().appearance);
    },

    // Save settings to file
    _saveSettings: async () => {
      try {
        // Ensure AppConfig directory exists
        await mkdir('', { baseDir: BaseDirectory.AppConfig, recursive: true });

        const state = get();
        const data: PersistedSettings = {
          appearance: state.appearance,
          tablet: state.tablet,
          brush: state.brush,
          newFile: state.newFile,
          general: state.general,
          quickExport: state.quickExport,
          brushLibrary: state.brushLibrary,
          bridge: state.bridge,
          aiGeneration: state.aiGeneration,
        };

        await writeTextFile(SETTINGS_FILE, JSON.stringify(data, null, 2), {
          baseDir: BaseDirectory.AppConfig,
        });
      } catch {
        // Settings save failed - silent failure, non-critical operation
      }
    },
  }))
);

// Initialize settings on load
export async function initializeSettings(): Promise<void> {
  if (useSettingsStore.getState().isLoaded) {
    return;
  }
  await useSettingsStore.getState()._loadSettings();
}

export async function persistSettingsNow(): Promise<void> {
  await useSettingsStore.getState()._saveSettings();
}
