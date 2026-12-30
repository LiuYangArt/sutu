import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import type { Rect } from '@/utils/strokeBuffer';
import type { SparseScratchPlane } from '@/gpu/resources/SparseScratchPool';
import { hasStrokeAccumulatorRect, resolveAutoRenderScale } from './shared';
import { normalizeNoiseJitter, normalizeNoiseSize } from './utils';
import { STROKE_CLEAR_PAD_TEXELS, isValidLogicalRect, unionLogicalRects } from './batchWriteback';
import { clampStrokeAccumulatorDirtyRect } from './finalize';
import { clearStrokeAccumulatorTextureRect } from './startup';

export function consumeStrokeAccumulatorDisplayDirtyInfo(hostInput: unknown): {
  dirtyRect: Rect | null;
  updateRect: Rect | null;
  strokeSessionId: number;
} {
  const host = hostInput as RuntimeLifecycleHost;
  const clampIfValid = (rect: Rect | null | undefined): Rect | null => {
    if (!rect || !hasStrokeAccumulatorRect(rect)) return null;
    const clamped = clampStrokeAccumulatorDirtyRect(rect, host.width, host.height);
    return clamped.right > clamped.left && clamped.bottom > clamped.top ? clamped : null;
  };
  const pending = host.pendingDisplayUpdateRect ?? null;
  host.pendingDisplayUpdateRect = null;
  return {
    dirtyRect: clampIfValid(host.dirtyRect),
    updateRect: clampIfValid(pending),
    strokeSessionId: host.strokeSessionId ?? 0,
  };
}

interface RuntimeLifecycleHost {
  width: number;
  height: number;
  active: boolean;
  dabsSinceLastFlush: number;
  dirtyRect: Rect;
  dualDirtyRect: Rect;
  previewCtx: CanvasRenderingContext2D;
  previewCanvas: HTMLCanvasElement;
  previewReadbackEnabled?: boolean;
  currentPatternSettings: unknown;
  strokeLevelPatternPreviewActive: boolean;
  currentNoiseEnabled: boolean;
  currentNoiseSize: number;
  currentNoiseSizeJitter: number;
  currentNoiseDensityJitter: number;
  patternCache: { update: (patternId: string | null) => void };
  dualBrushEnabled: boolean;
  dualMaskActive: boolean;
  dualBrushMode: unknown;
  dualPostPending: boolean;
  fallbackRequest: string | null;
  dualMaskCopyCount: number;
  dualMaskCopyPixels: number;
  previewMaxCopyBytes: number;
  dualResourcesMatchCanvas?: boolean;
  strokeMode: 'parametric' | 'texture';
  fanBrushActive: boolean;
  lastPrimaryBatchRect: Rect | null;
  lastPrimaryBatchLabel: string | null;
  lastDualBatchRect: Rect | null;
  lastDualBatchLabel: string | null;
  pendingDualBlendRect?: Rect | null;
  lastDualBlendRect?: Rect | null;
  pendingDisplayUpdateRect?: Rect | null;
  strokeSessionId?: number;
  fullPostProcessDirty?: boolean;
  dualBlendTouched?: boolean;
  primaryClearInitialized?: boolean;
  dualClearInitialized?: boolean;
  lastPrimaryClearRect?: Rect | null;
  lastDualClearRect?: Rect | null;
  lastDualBlendClearRect?: Rect | null;
  lastPreviewUpdateRect: Rect | null;
  lastPreviewUpdateSource: 'combined-dirty' | 'batch-union' | null;
  lastPreviewUpdateMs: number | null;
  previewUpdateCount: number;
  previewUpdateSkipCount: number;
  pendingPreviewRect: Rect | null;
  previewPendingSinceMs: number | null;
  lastPreviewPendingWarnMs: number;
  previewNeedsUpdate: boolean;
  previewUpdatePending: boolean;
  wetEdgeEnabled: boolean;
  wetEdgeStrength: number;
  wetEdgeHardness: number;
  cachedRenderScaleMode: ReturnType<
    typeof useSettingsStore.getState
  >['brush']['gpuRenderScaleMode'];
  currentRenderScale: number;
  currentSurfaceMode: 'plane' | 'skysphere3d';
  currentSkysphereProjection: unknown;
  primaryScratch?: SparseScratchPlane;
  displayScratch?: SparseScratchPlane;
  dualMaskScratch?: SparseScratchPlane;
  dualBlendScratch?: SparseScratchPlane;
  pingPongBuffer?: {
    format?: GPUTextureFormat;
    clear: (device: GPUDevice) => void;
    clearRect?: (
      encoder: GPUCommandEncoder,
      rect: Rect,
      options?: { padTexels?: number; targets?: readonly GPUTexture[] }
    ) => boolean;
    ensureDisplayTexture: () => void;
    resize: (width: number, height: number, scale: number) => boolean | void;
    setRenderScale: (scale: number) => boolean | void;
    textureWidth: number;
    textureHeight: number;
  };
  dualMaskBuffer?: {
    format?: GPUTextureFormat;
    clear: (device: GPUDevice) => void;
    clearRect?: (
      encoder: GPUCommandEncoder,
      rect: Rect,
      options?: { padTexels?: number; targets?: readonly GPUTexture[] }
    ) => boolean;
    resize: (width: number, height: number, scale: number) => boolean | void;
    setRenderScale: (scale: number) => boolean | void;
    textureWidth: number;
    textureHeight: number;
  };
  dualBlendTexture?: GPUTexture;
  instanceBuffer: { clear: () => void };
  textureInstanceBuffer: { clear: () => void };
  secondaryInstanceBuffer: { clear: () => void };
  secondaryTextureInstanceBuffer: { clear: () => void };
  computeBrushPipeline: { updateCanvasSize: (width: number, height: number) => void };
  computeTextureBrushPipeline: { updateCanvasSize: (width: number, height: number) => void };
  wetEdgePipeline: { updateCanvasSize: (width: number, height: number) => void };
  computeDualMaskPipeline: { updateCanvasSize: (width: number, height: number) => void };
  computeDualTextureMaskPipeline: { updateCanvasSize: (width: number, height: number) => void };
  computeDualBlendPipeline: { updateCanvasSize: (width: number, height: number) => void };
  device: GPUDevice;
  recreateDualBlendTexture?: () => void;
  recreateReadbackBuffers: () => void;
  clearDualBlendTexture?: () => void;
  ensureDualResourcesAtCanvasSize?: () => void;
}

