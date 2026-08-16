import bristleAtlasUrl from '@/assets/fan-brush/generated/fan-charcoal-bristles.png';
import colorNoiseUrl from '@/assets/fan-brush/generated/fan-charcoal-color-noise.png';

export type FanBrushTextureId = 'charcoal-taper' | 'dry-fibers' | 'wide-rake';

export interface FanBrushTextureDefinition {
  id: FanBrushTextureId;
  bristleUrl: string;
  noiseUrl: string;
  centerV: number;
  scaleX: number;
  scaleY: number;
}

export const FAN_BRUSH_TEXTURES: Readonly<Record<FanBrushTextureId, FanBrushTextureDefinition>> = {
  'charcoal-taper': {
    id: 'charcoal-taper',
    bristleUrl: bristleAtlasUrl,
    noiseUrl: colorNoiseUrl,
    centerV: 0.16,
    scaleX: 9.5,
    scaleY: 1.9,
  },
  'dry-fibers': {
    id: 'dry-fibers',
    bristleUrl: bristleAtlasUrl,
    noiseUrl: colorNoiseUrl,
    centerV: 0.48,
    scaleX: 7.2,
    scaleY: 2.4,
  },
  'wide-rake': {
    id: 'wide-rake',
    bristleUrl: bristleAtlasUrl,
    noiseUrl: colorNoiseUrl,
    centerV: 0.76,
    scaleX: 5.4,
    scaleY: 1.5,
  },
};

export const FAN_BRUSH_TEXTURE_IDS = Object.keys(FAN_BRUSH_TEXTURES) as FanBrushTextureId[];
