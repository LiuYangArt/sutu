import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import { BaseDirectory, exists, mkdir, readTextFile, writeTextFile } from '@/platform/adapter';
import { normalizePressureCurvePoints } from '@/utils/pressureCurve';
import { usePanelStore } from '@/stores/panel';
import { normalizeLanguageMode } from '@/i18n/localePreference';
import { applyAppearanceSettings } from '@/stores/settings/appearance';
import {
  DEFAULT_BRIDGE_SETTINGS,
  DEFAULT_CURSOR_LOD_DEBUG_SETTINGS,
  DEFAULT_NEW_FILE_SETTINGS,
  DEFAULT_QUICK_EXPORT_SETTINGS,
  TABLET_BRUSH_SPEED_SMOOTHING_RANGE,
  TABLET_MAX_BRUSH_SPEED_RANGE,
  createCustomSizePresetId,
  createDefaultPersistedSettings,
} from '@/stores/settings/defaults';
import {
  buildRecentFilesWith,
  buildRecentFilesWithout,
  clampAutosaveIntervalMinutes,
  clampDesktopWorkspaceCheckpointLimit,
  clampSelectionAutoFillOpacity,
  clampSelectionFeatherRadiusPx,
  clampTextureLassoSize,
  normalizeLassoResultMode,
  clampSplineHoldToEditDurationSec,
  clampTabletBrushSpeedSmoothingSamples,
  clampTabletMaxBrushSpeedPxPerMs,
  clampWebDraftAutosaveIntervalSeconds,
  mergeLoadedSettings,
  mergeLoadedAiGenerationSettings,
  normalizeAiGenerationDebugSettings,
  normalizeAiGenerationMode,
  normalizeAiImg2ImgExport,
  normalizeAiProviderConfig,
  normalizeAiResolution,
  normalizeBridgePort,
  normalizeCursorLodDebugSettings,
  normalizeLanguage,
  normalizeTextureLassoTextureId,
  normalizeProviderKind,
  normalizeRecentFiles,
  normalizeTabletBackend,
  normalizeTabletPressureCurve,
} from '@/stores/settings/normalizers';
export {
  ACCENT_COLORS,
  CANVAS_BG_COLORS,
  PANEL_BG_COLORS,
  type AccentColorId,
  type AppearanceSettings,
  type BridgeSettings,
  type BrushLibrarySettings,
  type BrushPresetSelectionByTool,
  type BrushPresetSelectionTool,
  type BrushSettings,
  type CanvasBgColorId,
  type CursorLodDebugSettings,
  type CursorLodPathLenLimitKey,
  type CustomSizePreset,
  type GeneralSettings,
  type GPURenderScaleMode,
  type NewFileBackgroundPreset,
  type NewFileLastUsedSettings,
  type NewFileOrientation,
  type NewFileSettings,
  type PanelBgColorId,
  type PersistedSettings,
  type RenderMode,
  type SettingsState,
  type TabletSettings,
} from '@/stores/settings/schema';

import type {
  BrushPresetSelectionTool,
  NewFileLastUsedSettings,
  PersistedSettings,
  SettingsState,
} from '@/stores/settings/schema';

