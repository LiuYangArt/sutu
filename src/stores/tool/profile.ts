import { DEFAULT_TEXTURE_SETTINGS } from '@/components/BrushPanel/types';
import { normalizeHex } from '@/utils/colorUtils';
import type { ToolState } from './schema';
import {
  DEFAULT_COLOR_DYNAMICS,
  DEFAULT_DUAL_BRUSH,
  DEFAULT_NOISE_SETTINGS,
  DEFAULT_SCATTER_SETTINGS,
  DEFAULT_SHAPE_DYNAMICS,
  DEFAULT_TRANSFER_SETTINGS,
  FORCED_BRUSH_MASK_TYPE,
  LOCKED_NOISE_SETTINGS,
  MAX_BRUSH_SIZE,
  MIN_BRUSH_SIZE,
  RECENT_SWATCH_LIMIT,
  type BrushTexture,
  type BrushToolProfile,
  type CursorComplexityData,
  type DualBrushSettings,
  type PressureCurve,
  type ToolType,
} from './schema';

import { isToneTool } from '@/utils/toneStroke';

type BrushProfileTool = 'brush' | 'eraser' | 'tone';

export const clampSize = (size: number): number =>
  Math.max(MIN_BRUSH_SIZE, Math.min(MAX_BRUSH_SIZE, size));
export const clampTextureScale = (scale: number): number => Math.max(1, Math.min(1000, scale));
export const clampDualSizeRatio = (ratio: number): number => Math.max(0, Math.min(10, ratio));

export function computeDualSizeFromRatio(brushSize: number, ratio: number): number {
  return clampSize(brushSize * clampDualSizeRatio(ratio));
}

function computeDualSizeRatioFromSize(brushSize: number, size: number): number {
  if (brushSize <= 0) return 1;
  return clampDualSizeRatio(clampSize(size) / brushSize);
}

export function normalizeDualBrush(
  brushSize: number,
  current: DualBrushSettings,
  patch: Partial<DualBrushSettings>
): DualBrushSettings {
  const next = { ...current, ...patch };
  if (patch.sizeRatio !== undefined) {
    const ratio = clampDualSizeRatio(patch.sizeRatio);
    return { ...next, sizeRatio: ratio, size: computeDualSizeFromRatio(brushSize, ratio) };
  }
  if (patch.size !== undefined) {
    const size = clampSize(patch.size);
    return { ...next, size, sizeRatio: computeDualSizeRatioFromSize(brushSize, size) };
  }
  const ratio =
    typeof next.sizeRatio === 'number' && Number.isFinite(next.sizeRatio)
      ? clampDualSizeRatio(next.sizeRatio)
      : computeDualSizeRatioFromSize(brushSize, next.size);
  return { ...next, size: clampSize(next.size), sizeRatio: ratio };
}

export function applyPressureCurve(pressure: number, curve: PressureCurve): number {
  const p = Math.max(0, Math.min(1, pressure));
  switch (curve) {
    case 'soft':
      return 1 - (1 - p) * (1 - p);
    case 'hard':
      return p * p;
    case 'sCurve':
      return p * p * (3 - 2 * p);
    default:
      return p;
  }
}

function toBrushProfileTool(tool: ToolType): BrushProfileTool | null {
  if (isToneTool(tool)) return 'tone';
  if (tool === 'brush' || tool === 'eraser') {
    return tool;
  }
  return null;
}

export function isSameCaseInsensitiveText(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function normalizeRecentSwatchColor(color: string): string | null {
  const trimmed = color.trim();
  const raw = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(raw)) {
    return null;
  }
  return `#${normalizeHex(raw).toUpperCase()}`;
}

export function normalizeRecentSwatchList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const normalized: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const color = normalizeRecentSwatchColor(item);
    if (!color) continue;
    if (normalized.some((entry) => isSameCaseInsensitiveText(entry, color))) continue;
    normalized.push(color);
    if (normalized.length >= RECENT_SWATCH_LIMIT) break;
  }
  return normalized;
}

function cloneCursorBounds(
  bounds: BrushTexture['cursorBounds'] | undefined
): BrushTexture['cursorBounds'] | undefined {
  if (!bounds) return undefined;
  return { width: bounds.width, height: bounds.height };
}

function cloneCursorComplexity(
  complexity: BrushTexture['cursorComplexityLod0'] | undefined
): BrushTexture['cursorComplexityLod0'] | undefined {
  if (!complexity) return undefined;
  return {
    pathLen: complexity.pathLen,
    segmentCount: complexity.segmentCount,
    contourCount: complexity.contourCount,
  };
}

export function cloneBrushTexture(texture: BrushTexture | null): BrushTexture | null {
  if (!texture) return null;
  return {
    ...texture,
    cursorBounds: cloneCursorBounds(texture.cursorBounds),
    cursorComplexityLod0: cloneCursorComplexity(texture.cursorComplexityLod0),
    cursorComplexityLod1: cloneCursorComplexity(texture.cursorComplexityLod1),
    cursorComplexityLod2: cloneCursorComplexity(texture.cursorComplexityLod2),
  };
}

