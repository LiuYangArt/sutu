import type { PatternInfo, TextureSettings } from '@/components/BrushPanel/types';
import type { ToolSmoothingMode } from '@/engine/kritaParityInput/toolSmoothing/types';
export { MIN_BRUSH_SIZE, MAX_BRUSH_SIZE } from '@/utils/sliderScales';

import { isToneTool, type ToneSettings, type ToneTool } from '@/utils/toneStroke';

export type ToolType =
  | ToneTool
  | 'brush'
  | 'fan-brush'
  | 'eraser'
  | 'eyedropper'
  | 'gradient'
  | 'transform'
  | 'move'
  | 'select'
  | 'lasso'
  | 'texture-lasso'
  | 'zoom';

export function isStrokeTool(tool: ToolType | null | undefined): tool is ToolType {
  return isToneTool(tool) || tool === 'brush' || tool === 'eraser' || tool === 'fan-brush';
}

export function supportsTemporaryEyedropper(tool: ToolType | null | undefined): boolean {
  return tool === 'brush' || tool === 'eraser' || tool === 'fan-brush' || tool === 'texture-lasso';
}

export type PressureCurve = 'linear' | 'soft' | 'hard' | 'sCurve';
export type BrushLineMode = 'classic' | 'ruler';
export type BrushMaskType = 'gaussian';
export const FORCED_BRUSH_MASK_TYPE: BrushMaskType = 'gaussian';
export const RECENT_SWATCH_LIMIT = 6;
export const EYEDROPPER_SAMPLE_SIZES = [1, 3, 5, 11, 31, 51, 101] as const;
export type EyedropperSampleSize = (typeof EYEDROPPER_SAMPLE_SIZES)[number];
export const DEFAULT_EYEDROPPER_SAMPLE_SIZE: EyedropperSampleSize = 1;

export function normalizeEyedropperSampleSize(value: unknown): EyedropperSampleSize {
  return EYEDROPPER_SAMPLE_SIZES.includes(value as EyedropperSampleSize)
    ? (value as EyedropperSampleSize)
    : DEFAULT_EYEDROPPER_SAMPLE_SIZE;
}

export type ControlSource =
  | 'off'
  | 'fade'
  | 'penPressure'
  | 'penTilt'
  | 'rotation'
  | 'direction'
  | 'initial';

export interface ShapeDynamicsSettings {
  sizeJitter: number;
  sizeControl: ControlSource;
  minimumDiameter: number;
  angleJitter: number;
  angleControl: ControlSource;
  roundnessJitter: number;
  roundnessControl: ControlSource;
  minimumRoundness: number;
  flipXJitter: boolean;
  flipYJitter: boolean;
}

export const DEFAULT_SHAPE_DYNAMICS: ShapeDynamicsSettings = {
  sizeJitter: 0,
  sizeControl: 'off',
  minimumDiameter: 0,
  angleJitter: 0,
  angleControl: 'off',
  roundnessJitter: 0,
  roundnessControl: 'off',
  minimumRoundness: 25,
  flipXJitter: false,
  flipYJitter: false,
};

export interface ScatterSettings {
  scatter: number;
  scatterControl: ControlSource;
  bothAxes: boolean;
  count: number;
  countControl: ControlSource;
  countJitter: number;
}

export const DEFAULT_SCATTER_SETTINGS: ScatterSettings = {
  scatter: 0,
  scatterControl: 'off',
  bothAxes: false,
  count: 1,
  countControl: 'off',
  countJitter: 0,
};

export interface ColorDynamicsSettings {
  foregroundBackgroundJitter: number;
  foregroundBackgroundControl: ControlSource;
  applyPerTip: boolean;
  hueJitter: number;
  saturationJitter: number;
  brightnessJitter: number;
  purity: number;
}

export const DEFAULT_COLOR_DYNAMICS: ColorDynamicsSettings = {
  foregroundBackgroundJitter: 0,
  foregroundBackgroundControl: 'off',
  applyPerTip: true,
  hueJitter: 0,
  saturationJitter: 0,
  brightnessJitter: 0,
  purity: 0,
};

export interface TransferSettings {
  opacityJitter: number;
  opacityControl: ControlSource;
  minimumOpacity: number;
  flowJitter: number;
  flowControl: ControlSource;
  minimumFlow: number;
}

export const DEFAULT_TRANSFER_SETTINGS: TransferSettings = {
  opacityJitter: 0,
  opacityControl: 'off',
  minimumOpacity: 0,
  flowJitter: 0,
  flowControl: 'off',
  minimumFlow: 0,
};

