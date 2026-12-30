/**
 * GPU Rendering Module
 *
 * WebGPU-accelerated brush rendering for Sutu.
 * Provides GPU-based stroke accumulation with automatic fallback to Canvas 2D.
 */

// Types
export type {
  DabInstanceData,
  TextureDabInstanceData,
  GPUContextState,
  BoundingBox,
  RenderBackend,
  IGPUStrokeAccumulator,
  GPUDabParams,
  StrokeCompositeMode,
  SparseScratchTileRef,
  SparseScratchCompositeSource,
  GpuScratchHandle,
  GpuStrokePrepareResult,
  GpuStrokeCommitResult,
  GpuBrushCommitReadbackMode,
  GpuBrushCommitMetricsSnapshot,
  GpuLayerBlendModeM3,
  GpuRenderableLayer,
  GpuGradientPoint,
  GpuGradientConfig,
  GpuGradientRenderParams,
  GpuCurvesRenderParams,
  GpuSelectionFillConfig,
  GpuSelectionFillRenderParams,
  GpuTransformQuality,
  GpuTransformSourceBoundsSpace,
  GpuTransformCell,
  GpuTransformRenderParams,
} from './types';

export {
  DAB_INSTANCE_SIZE,
  DAB_FLOATS_PER_INSTANCE,
  TEXTURE_DAB_INSTANCE_SIZE,
  TEXTURE_DAB_FLOATS_PER_INSTANCE,
  INITIAL_INSTANCE_CAPACITY,
  BATCH_SIZE_THRESHOLD,
  BATCH_TIME_THRESHOLD_MS,
} from './types';

// Core
export { GPUContext, shouldUseGPU, reportGPUFallback } from './context';
export { GPUStrokeAccumulator } from './GPUStrokeAccumulator';
export {
  SparseScratchTilePool,
  SparseScratchPlane,
  SPARSE_SCRATCH_TILE_SIZE,
  SPARSE_SCRATCH_BYTES_PER_TILE,
  DEFAULT_MAX_IDLE_SCRATCH_TILES,
  resolveSparseTileCoordForDocTile,
} from './resources/SparseScratchPool';
export type { SparseScratchTile, SparseScratchPoolStats } from './resources/SparseScratchPool';
export {
  prewarmAccumulatorFanBrush,
  renderAccumulatorFanBrush,
} from './fanBrush/fanBrushAccumulatorHost';
export {
  prewarmAccumulatorLassoTexture,
  renderAccumulatorLassoTexture,
} from './lassoStroke/lassoStrokeAccumulatorHost';
export { LassoTextureStrokePipeline } from './lassoStroke/LassoTextureStrokePipeline';
export type { LassoTextureRenderSettings } from './lassoStroke/LassoTextureStrokePipeline';
export type { LassoStrokePoint, LassoTessellationResult } from './lassoStroke/lassoTessellation';
export type { GpuTilingPreviewSupportResult } from './tilingPreviewLimits';
export { evaluateGpuTilingPreviewSupport } from './tilingPreviewLimits';

// Layers
export { GpuCanvasRenderer } from './layers/GpuCanvasRenderer';
export type {
  ViewportTransformParams,
  ViewportDisplayFilterMode,
} from './layers/gpuViewportDisplay';
export {
  computeViewportPhysicalSize,
  docPointToViewportPhysicalPixel,
  resolveViewportDisplayFilterMode,
} from './layers/gpuViewportDisplay';
export { GpuLayerStore } from './layers/GpuLayerStore';
export { TileResidencyManager } from './layers/TileResidencyManager';
export { SelectionMaskGpu } from './layers/SelectionMaskGpu';
export { GpuStrokeCommitCoordinator } from './layers/GpuStrokeCommitCoordinator';
export { GpuStrokeHistoryStore } from './layers/GpuStrokeHistoryStore';
export type {
  GpuStrokeHistoryDirection,
  GpuStrokeHistorySnapshotMode,
  GpuStrokeHistoryApplyPayload,
  GpuStrokeHistoryStats,
  GpuStrokeHistoryTileApplyItem,
  GpuStrokeHistoryTileSnapshot,
  GpuStrokeHistoryTileSnapshotItem,
} from './layers/GpuStrokeHistoryStore';
export {
  clampResidencyBudgetBytes,
  computeResidencyBudgetFromProbe,
  loadResidencyBudget,
  persistResidencyBudgetFromProbe,
} from './layers/ResidencyBudget';
