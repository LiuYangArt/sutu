import { TOOL_TEXTURE_IDS, TOOL_TEXTURES, type ToolTextureId } from './toolTextures';

export type FanBrushTextureId = ToolTextureId;

export interface FanBrushTextureDefinition {
  id: FanBrushTextureId;
  bristleUrl: string;
  noiseUrl: string;
  centerV: number;
  scaleX: number;
  scaleY: number;
  cursorFadeStrength: number;
}

export const FAN_BRUSH_TEXTURES: Readonly<Record<FanBrushTextureId, FanBrushTextureDefinition>> = {
  'charcoal-taper': {
    id: 'charcoal-taper',
    bristleUrl: TOOL_TEXTURES['charcoal-taper'].maskUrl,
    noiseUrl: TOOL_TEXTURES['charcoal-taper'].colorNoiseUrl,
    centerV: 0.5,
    scaleX: 9.5,
    scaleY: 1.9,
    cursorFadeStrength: 1,
  },
  'dry-fibers': {
    id: 'dry-fibers',
    bristleUrl: TOOL_TEXTURES['dry-fibers'].maskUrl,
    noiseUrl: TOOL_TEXTURES['dry-fibers'].colorNoiseUrl,
    centerV: 0.5,
    scaleX: 7.2,
    scaleY: 2.4,
    cursorFadeStrength: 0,
  },
  'wide-rake': {
    id: 'wide-rake',
    bristleUrl: TOOL_TEXTURES['wide-rake'].maskUrl,
    noiseUrl: TOOL_TEXTURES['wide-rake'].colorNoiseUrl,
    centerV: 0.5,
    scaleX: 5.4,
    scaleY: 1.5,
    cursorFadeStrength: 0,
  },
  'radial-grain': {
    id: 'radial-grain',
    bristleUrl: TOOL_TEXTURES['radial-grain'].maskUrl,
    noiseUrl: TOOL_TEXTURES['radial-grain'].colorNoiseUrl,
    centerV: 0.5,
    scaleX: 3.4,
    scaleY: 3.4,
    cursorFadeStrength: 0,
  },
};

export const FAN_BRUSH_TEXTURE_IDS = TOOL_TEXTURE_IDS;