export function cloneDualBrushSettings(dual: DualBrushSettings): DualBrushSettings {
  return {
    ...dual,
    texture: cloneBrushTexture(dual.texture ?? null) ?? undefined,
  };
}

export function normalizeBrushProfile(profile: BrushToolProfile): BrushToolProfile {
  const size = clampSize(profile.size);
  const dualBrush = normalizeDualBrush(size, cloneDualBrushSettings(profile.dualBrush), {});
  return {
    size,
    flow: Math.max(0.01, Math.min(1, profile.flow)),
    opacity: Math.max(0.01, Math.min(1, profile.opacity)),
    hardness: Math.max(0, Math.min(100, profile.hardness)),
    maskType: FORCED_BRUSH_MASK_TYPE,
    spacing: Math.max(0.01, Math.min(10, profile.spacing)),
    roundness: Math.max(1, Math.min(100, profile.roundness)),
    angle: ((profile.angle % 360) + 360) % 360,
    texture: cloneBrushTexture(profile.texture),
    pressureSizeEnabled: profile.pressureSizeEnabled,
    pressureFlowEnabled: profile.pressureFlowEnabled,
    pressureOpacityEnabled: profile.pressureOpacityEnabled,
    pressureCurve: profile.pressureCurve,
    shapeDynamicsEnabled: profile.shapeDynamicsEnabled,
    shapeDynamics: { ...profile.shapeDynamics },
    scatterEnabled: profile.scatterEnabled,
    scatter: { ...profile.scatter },
    colorDynamicsEnabled: profile.colorDynamicsEnabled,
    colorDynamics: {
      ...profile.colorDynamics,
      applyPerTip: profile.colorDynamics.applyPerTip !== false,
    },
    wetEdgeEnabled: profile.wetEdgeEnabled,
    wetEdge: Math.max(0, Math.min(1, profile.wetEdge)),
    buildupEnabled: profile.buildupEnabled,
    transferEnabled: profile.transferEnabled,
    transfer: { ...profile.transfer },
    textureEnabled: profile.textureEnabled,
    textureSettings: { ...profile.textureSettings },
    noiseEnabled: profile.noiseEnabled,
    noiseSettings: { ...LOCKED_NOISE_SETTINGS },
    dualBrushEnabled: profile.dualBrushEnabled,
    dualBrush,
  };
}

export function getDefaultBrushProfile(): BrushToolProfile {
  return normalizeBrushProfile({
    size: 20,
    flow: 1,
    opacity: 1,
    hardness: 100,
    maskType: FORCED_BRUSH_MASK_TYPE,
    spacing: 0.25,
    roundness: 100,
    angle: 0,
    texture: null,
    pressureSizeEnabled: false,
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
  });
}

export function snapshotProfileFromLiveState(state: ToolState): BrushToolProfile {
  return normalizeBrushProfile({
    size: state.brushSize,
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
    noiseSettings: { ...state.noiseSettings },
    dualBrushEnabled: state.dualBrushEnabled,
    dualBrush: state.dualBrush,
  });
}

export function applyProfileToLiveState(profile: BrushToolProfile): Partial<ToolState> {
  return {
    brushSize: profile.size,
    brushFlow: profile.flow,
    brushOpacity: profile.opacity,
    brushHardness: profile.hardness,
    brushMaskType: profile.maskType,
    brushSpacing: profile.spacing,
    brushRoundness: profile.roundness,
    brushAngle: profile.angle,
    brushTexture: cloneBrushTexture(profile.texture),
    pressureSizeEnabled: profile.pressureSizeEnabled,
    pressureFlowEnabled: profile.pressureFlowEnabled,
    pressureOpacityEnabled: profile.pressureOpacityEnabled,
    pressureCurve: profile.pressureCurve,
    shapeDynamicsEnabled: profile.shapeDynamicsEnabled,
    shapeDynamics: { ...profile.shapeDynamics },
    scatterEnabled: profile.scatterEnabled,
    scatter: { ...profile.scatter },
    colorDynamicsEnabled: profile.colorDynamicsEnabled,
    colorDynamics: { ...profile.colorDynamics },
    wetEdgeEnabled: profile.wetEdgeEnabled,
    wetEdge: profile.wetEdge,
    buildupEnabled: profile.buildupEnabled,
    transferEnabled: profile.transferEnabled,
    transfer: { ...profile.transfer },
    textureEnabled: profile.textureEnabled,
    textureSettings: { ...profile.textureSettings },
    noiseEnabled: profile.noiseEnabled,
    noiseSettings: { ...profile.noiseSettings },
    dualBrushEnabled: profile.dualBrushEnabled,
    dualBrush: cloneDualBrushSettings(profile.dualBrush),
  };
}

