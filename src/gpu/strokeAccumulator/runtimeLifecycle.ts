import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { computeAutoDownsampleDecision } from './shared';
import { normalizeNoiseJitter, normalizeNoiseSize } from './utils';

interface RuntimeLifecycleHost {
  width: number;
  height: number;
  active: boolean;
  dabsSinceLastFlush: number;
  dirtyRect: { left: number; top: number; right: number; bottom: number };
  dualDirtyRect: { left: number; top: number; right: number; bottom: number };
  previewCtx: CanvasRenderingContext2D;
  previewCanvas: HTMLCanvasElement;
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
  dualResourcesMatchCanvas: boolean;
  strokeMode: 'parametric' | 'texture';
  fanBrushActive: boolean;
  lastPrimaryBatchRect: { left: number; top: number; right: number; bottom: number } | null;
  lastPrimaryBatchLabel: string | null;
  lastDualBatchRect: { left: number; top: number; right: number; bottom: number } | null;
  lastDualBatchLabel: string | null;
  lastPreviewUpdateRect: { left: number; top: number; right: number; bottom: number } | null;
  lastPreviewUpdateSource: 'combined-dirty' | 'batch-union' | null;
  lastPreviewUpdateMs: number | null;
  previewUpdateCount: number;
  previewUpdateSkipCount: number;
  pendingPreviewRect: { left: number; top: number; right: number; bottom: number } | null;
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
  pingPongBuffer: {
    clear: (device: GPUDevice) => void;
    ensureDisplayTexture: () => void;
    resize: (width: number, height: number, scale: number) => void;
    setRenderScale: (scale: number) => void;
  } & {
    textureWidth: number;
    textureHeight: number;
  };
  dualMaskBuffer: {
    clear: (device: GPUDevice) => void;
    resize: (width: number, height: number, scale: number) => void;
    setRenderScale: (scale: number) => void;
  } & {
    textureWidth: number;
    textureHeight: number;
  };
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
  recreateDualBlendTexture: () => void;
  recreateReadbackBuffers: () => void;
  clearDualBlendTexture: () => void;
  ensureDualResourcesAtCanvasSize: () => void;
}

function syncPipelineCanvasSizes(host: RuntimeLifecycleHost): void {
  const pingWidth = host.pingPongBuffer.textureWidth;
  const pingHeight = host.pingPongBuffer.textureHeight;
  const dualWidth = host.dualMaskBuffer.textureWidth;
  const dualHeight = host.dualMaskBuffer.textureHeight;

  host.computeBrushPipeline.updateCanvasSize(pingWidth, pingHeight);
  host.computeTextureBrushPipeline.updateCanvasSize(pingWidth, pingHeight);
  host.wetEdgePipeline.updateCanvasSize(pingWidth, pingHeight);
  host.computeDualMaskPipeline.updateCanvasSize(dualWidth, dualHeight);
  host.computeDualTextureMaskPipeline.updateCanvasSize(dualWidth, dualHeight);
  host.computeDualBlendPipeline.updateCanvasSize(pingWidth, pingHeight);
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
  const { brushHardness, brushSize, brushTexture } = useToolStore.getState();

  const shouldDownsample = computeAutoDownsampleDecision({
    mode,
    brushSize,
    brushHardness,
    hasTextureMainTip: brushTexture !== null,
  });
  const targetScale = shouldDownsample ? 0.5 : 1.0;

  if (mode !== host.cachedRenderScaleMode || targetScale !== host.currentRenderScale) {
    host.cachedRenderScaleMode = mode;
    host.currentRenderScale = targetScale;
    host.pingPongBuffer.setRenderScale(targetScale);
    if (host.dualResourcesMatchCanvas) {
      host.dualMaskBuffer.setRenderScale(targetScale);
    }
    syncPipelineCanvasSizes(host);
    if (host.dualResourcesMatchCanvas) {
      host.recreateDualBlendTexture();
    }
    host.recreateReadbackBuffers();
  }
}

export function clearStrokeAccumulator(hostInput: unknown): void {
  const host = hostInput as RuntimeLifecycleHost;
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
  host.previewCtx.clearRect(0, 0, host.width, host.height);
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
  const dualBrushEnabled = Boolean(toolState.dualBrushEnabled);
  host.currentNoiseEnabled = Boolean(toolState.noiseEnabled);
  host.currentNoiseSize = normalizeNoiseSize(toolState.noiseSettings?.size);
  host.currentNoiseSizeJitter = normalizeNoiseJitter(toolState.noiseSettings?.sizeJitter);
  host.currentNoiseDensityJitter = normalizeNoiseJitter(toolState.noiseSettings?.densityJitter);

  if (host.wetEdgeEnabled) {
    host.pingPongBuffer.ensureDisplayTexture();
  }
  host.pingPongBuffer.clear(host.device);
  if (dualBrushEnabled) {
    host.ensureDualResourcesAtCanvasSize();
    host.dualMaskBuffer.clear(host.device);
    host.clearDualBlendTexture();
  }
}

export function resizeStrokeAccumulator(hostInput: unknown, width: number, height: number): void {
  const host = hostInput as RuntimeLifecycleHost;
  if (width === host.width && height === host.height) {
    return;
  }

  host.width = width;
  host.height = height;
  if (width * height >= 16_000_000 && host.device.limits.maxBufferSize <= 536_870_912) {
    host.currentRenderScale = Math.min(host.currentRenderScale, 0.5);
  }
  host.pingPongBuffer.resize(width, height, host.currentRenderScale);
  host.dualResourcesMatchCanvas = false;
  syncPipelineCanvasSizes(host);
  host.previewCanvas.width = width;
  host.previewCanvas.height = height;
  host.recreateReadbackBuffers();
  clearStrokeAccumulator(host);
}