export interface NoiseSettings {
  size: number;
  sizeJitter: number;
  densityJitter: number;
}

export const LOCKED_NOISE_SETTINGS: NoiseSettings = {
  size: 1,
  sizeJitter: 100,
  densityJitter: 100,
};

export const DEFAULT_NOISE_SETTINGS: NoiseSettings = { ...LOCKED_NOISE_SETTINGS };

export type DualBlendMode =
  | 'multiply'
  | 'darken'
  | 'overlay'
  | 'colorDodge'
  | 'colorBurn'
  | 'linearBurn'
  | 'hardMix'
  | 'linearHeight';

export interface DualBrushSettings {
  enabled: boolean;
  brushId: string | null;
  brushIndex: number | null;
  brushName: string | null;
  mode: DualBlendMode;
  flip: boolean;
  size: number;
  sizeRatio: number;
  spacing: number;
  roundness?: number;
  scatter: number;
  bothAxes: boolean;
  count: number;
  texture?: BrushTexture;
}

export const DEFAULT_DUAL_BRUSH: DualBrushSettings = {
  enabled: false,
  brushId: null,
  brushIndex: null,
  brushName: null,
  mode: 'multiply',
  flip: false,
  size: 25,
  sizeRatio: 1.25,
  spacing: 0.25,
  roundness: 100,
  scatter: 0,
  bothAxes: false,
  count: 1,
};

export interface BrushTexture {
  id: string;
  data: string;
  width: number;
  height: number;
  imageData?: ImageData;
  cursorPath?: string;
  cursorBounds?: { width: number; height: number };
  cursorPathLod0?: string;
  cursorPathLod1?: string;
  cursorPathLod2?: string;
  cursorComplexityLod0?: CursorComplexityData;
  cursorComplexityLod1?: CursorComplexityData;
  cursorComplexityLod2?: CursorComplexityData;
}

export interface CursorComplexityData {
  pathLen: number;
  segmentCount: number;
  contourCount: number;
}

export type EraserBackgroundMode = 'background-color' | 'transparent';

export interface BrushToolProfile {
  size: number;
  flow: number;
  opacity: number;
  hardness: number;
  maskType: BrushMaskType;
  spacing: number;
  roundness: number;
  angle: number;
  texture: BrushTexture | null;
  pressureSizeEnabled: boolean;
  pressureFlowEnabled: boolean;
  pressureOpacityEnabled: boolean;
  pressureCurve: PressureCurve;
  shapeDynamicsEnabled: boolean;
  shapeDynamics: ShapeDynamicsSettings;
  scatterEnabled: boolean;
  scatter: ScatterSettings;
  colorDynamicsEnabled: boolean;
  colorDynamics: ColorDynamicsSettings;
  wetEdgeEnabled: boolean;
  wetEdge: number;
  buildupEnabled: boolean;
  transferEnabled: boolean;
  transfer: TransferSettings;
  textureEnabled: boolean;
  textureSettings: TextureSettings;
  noiseEnabled: boolean;
  noiseSettings: NoiseSettings;
  dualBrushEnabled: boolean;
  dualBrush: DualBrushSettings;
}