export function syncActiveProfilePatch(
  state: ToolState,
  patch: Partial<ToolState>
): Partial<ToolState> {
  const tool = toBrushProfileTool(state.currentTool);
  if (!tool) {
    return patch;
  }
  const nextLike = { ...state, ...patch } as ToolState;
  const snapshot = snapshotProfileFromLiveState(nextLike);
  if (tool === 'tone') return { ...patch, toneProfile: snapshot };
  if (tool === 'brush') {
    return { ...patch, brushProfile: snapshot };
  }
  return { ...patch, eraserProfile: snapshot, eraserSize: snapshot.size };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function coerceCursorComplexity(value: unknown): CursorComplexityData | undefined {
  if (!isRecord(value)) return undefined;
  const pathLen = typeof value.pathLen === 'number' ? value.pathLen : null;
  const segmentCount = typeof value.segmentCount === 'number' ? value.segmentCount : null;
  const contourCount = typeof value.contourCount === 'number' ? value.contourCount : null;
  if (pathLen === null || segmentCount === null || contourCount === null) {
    return undefined;
  }
  if (
    !Number.isFinite(pathLen) ||
    !Number.isFinite(segmentCount) ||
    !Number.isFinite(contourCount)
  ) {
    return undefined;
  }
  return { pathLen, segmentCount, contourCount };
}

export function coerceBrushTexture(
  value: unknown,
  fallback: BrushTexture | null
): BrushTexture | null {
  if (!isRecord(value)) return cloneBrushTexture(fallback);
  const textureId = typeof value.id === 'string' ? value.id : null;
  const width = typeof value.width === 'number' ? value.width : null;
  const height = typeof value.height === 'number' ? value.height : null;
  if (!textureId || width === null || height === null) return cloneBrushTexture(fallback);
  return {
    id: textureId,
    data: typeof value.data === 'string' ? value.data : '',
    width,
    height,
    cursorPath: typeof value.cursorPath === 'string' ? value.cursorPath : undefined,
    cursorPathLod0: typeof value.cursorPathLod0 === 'string' ? value.cursorPathLod0 : undefined,
    cursorPathLod1: typeof value.cursorPathLod1 === 'string' ? value.cursorPathLod1 : undefined,
    cursorPathLod2: typeof value.cursorPathLod2 === 'string' ? value.cursorPathLod2 : undefined,
    cursorBounds: isRecord(value.cursorBounds)
      ? {
          width: typeof value.cursorBounds.width === 'number' ? value.cursorBounds.width : width,
          height:
            typeof value.cursorBounds.height === 'number' ? value.cursorBounds.height : height,
        }
      : undefined,
    cursorComplexityLod0: coerceCursorComplexity(value.cursorComplexityLod0),
    cursorComplexityLod1: coerceCursorComplexity(value.cursorComplexityLod1),
    cursorComplexityLod2: coerceCursorComplexity(value.cursorComplexityLod2),
  };
}

export function coerceBrushProfile(value: unknown, fallback: BrushToolProfile): BrushToolProfile {
  if (!isRecord(value)) {
    return normalizeBrushProfile(fallback);
  }
  const raw = value as Partial<BrushToolProfile> & Record<string, unknown>;
  return normalizeBrushProfile({
    ...fallback,
    ...raw,
    texture: coerceBrushTexture(raw.texture, fallback.texture),
    shapeDynamics: isRecord(raw.shapeDynamics)
      ? { ...fallback.shapeDynamics, ...raw.shapeDynamics }
      : { ...fallback.shapeDynamics },
    scatter: isRecord(raw.scatter)
      ? { ...fallback.scatter, ...raw.scatter }
      : { ...fallback.scatter },
    colorDynamics: isRecord(raw.colorDynamics)
      ? { ...fallback.colorDynamics, ...raw.colorDynamics }
      : { ...fallback.colorDynamics },
    transfer: isRecord(raw.transfer)
      ? { ...fallback.transfer, ...raw.transfer }
      : { ...fallback.transfer },
    textureSettings: isRecord(raw.textureSettings)
      ? { ...fallback.textureSettings, ...raw.textureSettings }
      : { ...fallback.textureSettings },
    noiseSettings: isRecord(raw.noiseSettings)
      ? { ...fallback.noiseSettings, ...raw.noiseSettings }
      : { ...fallback.noiseSettings },
    dualBrush: isRecord(raw.dualBrush)
      ? normalizeDualBrush(
          typeof raw.size === 'number' ? raw.size : fallback.size,
          { ...fallback.dualBrush, ...raw.dualBrush },
          {}
        )
      : cloneDualBrushSettings(fallback.dualBrush),
  });
}

export function serializeBrushTexture(texture: BrushTexture | null): BrushTexture | null {
  if (!texture) return null;
  const cloned = cloneBrushTexture(texture);
  return cloned ? { ...cloned, imageData: undefined } : null;
}

export function serializeDualBrush(dual: DualBrushSettings): DualBrushSettings {
  return {
    ...dual,
    texture: dual.texture ? (serializeBrushTexture(dual.texture) ?? undefined) : undefined,
  };
}

export function serializeProfile(profile: BrushToolProfile): BrushToolProfile {
  return {
    ...profile,
    texture: serializeBrushTexture(profile.texture),
    shapeDynamics: { ...profile.shapeDynamics },
    scatter: { ...profile.scatter },
    colorDynamics: { ...profile.colorDynamics },
    transfer: { ...profile.transfer },
    textureSettings: { ...profile.textureSettings },
    noiseSettings: { ...profile.noiseSettings },
    dualBrush: serializeDualBrush(profile.dualBrush),
  };
}
