import type { Rect } from '@/utils/strokeBuffer';
import type { BoundingBox, GPUPatternSettings } from '@/gpu/types';
import type { GPUBrushTexture } from '@/gpu/resources/TextureAtlas';
import type { SparseTileComputeDispatchItem } from '@/gpu/pipeline/computeBrushUniforms';
import type { WetEdgeSparseTileItem } from '@/gpu/pipeline/ComputeWetEdgePipeline';
import type { SparseScratchPlane } from '@/gpu/resources/SparseScratchPool';
import { computeTextureCopyRectFromLogicalRect } from '@/gpu/utils/textureCopyRect';
import {
  resolveStrokeAccumulatorPreviewUpdateRect,
  shouldUseBatchUnionRectForStrokeAccumulatorPreview,
} from '@/gpu/gpuStrokeAccumulatorPreview';
import { buildSparsePostProcessItems, buildSparseWetEdgeItems } from './sparseTileDispatch';

interface PatternResourcesHost {
  currentPatternSettings: GPUPatternSettings | null;
  patternCache: {
    getTexture: () => GPUTexture | null;
  };
}

export function shouldUseStrokeAccumulatorPatternPass(
  settings: GPUPatternSettings | null
): boolean {
  return Boolean(settings && settings.patternId && !settings.textureEachTip);
}

export function getStrokeAccumulatorPatternResources(hostInput: unknown): {
  settings: GPUPatternSettings;
  texture: GPUTexture;
} | null {
  const host = hostInput as PatternResourcesHost;
  if (!shouldUseStrokeAccumulatorPatternPass(host.currentPatternSettings)) {
    return null;
  }
  const settings = host.currentPatternSettings;
  const texture = host.patternCache.getTexture();
  if (!settings || !texture) {
    return null;
  }
  return { settings, texture };
}

export function buildStrokeAccumulatorScaledBoundingBox(args: {
  rect: Rect;
  renderScale: number;
  textureWidth: number;
  textureHeight: number;
  hasDirtyRect: (rect: Rect) => boolean;
  padTexels?: number;
}): BoundingBox | null {
  if (!args.hasDirtyRect(args.rect)) {
    return null;
  }
  const copyRect = computeTextureCopyRectFromLogicalRect(
    args.rect,
    args.renderScale,
    args.textureWidth,
    args.textureHeight,
    args.padTexels ?? 0
  );
  if (copyRect.width <= 0 || copyRect.height <= 0) {
    return null;
  }
  return {
    x: copyRect.originX,
    y: copyRect.originY,
    width: copyRect.width,
    height: copyRect.height,
  };
}

interface StrokePatternPassHost extends PatternResourcesHost {
  strokeMode: 'parametric' | 'texture';
  strokeLevelPatternPreviewActive: boolean;
  currentRenderScale: number;
  primaryScratch: SparseScratchPlane;
  displayScratch: SparseScratchPlane;
  textureAtlas: {
    getCurrentTexture: () => GPUBrushTexture | null;
  };
  computeTextureBrushPipeline: {
    dispatchStrokeLevelPatternSparseTiles: (
      encoder: GPUCommandEncoder,
      items: readonly SparseTileComputeDispatchItem[],
      brushTexture: GPUBrushTexture,
      patternTexture: GPUTexture,
      patternSettings: GPUPatternSettings
    ) => boolean;
  };
  computeBrushPipeline: {
    dispatchStrokeLevelPatternSparseTiles: (
      encoder: GPUCommandEncoder,
      items: readonly SparseTileComputeDispatchItem[],
      patternTexture: GPUTexture,
      patternSettings: GPUPatternSettings
    ) => boolean;
  };
  requestCpuFallback: (reason: string) => void;
}

export function applyStrokeAccumulatorPatternPass(
  hostInput: unknown,
  args: {
    encoder: GPUCommandEncoder;
    inputPlane: SparseScratchPlane;
    outputPlane: SparseScratchPlane;
    logicalRect: Rect;
    brushTexture?: GPUBrushTexture | null;
  }
): SparseScratchPlane | null {
  const host = hostInput as StrokePatternPassHost;
  const resources = getStrokeAccumulatorPatternResources(host);
  if (!resources) {
    host.strokeLevelPatternPreviewActive = false;
    return args.inputPlane;
  }

  const bbox = buildStrokeAccumulatorScaledBoundingBox({
    rect: args.logicalRect,
    renderScale: host.currentRenderScale,
    textureWidth: args.inputPlane.textureWidth,
    textureHeight: args.inputPlane.textureHeight,
    hasDirtyRect: (rect) => rect.right > rect.left && rect.bottom > rect.top,
  });
  if (!bbox) {
    host.strokeLevelPatternPreviewActive = false;
    return args.inputPlane;
  }

  const items = buildSparsePostProcessItems({
    encoder: args.encoder,
    inputPlane: args.inputPlane,
    outputPlane: args.outputPlane,
    bbox,
  });
  if (items.length === 0) {
    host.strokeLevelPatternPreviewActive = false;
    return args.inputPlane;
  }

  let success = false;
  if (host.strokeMode === 'texture') {
    const activeBrushTexture = args.brushTexture ?? host.textureAtlas.getCurrentTexture();
    if (!activeBrushTexture) {
      host.strokeLevelPatternPreviewActive = false;
      return args.inputPlane;
    }
    success = host.computeTextureBrushPipeline.dispatchStrokeLevelPatternSparseTiles(
      args.encoder,
      items,
      activeBrushTexture,
      resources.texture,
      resources.settings
    );
  } else {
    success = host.computeBrushPipeline.dispatchStrokeLevelPatternSparseTiles(
      args.encoder,
      items,
      resources.texture,
      resources.settings
    );
  }

  if (!success) {
    host.requestCpuFallback('GPU stroke-level texture post-process failed');
    host.strokeLevelPatternPreviewActive = false;
    return null;
  }

  host.strokeLevelPatternPreviewActive = true;
  return args.outputPlane;
}