export interface ToolState {
  currentTool: ToolType;
  toneProfile: BrushToolProfile;
  lastToneTool: ToneTool;
  toneSettings: ToneSettings;
  setToneSettings: (patch: Partial<ToneSettings>) => void;
  toneInverted: boolean;
  setToneInverted: (inverted: boolean) => void;
  brushSize: number;
  brushFlow: number;
  brushOpacity: number;
  brushHardness: number;
  brushMaskType: BrushMaskType;
  brushSpacing: number;
  brushRoundness: number;
  brushAngle: number;
  brushColor: string;
  backgroundColor: string;
  recentSwatches: string[];
  eyedropperSampleSize: EyedropperSampleSize;
  lineMode: BrushLineMode;
  tilingEnabled: boolean;
  tilingPreviewEnabled: boolean;
  gpuTilingPreviewSupported: boolean;
  gpuTilingPreviewMaxCanvasDimension: number | null;
  brushTexture: BrushTexture | null;
  eraserSize: number;
  eraserBackgroundMode: EraserBackgroundMode;
  brushProfile: BrushToolProfile;
  eraserProfile: BrushToolProfile;
  pressureSizeEnabled: boolean;
  toolSmoothingMode: ToolSmoothingMode;
  pressureFlowEnabled: boolean;
  pressureOpacityEnabled: boolean;
  pressureCurve: PressureCurve;
  shapeDynamicsEnabled: boolean;
  shapeDynamics: ShapeDynamicsSettings;
  scatterEnabled: boolean;
  scatter: ScatterSettings;
  colorDynamicsEnabled: boolean;
  colorDynamics: ColorDynamicsSettings;
  wetEdgeEnabled: boolean;
  wetEdge: number;
  buildupEnabled: boolean;
  transferEnabled: boolean;
  transfer: TransferSettings;
  textureEnabled: boolean;
  textureSettings: TextureSettings;
  noiseEnabled: boolean;
  noiseSettings: NoiseSettings;
  dualBrushEnabled: boolean;
  dualBrush: DualBrushSettings;
  patterns: PatternInfo[];
  brushConfigCommitRevision: number;
  setPatterns: (patterns: PatternInfo[]) => void;
  appendPatterns: (patterns: PatternInfo[]) => void;
  commitBrushConfigRevision: () => void;
  setTool: (tool: ToolType) => void;
  setBrushSize: (size: number) => void;
  setBrushFlow: (flow: number) => void;
  setBrushOpacity: (opacity: number) => void;
  setBrushHardness: (hardness: number) => void;
  setBrushMaskType: (maskType: BrushMaskType) => void;
  setBrushSpacing: (spacing: number) => void;
  setBrushRoundness: (roundness: number) => void;
  setBrushAngle: (angle: number) => void;
  setBrushColor: (color: string) => void;
  setBackgroundColor: (color: string) => void;
  setEyedropperSampleSize: (size: EyedropperSampleSize) => void;
  setLineMode: (mode: BrushLineMode) => void;
  toggleLineMode: () => void;
  setBrushTexture: (texture: BrushTexture | null) => void;
  clearBrushTexture: () => void;
  setTilingEnabled: (enabled: boolean) => void;
  toggleTiling: () => void;
  setTilingPreviewEnabled: (enabled: boolean, tilingActiveOverride?: boolean) => void;
  toggleTilingPreview: (tilingActiveOverride?: boolean) => void;
  setGpuTilingPreviewRuntimeSupport: (
    supported: boolean,
    maxCanvasDimension: number | null
  ) => void;
  setEraserSize: (size: number) => void;
  setEraserBackgroundMode: (mode: EraserBackgroundMode) => void;
  toggleEraserBackgroundMode: () => void;
  getCurrentSize: () => number;
  setCurrentSize: (size: number) => void;
  addRecentSwatch: (color: string) => void;
  clearRecentSwatches: () => void;
  swapColors: () => void;
  resetColors: () => void;
  togglePressureSize: () => void;
  setToolSmoothingMode: (mode: ToolSmoothingMode) => void;
  toggleToolSmoothingMode: () => void;
  togglePressureFlow: () => void;
  togglePressureOpacity: () => void;
  setPressureCurve: (curve: PressureCurve) => void;
  setTextureEnabled: (enabled: boolean) => void;
  toggleTexture: () => void;
  setTextureSettings: (settings: Partial<TextureSettings>) => void;
  resetTextureSettings: () => void;
  setNoiseEnabled: (enabled: boolean) => void;
  toggleNoise: () => void;
  setNoiseSettings: (settings: Partial<NoiseSettings>) => void;
  resetNoiseSettings: () => void;
  setShapeDynamicsEnabled: (enabled: boolean) => void;
  toggleShapeDynamics: () => void;
  setShapeDynamics: (settings: Partial<ShapeDynamicsSettings>) => void;
  resetShapeDynamics: () => void;
  setScatterEnabled: (enabled: boolean) => void;
  toggleScatter: () => void;
  setScatter: (settings: Partial<ScatterSettings>) => void;
  resetScatter: () => void;
  setColorDynamicsEnabled: (enabled: boolean) => void;
  toggleColorDynamics: () => void;
  setColorDynamics: (settings: Partial<ColorDynamicsSettings>) => void;
  resetColorDynamics: () => void;
  setWetEdgeEnabled: (enabled: boolean) => void;
  toggleWetEdge: () => void;
  setWetEdge: (value: number) => void;
  setBuildupEnabled: (enabled: boolean) => void;
  toggleBuildup: () => void;
  setTransferEnabled: (enabled: boolean) => void;
  toggleTransfer: () => void;
  setTransfer: (settings: Partial<TransferSettings>) => void;
  resetTransfer: () => void;
  setDualBrushEnabled: (enabled: boolean) => void;
  toggleDualBrush: () => void;
  setDualBrush: (settings: Partial<DualBrushSettings>) => void;
  resetDualBrush: () => void;
}
