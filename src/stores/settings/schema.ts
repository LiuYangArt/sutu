import type { QuickExportSettings } from '@/utils/quickExport';
import type { PressureCurveControlPoint } from '@/utils/pressureCurve';
import type { LanguageMode } from '@/i18n/localePreference';
import type { ToolTextureId } from '@/stores/toolTextures';
import type {
  AiGenerationMode,
  AiGenerationSettings,
  AiImg2ImgExportSettings,
  AiPromptPreset,
  AiProviderConfig,
  AiResolution,
  ProviderKind,
} from '@/types/ai';

export const ACCENT_COLORS = [
  { id: 'blue', value: '#137fec', label: 'Blue' },
  { id: 'purple', value: '#8b5cf6', label: 'Purple' },
  { id: 'pink', value: '#ec4899', label: 'Pink' },
  { id: 'red', value: '#ef4444', label: 'Red' },
  { id: 'orange', value: '#f97316', label: 'Orange' },
  { id: 'yellow', value: '#eab308', label: 'Yellow' },
  { id: 'green', value: '#22c55e', label: 'Green' },
  { id: 'teal', value: '#14b8a6', label: 'Teal' },
  { id: 'indigo', value: '#6366f1', label: 'Indigo' },
  { id: 'violet', value: '#a855f7', label: 'Violet' },
  { id: 'rose', value: '#f43f5e', label: 'Rose' },
  { id: 'amber', value: '#f59e0b', label: 'Amber' },
  { id: 'lime', value: '#84cc16', label: 'Lime' },
  { id: 'emerald', value: '#10b981', label: 'Emerald' },
  { id: 'cyan', value: '#06b6d4', label: 'Cyan' },
  { id: 'sky', value: '#0ea5e9', label: 'Sky' },
] as const;

export const PANEL_BG_COLORS = [
  { id: 'dark', value: 'rgba(20, 20, 25, 0.8)', solid: '#14141a', label: 'Dark' },
  { id: 'darker', value: 'rgba(10, 10, 15, 0.85)', solid: '#0a0a0f', label: 'Darker' },
  { id: 'charcoal', value: 'rgba(30, 30, 35, 0.75)', solid: '#1e1e23', label: 'Charcoal' },
  { id: 'slate', value: 'rgba(40, 45, 55, 0.7)', solid: '#282d37', label: 'Slate' },
  { id: 'midnight', value: 'rgba(15, 23, 42, 0.85)', solid: '#0f172a', label: 'Midnight' },
  { id: 'graphite', value: 'rgba(55, 55, 60, 0.75)', solid: '#37373c', label: 'Graphite' },
  { id: 'neutral', value: 'rgba(45, 45, 50, 0.8)', solid: '#2d2d32', label: 'Neutral' },
  { id: 'warm', value: 'rgba(40, 35, 30, 0.8)', solid: '#28231e', label: 'Warm' },
] as const;

export const CANVAS_BG_COLORS = [
  { id: 'black', value: '#000000', label: 'Black' },
  { id: 'dark-gray', value: '#2e2e2e', label: 'Dark Gray' },
  { id: 'gray', value: '#808080', label: 'Gray' },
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

export type RenderMode = 'gpu' | 'cpu';
export type GPURenderScaleMode = 'auto' | 'off';

export interface CursorLodDebugSettings {
  lod0PathLenSoftLimit: number;
  lod1PathLenLimit: number;
  lod2PathLenLimit: number;
}

export type CursorLodPathLenLimitKey = keyof CursorLodDebugSettings;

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
  desktopWorkspaceCheckpointLimit: number;
  enableSutuInternalCheckpoints: boolean;
  enableContinuousWebDraftAutosave: boolean;
  webDraftAutosaveIntervalSeconds: number;
  openLastFileOnStartup: boolean;
  recentFiles: string[];
  selectionAutoFillEnabled: boolean;
  selectionAutoFillOpacity: number;
  selectionFeatherRadiusPx: number;
  lassoResultMode: LassoResultMode;
  textureLassoTextureId: ToolTextureId;
  textureLassoSize: number;
  textureLassoJitter: number;
  textureLassoColorStroke: number;
  textureLassoOpacity: number;
  textureLassoConstrainToLasso: boolean;
}

export type LassoResultMode = 'selection' | 'solid';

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

export interface PersistedSettings {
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

export interface SettingsState extends PersistedSettings {
  isOpen: boolean;
  activeTab: string;
  isLoaded: boolean;
  openSettings: () => void;
  closeSettings: () => void;
  syncSettingsPanelOpen: (open: boolean) => void;
  setActiveTab: (tab: string) => void;
  setAccentColor: (color: AccentColorId) => void;
  setPanelBgColor: (color: PanelBgColorId) => void;
  setCanvasBgColor: (color: CanvasBgColorId) => void;
  setEnableBlur: (enabled: boolean) => void;
  setTabletBackend: (backend: TabletSettings['backend']) => void;
  setPollingRate: (rate: number) => void;
  setPressureCurve: (curve: TabletSettings['pressureCurve']) => void;
  setPressureCurvePoints: (points: PressureCurveControlPoint[]) => void;
  setMaxBrushSpeedPxPerMs: (value: number) => void;
  setBrushSpeedSmoothingSamples: (value: number) => void;
  setPressureInputGuaranteesDab: (enabled: boolean) => void;
  setAutoStart: (enabled: boolean) => void;
  setRenderMode: (mode: RenderMode) => void;
  setGpuRenderScaleMode: (mode: GPURenderScaleMode) => void;
  setForceDomCursorDebug: (enabled: boolean) => void;
  setCursorLodPathLenLimit: (key: CursorLodPathLenLimitKey, value: number) => void;
  resetCursorLodDebugDefaults: () => void;
  setSplineHoldToEditDurationSec: (seconds: number) => void;
  addCustomSizePreset: (preset: { name: string; width: number; height: number }) => string;
  removeCustomSizePreset: (id: string) => void;
  setNewFileLastUsed: (lastUsed: NewFileLastUsedSettings) => void;
  setLanguage: (language: string) => void;
  setLanguageMode: (mode: LanguageMode) => void;
  setAutosaveIntervalMinutes: (minutes: number) => void;
  setDesktopWorkspaceCheckpointLimit: (count: number) => void;
  setEnableSutuInternalCheckpoints: (enabled: boolean) => void;
  setEnableContinuousWebDraftAutosave: (enabled: boolean) => void;
  setWebDraftAutosaveIntervalSeconds: (seconds: number) => void;
  setOpenLastFileOnStartup: (enabled: boolean) => void;
  setSelectionAutoFillEnabled: (enabled: boolean) => void;
  setSelectionAutoFillOpacity: (opacity: number) => void;
  setSelectionFeatherRadiusPx: (radiusPx: number) => void;
  setLassoResultMode: (mode: LassoResultMode) => void;
  setTextureLassoTextureId: (id: ToolTextureId) => void;
  setTextureLassoSize: (size: number) => void;
  setTextureLassoJitter: (jitter: number) => void;
  setTextureLassoColorStroke: (colorStroke: number) => void;
  setTextureLassoOpacity: (opacity: number) => void;
  setTextureLassoConstrainToLasso: (enabled: boolean) => void;
  addRecentFile: (path: string) => void;
  setRecentFiles: (paths: string[]) => void;
  removeRecentFile: (path: string) => void;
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
  _loadSettings: () => Promise<void>;
  _saveSettings: () => Promise<void>;
}