const SETTINGS_FILE = 'settings.json';
const defaultSettings = createDefaultPersistedSettings();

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
    isOpen: false,
    activeTab: 'appearance',
    isLoaded: false,
    ...defaultSettings,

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
        state.brush.cursorLodDebug[key] = normalizeCursorLodDebugSettings(
          { [key]: value },
          state.brush.cursorLodDebug
        )[key];
        if (state.brush.cursorLodDebug[key] === undefined) {
          state.brush.cursorLodDebug[key] = fallback;
        }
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
        state.newFile.customSizePresets.push({ id, name, width, height });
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

    setNewFileLastUsed: (lastUsed: NewFileLastUsedSettings) => {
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

    setDesktopWorkspaceCheckpointLimit: (count) => {
      const normalized = clampDesktopWorkspaceCheckpointLimit(count);
      set((state) => {
        state.general.desktopWorkspaceCheckpointLimit = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setEnableSutuInternalCheckpoints: (enabled) => {
      set((state) => {
        state.general.enableSutuInternalCheckpoints = enabled;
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

    setSelectionFeatherRadiusPx: (radiusPx) => {
      const normalized = clampSelectionFeatherRadiusPx(radiusPx);
      set((state) => {
        state.general.selectionFeatherRadiusPx = normalized;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setLassoResultMode: (mode) => {
      set((state) => {
        state.general.lassoResultMode = normalizeLassoResultMode(mode);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setTextureLassoTextureId: (id) => {
      set((state) => {
        state.general.textureLassoTextureId = normalizeTextureLassoTextureId(id);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setTextureLassoSize: (size) => {
      set((state) => {
        state.general.textureLassoSize = clampTextureLassoSize(size);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setTextureLassoJitter: (jitter) => {
      set((state) => {
        state.general.textureLassoJitter = clampSelectionAutoFillOpacity(jitter);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setTextureLassoColorStroke: (colorStroke) => {
      set((state) => {
        state.general.textureLassoColorStroke = clampSelectionAutoFillOpacity(colorStroke);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setTextureLassoOpacity: (opacity) => {
      set((state) => {
        state.general.textureLassoOpacity = clampSelectionAutoFillOpacity(opacity);
      });
      debouncedSave(() => get()._saveSettings());
    },

    setTextureLassoConstrainToLasso: (enabled) => {
      set((state) => {
        state.general.textureLassoConstrainToLasso = enabled;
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

    setBrushLibrarySelectedPreset: (tool: BrushPresetSelectionTool, id: string | null) => {
      set((state) => {
        state.brushLibrary.selectedPresetByTool[tool] = id;
      });
      debouncedSave(() => get()._saveSettings());
    },

    setBrushLibrarySelection: (selection) => {
      set((state) => {
        state.brushLibrary.selectedPresetByTool = {
          brush: selection.brush?.trim() || null,
          eraser: selection.eraser?.trim() || null,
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
          { ...state.aiGeneration, ...patch },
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
        state.aiGeneration.providerConfigs[normalizedKind] = normalizeAiProviderConfig(
          { ...current, ...patch },
          normalizedKind,
          current
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiCurrentProviderConfig: (patch) => {
      set((state) => {
        const kind = state.aiGeneration.activeProviderKind;
        const current = state.aiGeneration.providerConfigs[kind];
        state.aiGeneration.providerConfigs[kind] = normalizeAiProviderConfig(
          { ...current, ...patch },
          kind,
          current
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiPresets: (presets) => {
      set((state) => {
        state.aiGeneration = mergeLoadedAiGenerationSettings(
          { ...state.aiGeneration, presets },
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
          { ...state.aiGeneration.img2imgExport, ...patch },
          state.aiGeneration.img2imgExport
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    setAiDebugEnabled: (enabled) => {
      set((state) => {
        state.aiGeneration.debug = normalizeAiGenerationDebugSettings(
          { ...state.aiGeneration.debug, enabled },
          state.aiGeneration.debug
        );
      });
      debouncedSave(() => get()._saveSettings());
    },

    _loadSettings: async () => {
      try {
        const fileExists = await exists(SETTINGS_FILE, { baseDir: BaseDirectory.AppConfig });
        if (fileExists) {
          const content = await readTextFile(SETTINGS_FILE, { baseDir: BaseDirectory.AppConfig });
          const loaded = JSON.parse(content) as Partial<PersistedSettings>;
          const { settings, needsSaveAfterMigration } = mergeLoadedSettings(loaded);
          set({ ...settings, isLoaded: true });
          if (needsSaveAfterMigration) {
            await get()._saveSettings();
          }
        } else {
          set({ isLoaded: true });
          await get()._saveSettings();
        }
      } catch {
        set({ isLoaded: true });
      }
      applyAppearanceSettings(get().appearance);
    },

    _saveSettings: async () => {
      try {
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
        // Silent persistence failure keeps settings changes non-blocking.
      }
    },
  }))
);

export async function initializeSettings(): Promise<void> {
  if (useSettingsStore.getState().isLoaded) {
    return;
  }
  await useSettingsStore.getState()._loadSettings();
}

export async function persistSettingsNow(): Promise<void> {
  await useSettingsStore.getState()._saveSettings();
}

export {
  DEFAULT_BRIDGE_SETTINGS,
  DEFAULT_CURSOR_LOD_DEBUG_SETTINGS,
  DEFAULT_NEW_FILE_SETTINGS,
  DEFAULT_QUICK_EXPORT_SETTINGS,
  TABLET_BRUSH_SPEED_SMOOTHING_RANGE,
  TABLET_MAX_BRUSH_SPEED_RANGE,
};
