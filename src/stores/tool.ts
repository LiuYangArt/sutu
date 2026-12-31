import { isToneTool } from '@/utils/toneStroke';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_TEXTURE_SETTINGS } from '@/components/BrushPanel/types';
import { patternManager } from '@/utils/patternManager';
import { appHyphenStorageKey } from '@/constants/appMeta';
import { getDefaultToolSmoothingMode, normalizeToolSmoothingMode } from './toolSmoothingDefaults';
import {
  applyProfileToLiveState,
  clampDualSizeRatio,
  clampSize,
  clampTextureScale,
  cloneBrushTexture,
  coerceBrushProfile,
  computeDualSizeFromRatio,
  getDefaultBrushProfile,
  isSameCaseInsensitiveText,
  normalizeBrushProfile,
  normalizeDualBrush,
  normalizeRecentSwatchColor,
  normalizeRecentSwatchList,
  serializeBrushTexture,
  serializeDualBrush,
  serializeProfile,
  snapshotProfileFromLiveState,
  syncActiveProfilePatch,
} from './tool/profile';
import {
  DEFAULT_COLOR_DYNAMICS,
  DEFAULT_DUAL_BRUSH,
  DEFAULT_EYEDROPPER_SAMPLE_SIZE,
  DEFAULT_NOISE_SETTINGS,
  DEFAULT_SCATTER_SETTINGS,
  DEFAULT_SHAPE_DYNAMICS,
  DEFAULT_TRANSFER_SETTINGS,
  FORCED_BRUSH_MASK_TYPE,
  LOCKED_NOISE_SETTINGS,
  normalizeEyedropperSampleSize,
  type BrushLineMode,
  type EraserBackgroundMode,
  type ToolState,
} from './tool/schema';

