import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsMocks = vi.hoisted(() => ({
  exists: vi.fn(),
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
  mkdir: vi.fn(),
}));

vi.mock('@/platform/adapter', () => ({
  BaseDirectory: { AppConfig: 'AppConfig' },
  exists: fsMocks.exists,
  readTextFile: fsMocks.readTextFile,
  writeTextFile: fsMocks.writeTextFile,
  mkdir: fsMocks.mkdir,
}));

import {
  DEFAULT_BRIDGE_SETTINGS,
  DEFAULT_CURSOR_LOD_DEBUG_SETTINGS,
  DEFAULT_NEW_FILE_SETTINGS,
  DEFAULT_QUICK_EXPORT_SETTINGS,
  DEFAULT_RIGHT_CLICK_DRAG_THRESHOLD_PX,
  MAX_RIGHT_CLICK_DRAG_THRESHOLD_PX,
  MIN_RIGHT_CLICK_DRAG_THRESHOLD_PX,
  useSettingsStore,
} from '../settings';
import { buildPressureCurveLut } from '@/utils/pressureCurve';
import { AI_PROVIDER_TEMPLATE_MAP, DEFAULT_AI_GENERATION_SETTINGS } from '@/types/ai';

describe('settings store newFile persistence', () => {
  beforeEach(() => {
    fsMocks.exists.mockReset();
    fsMocks.readTextFile.mockReset();
    fsMocks.writeTextFile.mockReset();
    fsMocks.mkdir.mockReset();

    useSettingsStore.setState((state) => ({
      ...state,
      isLoaded: false,
      appearance: {
        accentColor: 'blue',
        panelBgColor: 'dark',
        canvasBgColor: 'dark-gray',
        enableBlur: true,
      },
      tablet: {
        backend: 'pointerevent',
        backendMigratedToMacNativeAt: null,
        pollingRate: 200,
        pressureCurve: 'linear',
        pressureCurvePoints: [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
        maxBrushSpeedPxPerMs: 30,
        brushSpeedSmoothingSamples: 3,
        pressureInputGuaranteesDab: false,
        autoStart: true,
      },
      brush: {
        renderMode: 'gpu',
        gpuRenderScaleMode: 'off',
        forceDomCursorDebug: false,
        cursorLodDebug: { ...DEFAULT_CURSOR_LOD_DEBUG_SETTINGS },
        splineHoldToEditDurationSec: 1,
      },
      general: {
        language: 'en-US',
        languageMode: 'auto',
        autosaveIntervalMinutes: 10,
        desktopWorkspaceCheckpointLimit: 3,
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
      newFile: {
        customSizePresets: [],
        lastUsed: { ...DEFAULT_NEW_FILE_SETTINGS.lastUsed },
      },
      quickExport: { ...DEFAULT_QUICK_EXPORT_SETTINGS },
      brushLibrary: {
        selectedPresetByTool: {
          brush: null,
          eraser: null,
        },
      },
      bridge: { ...DEFAULT_BRIDGE_SETTINGS },
      aiGeneration: {
        ...DEFAULT_AI_GENERATION_SETTINGS,
        providerConfigs: {
          gemini: { ...DEFAULT_AI_GENERATION_SETTINGS.providerConfigs.gemini },
          openrouter: { ...DEFAULT_AI_GENERATION_SETTINGS.providerConfigs.openrouter },
          yunwu: { ...DEFAULT_AI_GENERATION_SETTINGS.providerConfigs.yunwu },
          gptgod: { ...DEFAULT_AI_GENERATION_SETTINGS.providerConfigs.gptgod },
        },
        presets: DEFAULT_AI_GENERATION_SETTINGS.presets.map((preset) => ({ ...preset })),
        img2imgExport: { ...DEFAULT_AI_GENERATION_SETTINGS.img2imgExport },
      },
    }));
  });

  it('merges legacy settings file without newFile section', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        appearance: {
          accentColor: 'green',
          panelBgColor: 'dark',
          canvasBgColor: 'white',
          enableBlur: false,
        },
        tablet: {
          backend: 'pointerevent',
          backendMigratedToMacNativeAt: null,
          pollingRate: 100,
          pressureCurve: 'hard',
          autoStart: false,
        },
        brush: {
          renderMode: 'cpu',
          colorBlendMode: 'srgb',
          gpuRenderScaleMode: 'auto',
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();

    expect(state.isLoaded).toBe(true);
    expect(state.newFile.customSizePresets).toEqual([]);
    expect(state.newFile.lastUsed).toEqual(DEFAULT_NEW_FILE_SETTINGS.lastUsed);
    expect(state.brush.renderMode).toBe('cpu');
    expect(state.brush.gpuRenderScaleMode).toBe('auto');
    expect(state.brush.forceDomCursorDebug).toBe(false);
    expect(state.brush.cursorLodDebug).toEqual(DEFAULT_CURSOR_LOD_DEBUG_SETTINGS);
    expect(state.brush.splineHoldToEditDurationSec).toBe(1);
    expect('colorBlendMode' in (state.brush as unknown as Record<string, unknown>)).toBe(false);
    expect(state.general.autosaveIntervalMinutes).toBe(10);
    expect(state.general.desktopWorkspaceCheckpointLimit).toBe(3);
    expect(state.general.enableSutuInternalCheckpoints).toBe(false);
    expect(state.general.enableContinuousWebDraftAutosave).toBe(true);
    expect(state.general.webDraftAutosaveIntervalSeconds).toBe(10);
    expect(state.general.openLastFileOnStartup).toBe(true);
    expect(state.general.language).toBe('en-US');
    expect(state.general.languageMode).toBe('auto');
    expect(state.general.recentFiles).toEqual([]);
    expect(state.general.selectionAutoFillEnabled).toBe(false);
    expect(state.general.selectionAutoFillOpacity).toBe(1);
    expect(state.general.rightClickDragThresholdPx).toBe(DEFAULT_RIGHT_CLICK_DRAG_THRESHOLD_PX);
    expect(state.general.rightClickDragAdjustBrushSizeEnabled).toBe(true);
    expect(state.general.rightClickDragAdjustBrushOpacityEnabled).toBe(true);
    expect(state.quickExport).toEqual(DEFAULT_QUICK_EXPORT_SETTINGS);
    expect(state.brushLibrary.selectedPresetByTool).toEqual({
      brush: null,
      eraser: null,
    });
    expect(state.bridge).toEqual(DEFAULT_BRIDGE_SETTINGS);
    expect(state.aiGeneration.resolution).toBe(DEFAULT_AI_GENERATION_SETTINGS.resolution);
    expect(state.aiGeneration.selectionMode).toBe(DEFAULT_AI_GENERATION_SETTINGS.selectionMode);
    expect(Object.keys(state.aiGeneration.providerConfigs)).toHaveLength(4);
    expect(state.aiGeneration.img2imgExport.maxSize).toBe(
      DEFAULT_AI_GENERATION_SETTINGS.img2imgExport.maxSize
    );
    expect(state.aiGeneration.img2imgExport.quality).toBe(
      DEFAULT_AI_GENERATION_SETTINGS.img2imgExport.quality
    );
    expect(state.tablet.pressureCurvePoints.length).toBeGreaterThanOrEqual(2);
    expect(state.tablet.maxBrushSpeedPxPerMs).toBe(30);
    expect(state.tablet.brushSpeedSmoothingSamples).toBe(3);
    expect(state.tablet.pressureInputGuaranteesDab).toBe(false);
  });

  it('clamps tablet speed config and normalizes pressure curve points when loading', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        tablet: {
          backend: 'pointerevent',
          pollingRate: 120,
          pressureCurve: 'hard',
          pressureCurvePoints: [
            { x: 0.5, y: 0.2 },
            { x: 0.5, y: 0.7 },
          ],
          maxBrushSpeedPxPerMs: 999,
          brushSpeedSmoothingSamples: 1,
          pressureInputGuaranteesDab: true,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();

    expect(state.tablet.maxBrushSpeedPxPerMs).toBe(100);
    expect(state.tablet.brushSpeedSmoothingSamples).toBe(3);
    expect(state.tablet.pressureInputGuaranteesDab).toBe(true);
    expect(state.tablet.pressureCurvePoints[0]?.x).toBe(0);
    expect(state.tablet.pressureCurvePoints[state.tablet.pressureCurvePoints.length - 1]?.x).toBe(
      1
    );
  });

  it('compresses historical dense pressure curve points while preserving LUT error bounds', async () => {
    const densePoints = Array.from({ length: 64 }, (_, index) => {
      const x = index / 63;
      const y = Math.min(1, Math.max(0, x * x * 0.82 + x * 0.18));
      return { x, y };
    });

    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        tablet: {
          backend: 'pointerevent',
          pressureCurve: 'linear',
          pressureCurvePoints: densePoints,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();
    const compressed = state.tablet.pressureCurvePoints;

    expect(compressed.length).toBeLessThan(densePoints.length);
    expect(compressed.length).toBeLessThanOrEqual(24);
    expect(compressed[0]?.x).toBe(0);
    expect(compressed[compressed.length - 1]?.x).toBe(1);

    const baselineLut = buildPressureCurveLut(densePoints, 256);
    const compressedLut = buildPressureCurveLut(compressed, 256);
    let maxAbsError = 0;
    let sumAbsError = 0;
    for (let i = 0; i < baselineLut.length; i += 1) {
      const delta = Math.abs((baselineLut[i] ?? 0) - (compressedLut[i] ?? 0));
      maxAbsError = Math.max(maxAbsError, delta);
      sumAbsError += delta;
    }
    const meanAbsError = sumAbsError / baselineLut.length;
    expect(maxAbsError).toBeLessThanOrEqual(0.015);
    expect(meanAbsError).toBeLessThanOrEqual(0.004);
  });

  it('normalizes loaded recent files and keeps max 10', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        general: {
          language: 'en-US',
          languageMode: 'manual',
          autosaveIntervalMinutes: 8,
          openLastFileOnStartup: true,
          recentFiles: [
            'C:\\A.psd',
            'C:\\B.ora',
            '  ',
            'C:\\A.PSD',
            null,
            'C:\\C.psd',
            'C:\\D.psd',
            'C:\\E.psd',
            'C:\\F.psd',
            'C:\\G.psd',
            'C:\\H.psd',
            'C:\\I.psd',
            'C:\\J.psd',
            'C:\\K.psd',
          ],
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();

    expect(state.general.recentFiles).toEqual([
      'C:\\A.psd',
      'C:\\B.ora',
      'C:\\C.psd',
      'C:\\D.psd',
      'C:\\E.psd',
      'C:\\F.psd',
      'C:\\G.psd',
      'C:\\H.psd',
      'C:\\I.psd',
      'C:\\J.psd',
    ]);
    expect(state.general.languageMode).toBe('manual');
  });

  it('migrates legacy general settings without language to en-US', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        general: {
          autosaveIntervalMinutes: 6,
          openLastFileOnStartup: false,
          recentFiles: ['C:\\legacy.psd'],
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();

    expect(state.general.language).toBe('en-US');
    expect(state.general.languageMode).toBe('auto');
    expect(state.general.autosaveIntervalMinutes).toBe(6);
    expect(state.general.desktopWorkspaceCheckpointLimit).toBe(3);
    expect(state.general.enableSutuInternalCheckpoints).toBe(false);
    expect(state.general.enableContinuousWebDraftAutosave).toBe(true);
    expect(state.general.webDraftAutosaveIntervalSeconds).toBe(10);
    expect(state.general.openLastFileOnStartup).toBe(false);
    expect(state.general.rightClickDragThresholdPx).toBe(DEFAULT_RIGHT_CLICK_DRAG_THRESHOLD_PX);
    expect(state.general.recentFiles).toEqual(['C:\\legacy.psd']);
  });

  it('migrates legacy explicit language settings to manual mode', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        general: {
          language: 'zh-CN',
          autosaveIntervalMinutes: 7,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();

    expect(state.general.language).toBe('zh-CN');
    expect(state.general.languageMode).toBe('manual');
    expect(state.general.autosaveIntervalMinutes).toBe(7);
    expect(state.general.desktopWorkspaceCheckpointLimit).toBe(3);
  });

  it('persists general settings fields', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setAutosaveIntervalMinutes(15);
    useSettingsStore.getState().setEnableSutuInternalCheckpoints(true);
    useSettingsStore.getState().setEnableContinuousWebDraftAutosave(false);
    useSettingsStore.getState().setWebDraftAutosaveIntervalSeconds(12);
    useSettingsStore.getState().setOpenLastFileOnStartup(false);
    useSettingsStore.getState().setRightClickDragThresholdPx(14);
    useSettingsStore.getState().setRightClickDragAdjustBrushSizeEnabled(false);
    useSettingsStore.getState().setRightClickDragAdjustBrushOpacityEnabled(false);
    useSettingsStore.getState().setQuickExport({
      lastPath: 'D:\\exports\\sample.png',
      lastFormat: 'png',
      maxSize: 1000,
      transparentBackground: false,
      backgroundPreset: 'black',
    });
    useSettingsStore.getState().addRecentFile('C:\\projects\\alpha.psd');
    useSettingsStore.getState().addRecentFile('C:\\projects\\beta.ora');
    useSettingsStore.getState().addRecentFile('C:\\projects\\ALPHA.psd');
    useSettingsStore.getState().setBrushLibrarySelectedPreset('brush', 'preset-soft-round');
    useSettingsStore.getState().setBrushLibrarySelectedPreset('eraser', 'preset-hard-eraser');

    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(fsMocks.writeTextFile).toHaveBeenCalled();
    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    expect(lastCall).toBeDefined();
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      general?: {
        language?: string;
        languageMode?: string;
        autosaveIntervalMinutes?: number;
        desktopWorkspaceCheckpointLimit?: number;
        enableSutuInternalCheckpoints?: boolean;
        enableContinuousWebDraftAutosave?: boolean;
        webDraftAutosaveIntervalSeconds?: number;
        openLastFileOnStartup?: boolean;
        recentFiles?: string[];
        selectionAutoFillEnabled?: boolean;
        selectionAutoFillOpacity?: number;
        rightClickDragThresholdPx?: number;
        rightClickDragAdjustBrushSizeEnabled?: boolean;
        rightClickDragAdjustBrushOpacityEnabled?: boolean;
      };
      quickExport?: {
        lastPath?: string;
        lastFormat?: string;
        maxSize?: number;
        transparentBackground?: boolean;
        backgroundPreset?: string;
      };
      brushLibrary?: {
        selectedPresetByTool?: {
          brush?: string | null;
          eraser?: string | null;
        };
      };
      bridge?: {
        port?: number;
        enableConnection?: boolean;
        websocketUrl?: string;
      };
    };
    expect(parsed.general?.autosaveIntervalMinutes).toBe(15);
    expect(parsed.general?.desktopWorkspaceCheckpointLimit).toBe(3);
    expect(parsed.general?.enableSutuInternalCheckpoints).toBe(true);
    expect(parsed.general?.enableContinuousWebDraftAutosave).toBe(false);
    expect(parsed.general?.webDraftAutosaveIntervalSeconds).toBe(12);
    expect(parsed.general?.openLastFileOnStartup).toBe(false);
    expect(parsed.general?.language).toBe('en-US');
    expect(parsed.general?.languageMode).toBe('auto');
    expect(parsed.general?.recentFiles).toEqual([
      'C:\\projects\\ALPHA.psd',
      'C:\\projects\\beta.ora',
    ]);
    expect(parsed.general?.selectionAutoFillEnabled).toBe(false);
    expect(parsed.general?.selectionAutoFillOpacity).toBe(1);
    expect(parsed.general?.rightClickDragThresholdPx).toBe(14);
    expect(parsed.general?.rightClickDragAdjustBrushSizeEnabled).toBe(false);
    expect(parsed.general?.rightClickDragAdjustBrushOpacityEnabled).toBe(false);
    expect(parsed.quickExport?.lastPath).toBe('D:\\exports\\sample.png');
    expect(parsed.quickExport?.lastFormat).toBe('png');
    expect(parsed.quickExport?.maxSize).toBe(1000);
    expect(parsed.quickExport?.transparentBackground).toBe(false);
    expect(parsed.quickExport?.backgroundPreset).toBe('black');
    expect(parsed.brushLibrary?.selectedPresetByTool?.brush).toBe('preset-soft-round');
    expect(parsed.brushLibrary?.selectedPresetByTool?.eraser).toBe('preset-hard-eraser');
    expect(parsed.bridge?.port).toBe(30121);
    expect(parsed.bridge?.enableConnection).toBe(false);
    expect(parsed.bridge?.websocketUrl).toBe(DEFAULT_BRIDGE_SETTINGS.websocketUrl);
  });

  it('clamps right-click drag threshold settings', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        general: {
          rightClickDragThresholdPx: 999,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    expect(useSettingsStore.getState().general.rightClickDragThresholdPx).toBe(
      MAX_RIGHT_CLICK_DRAG_THRESHOLD_PX
    );

    useSettingsStore.getState().setRightClickDragThresholdPx(-1);
    expect(useSettingsStore.getState().general.rightClickDragThresholdPx).toBe(
      MIN_RIGHT_CLICK_DRAG_THRESHOLD_PX
    );
  });

  it('normalizes missing right-click drag brush adjust fields to enabled', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        general: {
          rightClickDragThresholdPx: 12,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();

    expect(useSettingsStore.getState().general.rightClickDragAdjustBrushSizeEnabled).toBe(true);
    expect(useSettingsStore.getState().general.rightClickDragAdjustBrushOpacityEnabled).toBe(true);
  });

  it('persists right-click drag brush adjust toggles', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setRightClickDragAdjustBrushSizeEnabled(false);
    useSettingsStore.getState().setRightClickDragAdjustBrushOpacityEnabled(false);
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(useSettingsStore.getState().general.rightClickDragAdjustBrushSizeEnabled).toBe(false);
    expect(useSettingsStore.getState().general.rightClickDragAdjustBrushOpacityEnabled).toBe(false);
    expect(fsMocks.writeTextFile).toHaveBeenCalled();
    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const parsed = JSON.parse(String(lastCall?.[1] ?? '{}')) as {
      general?: {
        rightClickDragAdjustBrushSizeEnabled?: boolean;
        rightClickDragAdjustBrushOpacityEnabled?: boolean;
      };
    };
    expect(parsed.general?.rightClickDragAdjustBrushSizeEnabled).toBe(false);
    expect(parsed.general?.rightClickDragAdjustBrushOpacityEnabled).toBe(false);
  });

  it('persists language changes', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setLanguageMode('manual');
    useSettingsStore.getState().setLanguage('zh-CN');
    await new Promise((resolve) => setTimeout(resolve, 600));

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      general?: { language?: string; languageMode?: string };
    };

    expect(parsed.general?.language).toBe('zh-CN');
    expect(parsed.general?.languageMode).toBe('manual');
  });

  it('persists brush debug force-dom-cursor toggle', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setForceDomCursorDebug(true);
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(useSettingsStore.getState().brush.forceDomCursorDebug).toBe(true);

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as { brush?: { forceDomCursorDebug?: boolean } };

    expect(parsed.brush?.forceDomCursorDebug).toBe(true);
  });

  it('loads default cursor LOD debug limits when field is missing', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        brush: {
          renderMode: 'gpu',
          gpuRenderScaleMode: 'off',
          forceDomCursorDebug: false,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    expect(useSettingsStore.getState().brush.cursorLodDebug).toEqual(
      DEFAULT_CURSOR_LOD_DEBUG_SETTINGS
    );
    expect(useSettingsStore.getState().brush.splineHoldToEditDurationSec).toBe(1);
  });

  it('persists updated cursor LOD debug limits', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setCursorLodPathLenLimit('lod1PathLenLimit', 43210);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const state = useSettingsStore.getState();
    expect(state.brush.cursorLodDebug.lod1PathLenLimit).toBe(43210);

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      brush?: {
        cursorLodDebug?: {
          lod0PathLenSoftLimit?: number;
          lod1PathLenLimit?: number;
          lod2PathLenLimit?: number;
        };
      };
    };
    expect(parsed.brush?.cursorLodDebug?.lod1PathLenLimit).toBe(43210);
  });

  it('resets cursor LOD debug limits to defaults and persists', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setCursorLodPathLenLimit('lod0PathLenSoftLimit', 190000);
    useSettingsStore.getState().setCursorLodPathLenLimit('lod2PathLenLimit', 9000);
    useSettingsStore.getState().resetCursorLodDebugDefaults();
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(useSettingsStore.getState().brush.cursorLodDebug).toEqual(
      DEFAULT_CURSOR_LOD_DEBUG_SETTINGS
    );

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      brush?: {
        cursorLodDebug?: {
          lod0PathLenSoftLimit?: number;
          lod1PathLenLimit?: number;
          lod2PathLenLimit?: number;
        };
      };
    };
    expect(parsed.brush?.cursorLodDebug).toEqual(DEFAULT_CURSOR_LOD_DEBUG_SETTINGS);
  });

  it('clamps and persists spline hold-to-edit duration', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setSplineHoldToEditDurationSec(2.72);
    useSettingsStore.getState().setSplineHoldToEditDurationSec(0.04);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const state = useSettingsStore.getState();
    expect(state.brush.splineHoldToEditDurationSec).toBe(0.1);

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      brush?: {
        splineHoldToEditDurationSec?: number;
      };
    };
    expect(parsed.brush?.splineHoldToEditDurationSec).toBe(0.1);
  });

  it('clamps and persists tablet speed settings via actions', async () => {
    fsMocks.exists.mockResolvedValue(false);
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    useSettingsStore.getState().setMaxBrushSpeedPxPerMs(0);
    useSettingsStore.getState().setBrushSpeedSmoothingSamples(999);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const state = useSettingsStore.getState();
    expect(state.tablet.maxBrushSpeedPxPerMs).toBe(1);
    expect(state.tablet.brushSpeedSmoothingSamples).toBe(100);

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      tablet?: {
        maxBrushSpeedPxPerMs?: number;
        brushSpeedSmoothingSamples?: number;
      };
    };
    expect(parsed.tablet?.maxBrushSpeedPxPerMs).toBe(1);
    expect(parsed.tablet?.brushSpeedSmoothingSamples).toBe(100);
  });

  it('migrates legacy quickExport width/height into maxSize', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        quickExport: {
          lastPath: 'D:\\exports\\legacy.png',
          lastFormat: 'png',
          lastWidth: 960,
          lastHeight: 540,
          transparentBackground: true,
          backgroundPreset: 'current-bg',
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    const state = useSettingsStore.getState();

    expect(state.quickExport.maxSize).toBe(960);
  });

  it('loads and persists bridge settings', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        bridge: {
          port: 30122,
          enableConnection: true,
          websocketUrl: 'ws://127.0.0.1:40122',
        },
      })
    );
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    expect(useSettingsStore.getState().bridge).toEqual({
      port: 30122,
      enableConnection: true,
      websocketUrl: 'ws://127.0.0.1:40122',
    });

    useSettingsStore.getState().setBridge({
      port: 30121,
      enableConnection: false,
      websocketUrl: 'ws://127.0.0.1:30122',
    });
    await new Promise((resolve) => setTimeout(resolve, 600));

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      bridge?: {
        port?: number;
        enableConnection?: boolean;
        websocketUrl?: string;
      };
    };
    expect(parsed.bridge).toEqual({
      port: 30121,
      enableConnection: false,
      websocketUrl: 'ws://127.0.0.1:30122',
    });
  });

  it('loads and persists aiGeneration settings', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        aiGeneration: {
          activeProviderId: 'provider_custom',
          providers: [
            {
              id: 'provider_custom',
              name: 'OpenRouter Main',
              kind: 'openrouter',
              apiKey: 'masked-key',
              baseUrl: 'https://openrouter.ai',
              model: AI_PROVIDER_TEMPLATE_MAP.openrouter.model,
              enabled: true,
            },
          ],
          presets: [
            {
              id: 'preset_1',
              name: 'Sketch',
              prompt: 'clean line art',
              updatedAt: '2026-03-04T00:00:00.000Z',
            },
          ],
          lastPrompt: 'a banana astronaut',
          lastMode: 'img2img',
          selectionMode: true,
          resolution: '2K',
          img2imgExport: {
            maxSize: 1536,
            quality: 72,
            payloadSoftLimitBytes: 1500000,
          },
          debug: {
            enabled: true,
          },
        },
      })
    );
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    const loaded = useSettingsStore.getState().aiGeneration;

    expect(loaded.activeProviderKind).toBe('openrouter');
    expect(loaded.providerConfigs.openrouter.apiKey).toBe('masked-key');
    expect(loaded.providerConfigs.openrouter.baseUrl).toBe('https://openrouter.ai');
    expect(loaded.providerConfigs.openrouter.model).toBe(AI_PROVIDER_TEMPLATE_MAP.openrouter.model);
    expect(loaded.lastMode).toBe('img2img');
    expect(loaded.resolution).toBe('2K');
    expect(loaded.img2imgExport.maxSize).toBe(1536);
    expect(loaded.img2imgExport.quality).toBe(72);
    expect(loaded.debug.enabled).toBe(true);

    useSettingsStore.getState().setAiActiveProviderKind('gptgod');
    useSettingsStore.getState().setAiProviderConfig('gptgod', {
      apiKey: 'gptgod-key',
      baseUrl: 'https://api.gptgod.online',
      model: 'gpt-image-1',
    });
    useSettingsStore.getState().setAiMode('text2img');
    useSettingsStore.getState().setAiResolution('4K');
    useSettingsStore.getState().setAiSelectionMode(false);
    useSettingsStore.getState().setAiLastPrompt('cinematic waterfall');
    useSettingsStore.getState().setAiImg2ImgExport({ maxSize: 2048, quality: 80 });
    useSettingsStore.getState().setAiDebugEnabled(false);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      aiGeneration?: {
        activeProviderKind?: string;
        providerConfigs?: {
          gptgod?: {
            apiKey?: string;
            baseUrl?: string;
            model?: string;
          };
        };
        lastMode?: string;
        resolution?: string;
        selectionMode?: boolean;
        lastPrompt?: string;
        img2imgExport?: {
          maxSize?: number;
          quality?: number;
        };
        debug?: {
          enabled?: boolean;
        };
      };
    };

    expect(parsed.aiGeneration?.activeProviderKind).toBe('gptgod');
    expect(parsed.aiGeneration?.providerConfigs?.gptgod?.apiKey).toBe('gptgod-key');
    expect(parsed.aiGeneration?.providerConfigs?.gptgod?.baseUrl).toBe('https://api.gptgod.online');
    expect(parsed.aiGeneration?.providerConfigs?.gptgod?.model).toBe('gpt-image-1');
    expect(parsed.aiGeneration?.lastMode).toBe('text2img');
    expect(parsed.aiGeneration?.resolution).toBe('4K');
    expect(parsed.aiGeneration?.selectionMode).toBe(false);
    expect(parsed.aiGeneration?.lastPrompt).toBe('cinematic waterfall');
    expect(parsed.aiGeneration?.img2imgExport?.maxSize).toBe(2048);
    expect(parsed.aiGeneration?.img2imgExport?.quality).toBe(80);
    expect(parsed.aiGeneration?.debug?.enabled).toBe(false);
  });

  it('loads and persists selection preview toggles', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        general: {
          language: 'en-US',
          languageMode: 'manual',
          autosaveIntervalMinutes: 12,
          enableContinuousWebDraftAutosave: false,
          openLastFileOnStartup: true,
          recentFiles: [],
          selectionAutoFillEnabled: true,
          selectionAutoFillOpacity: 0.35,
        },
      })
    );
    fsMocks.mkdir.mockResolvedValue(undefined);
    fsMocks.writeTextFile.mockResolvedValue(undefined);

    await useSettingsStore.getState()._loadSettings();
    expect(useSettingsStore.getState().general.language).toBe('en-US');
    expect(useSettingsStore.getState().general.languageMode).toBe('manual');
    expect(useSettingsStore.getState().general.enableContinuousWebDraftAutosave).toBe(false);
    expect(useSettingsStore.getState().general.selectionAutoFillEnabled).toBe(true);
    expect(useSettingsStore.getState().general.selectionAutoFillOpacity).toBe(0.35);

    useSettingsStore.getState().setSelectionAutoFillEnabled(false);
    useSettingsStore.getState().setSelectionAutoFillOpacity(0.72);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const lastCall = fsMocks.writeTextFile.mock.calls[fsMocks.writeTextFile.mock.calls.length - 1];
    const content = String(lastCall?.[1] ?? '{}');
    const parsed = JSON.parse(content) as {
      general?: {
        language?: string;
        languageMode?: string;
        enableContinuousWebDraftAutosave?: boolean;
        selectionAutoFillEnabled?: boolean;
        selectionAutoFillOpacity?: number;
      };
    };
    expect(parsed.general?.language).toBe('en-US');
    expect(parsed.general?.languageMode).toBe('manual');
    expect(parsed.general?.enableContinuousWebDraftAutosave).toBe(false);
    expect(parsed.general?.selectionAutoFillEnabled).toBe(false);
    expect(parsed.general?.selectionAutoFillOpacity).toBe(0.72);
  });

  it('auto-migrates legacy macOS pointerevent backend to macnative once', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        tablet: {
          backend: 'pointerevent',
          pollingRate: 200,
          pressureCurve: 'linear',
          backpressureMode: 'lossless',
          autoStart: true,
        },
      })
    );

    const originalPlatform = navigator.platform;
    Object.defineProperty(window.navigator, 'platform', {
      value: 'MacIntel',
      configurable: true,
    });

    try {
      await useSettingsStore.getState()._loadSettings();
      const state = useSettingsStore.getState();
      expect(state.tablet.backend).toBe('macnative');
      expect(typeof state.tablet.backendMigratedToMacNativeAt).toBe('string');
      expect(state.tablet.backendMigratedToMacNativeAt).toBeTruthy();
    } finally {
      Object.defineProperty(window.navigator, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it('does not remigrate macOS backend when migration marker exists', async () => {
    const migratedAt = '2026-02-14T00:00:00.000Z';
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        tablet: {
          backend: 'pointerevent',
          backendMigratedToMacNativeAt: migratedAt,
          pollingRate: 200,
          pressureCurve: 'linear',
          backpressureMode: 'lossless',
          autoStart: true,
        },
      })
    );

    const originalPlatform = navigator.platform;
    Object.defineProperty(window.navigator, 'platform', {
      value: 'MacIntel',
      configurable: true,
    });

    try {
      await useSettingsStore.getState()._loadSettings();
      const state = useSettingsStore.getState();
      expect(state.tablet.backend).toBe('pointerevent');
      expect(state.tablet.backendMigratedToMacNativeAt).toBe(migratedAt);
    } finally {
      Object.defineProperty(window.navigator, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it('normalizes legacy latency-capped backpressure config back to lossless', async () => {
    fsMocks.exists.mockResolvedValue(true);
    fsMocks.readTextFile.mockResolvedValue(
      JSON.stringify({
        tablet: {
          backend: 'wintab',
          pollingRate: 200,
          pressureCurve: 'linear',
          backpressureMode: 'latency_capped',
          autoStart: true,
        },
      })
    );

    await useSettingsStore.getState()._loadSettings();
    expect(
      'backpressureMode' in
        (useSettingsStore.getState().tablet as unknown as Record<string, unknown>)
    ).toBe(false);
  });
});