function syncPipelineCanvasSizes(host: RuntimeLifecycleHost): void {
  const texW =
    host.primaryScratch?.textureWidth ??
    host.pingPongBuffer?.textureWidth ??
    Math.max(1, Math.floor(host.width * host.currentRenderScale));
  const texH =
    host.primaryScratch?.textureHeight ??
    host.pingPongBuffer?.textureHeight ??
    Math.max(1, Math.floor(host.height * host.currentRenderScale));
  const dualW = host.dualMaskScratch?.textureWidth ?? host.dualMaskBuffer?.textureWidth ?? texW;
  const dualH = host.dualMaskScratch?.textureHeight ?? host.dualMaskBuffer?.textureHeight ?? texH;

  host.computeBrushPipeline.updateCanvasSize(texW, texH);
  host.computeTextureBrushPipeline.updateCanvasSize(texW, texH);
  host.wetEdgePipeline.updateCanvasSize(texW, texH);
  host.computeDualMaskPipeline.updateCanvasSize(dualW, dualH);
  host.computeDualTextureMaskPipeline.updateCanvasSize(dualW, dualH);
  host.computeDualBlendPipeline.updateCanvasSize(texW, texH);
}

function syncSparsePlaneDimensions(host: RuntimeLifecycleHost): void {
  if (!host.primaryScratch) return;
  const texW = Math.max(1, Math.floor(host.width * host.currentRenderScale));
  const texH = Math.max(1, Math.floor(host.height * host.currentRenderScale));
  host.primaryScratch.setLogicalTexelDimensions(texW, texH);
  host.displayScratch?.setLogicalTexelDimensions(texW, texH);
  host.dualMaskScratch?.setLogicalTexelDimensions(texW, texH);
  host.dualBlendScratch?.setLogicalTexelDimensions(texW, texH);
}

