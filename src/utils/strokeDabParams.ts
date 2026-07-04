import type { BrushTexture, DualBrushSettings } from '@/stores/tool';
import type { TextureSettings } from '@/components/BrushPanel/types';
import type { SkysphereStrokeProjectionContext, StrokeSurfaceMode } from '@/types/skysphere';
import type { MaskType } from './strokeBuffer';

export interface DabParams {
  x: number;
  y: number;
  size: number;
  flow: number;
  hardness: number;
  maskType?: MaskType;
  color: string;
  dabOpacity?: number;
  roundness?: number;
  angle?: number;
  texture?: BrushTexture;
  textureSettings?: TextureSettings | null;
  noiseEnabled?: boolean;
  noiseSize?: number;
  noiseSizeJitter?: number;
  noiseDensityJitter?: number;
  flipX?: boolean;
  flipY?: boolean;
  wetEdge?: number;
  dualBrush?: DualBrushSettings & { brushTexture?: BrushTexture };
  baseSize?: number;
  spacing?: number;
  surfaceMode?: StrokeSurfaceMode;
  skysphereProjection?: SkysphereStrokeProjectionContext;
}
