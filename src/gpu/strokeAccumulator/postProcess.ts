import type { Rect } from '@/utils/strokeBuffer';
import type { BoundingBox, GPUPatternSettings } from '@/gpu/types';
import type { GPUBrushTexture } from '@/gpu/resources/TextureAtlas';
import { computeTextureCopyRectFromLogicalRect } from '@/gpu/utils/textureCopyRect';
import {
  resolveStrokeAccumulatorPreviewUpdateRect,
  shouldUseBatchUnionRectForStrokeAccumulatorPreview,
} from '@/gpu/gpuStrokeAccumulatorPreview';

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
  pingPongBuffer: {
    textureWidth: number;
    textureHeight: number;
    source: GPUTexture;
    display: GPUTexture;
  };
  textureAtlas: {
    getCurrentTexture: () => GPUBrushTexture | null;
  };
  computeTextureBrushPipeline: {
    dispatchStrokeLevelPattern: (
      encoder: GPUCommandEncoder,
      inputTexture: GPUTexture,
      outputTexture: GPUTexture,
      brushTexture: GPUBrushTexture,
      patternTexture: GPUTexture,
      patternSettings: GPUPatternSettings,
      bbox: BoundingBox
    ) => boolean;
  };
  computeBrushPipeline: {
    dispatchStrokeLevelPattern: (
      encoder: GPUCommandEncoder,
      inputTexture: GPUTexture,
      outputTexture: GPUTexture,
      patternTexture: GPUTexture,
      patternSettings: GPUPatternSettings,
      bbox: BoundingBox
    ) => boolean;
  };
  requestCpuFallback: (reason: string) => void;
}

export function applyStrokeAccumulatorPatternPass(
  hostInput: unknown,
  args: {
    encoder: GPUCommandEncoder;
    inputTexture: GPUTexture;
    outputTexture: GPUTexture;
    logicalRect: Rect;
    brushTexture?: GPUBrushTexture | null;
  }
): GPUTexture | null {
  const host = hostInput as StrokePatternPassHost;
  const resources = getStrokeAccumulatorPatternResources(host);
  if (!resources) {
    host.strokeLevelPatternPreviewActive = false;
    return args.inputTexture;
  }

  const bbox = buildStrokeAccumulatorScaledBoundingBox({
    rect: args.logicalRect,
    renderScale: host.currentRenderScale,
    textureWidth: host.pingPongBuffer.textureWidth,
    textureHeight: host.pingPongBuffer.textureHeight,
    hasDirtyRect: (rect) => rect.right > rect.left && rect.bottom > rect.top,
  });
  if (!bbox) {
    host.strokeLevelPatternPreviewActive = false;
    return args.inputTexture;
  }

  let success = false;
  if (host.strokeMode === 'texture') {
    const activeBrushTexture = args.brushTexture ?? host.textureAtlas.getCurrentTexture();
    if (!activeBrushTexture) {
      host.strokeLevelPatternPreviewActive = false;
      return args.inputTexture;
    }
    success = host.computeTextureBrushPipeline.dispatchStrokeLevelPattern(
      args.encoder,
      args.inputTexture,
      args.outputTexture,
      activeBrushTexture,
      resources.texture,
      resources.settings,
      bbox
    );
  } else {
    success = host.computeBrushPipeline.dispatchStrokeLevelPattern(
      args.encoder,
      args.inputTexture,
      args.outputTexture,
      resources.texture,
      resources.settings,
      bbox
    );
  }

  if (!success) {
    host.requestCpuFallback('GPU stroke-level texture post-process failed');
    host.strokeLevelPatternPreviewActive = false;
    return null;
  }

  host.strokeLevelPatternPreviewActive = true;
  return args.outputTexture;
}

interface WetEdgeDisplayHost {
  wetEdgePipeline: {
    dispatch: (
      encoder: GPUCommandEncoder,
      inputTexture: GPUTexture,
      outputTexture: GPUTexture,
      rect: Rect,
      hardness: number,
      strength: number,
      renderScale: number
    ) => void;
  };
  pingPongBuffer: {
    textureWidth: number;
    textureHeight: number;
    source: GPUTexture;
    display: GPUTexture;
  };
  dirtyRect: Rect;
  wetEdgeStrength: number;
  currentRenderScale: number;
}

export function applyStrokeAccumulatorWetEdgeDisplay(
  hostInput: unknown,
  args: {
    encoder: GPUCommandEncoder;
    inputTexture: GPUTexture;
    context: 'primary' | 'primary-texture';
    hardness: number;
    logicalRect?: Rect | null;
  }
): void {
  const host = hostInput as WetEdgeDisplayHost;
  const targetRect = args.logicalRect ?? host.dirtyRect;
  host.wetEdgePipeline.dispatch(
    args.encoder,
    args.inputTexture,
    host.pingPongBuffer.display,
    targetRect,
    args.hardness,
    host.wetEdgeStrength,
    host.currentRenderScale
  );
}

interface StrokePostSubmitHost extends StrokePatternPassHost, WetEdgeDisplayHost {
  device: {
    createCommandEncoder: (args: { label: string }) => GPUCommandEncoder;
  };
  dualBlendTexture: GPUTexture;
  dualBlendTouched?: boolean;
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
  const strokePatternOutput = args.wetEdgeActive
    ? host.dualBlendTexture
    : host.pingPongBuffer.display;
  if (args.wetEdgeActive) {
    host.dualBlendTouched = true;
  }
  const strokePatternInput = applyStrokeAccumulatorPatternPass(host, {
    encoder: postEncoder,
    inputTexture: host.pingPongBuffer.source,
    outputTexture: strokePatternOutput,
    logicalRect: targetRect,
    brushTexture: args.brushTexture ?? null,
  });
  if (!strokePatternInput) {
    return false;
  }

  if (args.wetEdgeActive) {
    applyStrokeAccumulatorWetEdgeDisplay(host, {
      encoder: postEncoder,
      inputTexture: strokePatternInput,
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