function releaseAllSparsePlanes(host: RuntimeLifecycleHost): void {
  host.primaryScratch?.releaseAll();
  host.displayScratch?.releaseAll();
  host.dualMaskScratch?.releaseAll();
  host.dualBlendScratch?.releaseAll();
}

export function syncStrokeAccumulatorWetEdgeSettings(hostInput: unknown): void {
  const host = hostInput as RuntimeLifecycleHost;
  const { wetEdgeEnabled, wetEdge, brushHardness } = useToolStore.getState();
  host.wetEdgeEnabled = wetEdgeEnabled && wetEdge > 0;
  host.wetEdgeStrength = wetEdge;
  host.wetEdgeHardness = brushHardness / 100;
}

export function syncStrokeAccumulatorRenderScale(hostInput: unknown): void {
  const host = hostInput as RuntimeLifecycleHost;
  const { gpuRenderScaleMode: mode } = useSettingsStore.getState().brush;
  const {
    currentTool,
    brushHardness,
    brushSize,
    eraserSize,
    brushTexture,
    dualBrushEnabled,
    dualBrush,
  } = useToolStore.getState();

  const activeToolSize = currentTool === 'eraser' ? eraserSize : brushSize;
  const effectiveBrushSize =
    dualBrushEnabled && Number.isFinite(dualBrush?.size)
      ? Math.max(activeToolSize, dualBrush.size)
      : activeToolSize;

  const targetScale = resolveAutoRenderScale({
    mode,
    brushSize: effectiveBrushSize,
    brushHardness,
    hasTextureMainTip: brushTexture !== null,
  });

  if (mode !== host.cachedRenderScaleMode || targetScale !== host.currentRenderScale) {
    const scaleChanged = targetScale !== host.currentRenderScale;
    host.cachedRenderScaleMode = mode;
    host.currentRenderScale = targetScale;

    if (host.primaryScratch) {
      if (scaleChanged) {
        syncSparsePlaneDimensions(host);
      }
      syncPipelineCanvasSizes(host);
      return;
    }

    if (!host.pingPongBuffer) return;
    const primaryRecreated = host.pingPongBuffer.setRenderScale(targetScale) === true;
    if (scaleChanged || primaryRecreated) {
      host.primaryClearInitialized = false;
      host.lastPrimaryClearRect = null;
    }

    let dualRecreated = false;
    if (host.dualResourcesMatchCanvas && host.dualMaskBuffer) {
      dualRecreated = host.dualMaskBuffer.setRenderScale(targetScale) === true;
      if (scaleChanged || dualRecreated) {
        host.dualClearInitialized = false;
        host.lastDualClearRect = null;
        host.lastDualBlendClearRect = null;
      }
    }

    syncPipelineCanvasSizes(host);
    if (host.dualResourcesMatchCanvas && (primaryRecreated || dualRecreated)) {
      host.recreateDualBlendTexture?.();
    }
    if (primaryRecreated) {
      host.recreateReadbackBuffers();
    }
  }
}

