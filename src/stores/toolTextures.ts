import charcoalTaperUrl from '@/assets/fan-brush/generated/fan-charcoal-bristles.png';
import colorNoiseUrl from '@/assets/fan-brush/generated/fan-charcoal-color-noise.png';
import dryFibersUrl from '@/assets/tool-textures/generated/tool-dry-fibers-alpha.png';
import radialGrainUrl from '@/assets/tool-textures/generated/tool-radial-grain-alpha.png';
import wideRakeUrl from '@/assets/tool-textures/generated/tool-wide-rake-alpha.png';

export type ToolTextureId = 'charcoal-taper' | 'dry-fibers' | 'wide-rake' | 'radial-grain';

export interface ToolTextureDefinition {
  id: ToolTextureId;
  maskUrl: string;
  colorNoiseUrl: string;
}

export const TOOL_TEXTURES: Readonly<Record<ToolTextureId, ToolTextureDefinition>> = {
  'charcoal-taper': {
    id: 'charcoal-taper',
    maskUrl: charcoalTaperUrl,
    colorNoiseUrl,
  },
  'dry-fibers': {
    id: 'dry-fibers',
    maskUrl: dryFibersUrl,
    colorNoiseUrl,
  },
  'wide-rake': {
    id: 'wide-rake',
    maskUrl: wideRakeUrl,
    colorNoiseUrl,
  },
  'radial-grain': {
    id: 'radial-grain',
    maskUrl: radialGrainUrl,
    colorNoiseUrl,
  },
};

export const TOOL_TEXTURE_IDS = Object.keys(TOOL_TEXTURES) as ToolTextureId[];

export function isToolTextureId(value: unknown): value is ToolTextureId {
  return typeof value === 'string' && value in TOOL_TEXTURES;
}