export { resolveDefaultToolSmoothingMode } from './toolSmoothingDefaults';
export { applyPressureCurve } from './tool/profile';
export * from './tool/schema';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export const useToolStore = create<ToolState>()(
  persist(
    (set, get) => {
      const setWithActiveProfile = (updater: (state: ToolState) => Partial<ToolState>): void => {
        set((state) => syncActiveProfilePatch(state, updater(state)));
      };

      return {
        currentTool: 'brush',
        lastToneTool: 'dodge',
        toneProfile: { ...getDefaultBrushProfile(), size: 90, pressureOpacityEnabled: false },
        toneSettings: { range: 'midtones', exposure: 50, protectTones: true },
        setToneSettings: (patch) =>
          set((state) => ({
            toneSettings: { ...state.toneSettings, ...patch },
          })),
        toneInverted: false,
        setToneInverted: (toneInverted) => set({ toneInverted }),
        brushProfile: getDefaultBrushProfile(),
        eraserProfile: getDefaultBrushProfile(),
        brushSize: 20,
        brushFlow: 1,
        brushOpacity: 1,
        brushHardness: 100,
        brushMaskType: FORCED_BRUSH_MASK_TYPE,
        brushSpacing: 0.25,
        brushRoundness: 100,
        brushAngle: 0,
        brushColor: '#000000',
        backgroundColor: '#ffffff',
        recentSwatches: [],
        eyedropperSampleSize: DEFAULT_EYEDROPPER_SAMPLE_SIZE,
        lineMode: 'classic',
        tilingEnabled: false,
        tilingPreviewEnabled: false,
        gpuTilingPreviewSupported: true,
        gpuTilingPreviewMaxCanvasDimension: null,
        brushTexture: null,
        eraserSize: 20,
        eraserBackgroundMode: 'background-color',
        pressureSizeEnabled: false,
        toolSmoothingMode: getDefaultToolSmoothingMode(),
        pressureFlowEnabled: false,
        pressureOpacityEnabled: true,
        pressureCurve: 'linear',
        shapeDynamicsEnabled: false,
        shapeDynamics: { ...DEFAULT_SHAPE_DYNAMICS },
        scatterEnabled: false,
        scatter: { ...DEFAULT_SCATTER_SETTINGS },
        colorDynamicsEnabled: false,
        colorDynamics: { ...DEFAULT_COLOR_DYNAMICS },
        wetEdgeEnabled: false,
        wetEdge: 1.0,
        buildupEnabled: false,
        transferEnabled: false,
        transfer: { ...DEFAULT_TRANSFER_SETTINGS },
        textureEnabled: false,
        textureSettings: { ...DEFAULT_TEXTURE_SETTINGS },
        noiseEnabled: false,
        noiseSettings: { ...DEFAULT_NOISE_SETTINGS },
        dualBrushEnabled: false,
        dualBrush: { ...DEFAULT_DUAL_BRUSH },
        patterns: [],
        brushConfigCommitRevision: 0,

        setPatterns: (patterns) => set({ patterns }),
        appendPatterns: (newPatterns) =>
          set((state) => ({ patterns: [...state.patterns, ...newPatterns] })),
        commitBrushConfigRevision: () =>
          set((state) => ({ brushConfigCommitRevision: state.brushConfigCommitRevision + 1 })),

        setTool: (tool) =>
          set((state) => {
            if (state.currentTool === tool) {
              return { currentTool: tool };
            }

            const currentIsBrushProfile =
              state.currentTool === 'brush' || state.currentTool === 'eraser';
            const nextIsBrushProfile = tool === 'brush' || tool === 'eraser';
            let nextBrushProfile = state.brushProfile;
            let nextEraserProfile = state.eraserProfile;

            if (currentIsBrushProfile && state.currentTool === 'brush') {
              nextBrushProfile = snapshotProfileFromLiveState(state);
            } else if (currentIsBrushProfile && state.currentTool === 'eraser') {
              nextEraserProfile = snapshotProfileFromLiveState(state);
            }

            if (isToneTool(tool)) {
              const toneProfile = normalizeBrushProfile(state.toneProfile);
              return {
                currentTool: tool,
                lastToneTool: tool,
                toneInverted: false,
                brushProfile: nextBrushProfile,
                eraserProfile: nextEraserProfile,
                ...applyProfileToLiveState(toneProfile),
              };
            }
            if (!nextIsBrushProfile) {
              return {
                currentTool: tool,
                toneInverted: false,
                ...(isToneTool(state.currentTool) ? applyProfileToLiveState(nextBrushProfile) : {}),
                brushProfile: nextBrushProfile,
                eraserProfile: nextEraserProfile,
              };
            }

            const targetProfile = normalizeBrushProfile(
              tool === 'brush' ? nextBrushProfile : nextEraserProfile
            );
            if (tool === 'brush') {
              nextBrushProfile = targetProfile;
            } else {
              nextEraserProfile = targetProfile;
            }

            return {
              currentTool: tool,
              toneInverted: false,
              brushProfile: nextBrushProfile,
              eraserProfile: nextEraserProfile,
              ...applyProfileToLiveState(targetProfile),
              eraserSize: nextEraserProfile.size,
            };
          }),

        setBrushSize: (size) =>
          setWithActiveProfile((state) => {
            const clamped = clampSize(size);
            const ratio = clampDualSizeRatio(state.dualBrush.sizeRatio);
            const normalizedDualBrush = {
              ...state.dualBrush,
              size: computeDualSizeFromRatio(clamped, ratio),
              sizeRatio: ratio,
            };
            return {
              brushSize: clamped,
              eraserSize: state.currentTool === 'eraser' ? clamped : state.eraserSize,
              dualBrush: normalizedDualBrush,
            };
          }),

        setBrushFlow: (flow) =>
          setWithActiveProfile(() => ({ brushFlow: Math.max(0.01, Math.min(1, flow)) })),
        setBrushOpacity: (opacity) =>
          setWithActiveProfile(() => ({ brushOpacity: Math.max(0.01, Math.min(1, opacity)) })),
        setBrushHardness: (hardness) =>
          setWithActiveProfile(() => ({ brushHardness: Math.max(0, Math.min(100, hardness)) })),
        setBrushMaskType: () =>
          setWithActiveProfile(() => ({ brushMaskType: FORCED_BRUSH_MASK_TYPE })),
        setBrushSpacing: (spacing) =>
          setWithActiveProfile(() => ({ brushSpacing: Math.max(0.01, Math.min(10, spacing)) })),
        setBrushRoundness: (roundness) =>
          setWithActiveProfile(() => ({ brushRoundness: Math.max(1, Math.min(100, roundness)) })),
        setBrushAngle: (angle) =>
          setWithActiveProfile(() => ({ brushAngle: ((angle % 360) + 360) % 360 })),

        setBrushColor: (color) =>
          set((state) =>
            isSameCaseInsensitiveText(state.brushColor, color) ? state : { brushColor: color }
          ),
        setBackgroundColor: (color) => set({ backgroundColor: color }),
        setEyedropperSampleSize: (size) =>
          set({ eyedropperSampleSize: normalizeEyedropperSampleSize(size) }),
        setLineMode: (mode) => set({ lineMode: mode }),
        toggleLineMode: () =>
          set((state) => ({ lineMode: state.lineMode === 'ruler' ? 'classic' : 'ruler' })),
        setBrushTexture: (texture) =>
          setWithActiveProfile(() => ({ brushTexture: cloneBrushTexture(texture) })),
        clearBrushTexture: () => setWithActiveProfile(() => ({ brushTexture: null })),

        setTilingEnabled: (enabled) =>
          set((state) => ({
            tilingEnabled: enabled,
            tilingPreviewEnabled: state.tilingPreviewEnabled,
          })),
        toggleTiling: () =>
          set((state) => ({
            tilingEnabled: !state.tilingEnabled,
            tilingPreviewEnabled: state.tilingPreviewEnabled,
          })),
        setTilingPreviewEnabled: (enabled, tilingActiveOverride = false) =>
          set((state) => ({
            tilingPreviewEnabled: state.tilingEnabled || tilingActiveOverride ? enabled : false,
          })),
        toggleTilingPreview: (tilingActiveOverride = false) =>
          set((state) => ({
            tilingPreviewEnabled:
              state.tilingEnabled || tilingActiveOverride ? !state.tilingPreviewEnabled : false,
          })),
        setGpuTilingPreviewRuntimeSupport: (supported, maxCanvasDimension) =>
          set({
            gpuTilingPreviewSupported: supported,
            gpuTilingPreviewMaxCanvasDimension: maxCanvasDimension,
          }),

        setEraserSize: (size) =>
          set((state) => {
            const clamped = clampSize(size);
            if (state.currentTool === 'eraser') {
              return syncActiveProfilePatch(state, { eraserSize: clamped, brushSize: clamped });
            }
            return {
              eraserSize: clamped,
              eraserProfile: normalizeBrushProfile({
                ...state.eraserProfile,
                size: clamped,
              }),
            };
          }),

        setEraserBackgroundMode: (mode) => set({ eraserBackgroundMode: mode }),
        toggleEraserBackgroundMode: () =>
          set((state) => ({
            eraserBackgroundMode:
              state.eraserBackgroundMode === 'background-color'
                ? 'transparent'
                : 'background-color',
          })),
        getCurrentSize: () => {
          const state = get();
          return state.currentTool === 'eraser' ? state.eraserSize : state.brushSize;
        },
        setCurrentSize: (size) => {
          const state = get();
          if (state.currentTool === 'eraser') {
            state.setEraserSize(size);
          } else {
            state.setBrushSize(size);
          }
        },

        addRecentSwatch: (color) =>
          set((state) => {
            const normalized = normalizeRecentSwatchColor(color);
            if (!normalized) return state;
            const next = [
              normalized,
              ...state.recentSwatches.filter(
                (entry) => !isSameCaseInsensitiveText(entry, normalized)
              ),
            ].slice(0, 6);
            if (
              next.length === state.recentSwatches.length &&
              next.every((entry, index) => entry === state.recentSwatches[index])
            ) {
              return state;
            }
            return { recentSwatches: next };
          }),
        clearRecentSwatches: () =>
          set((state) => (state.recentSwatches.length === 0 ? state : { recentSwatches: [] })),
        swapColors: () =>
          set((state) => ({
            brushColor: state.backgroundColor,
            backgroundColor: state.brushColor,
          })),
        resetColors: () => set({ brushColor: '#000000', backgroundColor: '#ffffff' }),
        togglePressureSize: () =>
          setWithActiveProfile((state) => ({ pressureSizeEnabled: !state.pressureSizeEnabled })),
        setToolSmoothingMode: (mode) =>
          set((state) => (state.toolSmoothingMode === mode ? state : { toolSmoothingMode: mode })),
        toggleToolSmoothingMode: () =>
          set((state) => ({
            toolSmoothingMode: state.toolSmoothingMode === 'basic' ? 'none' : 'basic',
          })),
        togglePressureFlow: () =>
          setWithActiveProfile((state) => ({ pressureFlowEnabled: !state.pressureFlowEnabled })),
        togglePressureOpacity: () =>
          setWithActiveProfile((state) => ({
            pressureOpacityEnabled: !state.pressureOpacityEnabled,
          })),
        setPressureCurve: (curve) => setWithActiveProfile(() => ({ pressureCurve: curve })),

        setTextureEnabled: (enabled) => setWithActiveProfile(() => ({ textureEnabled: enabled })),
        toggleTexture: () =>
          setWithActiveProfile((state) => ({ textureEnabled: !state.textureEnabled })),
        setTextureSettings: (settings) => {
          if (settings.patternId) {
            void patternManager.loadPattern(settings.patternId).catch((error) => {
              console.warn('[ToolStore] Failed to preload texture pattern:', error);
            });
          }
          setWithActiveProfile((state) => ({
            textureSettings: {
              ...state.textureSettings,
              ...settings,
              scale:
                settings.scale === undefined
                  ? state.textureSettings.scale
                  : clampTextureScale(settings.scale),
            },
          }));
        },
        resetTextureSettings: () =>
          setWithActiveProfile(() => ({ textureSettings: { ...DEFAULT_TEXTURE_SETTINGS } })),

        setNoiseEnabled: (enabled) => setWithActiveProfile(() => ({ noiseEnabled: enabled })),
        toggleNoise: () => setWithActiveProfile((state) => ({ noiseEnabled: !state.noiseEnabled })),
        setNoiseSettings: () =>
          setWithActiveProfile(() => ({ noiseSettings: { ...LOCKED_NOISE_SETTINGS } })),
        resetNoiseSettings: () =>
          setWithActiveProfile(() => ({ noiseSettings: { ...DEFAULT_NOISE_SETTINGS } })),

        setShapeDynamicsEnabled: (enabled) =>
          setWithActiveProfile(() => ({ shapeDynamicsEnabled: enabled })),
        toggleShapeDynamics: () =>
          setWithActiveProfile((state) => ({ shapeDynamicsEnabled: !state.shapeDynamicsEnabled })),
        setShapeDynamics: (settings) =>
          setWithActiveProfile((state) => ({
            shapeDynamics: { ...state.shapeDynamics, ...settings },
          })),
        resetShapeDynamics: () =>
          setWithActiveProfile(() => ({ shapeDynamics: { ...DEFAULT_SHAPE_DYNAMICS } })),

        setScatterEnabled: (enabled) => setWithActiveProfile(() => ({ scatterEnabled: enabled })),
        toggleScatter: () =>
          setWithActiveProfile((state) => ({ scatterEnabled: !state.scatterEnabled })),
        setScatter: (settings) =>
          setWithActiveProfile((state) => ({ scatter: { ...state.scatter, ...settings } })),
        resetScatter: () =>
          setWithActiveProfile(() => ({ scatter: { ...DEFAULT_SCATTER_SETTINGS } })),

        setColorDynamicsEnabled: (enabled) =>
          setWithActiveProfile(() => ({ colorDynamicsEnabled: enabled })),
        toggleColorDynamics: () =>
          setWithActiveProfile((state) => ({ colorDynamicsEnabled: !state.colorDynamicsEnabled })),
        setColorDynamics: (settings) =>
          setWithActiveProfile((state) => ({
            colorDynamics: { ...state.colorDynamics, ...settings },
          })),
        resetColorDynamics: () =>
          setWithActiveProfile(() => ({ colorDynamics: { ...DEFAULT_COLOR_DYNAMICS } })),

        setWetEdgeEnabled: (enabled) => setWithActiveProfile(() => ({ wetEdgeEnabled: enabled })),
        toggleWetEdge: () =>
          setWithActiveProfile((state) => ({ wetEdgeEnabled: !state.wetEdgeEnabled })),
        setWetEdge: (value) =>
          setWithActiveProfile(() => ({ wetEdge: Math.max(0, Math.min(1, value)) })),

        setBuildupEnabled: (enabled) => setWithActiveProfile(() => ({ buildupEnabled: enabled })),
        toggleBuildup: () =>
          setWithActiveProfile((state) => ({ buildupEnabled: !state.buildupEnabled })),

        setTransferEnabled: (enabled) => setWithActiveProfile(() => ({ transferEnabled: enabled })),
        toggleTransfer: () =>
          setWithActiveProfile((state) => ({ transferEnabled: !state.transferEnabled })),
        setTransfer: (settings) =>
          setWithActiveProfile((state) => ({ transfer: { ...state.transfer, ...settings } })),
        resetTransfer: () =>
          setWithActiveProfile(() => ({ transfer: { ...DEFAULT_TRANSFER_SETTINGS } })),

        setDualBrushEnabled: (enabled) =>
          setWithActiveProfile(() => ({ dualBrushEnabled: enabled })),
        toggleDualBrush: () =>
          setWithActiveProfile((state) => ({ dualBrushEnabled: !state.dualBrushEnabled })),
        setDualBrush: (settings) =>
          setWithActiveProfile((state) => ({
            dualBrush: normalizeDualBrush(state.brushSize, state.dualBrush, settings),
          })),
        resetDualBrush: () =>
          setWithActiveProfile(() => ({ dualBrush: { ...DEFAULT_DUAL_BRUSH } })),
      };
    },
    {
      name: appHyphenStorageKey('brush-settings'),
      version: 13,
      migrate: (persistedState: unknown) => {
        if (!isRecord(persistedState)) {
          return persistedState as ToolState;
        }

        const state = persistedState;
        const defaultProfile = getDefaultBrushProfile();
        const legacyProfile = coerceBrushProfile(
          {
            ...defaultProfile,
            size: typeof state.brushSize === 'number' ? state.brushSize : defaultProfile.size,
            flow: state.brushFlow,
            opacity: state.brushOpacity,
            hardness: state.brushHardness,
            maskType: state.brushMaskType,
            spacing: state.brushSpacing,
            roundness: state.brushRoundness,
            angle: state.brushAngle,
            texture: state.brushTexture,
            pressureSizeEnabled: state.pressureSizeEnabled,
            pressureFlowEnabled: state.pressureFlowEnabled,
            pressureOpacityEnabled: state.pressureOpacityEnabled,
            pressureCurve: state.pressureCurve,
            shapeDynamicsEnabled: state.shapeDynamicsEnabled,
            shapeDynamics: state.shapeDynamics,
            scatterEnabled: state.scatterEnabled,
            scatter: state.scatter,
            colorDynamicsEnabled: state.colorDynamicsEnabled,
            colorDynamics: state.colorDynamics,
            wetEdgeEnabled: state.wetEdgeEnabled,
            wetEdge: state.wetEdge,
            buildupEnabled: state.buildupEnabled,
            transferEnabled: state.transferEnabled,
            transfer: state.transfer,
            textureEnabled: state.textureEnabled,
            textureSettings: state.textureSettings,
            noiseEnabled: state.noiseEnabled,
            noiseSettings: state.noiseSettings,
            dualBrushEnabled: state.dualBrushEnabled,
            dualBrush: state.dualBrush,
          },
          defaultProfile
        );

        const brushProfile = coerceBrushProfile(state.brushProfile, legacyProfile);
        const eraserProfile = coerceBrushProfile(state.eraserProfile, {
          ...legacyProfile,
          size:
            typeof state.eraserSize === 'number' ? clampSize(state.eraserSize) : legacyProfile.size,
        });
        const eraserBackgroundMode: EraserBackgroundMode =
          state.eraserBackgroundMode === 'transparent' ? 'transparent' : 'background-color';
        const lineMode: BrushLineMode = state.lineMode === 'ruler' ? 'ruler' : 'classic';

        return {
          ...(state as unknown as ToolState),
          ...applyProfileToLiveState(brushProfile),
          brushProfile,
          eraserProfile,
          eraserSize: eraserProfile.size,
          eraserBackgroundMode,
          recentSwatches: normalizeRecentSwatchList(state.recentSwatches),
          eyedropperSampleSize: normalizeEyedropperSampleSize(state.eyedropperSampleSize),
          lineMode,
          toolSmoothingMode:
            normalizeToolSmoothingMode(state.toolSmoothingMode) ?? getDefaultToolSmoothingMode(),
          tilingEnabled: false,
          tilingPreviewEnabled: state.tilingPreviewEnabled === true,
        };
      },
      partialize: (state) =>
        ({
          brushSize: state.brushSize,
          brushFlow: state.brushFlow,
          brushOpacity: state.brushOpacity,
          brushHardness: state.brushHardness,
          brushMaskType: state.brushMaskType,
          brushSpacing: state.brushSpacing,
          brushRoundness: state.brushRoundness,
          brushAngle: state.brushAngle,
          brushColor: state.brushColor,
          backgroundColor: state.backgroundColor,
          recentSwatches: normalizeRecentSwatchList(state.recentSwatches),
          eyedropperSampleSize: normalizeEyedropperSampleSize(state.eyedropperSampleSize),
          lineMode: state.lineMode,
          tilingPreviewEnabled: state.tilingPreviewEnabled,
          brushTexture: serializeBrushTexture(state.brushTexture),
          eraserSize: state.eraserSize,
          eraserBackgroundMode: state.eraserBackgroundMode,
          pressureSizeEnabled: state.pressureSizeEnabled,
          toolSmoothingMode: state.toolSmoothingMode,
          pressureFlowEnabled: state.pressureFlowEnabled,
          pressureOpacityEnabled: state.pressureOpacityEnabled,
          pressureCurve: state.pressureCurve,
          shapeDynamicsEnabled: state.shapeDynamicsEnabled,
          shapeDynamics: state.shapeDynamics,
          scatterEnabled: state.scatterEnabled,
          scatter: state.scatter,
          colorDynamicsEnabled: state.colorDynamicsEnabled,
          colorDynamics: state.colorDynamics,
          wetEdgeEnabled: state.wetEdgeEnabled,
          wetEdge: state.wetEdge,
          buildupEnabled: state.buildupEnabled,
          transferEnabled: state.transferEnabled,
          transfer: state.transfer,
          textureEnabled: state.textureEnabled,
          textureSettings: state.textureSettings,
          noiseEnabled: state.noiseEnabled,
          noiseSettings: state.noiseSettings,
          dualBrushEnabled: state.dualBrushEnabled,
          lastToneTool: state.lastToneTool,
          toneSettings: state.toneSettings,
          toneProfile: serializeProfile(state.toneProfile),
          brushProfile: serializeProfile(state.brushProfile),
          eraserProfile: serializeProfile(state.eraserProfile),
          dualBrush: serializeDualBrush(state.dualBrush),
          // Startup always selects the regular brush.
          ...(isToneTool(state.currentTool)
            ? applyProfileToLiveState(serializeProfile(state.brushProfile))
            : {}),
        }) as unknown as ToolState,
    }
  )
);