export function clearStrokeAccumulator(hostInput: unknown): void {
  const host = hostInput as RuntimeLifecycleHost;
  if (host.primaryScratch) {
    // O(1) pool recycle: zero GPU clear passes needed!
    releaseAllSparsePlanes(host);
  } else {
    if (isValidLogicalRect(host.dirtyRect)) {
      host.lastPrimaryClearRect = unionLogicalRects(host.lastPrimaryClearRect, host.dirtyRect);
    }
    const combinedDualRect = unionLogicalRects(
      isValidLogicalRect(host.dirtyRect) ? host.dirtyRect : null,
      isValidLogicalRect(host.dualDirtyRect) ? host.dualDirtyRect : null
    );
    if (host.dualMaskActive || isValidLogicalRect(host.dualDirtyRect)) {
      host.lastDualClearRect = unionLogicalRects(host.lastDualClearRect, combinedDualRect);
    }
    if (host.dualBlendTouched) {
      host.lastDualBlendClearRect = unionLogicalRects(
        host.lastDualBlendClearRect,
        combinedDualRect
      );
    }
  }

  host.active = false;
  host.instanceBuffer.clear();
  host.textureInstanceBuffer.clear();
  host.secondaryInstanceBuffer.clear();
  host.secondaryTextureInstanceBuffer.clear();
  host.strokeMode = 'parametric';
  host.fanBrushActive = false;
  host.dirtyRect = {
    left: host.width,
    top: host.height,
    right: 0,
    bottom: 0,
  };
  host.lastPrimaryBatchRect = null;
  host.lastPrimaryBatchLabel = null;
  host.lastDualBatchRect = null;
  host.lastDualBatchLabel = null;
  host.pendingDualBlendRect = null;
  host.lastDualBlendRect = null;
  host.pendingDisplayUpdateRect = null;
  host.strokeSessionId = (host.strokeSessionId ?? 0) + 1;
  host.fullPostProcessDirty = false;
  host.dualBlendTouched = false;
  host.lastPreviewUpdateRect = null;
  host.lastPreviewUpdateSource = null;
  host.lastPreviewUpdateMs = null;
  host.previewUpdateCount = 0;
  host.previewUpdateSkipCount = 0;
  host.pendingPreviewRect = null;
  host.previewPendingSinceMs = null;
  host.lastPreviewPendingWarnMs = 0;
  host.dualDirtyRect = {
    left: host.width,
    top: host.height,
    right: 0,
    bottom: 0,
  };
  if (
    host.previewReadbackEnabled !== false &&
    host.previewCanvas.width > 1 &&
    host.previewCanvas.height > 1
  ) {
    host.previewCtx.clearRect(0, 0, host.previewCanvas.width, host.previewCanvas.height);
  }
  host.dabsSinceLastFlush = 0;
  host.currentPatternSettings = null;
  host.strokeLevelPatternPreviewActive = false;
  host.currentNoiseEnabled = false;
  host.currentNoiseSize = 100;
  host.currentNoiseSizeJitter = 0;
  host.currentNoiseDensityJitter = 0;
  host.patternCache.update(null);
  host.dualBrushEnabled = false;
  host.dualMaskActive = false;
  host.dualBrushMode = null;
  host.currentSurfaceMode = 'plane';
  host.currentSkysphereProjection = null;
  host.dualPostPending = false;
  host.fallbackRequest = null;
  host.dualMaskCopyCount = 0;
  host.dualMaskCopyPixels = 0;
  host.previewMaxCopyBytes = 0;
}

