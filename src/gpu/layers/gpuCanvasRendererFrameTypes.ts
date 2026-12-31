import type { TilingPreviewLayout } from './gpuCanvasRendererComposite';
import type { CommitStrokeHistoryCapture } from './gpuCanvasRendererColorEffects';
import type { Rect } from '@/utils/strokeBuffer';
import type {
  GpuCurvesRenderParams,
  GpuGradientRenderParams,
  GpuRenderableLayer,
  GpuTransformRenderParams,
  SparseScratchCompositeSource,
  StrokeCompositeMode,
} from '../types';

export interface GpuCanvasRendererOptions {
  tileSize: number;
  layerFormat: GPUTextureFormat;
  width?: number;
  height?: number;
}
export interface RenderFrameParams {
  layerId: string;
  scratchTexture: GPUTexture | null;
  strokeOpacity: number;
  compositeMode?: StrokeCompositeMode;
  renderScale: number;
}
export interface CommitStrokeParams {
  layerId: string;
  scratchTexture?: GPUTexture | null;
  scratchSource?: SparseScratchCompositeSource | null;
  dirtyRect: Rect;
  strokeOpacity: number;
  compositeMode: StrokeCompositeMode;
  renderScale: number;
  applyDither: boolean;
  ditherStrength: number;
  baseLayerCanvas?: HTMLCanvasElement | null;
  historyCapture?: CommitStrokeHistoryCapture;
}

export interface RenderLayerStackFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  scratchTexture: GPUTexture | null;
  scratchSource?: SparseScratchCompositeSource | null;
  scratchDirtyRect?: Rect | null;
  scratchUpdateRect?: Rect | null;
  scratchStrokeSessionId?: number | null;
  strokeOpacity: number;
  compositeMode?: StrokeCompositeMode;
  renderScale: number;
  gradientPreview?: GpuGradientRenderParams | null;
  curvesPreview?: GpuCurvesRenderParams | null;
  transformPreview?: GpuTransformRenderParams | null;
  tilingPreview?: RenderLayerStackTilingPreviewParams | null;
}

export interface RenderLayerStackGradientPreviewFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  gradient: GpuGradientRenderParams;
  tilingPreviewEnabled?: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
}

export interface RenderLayerStackCurvesPreviewFrameParams {
  layers: GpuRenderableLayer[];
  activeLayerId: string | null;
  curves: GpuCurvesRenderParams;
  tilingPreviewEnabled?: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
}

export interface RenderLayerStackTilingPreviewParams {
  enabled: boolean;
  layout?: TilingPreviewLayout;
}

export interface GpuLayerStackCacheStats {
  enabled: boolean;
  belowCacheHits: number;
  belowCacheMisses: number;
  belowCacheTileCount: number;
  aboveCacheHits?: number;
  aboveCacheMisses?: number;
  aboveCacheTileCount?: number;
  composedCacheHits?: number;
  composedCacheMisses?: number;
  composedCacheTileCount?: number;
  activeVisibleTileCount?: number;
  lastInvalidationReason: string | null;
}