interface WetEdgeDisplayHost {
  wetEdgePipeline: {
    dispatchTiles: (
      encoder: GPUCommandEncoder,
      items: readonly WetEdgeSparseTileItem[],
      hardness: number,
      strength: number
    ) => void;
  };
  displayScratch: SparseScratchPlane;
  dirtyRect: Rect;
  wetEdgeStrength: number;
  currentRenderScale: number;
}

export function applyStrokeAccumulatorWetEdgeDisplay(
  hostInput: unknown,
  args: {
    encoder: GPUCommandEncoder;
    inputPlane: SparseScratchPlane;
    context: 'primary' | 'primary-texture';
    hardness: number;
    logicalRect?: Rect | null;
  }
): void {
  const host = hostInput as WetEdgeDisplayHost;
  const targetRect = args.logicalRect ?? host.dirtyRect;
  const bbox = buildStrokeAccumulatorScaledBoundingBox({
    rect: targetRect,
    renderScale: host.currentRenderScale,
    textureWidth: args.inputPlane.textureWidth,
    textureHeight: args.inputPlane.textureHeight,
    hasDirtyRect: (rect) => rect.right > rect.left && rect.bottom > rect.top,
  });
  if (!bbox) return;

  const items = buildSparseWetEdgeItems({
    encoder: args.encoder,
    inputPlane: args.inputPlane,
    outputPlane: host.displayScratch,
    bbox,
  });
  host.wetEdgePipeline.dispatchTiles(args.encoder, items, args.hardness, host.wetEdgeStrength);
}

interface StrokePostSubmitHost extends StrokePatternPassHost, WetEdgeDisplayHost {
  device: {
    createCommandEncoder: (args: { label: string }) => GPUCommandEncoder;
  };
  dualBlendScratch: SparseScratchPlane;
  submitEncoder: (encoder: GPUCommandEncoder, label: string) => void;
}

export function submitStrokeAccumulatorPatternPostProcess(
  hostInput: unknown,
  args: {
    runPostProcessPass: boolean;
    wetEdgeActive: boolean;
    context: 'primary' | 'primary-texture';
    wetEdgeHardness: number;
    postEncoderLabel: string;
    submitLabel: string;
    brushTexture?: GPUBrushTexture | null;
    logicalRect?: Rect | null;
  }
): boolean {
  const host = hostInput as StrokePostSubmitHost;
  if (!args.runPostProcessPass) {
    return true;
  }

  const targetRect = args.logicalRect ?? host.dirtyRect;
  const postEncoder = host.device.createCommandEncoder({
    label: args.postEncoderLabel,
  });
  const strokePatternOutput = args.wetEdgeActive ? host.dualBlendScratch : host.displayScratch;
  const strokePatternInput = applyStrokeAccumulatorPatternPass(host, {
    encoder: postEncoder,
    inputPlane: host.primaryScratch,
    outputPlane: strokePatternOutput,
    logicalRect: targetRect,
    brushTexture: args.brushTexture ?? null,
  });
  if (!strokePatternInput) {
    return false;
  }

  if (args.wetEdgeActive) {
    applyStrokeAccumulatorWetEdgeDisplay(host, {
      encoder: postEncoder,
      inputPlane: strokePatternInput,
      context: args.context,
      hardness: args.wetEdgeHardness,
      logicalRect: targetRect,
    });
  }
  host.submitEncoder(postEncoder, args.submitLabel);
  return true;
}

export function getStrokeAccumulatorCombinedDirtyRect(args: {
  dirtyRect: Rect;
  dualDirtyRect: Rect;
  dualMaskActive: boolean;
  hasDirtyRect: (rect: Rect) => boolean;
}): Rect {
  const primaryValid = args.hasDirtyRect(args.dirtyRect);
  const dualValid = args.dualMaskActive && args.hasDirtyRect(args.dualDirtyRect);

  if (!primaryValid && dualValid) {
    return { ...args.dualDirtyRect };
  }
  if (!dualValid) {
    return { ...args.dirtyRect };
  }

  return {
    left: Math.min(args.dirtyRect.left, args.dualDirtyRect.left),
    top: Math.min(args.dirtyRect.top, args.dualDirtyRect.top),
    right: Math.max(args.dirtyRect.right, args.dualDirtyRect.right),
    bottom: Math.max(args.dirtyRect.bottom, args.dualDirtyRect.bottom),
  };
}

export function getStrokeAccumulatorPreviewUpdateRect(args: {
  combinedDirtyRect: Rect;
  pendingPreviewRect: Rect | null;
  hasDirtyRect: (rect: Rect) => boolean;
}): { rect: Rect; source: 'combined-dirty' | 'batch-union'; pendingPreviewRect: Rect | null } {
  return resolveStrokeAccumulatorPreviewUpdateRect({
    combinedDirtyRect: args.combinedDirtyRect,
    pendingPreviewRect: args.pendingPreviewRect,
    useBatchUnionRect: shouldUseBatchUnionRectForStrokeAccumulatorPreview(),
    hasDirtyRect: args.hasDirtyRect,
  });
}