export function beginStrokeAccumulator(hostInput: unknown): void {
  const host = hostInput as RuntimeLifecycleHost;
  clearStrokeAccumulator(host);
  host.active = true;
  host.dabsSinceLastFlush = 0;

  syncStrokeAccumulatorRenderScale(host);
  syncStrokeAccumulatorWetEdgeSettings(host);

  const toolState = useToolStore.getState();
  host.currentNoiseEnabled = Boolean(toolState.noiseEnabled);
  host.currentNoiseSize = normalizeNoiseSize(toolState.noiseSettings?.size);
  host.currentNoiseSizeJitter = normalizeNoiseJitter(toolState.noiseSettings?.sizeJitter);
  host.currentNoiseDensityJitter = normalizeNoiseJitter(toolState.noiseSettings?.densityJitter);

  // Sparse tile scratch path: tiles were already recycled in O(1) by clearStrokeAccumulator(),
  // and each tile is hardware fast-cleared on first touch. Zero upfront GPU work here!
  if (host.primaryScratch) {
    return;
  }

  const dualBrushEnabled = Boolean(toolState.dualBrushEnabled);
  if (host.wetEdgeEnabled) {
    host.pingPongBuffer?.ensureDisplayTexture();
  }

  const clearState: { encoder: GPUCommandEncoder | null } = { encoder: null };
  const ensureClearEncoder = (): GPUCommandEncoder => {
    clearState.encoder ??= host.device.createCommandEncoder({
      label: 'Stroke Scissor Clear Encoder',
    });
    return clearState.encoder;
  };

  if (host.pingPongBuffer) {
    if (!host.primaryClearInitialized) {
      host.pingPongBuffer.clear(host.device);
      host.primaryClearInitialized = true;
      host.lastPrimaryClearRect = null;
    } else if (host.lastPrimaryClearRect) {
      if (host.pingPongBuffer.clearRect) {
        host.pingPongBuffer.clearRect(ensureClearEncoder(), host.lastPrimaryClearRect, {
          padTexels: STROKE_CLEAR_PAD_TEXELS,
        });
      } else {
        host.pingPongBuffer.clear(host.device);
      }
      host.lastPrimaryClearRect = null;
    }
  }

  if (dualBrushEnabled && host.dualMaskBuffer && host.pingPongBuffer) {
    host.ensureDualResourcesAtCanvasSize?.();
    if (!host.dualClearInitialized) {
      host.dualMaskBuffer.clear(host.device);
      host.clearDualBlendTexture?.();
      host.dualClearInitialized = true;
      host.lastDualClearRect = null;
      host.lastDualBlendClearRect = null;
    } else {
      if (host.lastDualClearRect) {
        if (host.dualMaskBuffer.clearRect) {
          host.dualMaskBuffer.clearRect(ensureClearEncoder(), host.lastDualClearRect, {
            padTexels: STROKE_CLEAR_PAD_TEXELS,
          });
        } else {
          host.dualMaskBuffer.clear(host.device);
        }
      }
      const dualBlendRect = unionLogicalRects(host.lastDualClearRect, host.lastDualBlendClearRect);
      if (dualBlendRect && host.dualBlendTexture) {
        clearStrokeAccumulatorTextureRect({
          device: host.device,
          encoder: ensureClearEncoder(),
          texture: host.dualBlendTexture,
          format: host.pingPongBuffer.format ?? 'rgba16float',
          rect: dualBlendRect,
          renderScale: host.currentRenderScale,
          textureWidth: host.pingPongBuffer.textureWidth,
          textureHeight: host.pingPongBuffer.textureHeight,
          padTexels: STROKE_CLEAR_PAD_TEXELS,
        });
      }
      host.lastDualClearRect = null;
      host.lastDualBlendClearRect = null;
    }
  } else if (
    host.wetEdgeEnabled &&
    host.lastDualBlendClearRect &&
    host.dualBlendTexture &&
    host.pingPongBuffer
  ) {
    clearStrokeAccumulatorTextureRect({
      device: host.device,
      encoder: ensureClearEncoder(),
      texture: host.dualBlendTexture,
      format: host.pingPongBuffer.format ?? 'rgba16float',
      rect: host.lastDualBlendClearRect,
      renderScale: host.currentRenderScale,
      textureWidth: host.pingPongBuffer.textureWidth,
      textureHeight: host.pingPongBuffer.textureHeight,
      padTexels: STROKE_CLEAR_PAD_TEXELS,
    });
    host.lastDualBlendClearRect = null;
  }

  if (clearState.encoder) {
    host.device.queue.submit([clearState.encoder.finish()]);
  }
}

export function resizeStrokeAccumulator(hostInput: unknown, width: number, height: number): void {
  const host = hostInput as RuntimeLifecycleHost;
  if (width === host.width && height === host.height) {
    return;
  }

  host.width = width;
  host.height = height;
  if (host.primaryScratch) {
    syncSparsePlaneDimensions(host);
    syncPipelineCanvasSizes(host);
    if (host.previewReadbackEnabled !== false && host.previewCanvas.width > 1) {
      host.previewCanvas.width = width;
      host.previewCanvas.height = height;
    }
    host.recreateReadbackBuffers();
    clearStrokeAccumulator(host);
    return;
  }

  host.pingPongBuffer?.resize(width, height, host.currentRenderScale);
  host.dualResourcesMatchCanvas = false;
  host.primaryClearInitialized = false;
  host.dualClearInitialized = false;
  host.lastPrimaryClearRect = null;
  host.lastDualClearRect = null;
  host.lastDualBlendClearRect = null;
  syncPipelineCanvasSizes(host);
  host.previewCanvas.width = width;
  host.previewCanvas.height = height;
  host.recreateReadbackBuffers();
  clearStrokeAccumulator(host);
}
