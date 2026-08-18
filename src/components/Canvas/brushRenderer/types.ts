import type { TextureSettings } from '@/components/BrushPanel/types';
import type { RenderMode } from '@/stores/settings';
import type {
  BrushTexture,
  ColorDynamicsSettings,
  DualBrushSettings,
  PressureCurve,
  ScatterSettings,
  ShapeDynamicsSettings,
  TransferSettings,
} from '@/stores/tool';
import type { Rect, StrokeFinalizeDebugSnapshot } from '@/utils/strokeBuffer';
import type {
  GpuScratchHandle,
  GpuStrokePrepareResult,
  RenderBackend,
  StrokeCompositeMode,
} from '@/gpu';
import type { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import type { MaskType } from '@/utils/strokeBuffer';
import type { ToolSmoothingMode } from '@/engine/kritaParityInput/toolSmoothing/types';
import type { CanvasWrapMode } from '../tilingDab';
import type { SkysphereStrokeProjectionContext, StrokeSurfaceMode } from '@/types/skysphere';
import type { FanBrushPoint, FanBrushRenderSettings } from '@/gpu/fanBrush/fanBrushGeometry';
import type { FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
import type { ToolTextureDefinition } from '@/stores/toolTextures';
import type {
  LassoStrokePoint,
  LassoTessellationResult,
} from '@/gpu/lassoStroke/lassoTessellation';
import type { LassoTextureRenderSettings } from '@/gpu/lassoStroke/LassoTextureStrokePipeline';
export type { SkysphereStrokeProjectionContext, StrokeSurfaceMode } from '@/types/skysphere';

export type LowPressureDabClassification =
  | 'input_without_dabs'
  | 'render_invisible'
  | 'render_visible';

export interface LowPressureDabClassificationCounters {
  inputWithoutDabsCount: number;
  renderInvisibleCount: number;
  renderVisibleCount: number;
  unclassifiedCount: number;
}

export interface RenderPipelineDab {
  x: number;
  y: number;
  pressure: number;
  timestampMs?: number;
  normalizedSpeed?: number;
  timeUs?: number;
  forceLowPressureVisibility?: boolean;
}

export interface BrushRenderConfig {
  size: number;
  flow: number;
  opacity: number;
  hardness: number;
  maskType: MaskType;
  spacing: number;
  roundness: number;
  angle: number;
  color: string;
  backgroundColor: string;
  pressureSizeEnabled: boolean;
  pressureFlowEnabled: boolean;
  pressureOpacityEnabled: boolean;
  globalPressureLut?: Float32Array;
  maxBrushSpeedPxPerMs?: number;
  brushSpeedSmoothingSamples?: number;
  pressureInputGuaranteesDab?: boolean;
  toolSmoothingMode?: ToolSmoothingMode;
  toolSmoothingCanvasUnitsPerScreenPx?: number;
  pressureCurve: PressureCurve;
  texture?: BrushTexture | null;
  shapeDynamicsEnabled: boolean;
  shapeDynamics?: ShapeDynamicsSettings;
  scatterEnabled: boolean;
  scatter?: ScatterSettings;
  colorDynamicsEnabled: boolean;
  colorDynamics?: ColorDynamicsSettings;
  wetEdgeEnabled: boolean;
  wetEdge: number;
  buildupEnabled: boolean;
  transferEnabled: boolean;
  transfer?: TransferSettings;
  textureEnabled: boolean;
  textureSettings?: TextureSettings | null;
  noiseEnabled: boolean;
  noiseSize?: number;
  noiseSizeJitter?: number;
  noiseDensityJitter?: number;
  dualBrushEnabled: boolean;
  dualBrush?: DualBrushSettings;
  tilingEnabled?: boolean;
  canvasWrapMode?: CanvasWrapMode;
  surfaceMode?: StrokeSurfaceMode;
  skysphereProjection?: SkysphereStrokeProjectionContext;
  selectionHandledByGpu?: boolean;
  strokeCompositeMode: StrokeCompositeMode;
}

export interface UseBrushRendererProps {
  width: number;
  height: number;
  renderMode: RenderMode;
  benchmarkProfiler?: LatencyProfiler;
}

export interface UseBrushRendererResult {
  beginStroke: (hardness?: number, wetEdge?: number) => Promise<void>;
  renderFanBrush: (points: readonly FanBrushPoint[], settings: FanBrushRenderSettings) => void;
  prewarmFanBrushTexture: (texture: FanBrushTextureDefinition) => Promise<void>;
  renderLassoTexture: (
    points: readonly LassoStrokePoint[],
    settings: LassoTextureRenderSettings
  ) => LassoTessellationResult;
  prewarmLassoTexture: (texture: ToolTextureDefinition) => Promise<void>;
  processPoint: (
    x: number,
    y: number,
    pressure: number,
    config: BrushRenderConfig,
    pointIndex?: number,
    dynamics?: { tiltX?: number; tiltY?: number; rotation?: number },
    inputMeta?: {
      timestampMs?: number;
      source?: 'wintab' | 'macnative' | 'pointerevent';
      phase?: 'down' | 'move' | 'up' | 'hover';
      hostTimeUs?: number;
      deviceTimeUs?: number;
      sessionOwner?: 'dom_seeded' | 'native_fallback';
      ingressPath?: 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';
      seedState?: 'seed_bound' | 'seed_empty' | 'seed_rejected';
      randomSeed?: number;
    }
  ) => void;
  endStroke: (layerCtx: CanvasRenderingContext2D) => Promise<void>;
  finishPreviewStroke: () => Promise<void>;
  abortStroke: () => void;
  getPreviewCanvas: () => HTMLCanvasElement | null;
  getPreviewOpacity: () => number;
  getPreviewCompositeMode: () => StrokeCompositeMode;
  isStrokeActive: () => boolean;
  hasPreviewStroke: () => boolean;
  getLastDabPosition: () => { x: number; y: number } | null;
  getLastDabSample: () => { x: number; y: number; pressure: number } | null;
  flushPending: () => void;
  backend: RenderBackend;
  gpuAvailable: boolean;
  getDebugRects: () => Array<{ rect: Rect; label: string; color: string }> | null;
  setGpuPreviewReadbackEnabled: (enabled: boolean) => void;
  getScratchHandle: () => GpuScratchHandle | null;
  prepareStrokeEndGpu: () => Promise<GpuStrokePrepareResult>;
  clearScratchGpu: () => void;
  getGpuDirtyRect: () => Rect | null;
  getGpuRenderScale: () => number;
  getGpuDiagnosticsSnapshot: () => unknown;
  resetGpuDiagnostics: () => boolean;
  getStrokeFinalizeDebugSnapshot: () => StrokeFinalizeDebugSnapshot | null;
}

export type StrokeFinalizeTrigger = 'end-stroke' | 'prepare-gpu' | 'finish-preview';

export interface StrokeDualBrushLockState {
  locked: boolean;
  enabled: boolean;
  dualBrush: DualBrushSettings | null;
}
