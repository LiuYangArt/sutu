import { detectPlatformKind, type PlatformKind } from '@/utils/platform';
import { getPressureCurvePresetPoints } from '@/utils/pressureCurve';
import { DEFAULT_AI_GENERATION_SETTINGS } from '@/types/ai';
import type {
  BridgeSettings,
  CursorLodDebugSettings,
  NewFileSettings,
  PersistedSettings,
  TabletSettings,
} from './schema';
import { cloneAiGenerationSettings } from './aiSettings';

export const DEFAULT_CURSOR_LOD_DEBUG_SETTINGS: CursorLodDebugSettings = {
  lod0PathLenSoftLimit: 160000,
  lod1PathLenLimit: 60000,
  lod2PathLenLimit: 8000,
};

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

export const DEFAULT_QUICK_EXPORT_SETTINGS = {
  lastPath: '',
  lastFormat: 'png',
  maxSize: 0,
  transparentBackground: true,
  backgroundPreset: 'current-bg',
} as const;

export const DEFAULT_BRIDGE_SETTINGS: BridgeSettings = {
  port: 30121,
  enableConnection: false,
  websocketUrl: 'ws://127.0.0.1:30122',
};

export const MIN_MAX_BRUSH_SPEED_PX_PER_MS = 1;
export const MAX_MAX_BRUSH_SPEED_PX_PER_MS = 100;
export const DEFAULT_MAX_BRUSH_SPEED_PX_PER_MS = 30;

export const MIN_BRUSH_SPEED_SMOOTHING_SAMPLES = 3;
export const MAX_BRUSH_SPEED_SMOOTHING_SAMPLES = 100;
export const DEFAULT_BRUSH_SPEED_SMOOTHING_SAMPLES = 3;

export const TABLET_MAX_BRUSH_SPEED_RANGE = {
  min: MIN_MAX_BRUSH_SPEED_PX_PER_MS,
  max: MAX_MAX_BRUSH_SPEED_PX_PER_MS,
} as const;

export const TABLET_BRUSH_SPEED_SMOOTHING_RANGE = {
  min: MIN_BRUSH_SPEED_SMOOTHING_SAMPLES,
  max: MAX_BRUSH_SPEED_SMOOTHING_SAMPLES,
} as const;

export const MAX_RECENT_FILES = 10;
export const MIN_CURSOR_LOD_PATH_LEN_LIMIT = 512;
export const MAX_CURSOR_LOD_PATH_LEN_LIMIT = 2_000_000;
export const MIN_SPLINE_HOLD_TO_EDIT_DURATION_SEC = 0.1;
export const MAX_SPLINE_HOLD_TO_EDIT_DURATION_SEC = 2;
export const DEFAULT_SPLINE_HOLD_TO_EDIT_DURATION_SEC = 1;
export const MIN_RIGHT_CLICK_DRAG_THRESHOLD_PX = 5;
export const MAX_RIGHT_CLICK_DRAG_THRESHOLD_PX = 50;
export const DEFAULT_RIGHT_CLICK_DRAG_THRESHOLD_PX = 25;

export const RIGHT_CLICK_DRAG_THRESHOLD_RANGE = {
  min: MIN_RIGHT_CLICK_DRAG_THRESHOLD_PX,
  max: MAX_RIGHT_CLICK_DRAG_THRESHOLD_PX,
} as const;

export function resolvePlatformKind(): PlatformKind {
  return detectPlatformKind();
}

export function resolveDefaultTabletBackend(): TabletSettings['backend'] {
  const platform = resolvePlatformKind();
  if (platform === 'windows') return 'wintab';
  if (platform === 'macos') return 'macnative';
  return 'pointerevent';
}

export function cloneDefaultNewFileSettings(): NewFileSettings {
  return {
    customSizePresets: [...DEFAULT_NEW_FILE_SETTINGS.customSizePresets],
    lastUsed: { ...DEFAULT_NEW_FILE_SETTINGS.lastUsed },
  };
}

export function createDefaultPersistedSettings(): PersistedSettings {
  return {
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
      desktopWorkspaceCheckpointLimit: 3,
      enableSutuInternalCheckpoints: false,
      enableContinuousWebDraftAutosave: true,
      webDraftAutosaveIntervalSeconds: 10,
      openLastFileOnStartup: true,
      recentFiles: [],
      selectionAutoFillEnabled: false,
      selectionAutoFillOpacity: 1,
      rightClickDragThresholdPx: DEFAULT_RIGHT_CLICK_DRAG_THRESHOLD_PX,
      rightClickDragAdjustBrushSizeEnabled: true,
      rightClickDragAdjustBrushOpacityEnabled: true,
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
}

export function createCustomSizePresetId(): string {
  return `custom_size_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
