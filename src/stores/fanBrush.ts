import { create } from 'zustand';
import type { FanBrushTextureId } from './fanBrushTextures';

export type FanBrushStyleId = 'fan-charcoal' | 'dry-fan' | 'color-fan';

export interface FanBrushSettings {
  styleId: FanBrushStyleId;
  textureId: FanBrushTextureId;
  opacity: number;
  bristleDensity: number;
  distortion: number;
  colorJitter: number;
}

export interface FanBrushStyle extends FanBrushSettings {
  bristleWidth: number;
  edgeFade: number;
  noiseFrequency: number;
  saturation: number;
  seedOffset: number;
}

export const FAN_BRUSH_STYLES: Readonly<Record<FanBrushStyleId, FanBrushStyle>> = {
  'fan-charcoal': {
    styleId: 'fan-charcoal',
    textureId: 'charcoal-taper',
    opacity: 1,
    bristleDensity: 72,
    distortion: 58,
    colorJitter: 22,
    bristleWidth: 0.42,
    edgeFade: 0.82,
    noiseFrequency: 9,
    saturation: 0.75,
    seedOffset: 11,
  },
  'dry-fan': {
    styleId: 'dry-fan',
    textureId: 'dry-fibers',
    opacity: 0.88,
    bristleDensity: 38,
    distortion: 34,
    colorJitter: 8,
    bristleWidth: 0.3,
    edgeFade: 0.72,
    noiseFrequency: 13,
    saturation: 0.5,
    seedOffset: 29,
  },
  'color-fan': {
    styleId: 'color-fan',
    textureId: 'wide-rake',
    opacity: 0.86,
    bristleDensity: 64,
    distortion: 46,
    colorJitter: 78,
    bristleWidth: 0.48,
    edgeFade: 0.88,
    noiseFrequency: 7,
    saturation: 1,
    seedOffset: 47,
  },
};

const cloneStyle = (styleId: FanBrushStyleId): FanBrushSettings => {
  const { textureId, opacity, bristleDensity, distortion, colorJitter } = FAN_BRUSH_STYLES[styleId];
  return { styleId, textureId, opacity, bristleDensity, distortion, colorJitter };
};

interface FanBrushState extends FanBrushSettings {
  setStyle: (styleId: FanBrushStyleId) => void;
  setTexture: (textureId: FanBrushTextureId) => void;
  setOpacity: (value: number) => void;
  setBristleDensity: (value: number) => void;
  setDistortion: (value: number) => void;
  setColorJitter: (value: number) => void;
  reset: () => void;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export const useFanBrushStore = create<FanBrushState>((set, get) => ({
  ...cloneStyle('fan-charcoal'),
  setStyle: (styleId) => set(cloneStyle(styleId)),
  setTexture: (textureId) => set({ textureId }),
  setOpacity: (opacity) => set({ opacity: clamp(opacity, 0.01, 1) }),
  setBristleDensity: (bristleDensity) => set({ bristleDensity: clamp(bristleDensity, 1, 100) }),
  setDistortion: (distortion) => set({ distortion: clamp(distortion, 0, 100) }),
  setColorJitter: (colorJitter) => set({ colorJitter: clamp(colorJitter, 0, 100) }),
  reset: () => set(cloneStyle(get().styleId)),
}));
