/**
 * GPUStrokeAccumulator - GPU-accelerated stroke buffer
 *
 * Mirrors the CPU StrokeAccumulator API for seamless backend switching.
 * Uses WebGPU Compute Pipeline for batched dab rendering.
 *
 * Key features:
 * - Ping-Pong double buffering to avoid read/write conflicts
 * - Compute-shader batched dab submission
 * - Alpha Darken blending implemented in compute shader
 * - Automatic batch flushing based on count/time thresholds
 */

import type { Rect } from '@/utils/strokeBuffer';
import type {
  GPUDabParams,
  DabInstanceData,
  TextureDabInstanceData,
  StrokeCompositeMode,
  BoundingBox,
  GPUPatternSettings,
} from './types';
import { calculateEffectiveRadius } from './types';
import { PingPongBuffer } from './resources/PingPongBuffer';
import { InstanceBuffer } from './resources/InstanceBuffer';
import { TextureInstanceBuffer } from './resources/TextureInstanceBuffer';
import { useSelectionStore } from '@/stores/selection';
import { ComputeBrushPipeline } from './pipeline/ComputeBrushPipeline';
import { ComputeTextureBrushPipeline } from './pipeline/ComputeTextureBrushPipeline';
import { ComputeWetEdgePipeline } from './pipeline/ComputeWetEdgePipeline';
import { ComputeDualMaskPipeline } from './pipeline/ComputeDualMaskPipeline';
import { ComputeDualTextureMaskPipeline } from './pipeline/ComputeDualTextureMaskPipeline';
import { ComputeDualBlendPipeline } from './pipeline/ComputeDualBlendPipeline';
import { GPUPatternCache } from './resources/GPUPatternCache';
import { TextureAtlas, type GPUBrushTexture } from './resources/TextureAtlas';
import { GPUProfiler, CPUTimer } from './profiler';
import { useToolStore } from '@/stores/tool';
import type { BrushTexture, DualBlendMode, DualBrushSettings } from '@/stores/tool';
import { useSettingsStore, type GPURenderScaleMode } from '@/stores/settings';
import { patternManager } from '@/utils/patternManager';
import { computeTextureCopyRectFromLogicalRect } from './utils/textureCopyRect';
import {
  buildStrokeAccumulatorDebugRects,
  buildStrokeAccumulatorDiagnosticSnapshot,
  getStrokeAccumulatorDiagnosticCopyBytesThreshold,
  getStrokeAccumulatorDiagnosticPendingThresholdMs,
  getStrokeAccumulatorNowMs,
  getStrokeAccumulatorRectArea,
  pushStrokeAccumulatorDiagnosticEvent,
  recordStrokeAccumulatorSubmit,
  serializeStrokeAccumulatorError,
  shouldLogStrokeAccumulatorDiagnostics,
  type DebugRect,
  type GpuDiagnosticEvent,
  type GpuUncapturedErrorSnapshot,
} from './gpuStrokeAccumulatorDiagnostics';
import {
  createStrokeAccumulatorPreviewReadbackBuffer,
  ensureStrokeAccumulatorPreviewReadbackBufferCapacity,
  prewarmStrokeAccumulatorDualReadback,
} from './gpuStrokeAccumulatorReadback';
import {
  mergeStrokeAccumulatorPendingPreviewRect,
  resolveStrokeAccumulatorPreviewUpdateRect,
  shouldUseBatchUnionRectForStrokeAccumulatorPreview,
} from './gpuStrokeAccumulatorPreview';
import { computeAutoDownsampleDecision } from './strokeAccumulator/shared';
export { computeAutoDownsampleDecision } from './strokeAccumulator/shared';
import {
  compositePreviewToLayer,
  computeDabsBoundingBox,
  computeTextureDabsBoundingBox,
  computeTextureEffectiveRadius,
  extractPatternSettings,
  hasPatternSettingsChanged,
  hexToRgb,
  mapDualBlendMode,
  normalizeNoiseJitter,
  normalizeNoiseSize,
  rectFromBbox,
} from './strokeAccumulator/utils';
import {
  isLargePreviewReadback,
  runPreviewReadbackUpdate,
} from './strokeAccumulator/previewReadback';
import {
  computeSecondaryDispatchMetrics,
  dispatchSecondaryMaskBatches,
  resolveCopyRectFromDirtyRect,
  resolvePaddedCopyRectFromDirtyRect,
  shouldLogSecondaryUploadDebug,
} from './strokeAccumulator/submit';
import { resolveDualStampConfig, runDualScatterStamp } from './strokeAccumulator/dualStamp';
import {
  clearStrokeAccumulatorTexture,
  createStrokeAccumulatorDualBlendTexture,
  createStrokeAccumulatorNoiseTexture,
  initializeStrokeAccumulatorPresentableTextures,
  prewarmStrokeAccumulatorDualMaskCompute,
  prewarmStrokeAccumulatorPipelines,
} from './strokeAccumulator/startup';

export class GPUStrokeAccumulator {
  private device: GPUDevice;
  private pingPongBuffer: PingPongBuffer;
  private instanceBuffer: InstanceBuffer;
  private computeBrushPipeline: ComputeBrushPipeline;
  private profiler: GPUProfiler;

  // Texture brush resources (separate from parametric brush)
  private textureInstanceBuffer: TextureInstanceBuffer;
  private computeTextureBrushPipeline: ComputeTextureBrushPipeline;
  private textureAtlas: TextureAtlas;
  private patternCache: GPUPatternCache;

  // Dual brush resources (secondary mask + stroke-level blend)
  private secondaryInstanceBuffer: InstanceBuffer;
  private secondaryTextureInstanceBuffer: TextureInstanceBuffer;
  private dualMaskBuffer: PingPongBuffer;
  private dualBlendTexture: GPUTexture;
  private dualTextureAtlas: TextureAtlas;
  private computeDualMaskPipeline: ComputeDualMaskPipeline;
  private computeDualTextureMaskPipeline: ComputeDualTextureMaskPipeline;
  private computeDualBlendPipeline: ComputeDualBlendPipeline;

  private dualBrushEnabled: boolean = false;
  private dualMaskActive: boolean = false;
  private dualBrushMode: DualBlendMode | null = null;
  private dualDirtyRect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };
  private dualPostPending: boolean = false;
  private dualBrushTextureId: string | null = null;
  private dualStrokePrewarmKey: string | null = null;
  private dualStrokePrewarmPromise: Promise<void> | null = null;

  private fallbackRequest: string | null = null;

  // Current stroke mode: 'parametric' or 'texture'
  private strokeMode: 'parametric' | 'texture' = 'parametric';

  // Track current pattern settings to detect changes and trigger flush
  private currentPatternSettings: GPUPatternSettings | null = null;
  private strokeLevelPatternPreviewActive: boolean = false;
  private currentNoiseEnabled: boolean = false;
  private currentNoiseSize: number = 100;
  private currentNoiseSizeJitter: number = 0;
  private currentNoiseDensityJitter: number = 0;
  private noiseTexture: GPUTexture;

  private width: number;
  private height: number;
  private active: boolean = false;
  private dirtyRect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };
  private lastPrimaryBatchRect: Rect | null = null;
  private lastPrimaryBatchLabel: string | null = null;
  private lastDualBatchRect: Rect | null = null;
  private lastDualBatchLabel: string | null = null;
  private lastPreviewUpdateRect: Rect | null = null;
  private lastPreviewUpdateSource: 'combined-dirty' | 'batch-union' | null = null;
  private lastPreviewUpdateMs: number | null = null;
  private previewUpdateCount: number = 0;
  private previewUpdateSkipCount: number = 0;
  private pendingPreviewRect: Rect | null = null;
  private previewPendingSinceMs: number | null = null;
  private lastPreviewPendingWarnMs: number = 0;

  // Preview canvas for compatibility with existing rendering system
  private previewCanvas: HTMLCanvasElement;
  private previewCtx: CanvasRenderingContext2D;

  // Batch timing control
  private dabsSinceLastFlush: number = 0;

  // Auto-flush threshold: Must be <= WGSL MAX_SHARED_DABS (128) to prevent silent truncation.
  // Using 64 as a conservative value to avoid triggering dispatchInBatches which has ping-pong bugs.
  private static readonly MAX_SAFE_BATCH_SIZE = 64;
  private static readonly MAX_SAFE_SECONDARY_BATCH_SIZE = 256;

  // Preview readback buffer (separate to avoid conflicts)
  private previewReadbackBuffer: GPUBuffer | null = null;
  private previewReadbackBufferSizeBytes: number = 0;
  private previewUpdatePending: boolean = false;
  private previewNeedsUpdate: boolean = false; // Flag to ensure final update
  private previewReadbackEnabled: boolean = true;
  private previewReadbackRecreatePending: boolean = false;

  // Promise-based preview update tracking (optimization 1)
  private currentPreviewPromise: Promise<void> | null = null;

  // Device lost state tracking (optimization 3)
  private deviceLost: boolean = false;
  private uncapturedErrorHandler: ((event: Event) => void) | null = null;

  // Cached render scale mode to avoid redundant updates
  private cachedRenderScaleMode: GPURenderScaleMode = 'off';

  // Current actual render scale (computed from mode + brush params)
  private currentRenderScale: number = 1.0;

  // Performance timing
  private cpuTimer: CPUTimer = new CPUTimer();

  // Runtime diagnostics (for postmortem evidence)
  private diagnosticEvents: GpuDiagnosticEvent[] = [];
  private uncapturedErrors: GpuUncapturedErrorSnapshot[] = [];
  private submitHistory: Array<{ label: string; atMs: number }> = [];
  private lastSubmitLabel: string | null = null;
  private lastSubmitAtMs: number | null = null;
  private dualMaskCopyCount: number = 0;
  private dualMaskCopyPixels: number = 0;
  private previewMaxCopyBytes: number = 0;
  private diagDualMaskCopyCount: number = 0;
  private diagDualMaskCopyPixels: number = 0;
  private diagPreviewUpdateCount: number = 0;
  private diagPreviewSkipCount: number = 0;
  private diagPreviewMaxCopyBytes: number = 0;
  private diagnosticsSessionId: number = 0;
  private diagnosticsResetAtMs: number = 0;

  // Wet Edge post-processing (stroke-level effect)
  private wetEdgePipeline: ComputeWetEdgePipeline;
  private wetEdgeEnabled: boolean = false;
  private wetEdgeStrength: number = 0;
  private wetEdgeHardness: number = 0;

  constructor(device: GPUDevice, width: number, height: number) {
    this.device = device;
    this.width = width;
    this.height = height;

    // Initialize GPU resources
    this.pingPongBuffer = new PingPongBuffer(device, width, height);
    this.instanceBuffer = new InstanceBuffer(device);
    this.computeBrushPipeline = new ComputeBrushPipeline(device);
    this.computeBrushPipeline.updateCanvasSize(width, height);
    this.profiler = new GPUProfiler();

    // Initialize texture brush resources
    this.textureInstanceBuffer = new TextureInstanceBuffer(device);
    this.computeTextureBrushPipeline = new ComputeTextureBrushPipeline(device);
    this.computeTextureBrushPipeline.updateCanvasSize(width, height);
    this.textureAtlas = new TextureAtlas(device);
    this.patternCache = new GPUPatternCache(device);
    this.noiseTexture = this.createNoiseTexture();

    // Initialize dual brush resources
    this.secondaryInstanceBuffer = new InstanceBuffer(device);
    this.secondaryTextureInstanceBuffer = new TextureInstanceBuffer(device);
    this.dualMaskBuffer = new PingPongBuffer(device, width, height);
    this.dualTextureAtlas = new TextureAtlas(device);
    this.computeDualMaskPipeline = new ComputeDualMaskPipeline(device);
    this.computeDualMaskPipeline.updateCanvasSize(
      this.dualMaskBuffer.textureWidth,
      this.dualMaskBuffer.textureHeight
    );
    this.computeDualTextureMaskPipeline = new ComputeDualTextureMaskPipeline(device);
    this.computeDualTextureMaskPipeline.updateCanvasSize(
      this.dualMaskBuffer.textureWidth,
      this.dualMaskBuffer.textureHeight
    );
    this.computeDualBlendPipeline = new ComputeDualBlendPipeline(device);
    this.computeDualBlendPipeline.updateCanvasSize(
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight
    );
    this.dualBlendTexture = this.createDualBlendTexture();

    // Initialize wet edge post-processing pipeline
    this.wetEdgePipeline = new ComputeWetEdgePipeline(device);
    this.wetEdgePipeline.updateCanvasSize(width, height);

    // Initialize preview canvas
    this.previewCanvas = document.createElement('canvas');
    this.previewCanvas.width = width;
    this.previewCanvas.height = height;
    const ctx = this.previewCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('[GPUStrokeAccumulator] Failed to create preview canvas context');
    }
    this.previewCtx = ctx;

    // Initialize readback buffer
    this.createReadbackBuffer();

    // Initialize profiler
    void this.profiler.init(device);

    // Setup device lost handler (optimization 3)
    void this.device.lost.then((info) => {
      console.warn('[GPUStrokeAccumulator] GPU device lost:', info.message);
      this.deviceLost = true;
    });

    this.uncapturedErrorHandler = (event: Event) => {
      const gpuEvent = event as GPUUncapturedErrorEvent;
      const errorInfo = this.serializeError(gpuEvent.error);
      const snapshot: GpuUncapturedErrorSnapshot = {
        atMs: this.nowMs(),
        message: errorInfo.message,
        name: errorInfo.name,
        constructorName: errorInfo.constructorName,
        recentSubmitLabel: this.lastSubmitLabel,
      };
      this.uncapturedErrors.push(snapshot);
      if (this.uncapturedErrors.length > 20) {
        this.uncapturedErrors.shift();
      }
      this.pushDiagnosticEvent(
        'uncaptured-error',
        {
          ...snapshot,
          recentSubmits: this.submitHistory.slice(-5),
          previewPendingMs:
            this.previewPendingSinceMs === null ? 0 : this.nowMs() - this.previewPendingSinceMs,
        },
        true
      );
    };
    this.device.addEventListener('uncapturederror', this.uncapturedErrorHandler);
    this.resetDiagnostics();

    this.prewarmPipelines();
    this.initializePresentableTextures();
  }

  private createDualBlendTexture(): GPUTexture {
    return createStrokeAccumulatorDualBlendTexture({
      device: this.device,
      format: this.pingPongBuffer.format,
      textureWidth: this.pingPongBuffer.textureWidth,
      textureHeight: this.pingPongBuffer.textureHeight,
    });
  }

  private clearDualBlendTexture(): void {
    clearStrokeAccumulatorTexture({
      device: this.device,
      texture: this.dualBlendTexture,
    });
  }

  private createNoiseTexture(): GPUTexture {
    return createStrokeAccumulatorNoiseTexture(this.device);
  }

  private recreateDualBlendTexture(): void {
    this.dualBlendTexture.destroy();
    this.dualBlendTexture = this.createDualBlendTexture();
  }

  private prewarmPipelines(): void {
    this.pingPongBuffer.ensureDisplayTexture();
    prewarmStrokeAccumulatorPipelines({
      device: this.device,
      format: this.pingPongBuffer.format,
      computeDualMaskPipeline: this.computeDualMaskPipeline,
      computeDualTextureMaskPipeline: this.computeDualTextureMaskPipeline,
      computeDualBlendPipeline: this.computeDualBlendPipeline,
      wetEdgePipeline: this.wetEdgePipeline,
    });
  }

  private initializePresentableTextures(): void {
    initializeStrokeAccumulatorPresentableTextures({
      device: this.device,
      width: this.width,
      height: this.height,
      currentRenderScale: this.currentRenderScale,
      pingPongBuffer: this.pingPongBuffer,
      dualMaskBuffer: this.dualMaskBuffer,
      dualBlendTexture: this.dualBlendTexture,
      computeDualBlendPipeline: this.computeDualBlendPipeline,
      wetEdgePipeline: this.wetEdgePipeline,
      prewarmDualMaskCompute: () => this.prewarmDualMaskCompute(),
      prewarmDualReadback: () => this.prewarmDualReadback(),
      pushDiagnosticEvent: (kind, payload) => this.pushDiagnosticEvent(kind, payload),
    });
  }

  private prewarmDualMaskCompute(): void {
    prewarmStrokeAccumulatorDualMaskCompute({
      device: this.device,
      dualMaskBuffer: this.dualMaskBuffer,
      computeDualMaskPipeline: this.computeDualMaskPipeline,
    });
  }

  private prewarmDualReadback(): void {
    prewarmStrokeAccumulatorDualReadback({
      device: this.device,
      dualBlendTexture: this.dualBlendTexture,
      textureWidth: this.pingPongBuffer.textureWidth,
      textureHeight: this.pingPongBuffer.textureHeight,
    });
  }

  private createReadbackBuffer(): void {
    const { buffer, size } = createStrokeAccumulatorPreviewReadbackBuffer(this.device);
    this.previewReadbackBuffer = buffer;
    this.previewReadbackBufferSizeBytes = size;
  }

  private recreateReadbackBuffersNow(): void {
    this.previewReadbackBuffer?.destroy();
    this.previewReadbackBuffer = null;
    this.previewReadbackBufferSizeBytes = 0;
    this.createReadbackBuffer();
  }

  private ensurePreviewReadbackBufferCapacity(minBytes: number): void {
    const next = ensureStrokeAccumulatorPreviewReadbackBufferCapacity({
      device: this.device,
      currentBuffer: this.previewReadbackBuffer,
      currentSize: this.previewReadbackBufferSizeBytes,
      minBytes,
    });
    if (!next) {
      return;
    }
    this.previewReadbackBuffer = next.buffer;
    this.previewReadbackBufferSizeBytes = next.size;
  }

  /** Destroy and recreate readback buffers (after texture resize) */
  private recreateReadbackBuffers(): void {
    if (this.currentPreviewPromise) {
      this.previewReadbackRecreatePending = true;
      return;
    }
    this.previewReadbackRecreatePending = false;
    this.recreateReadbackBuffersNow();
  }

  private flushPendingReadbackBufferRecreate(): void {
    if (!this.previewReadbackRecreatePending || this.currentPreviewPromise) {
      return;
    }
    this.previewReadbackRecreatePending = false;
    this.recreateReadbackBuffersNow();
  }

  /**
   * Resize the accumulator (clears content)
   */
  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) {
      return;
    }

    this.width = width;
    this.height = height;

    // Resize with current render scale
    this.pingPongBuffer.resize(width, height, this.currentRenderScale);
    this.computeBrushPipeline.updateCanvasSize(
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight
    );
    this.computeTextureBrushPipeline.updateCanvasSize(
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight
    );
    this.wetEdgePipeline.updateCanvasSize(
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight
    );
    this.dualMaskBuffer.resize(width, height, this.currentRenderScale);
    this.computeDualMaskPipeline.updateCanvasSize(
      this.dualMaskBuffer.textureWidth,
      this.dualMaskBuffer.textureHeight
    );
    this.computeDualTextureMaskPipeline.updateCanvasSize(
      this.dualMaskBuffer.textureWidth,
      this.dualMaskBuffer.textureHeight
    );
    this.computeDualBlendPipeline.updateCanvasSize(
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight
    );
    this.recreateDualBlendTexture();

    this.previewCanvas.width = width;
    this.previewCanvas.height = height;

    this.recreateReadbackBuffers();

    this.clear();
  }

  /**
   * Begin a new stroke
   */
  beginStroke(): void {
    this.clear();
    this.active = true;
    this.dabsSinceLastFlush = 0;

    // Sync render scale from store
    this.syncRenderScale();

    // Sync wet edge settings from store
    this.syncWetEdgeSettings();

    const toolState = useToolStore.getState();
    const dualBrushEnabled = Boolean(toolState.dualBrushEnabled);

    // Sync noise state from store (used as compute shader uniform)
    this.currentNoiseEnabled = Boolean(toolState.noiseEnabled);
    this.currentNoiseSize = normalizeNoiseSize(toolState.noiseSettings?.size);
    this.currentNoiseSizeJitter = normalizeNoiseJitter(toolState.noiseSettings?.sizeJitter);
    this.currentNoiseDensityJitter = normalizeNoiseJitter(toolState.noiseSettings?.densityJitter);

    // Pre-warm display texture if wet edge is enabled
    // This moves the lazy initialization cost from the first flushBatch to beginStroke
    if (this.wetEdgeEnabled) {
      this.pingPongBuffer.ensureDisplayTexture();
    }

    // Clear GPU buffers after all potential texture reallocations (e.g. render-scale changes).
    // This avoids carrying stale texels into wet-edge/dual presentable outputs.
    this.pingPongBuffer.clear(this.device);
    if (dualBrushEnabled) {
      this.dualMaskBuffer.clear(this.device);
      this.clearDualBlendTexture();
    }
  }

  /**
   * Sync wet edge settings from store
   */
  private syncWetEdgeSettings(): void {
    const { wetEdgeEnabled, wetEdge, brushHardness } = useToolStore.getState();
    this.wetEdgeEnabled = wetEdgeEnabled && wetEdge > 0;
    this.wetEdgeStrength = wetEdge;
    // Convert hardness from 0-100 to 0-1 range
    this.wetEdgeHardness = brushHardness / 100;
  }

  private beginWetEdgeDebug(context: string): { start: number; label: string | null } {
    void context;
    return { start: 0, label: null };
  }

  private endWetEdgeDebug(context: string, start: number, label: string | null): void {
    void context;
    void start;
    void label;
  }

  /**
   * Sync render scale from store to ping-pong buffer
   * Auto mode:
   * - Texture main tip: downsample when size > 300
   * - Procedural tip: downsample when hardness < 70 and size > 300
   */
  private syncRenderScale(): void {
    const { gpuRenderScaleMode: mode } = useSettingsStore.getState().brush;
    const { brushHardness, brushSize, brushTexture } = useToolStore.getState();

    const shouldDownsample = computeAutoDownsampleDecision({
      mode,
      brushSize,
      brushHardness,
      hasTextureMainTip: brushTexture !== null,
    });
    const targetScale = shouldDownsample ? 0.5 : 1.0;

    if (mode !== this.cachedRenderScaleMode || targetScale !== this.currentRenderScale) {
      this.cachedRenderScaleMode = mode;
      this.currentRenderScale = targetScale;

      this.pingPongBuffer.setRenderScale(targetScale);
      this.computeBrushPipeline.updateCanvasSize(
        this.pingPongBuffer.textureWidth,
        this.pingPongBuffer.textureHeight
      );
      this.computeTextureBrushPipeline.updateCanvasSize(
        this.pingPongBuffer.textureWidth,
        this.pingPongBuffer.textureHeight
      );
      this.wetEdgePipeline.updateCanvasSize(
        this.pingPongBuffer.textureWidth,
        this.pingPongBuffer.textureHeight
      );
      this.dualMaskBuffer.setRenderScale(targetScale);
      this.computeDualMaskPipeline.updateCanvasSize(
        this.dualMaskBuffer.textureWidth,
        this.dualMaskBuffer.textureHeight
      );
      this.computeDualTextureMaskPipeline.updateCanvasSize(
        this.dualMaskBuffer.textureWidth,
        this.dualMaskBuffer.textureHeight
      );
      this.computeDualBlendPipeline.updateCanvasSize(
        this.pingPongBuffer.textureWidth,
        this.pingPongBuffer.textureHeight
      );
      this.recreateDualBlendTexture();
      this.recreateReadbackBuffers();
    }
  }

  /**
   * Clear the accumulator
   */
  clear(): void {
    this.active = false;
    this.instanceBuffer.clear();
    this.textureInstanceBuffer.clear();
    this.secondaryInstanceBuffer.clear();
    this.secondaryTextureInstanceBuffer.clear();
    this.strokeMode = 'parametric';
    this.dirtyRect = {
      left: this.width,
      top: this.height,
      right: 0,
      bottom: 0,
    };
    this.lastPrimaryBatchRect = null;
    this.lastPrimaryBatchLabel = null;
    this.lastDualBatchRect = null;
    this.lastDualBatchLabel = null;
    this.lastPreviewUpdateRect = null;
    this.lastPreviewUpdateSource = null;
    this.lastPreviewUpdateMs = null;
    this.previewUpdateCount = 0;
    this.previewUpdateSkipCount = 0;
    this.pendingPreviewRect = null;
    this.previewPendingSinceMs = null;
    this.lastPreviewPendingWarnMs = 0;
    this.dualDirtyRect = {
      left: this.width,
      top: this.height,
      right: 0,
      bottom: 0,
    };
    this.previewCtx.clearRect(0, 0, this.width, this.height);
    this.dabsSinceLastFlush = 0;
    this.currentPatternSettings = null;
    this.strokeLevelPatternPreviewActive = false;
    this.currentNoiseEnabled = false;
    this.currentNoiseSize = 100;
    this.currentNoiseSizeJitter = 0;
    this.currentNoiseDensityJitter = 0;
    this.patternCache.update(null);
    this.dualBrushEnabled = false;
    this.dualMaskActive = false;
    this.dualBrushMode = null;
    this.dualPostPending = false;
    this.fallbackRequest = null;
    this.dualMaskCopyCount = 0;
    this.dualMaskCopyPixels = 0;
    this.previewMaxCopyBytes = 0;
    this.dualMaskBuffer.clear(this.device);
  }

  /**
   * Check if stroke is active
   */
  isActive(): boolean {
    return this.active;
  }

  setDualBrushState(
    enabled: boolean,
    mode?: DualBlendMode | null,
    texture?: BrushTexture | null
  ): void {
    this.dualBrushEnabled = enabled;
    if (enabled && texture) {
      const textureId = texture.id;
      if (this.dualBrushTextureId !== textureId) {
        this.dualBrushTextureId = textureId;
        this.prewarmDualBrushTexture(texture);
      }
    } else if (!enabled) {
      this.dualBrushTextureId = null;
    }
    if (!enabled) {
      this.dualBrushMode = null;
      this.dualMaskActive = false;
      this.dualPostPending = false;
      return;
    }
    if (mode) {
      this.dualBrushMode = mode;
    }
  }

  public prewarmDualBrushTexture(texture: BrushTexture): void {
    if (this.dualTextureAtlas.setTextureSync(texture)) {
      return;
    }
    void this.dualTextureAtlas.setTexture(texture);
  }

  private async prewarmDualBrushTextureAsync(texture: BrushTexture): Promise<void> {
    if (this.dualTextureAtlas.setTextureSync(texture)) {
      await this.device.queue.onSubmittedWorkDone();
      return;
    }
    await this.dualTextureAtlas.setTexture(texture);
    await this.device.queue.onSubmittedWorkDone();
  }

  public async prewarmDualStroke(dualBrush?: DualBrushSettings | null): Promise<void> {
    if (!dualBrush) {
      return;
    }

    const key = dualBrush.texture?.id ?? 'parametric';
    if (this.dualStrokePrewarmKey === key) {
      return;
    }

    if (this.dualStrokePrewarmPromise) {
      await this.dualStrokePrewarmPromise;
      if (this.dualStrokePrewarmKey === key) {
        return;
      }
    }

    this.dualStrokePrewarmPromise = (async () => {
      if (dualBrush.texture) {
        await this.prewarmDualBrushTextureAsync(dualBrush.texture);
      }

      if (this.active) {
        return;
      }

      const prewarmBrush: DualBrushSettings = {
        ...dualBrush,
        scatter: 0,
        bothAxes: false,
        count: 1,
      };

      this.beginStroke();
      this.stampSecondaryDab(1, 1, Math.max(1, prewarmBrush.size), prewarmBrush, 0);
      this.flush();
      await this.device.queue.onSubmittedWorkDone();
      if (this.currentPreviewPromise) {
        await this.currentPreviewPromise;
      }
      this.clear();

      this.dualStrokePrewarmKey = key;
    })().finally(() => {
      this.dualStrokePrewarmPromise = null;
    });

    await this.dualStrokePrewarmPromise;
  }

  consumeFallbackRequest(): string | null {
    const reason = this.fallbackRequest;
    this.fallbackRequest = null;
    return reason;
  }

  abortStroke(): void {
    this.clear();
  }

  /**
   * Stamp a secondary (dual brush) dab to the dual mask accumulator.
   */
  stampSecondaryDab(
    x: number,
    y: number,
    size: number,
    dualBrush: DualBrushSettings,
    strokeAngle: number = 0,
    random: () => number = Math.random
  ): void {
    if (!this.active) return;

    this.dualBrushEnabled = true;
    this.dualBrushMode = dualBrush.mode;

    const config = resolveDualStampConfig(size, dualBrush);
    const scale = this.currentRenderScale;
    const useTexture = Boolean(dualBrush.texture);
    let dualEffectiveRadius = config.effectiveSize / 2;
    if (useTexture && dualBrush.texture) {
      dualEffectiveRadius = computeTextureEffectiveRadius(
        config.effectiveSize,
        config.roundness,
        dualBrush.texture.width,
        dualBrush.texture.height
      );
    } else {
      const radius = config.effectiveSize / 2;
      const hardness = config.isSquashedRoundness ? 0.98 : 1.0;
      dualEffectiveRadius = calculateEffectiveRadius(radius, hardness);
    }

    if (useTexture && dualBrush.texture) {
      if (!this.dualTextureAtlas.setTextureSync(dualBrush.texture)) {
        void this.dualTextureAtlas.setTexture(dualBrush.texture);
        return;
      }
    }

    runDualScatterStamp({
      x,
      y,
      strokeAngle,
      effectiveSize: config.effectiveSize,
      roundness: config.roundness,
      isSquashedRoundness: config.isSquashedRoundness,
      useTexture,
      textureMeta: dualBrush.texture
        ? {
            width: dualBrush.texture.width,
            height: dualBrush.texture.height,
          }
        : null,
      scale,
      scatterSettings: config.scatterSettings,
      random,
      shouldAbort: () => Boolean(this.fallbackRequest),
      onTextureDab: (dab) => {
        this.secondaryTextureInstanceBuffer.push(dab);
        this.dualMaskActive = true;

        if (
          this.secondaryTextureInstanceBuffer.count <
          GPUStrokeAccumulator.MAX_SAFE_SECONDARY_BATCH_SIZE
        ) {
          return true;
        }

        const didFlush = this.flushSecondaryBatches();
        if (didFlush) {
          this.dualPostPending = true;
        }
        return !this.fallbackRequest;
      },
      onParametricDab: (dab) => {
        this.secondaryInstanceBuffer.push(dab);
        this.dualMaskActive = true;

        if (
          this.secondaryInstanceBuffer.count < GPUStrokeAccumulator.MAX_SAFE_SECONDARY_BATCH_SIZE
        ) {
          return true;
        }

        const didFlush = this.flushSecondaryBatches();
        if (didFlush) {
          this.dualPostPending = true;
        }
        return !this.fallbackRequest;
      },
      onScatterPoint: (scatterX, scatterY) => {
        this.expandDualDirtyRect(scatterX, scatterY, dualEffectiveRadius);
      },
    });
  }

  stampDab(params: GPUDabParams): void {
    if (!this.active) return;

    const rgb = hexToRgb(params.color);
    const scale = this.currentRenderScale;

    // Texture brush path - completely separate from parametric brush
    if (params.texture) {
      // Set stroke mode on first dab (cannot mix modes within a stroke)
      if (this.dabsSinceLastFlush === 0 && this.strokeMode === 'parametric') {
        this.strokeMode = 'texture';
      }

      // Try to set texture (may need async loading)
      if (!this.textureAtlas.setTextureSync(params.texture)) {
        // Texture not ready - trigger async load and skip this dab
        void this.textureAtlas.setTexture(params.texture);
        return;
      }

      this.syncDabNoiseAndPatternState(params, {
        flushOnNoiseChange: () => {
          this.flushTextureBatch(this.dualMaskActive);
          this.flushBatch(this.dualMaskActive);
        },
        flushOnPatternChange: () => {
          this.flushTextureBatch(this.dualMaskActive);
        },
      });

      const textureDabData: TextureDabInstanceData = {
        x: params.x * scale,
        y: params.y * scale,
        size: params.size * scale, // diameter, not radius
        roundness: params.roundness ?? 1.0,
        angle: ((params.angle ?? 0) * Math.PI) / 180, // Convert to radians
        r: rgb.r / 255,
        g: rgb.g / 255,
        b: rgb.b / 255,
        dabOpacity: params.dabOpacity ?? 1.0,
        flow: params.flow,
        texWidth: params.texture.width,
        texHeight: params.texture.height,
      };

      this.textureInstanceBuffer.push(textureDabData);
      // Dirty rect calculation for texture brush
      const effectiveRadius = computeTextureEffectiveRadius(
        params.size,
        params.roundness ?? 1.0,
        params.texture.width,
        params.texture.height
      );
      this.expandDirtyRectTexture(params.x, params.y, effectiveRadius);
      this.dabsSinceLastFlush++;

      // Auto-flush when batch is full to avoid triggering dispatchInBatches
      // which has ping-pong bugs causing stroke discontinuity
      if (this.textureInstanceBuffer.count >= GPUStrokeAccumulator.MAX_SAFE_BATCH_SIZE) {
        this.flushTextureBatch(this.dualMaskActive);
      }

      return;
    }

    // Parametric brush path
    this.syncDabNoiseAndPatternState(params, {
      flushOnNoiseChange: () => {
        this.flushTextureBatch(this.dualMaskActive); // Flush texture batch too to be safe (shared state)
        this.flushBatch(this.dualMaskActive);
      },
      flushOnPatternChange: () => {
        this.flushTextureBatch(this.dualMaskActive); // Flush texture batch too to be safe (shared state)
        this.flushBatch(this.dualMaskActive);
      },
    });

    const radius = params.size / 2;
    // Precompute angle trigonometry and clamp roundness on CPU
    const roundness = Math.max(params.roundness ?? 1.0, 0.01);
    const angleRad = ((params.angle ?? 0) * Math.PI) / 180;
    const dabData: DabInstanceData = {
      x: params.x * scale,
      y: params.y * scale,
      size: radius * scale,
      hardness: params.hardness,
      r: rgb.r / 255,
      g: rgb.g / 255,
      b: rgb.b / 255,
      dabOpacity: params.dabOpacity ?? 1.0,
      flow: params.flow,
      roundness: roundness,
      angleCos: Math.cos(angleRad),
      angleSin: Math.sin(angleRad),
    };

    this.instanceBuffer.push(dabData);

    // Dirty rect is in logical coordinates (for preview canvas)
    this.expandDirtyRect(params.x, params.y, radius, params.hardness);
    this.dabsSinceLastFlush++;

    // Auto-flush when batch is full to avoid triggering dispatchInBatches
    // which has ping-pong bugs causing stroke discontinuity
    if (this.instanceBuffer.count >= GPUStrokeAccumulator.MAX_SAFE_BATCH_SIZE) {
      this.flushBatch(this.dualMaskActive);
    }
  }

  private syncDabNoiseAndPatternState(
    params: GPUDabParams,
    actions: {
      flushOnNoiseChange: () => void;
      flushOnPatternChange: () => void;
    }
  ): void {
    const nextNoiseEnabled = Boolean(params.noiseEnabled);
    const nextNoiseSize = normalizeNoiseSize(params.noiseSize);
    const nextNoiseSizeJitter = normalizeNoiseJitter(params.noiseSizeJitter);
    const nextNoiseDensityJitter = normalizeNoiseJitter(params.noiseDensityJitter);
    const noiseSettingsChanged =
      nextNoiseSize !== this.currentNoiseSize ||
      nextNoiseSizeJitter !== this.currentNoiseSizeJitter ||
      nextNoiseDensityJitter !== this.currentNoiseDensityJitter;

    if (
      this.dabsSinceLastFlush > 0 &&
      (nextNoiseEnabled !== this.currentNoiseEnabled || noiseSettingsChanged)
    ) {
      actions.flushOnNoiseChange();
      this.dabsSinceLastFlush = 0;
    }

    this.currentNoiseEnabled = nextNoiseEnabled;
    this.currentNoiseSize = nextNoiseSize;
    this.currentNoiseSizeJitter = nextNoiseSizeJitter;
    this.currentNoiseDensityJitter = nextNoiseDensityJitter;

    const nextPatternSettings = extractPatternSettings(params.textureSettings);
    if (hasPatternSettingsChanged(this.currentPatternSettings, nextPatternSettings)) {
      actions.flushOnPatternChange();
      this.dabsSinceLastFlush = 0;
    }

    this.currentPatternSettings = nextPatternSettings;
    if (!this.shouldUseStrokeLevelPatternPass()) {
      this.strokeLevelPatternPreviewActive = false;
    }
    this.syncPatternCache();
  }

  private syncPatternCache(): void {
    const patternId = this.currentPatternSettings?.patternId;
    if (!patternId) {
      this.patternCache.update(null);
      return;
    }

    if (!patternManager.hasPattern(patternId)) {
      void patternManager.loadPattern(patternId);
    }
    this.patternCache.update(patternId);
  }

  /**
   * Expand dirty rect for texture brush.
   * IMPORTANT: Must match computeTextureBrush.wgsl calculate_effective_radius (diagonal of half dims).
   */
  private expandDirtyRectTexture(x: number, y: number, effectiveRadius: number): void {
    const margin = 2;
    this.dirtyRect.left = Math.min(this.dirtyRect.left, Math.floor(x - effectiveRadius - margin));
    this.dirtyRect.top = Math.min(this.dirtyRect.top, Math.floor(y - effectiveRadius - margin));
    this.dirtyRect.right = Math.max(this.dirtyRect.right, Math.ceil(x + effectiveRadius + margin));
    this.dirtyRect.bottom = Math.max(
      this.dirtyRect.bottom,
      Math.ceil(y + effectiveRadius + margin)
    );
  }

  private expandDirtyRect(x: number, y: number, radius: number, hardness: number): void {
    const effectiveRadius = calculateEffectiveRadius(radius, hardness);
    const margin = 2;
    this.dirtyRect.left = Math.min(this.dirtyRect.left, Math.floor(x - effectiveRadius - margin));
    this.dirtyRect.top = Math.min(this.dirtyRect.top, Math.floor(y - effectiveRadius - margin));
    this.dirtyRect.right = Math.max(this.dirtyRect.right, Math.ceil(x + effectiveRadius + margin));
    this.dirtyRect.bottom = Math.max(
      this.dirtyRect.bottom,
      Math.ceil(y + effectiveRadius + margin)
    );
  }

  private expandDualDirtyRect(x: number, y: number, radius: number): void {
    const margin = 2;
    this.dualDirtyRect.left = Math.min(this.dualDirtyRect.left, Math.floor(x - radius - margin));
    this.dualDirtyRect.top = Math.min(this.dualDirtyRect.top, Math.floor(y - radius - margin));
    this.dualDirtyRect.right = Math.max(this.dualDirtyRect.right, Math.ceil(x + radius + margin));
    this.dualDirtyRect.bottom = Math.max(this.dualDirtyRect.bottom, Math.ceil(y + radius + margin));
  }

  private hasDirtyRect(rect: Rect): boolean {
    return rect.right > rect.left && rect.bottom > rect.top;
  }

  private shouldUseStrokeLevelPatternPass(): boolean {
    const settings = this.currentPatternSettings;
    return Boolean(settings && settings.patternId && !settings.textureEachTip);
  }

  private getStrokeLevelPatternResources(): {
    settings: GPUPatternSettings;
    texture: GPUTexture;
  } | null {
    if (!this.shouldUseStrokeLevelPatternPass()) {
      return null;
    }
    const settings = this.currentPatternSettings;
    const texture = this.patternCache.getTexture();
    if (!settings || !texture) {
      return null;
    }
    return { settings, texture };
  }

  private buildScaledBoundingBoxFromRect(rect: Rect, padTexels: number = 0): BoundingBox | null {
    if (!this.hasDirtyRect(rect)) {
      return null;
    }
    const copyRect = computeTextureCopyRectFromLogicalRect(
      rect,
      this.currentRenderScale,
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight,
      padTexels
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

  /**
   * Apply stroke-level texture blend in a dedicated post pass.
   * Returns:
   * - output texture when pass is applied,
   * - input texture when skipped,
   * - null when dispatch fails (CPU fallback requested).
   */
  private applyStrokeLevelPatternPass(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    logicalRect: Rect,
    brushTexture: GPUBrushTexture | null = null
  ): GPUTexture | null {
    const resources = this.getStrokeLevelPatternResources();
    if (!resources) {
      this.strokeLevelPatternPreviewActive = false;
      return inputTexture;
    }

    const bbox = this.buildScaledBoundingBoxFromRect(logicalRect);
    if (!bbox) {
      this.strokeLevelPatternPreviewActive = false;
      return inputTexture;
    }

    let success = false;
    if (this.strokeMode === 'texture') {
      const activeBrushTexture = brushTexture ?? this.textureAtlas.getCurrentTexture();
      if (!activeBrushTexture) {
        this.strokeLevelPatternPreviewActive = false;
        return inputTexture;
      }
      success = this.computeTextureBrushPipeline.dispatchStrokeLevelPattern(
        encoder,
        inputTexture,
        outputTexture,
        activeBrushTexture,
        resources.texture,
        resources.settings,
        bbox
      );
    } else {
      success = this.computeBrushPipeline.dispatchStrokeLevelPattern(
        encoder,
        inputTexture,
        outputTexture,
        resources.texture,
        resources.settings,
        bbox
      );
    }

    if (!success) {
      this.requestCpuFallback('GPU stroke-level texture post-process failed');
      this.strokeLevelPatternPreviewActive = false;
      return null;
    }

    this.strokeLevelPatternPreviewActive = true;
    return outputTexture;
  }

  private applyWetEdgeToDisplay(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    context: 'primary' | 'primary-texture',
    hardness: number
  ): void {
    const wetDebug = this.beginWetEdgeDebug(context);
    this.wetEdgePipeline.dispatch(
      encoder,
      inputTexture,
      this.pingPongBuffer.display,
      this.dirtyRect,
      hardness,
      this.wetEdgeStrength,
      this.currentRenderScale
    );
    this.endWetEdgeDebug(context, wetDebug.start, wetDebug.label);
  }

  private submitStrokeLevelPostProcess(args: {
    runPostProcessPass: boolean;
    wetEdgeActive: boolean;
    context: 'primary' | 'primary-texture';
    wetEdgeHardness: number;
    postEncoderLabel: string;
    submitLabel: string;
    brushTexture?: GPUBrushTexture | null;
  }): boolean {
    if (!args.runPostProcessPass) {
      return true;
    }

    const postEncoder = this.device.createCommandEncoder({
      label: args.postEncoderLabel,
    });
    const strokePatternOutput = args.wetEdgeActive
      ? this.dualBlendTexture
      : this.pingPongBuffer.display;
    const strokePatternInput = this.applyStrokeLevelPatternPass(
      postEncoder,
      this.pingPongBuffer.source,
      strokePatternOutput,
      this.dirtyRect,
      args.brushTexture ?? null
    );
    if (!strokePatternInput) {
      return false;
    }

    if (args.wetEdgeActive) {
      this.applyWetEdgeToDisplay(
        postEncoder,
        strokePatternInput,
        args.context,
        args.wetEdgeHardness
      );
    }
    this.submitEncoder(postEncoder, args.submitLabel);
    return true;
  }

  private getCombinedDirtyRect(): Rect {
    const primaryValid = this.hasDirtyRect(this.dirtyRect);
    const dualValid = this.dualMaskActive && this.hasDirtyRect(this.dualDirtyRect);

    if (!primaryValid && dualValid) {
      return { ...this.dualDirtyRect };
    }
    if (!dualValid) {
      return { ...this.dirtyRect };
    }

    return {
      left: Math.min(this.dirtyRect.left, this.dualDirtyRect.left),
      top: Math.min(this.dirtyRect.top, this.dualDirtyRect.top),
      right: Math.max(this.dirtyRect.right, this.dualDirtyRect.right),
      bottom: Math.max(this.dirtyRect.bottom, this.dualDirtyRect.bottom),
    };
  }

  private shouldUseBatchUnionRectForPreview(): boolean {
    return shouldUseBatchUnionRectForStrokeAccumulatorPreview();
  }

  private shouldLogUploadDebug(): boolean {
    if (typeof window === 'undefined') return false;
    return Boolean(
      (window as unknown as { __gpuBrushUploadDebug?: boolean }).__gpuBrushUploadDebug
    );
  }

  private getPreviewUpdateRect(): { rect: Rect; source: 'combined-dirty' | 'batch-union' } {
    const result = resolveStrokeAccumulatorPreviewUpdateRect({
      combinedDirtyRect: this.getCombinedDirtyRect(),
      pendingPreviewRect: this.pendingPreviewRect,
      useBatchUnionRect: this.shouldUseBatchUnionRectForPreview(),
      hasDirtyRect: (rect) => this.hasDirtyRect(rect),
    });
    this.pendingPreviewRect = result.pendingPreviewRect;
    return {
      rect: result.rect,
      source: result.source,
    };
  }

  private nowMs(): number {
    return getStrokeAccumulatorNowMs();
  }

  private shouldLogDiagnostics(): boolean {
    return shouldLogStrokeAccumulatorDiagnostics();
  }

  private getDiagnosticCopyBytesThreshold(): number {
    return getStrokeAccumulatorDiagnosticCopyBytesThreshold();
  }

  private getDiagnosticPendingThresholdMs(): number {
    return getStrokeAccumulatorDiagnosticPendingThresholdMs();
  }

  private rectArea(rect: Rect | null): number {
    return getStrokeAccumulatorRectArea(rect);
  }

  private serializeError(error: unknown): {
    name: string;
    message: string;
    constructorName: string;
  } {
    return serializeStrokeAccumulatorError(error);
  }

  private pushDiagnosticEvent(
    kind: string,
    payload: Record<string, unknown>,
    forceLog: boolean = false
  ): void {
    pushStrokeAccumulatorDiagnosticEvent({
      events: this.diagnosticEvents,
      kind,
      atMs: this.nowMs(),
      payload,
      forceLog,
      logDiagnostics: this.shouldLogDiagnostics(),
    });
  }

  private recordSubmit(label: string): void {
    const atMs = this.nowMs();
    this.lastSubmitLabel = label;
    this.lastSubmitAtMs = atMs;
    recordStrokeAccumulatorSubmit({ submitHistory: this.submitHistory, label, atMs });
  }

  private submitEncoder(encoder: GPUCommandEncoder, label: string): void {
    const commandBuffer = encoder.finish();
    this.recordSubmit(label);
    this.device.queue.submit([commandBuffer]);
  }

  private addPendingPreviewRect(rect: Rect | null): void {
    this.pendingPreviewRect = mergeStrokeAccumulatorPendingPreviewRect({
      currentRect: this.pendingPreviewRect,
      nextRect: rect,
      hasDirtyRect: (candidate) => this.hasDirtyRect(candidate),
    });
  }

  private requestPreviewUpdate(rect: Rect | null): void {
    if (!this.previewReadbackEnabled) {
      return;
    }
    this.addPendingPreviewRect(rect);
    this.previewNeedsUpdate = true;
    if (this.previewUpdatePending && this.previewPendingSinceMs !== null) {
      const pendingMs = this.nowMs() - this.previewPendingSinceMs;
      const thresholdMs = this.getDiagnosticPendingThresholdMs();
      if (pendingMs >= thresholdMs && pendingMs - this.lastPreviewPendingWarnMs >= thresholdMs) {
        this.lastPreviewPendingWarnMs = pendingMs;
        this.pushDiagnosticEvent('preview-pending-long', {
          pendingMs,
          mapState: this.previewReadbackBuffer?.mapState ?? 'unknown',
          pendingRectArea: this.rectArea(this.pendingPreviewRect),
          previewNeedsUpdate: this.previewNeedsUpdate,
          previewUpdatePending: this.previewUpdatePending,
        });
      }
    }
    if (!this.previewUpdatePending) {
      void this.updatePreview();
    }
  }

  /**
   * Force flush pending dabs to GPU (used for benchmarking)
   */
  flush(): void {
    if (this.deviceLost && this.dualBrushEnabled) {
      this.requestCpuFallback('GPU device lost');
      return;
    }

    const deferPost = this.dualMaskActive;

    const primaryDidFlush =
      this.strokeMode === 'texture'
        ? this.flushTextureBatch(deferPost)
        : this.flushBatch(deferPost);

    if (this.fallbackRequest) {
      return;
    }

    const secondaryDidFlush = this.flushSecondaryBatches();

    if (this.fallbackRequest) {
      return;
    }

    if (this.dualMaskActive && (primaryDidFlush || secondaryDidFlush || this.dualPostPending)) {
      this.applyDualBlend();
      this.dualPostPending = false;
    }
  }

  /**
   * Flush pending dabs to GPU using Compute Shader (optimized path)
   * Compute 失败时直接请求 CPU fallback。
   */
  private flushBatch(deferPost: boolean = false): boolean {
    if (this.instanceBuffer.count === 0) {
      return false;
    }

    this.cpuTimer.start();

    // 1. Get data and upload to GPU
    const dabs = this.instanceBuffer.getDabsData();
    const bbox = this.instanceBuffer.getBoundingBox();
    this.lastPrimaryBatchRect = rectFromBbox(bbox, this.currentRenderScale);
    this.lastPrimaryBatchLabel = 'primary-batch';

    // Flush uploads to GPU and resets the pending/bbox counters
    this.instanceBuffer.flush();

    const encoder = this.device.createCommandEncoder({
      label: 'Brush Batch Encoder',
    });

    // Compute shader: batch all dabs in single dispatch
    // IMPORTANT: Copy source -> dest for the accumulated dirty region before dispatch.
    // This preserves results from previous flushes without paying full-canvas bandwidth.
    const copyRect = resolvePaddedCopyRectFromDirtyRect({
      dirtyRect: this.dirtyRect,
      width: this.width,
      height: this.height,
      pad: 4,
    });
    if (copyRect) {
      this.pingPongBuffer.copyRect(
        encoder,
        copyRect.left,
        copyRect.top,
        copyRect.width,
        copyRect.height
      );
    }

    // Single dispatch for all dabs
    const success = this.computeBrushPipeline.dispatch(
      encoder,
      this.pingPongBuffer.source,
      this.pingPongBuffer.dest,
      dabs,
      this.patternCache.getTexture(),
      this.currentPatternSettings,
      this.noiseTexture,
      this.currentNoiseEnabled,
      1.0,
      this.currentNoiseSize,
      this.currentNoiseSizeJitter,
      this.currentNoiseDensityJitter
    );

    if (!success) {
      console.warn('[GPUStrokeAccumulator] Compute shader failed, requesting CPU fallback');
      this.requestCpuFallback('GPU compute unavailable (primary)');
      return false;
    }

    // Swap so next flushBatch reads from the updated texture
    this.pingPongBuffer.swap();

    let runPostProcessPass = false;
    let wetEdgeActive = false;
    if (!deferPost) {
      wetEdgeActive = this.wetEdgeEnabled && this.wetEdgeStrength > 0.01;
      runPostProcessPass = this.shouldUseStrokeLevelPatternPass();

      // If no stroke-level pattern pass is needed, wet edge can run in the main encoder.
      if (!runPostProcessPass && wetEdgeActive) {
        this.applyWetEdgeToDisplay(
          encoder,
          this.pingPongBuffer.source,
          'primary',
          this.wetEdgeHardness
        );
      }
    } else {
      this.dualPostPending = true;
    }

    void this.profiler.resolveTimestamps(encoder);
    this.submitEncoder(encoder, 'Brush Batch Encoder');

    // IMPORTANT:
    // Stroke-level pattern pass reuses the same pipeline uniform buffer as primary pass.
    // Run it in a separate submit to prevent queue.writeBuffer from overwriting uniforms
    // before primary dispatch is consumed by GPU.
    if (
      !deferPost &&
      !this.submitStrokeLevelPostProcess({
        runPostProcessPass,
        wetEdgeActive,
        context: 'primary',
        wetEdgeHardness: this.wetEdgeHardness,
        postEncoderLabel: 'Brush Batch Post Encoder',
        submitLabel: 'Brush Batch Post Encoder',
      })
    ) {
      return false;
    }

    const cpuTime = this.cpuTimer.stop();
    this.profiler.recordFrame({
      dabCount: dabs.length,
      cpuTimeMs: cpuTime,
    });

    if (!deferPost) {
      this.requestPreviewUpdate(this.lastPrimaryBatchRect);
    } else {
      this.addPendingPreviewRect(this.lastPrimaryBatchRect);
    }
    return true;
  }

  /**
   * Flush pending texture dabs to GPU using Compute Shader (optimized path)
   * Compute 失败时直接请求 CPU fallback。
   */
  private flushTextureBatch(deferPost: boolean = false): boolean {
    if (this.textureInstanceBuffer.count === 0) return false;

    const currentTexture = this.textureAtlas.getCurrentTexture();
    if (!currentTexture) {
      console.warn('[GPUStrokeAccumulator] No texture available for texture brush');
      this.textureInstanceBuffer.clear();
      return false;
    }

    this.cpuTimer.start();

    // 1. Get data and upload to GPU
    const dabs = this.textureInstanceBuffer.getDabsData();
    const textureBbox = computeTextureDabsBoundingBox(
      dabs,
      this.pingPongBuffer.textureWidth,
      this.pingPongBuffer.textureHeight
    );
    this.lastPrimaryBatchRect = rectFromBbox(textureBbox, this.currentRenderScale);
    this.lastPrimaryBatchLabel = 'primary-texture-batch';
    this.textureInstanceBuffer.flush();

    const encoder = this.device.createCommandEncoder({
      label: 'Texture Brush Batch Encoder',
    });

    // Copy source to dest to preserve previous strokes
    // NOTE: dirtyRect is in logical coordinates, copyRect will scale them
    const copyRect = resolveCopyRectFromDirtyRect(this.dirtyRect);
    if (copyRect) {
      this.pingPongBuffer.copyRect(
        encoder,
        copyRect.left,
        copyRect.top,
        copyRect.width,
        copyRect.height
      );
    }

    // Single dispatch for all dabs
    const success = this.computeTextureBrushPipeline.dispatch(
      encoder,
      this.pingPongBuffer.source,
      this.pingPongBuffer.dest,
      currentTexture,
      dabs,
      this.patternCache.getTexture(),
      this.currentPatternSettings,
      this.noiseTexture,
      this.currentNoiseEnabled,
      1.0,
      this.currentNoiseSize,
      this.currentNoiseSizeJitter,
      this.currentNoiseDensityJitter
    );

    if (!success) {
      console.warn('[GPUStrokeAccumulator] Texture compute shader failed, requesting CPU fallback');
      this.requestCpuFallback('GPU compute unavailable (texture)');
      return false;
    }

    // Swap so next flushBatch reads from the updated texture
    this.pingPongBuffer.swap();

    let runPostProcessPass = false;
    let wetEdgeActive = false;
    if (!deferPost) {
      wetEdgeActive = this.wetEdgeEnabled && this.wetEdgeStrength > 0.01;
      runPostProcessPass = this.shouldUseStrokeLevelPatternPass();

      // If no stroke-level pattern pass is needed, wet edge can run in the main encoder.
      if (!runPostProcessPass && wetEdgeActive) {
        this.applyWetEdgeToDisplay(encoder, this.pingPongBuffer.source, 'primary-texture', 0.0);
      }
    } else {
      this.dualPostPending = true;
    }

    void this.profiler.resolveTimestamps(encoder);
    this.submitEncoder(encoder, 'Texture Brush Batch Encoder');

    // IMPORTANT:
    // Stroke-level pattern pass reuses the same pipeline uniform buffer as primary pass.
    // Run it in a separate submit to prevent queue.writeBuffer from overwriting uniforms
    // before primary dispatch is consumed by GPU.
    if (
      !deferPost &&
      !this.submitStrokeLevelPostProcess({
        runPostProcessPass,
        wetEdgeActive,
        context: 'primary-texture',
        wetEdgeHardness: 0.0,
        postEncoderLabel: 'Texture Brush Batch Post Encoder',
        submitLabel: 'Texture Brush Batch Post Encoder',
        brushTexture: currentTexture,
      })
    ) {
      return false;
    }

    const cpuTime = this.cpuTimer.stop();
    this.profiler.recordFrame({
      dabCount: dabs.length,
      cpuTimeMs: cpuTime,
    });

    if (!deferPost) {
      this.requestPreviewUpdate(this.lastPrimaryBatchRect);
    } else {
      this.addPendingPreviewRect(this.lastPrimaryBatchRect);
    }
    return true;
  }

  private flushSecondaryBatches(): boolean {
    let didFlush = false;
    const maxDabsPerDispatch = 128;

    if (this.secondaryInstanceBuffer.count > 0) {
      const allDabs = this.secondaryInstanceBuffer.getDabsData();
      const dualBbox = computeDabsBoundingBox(
        allDabs,
        this.dualMaskBuffer.textureWidth,
        this.dualMaskBuffer.textureHeight
      );
      const metrics = computeSecondaryDispatchMetrics({
        dabCount: allDabs.length,
        maxDabsPerDispatch,
        textureWidth: this.dualMaskBuffer.textureWidth,
        textureHeight: this.dualMaskBuffer.textureHeight,
      });
      this.dualMaskCopyCount += metrics.dispatchCount;
      this.dualMaskCopyPixels += metrics.copiedPixels;
      this.diagDualMaskCopyCount += metrics.dispatchCount;
      this.diagDualMaskCopyPixels += metrics.copiedPixels;
      this.lastDualBatchRect = rectFromBbox(dualBbox, this.currentRenderScale);
      this.lastDualBatchLabel = 'dual-batch';
      this.addPendingPreviewRect(this.lastDualBatchRect);
      this.secondaryInstanceBuffer.clear();

      this.pushDiagnosticEvent('dual-secondary-flush', {
        kind: 'parametric',
        dabs: allDabs.length,
        dispatchCount: metrics.dispatchCount,
        bbox: dualBbox,
        textureWidth: this.dualMaskBuffer.textureWidth,
        textureHeight: this.dualMaskBuffer.textureHeight,
        cumulativeCopyCount: this.dualMaskCopyCount,
      });

      if (this.shouldLogUploadDebug()) {
        const estimatedUploadBytes = allDabs.length * 48;
        if (
          shouldLogSecondaryUploadDebug({
            dabCount: allDabs.length,
            estimatedUploadBytes,
          })
        ) {
          console.warn('[GPUStrokeAccumulator] Dual secondary upload stats', {
            dabs: allDabs.length,
            estimatedUploadBytes,
            bbox: dualBbox,
          });
        }
      }

      const secondaryDidFlush = dispatchSecondaryMaskBatches({
        allDabs,
        maxDabsPerDispatch,
        createEncoder: () =>
          this.device.createCommandEncoder({
            label: 'Dual Mask Batch Encoder',
          }),
        copySourceToDest: (encoder) => this.dualMaskBuffer.copySourceToDest(encoder),
        dispatchBatch: (encoder, dabs) =>
          this.computeDualMaskPipeline.dispatch(
            encoder,
            this.dualMaskBuffer.source,
            this.dualMaskBuffer.dest,
            dabs
          ),
        onDispatchFailed: () => {
          this.requestCpuFallback('GPU dual mask compute failed');
        },
        swap: () => this.dualMaskBuffer.swap(),
        submit: (encoder) => this.submitEncoder(encoder, 'Dual Mask Batch Encoder'),
      });
      if (this.fallbackRequest) {
        return false;
      }
      didFlush = didFlush || secondaryDidFlush;
    }

    if (this.secondaryTextureInstanceBuffer.count > 0) {
      const currentTexture = this.dualTextureAtlas.getCurrentTexture();
      if (!currentTexture) {
        console.warn('[GPUStrokeAccumulator] No texture available for dual brush');
        this.secondaryTextureInstanceBuffer.clear();
        return didFlush;
      }

      const allDabs = this.secondaryTextureInstanceBuffer.getDabsData();
      const dualTextureBbox = computeTextureDabsBoundingBox(
        allDabs,
        this.dualMaskBuffer.textureWidth,
        this.dualMaskBuffer.textureHeight
      );
      const metrics = computeSecondaryDispatchMetrics({
        dabCount: allDabs.length,
        maxDabsPerDispatch,
        textureWidth: this.dualMaskBuffer.textureWidth,
        textureHeight: this.dualMaskBuffer.textureHeight,
      });
      this.dualMaskCopyCount += metrics.dispatchCount;
      this.dualMaskCopyPixels += metrics.copiedPixels;
      this.diagDualMaskCopyCount += metrics.dispatchCount;
      this.diagDualMaskCopyPixels += metrics.copiedPixels;
      this.lastDualBatchRect = rectFromBbox(dualTextureBbox, this.currentRenderScale);
      this.lastDualBatchLabel = 'dual-texture-batch';
      this.addPendingPreviewRect(this.lastDualBatchRect);
      this.secondaryTextureInstanceBuffer.clear();

      this.pushDiagnosticEvent('dual-secondary-flush', {
        kind: 'texture',
        dabs: allDabs.length,
        dispatchCount: metrics.dispatchCount,
        bbox: dualTextureBbox,
        textureWidth: this.dualMaskBuffer.textureWidth,
        textureHeight: this.dualMaskBuffer.textureHeight,
        cumulativeCopyCount: this.dualMaskCopyCount,
      });

      if (this.shouldLogUploadDebug()) {
        const estimatedUploadBytes = allDabs.length * 48;
        if (
          shouldLogSecondaryUploadDebug({
            dabCount: allDabs.length,
            estimatedUploadBytes,
          })
        ) {
          console.warn('[GPUStrokeAccumulator] Dual texture secondary upload stats', {
            dabs: allDabs.length,
            estimatedUploadBytes,
            bbox: dualTextureBbox,
          });
        }
      }

      const secondaryTextureDidFlush = dispatchSecondaryMaskBatches({
        allDabs,
        maxDabsPerDispatch,
        createEncoder: () =>
          this.device.createCommandEncoder({
            label: 'Dual Texture Mask Batch Encoder',
          }),
        copySourceToDest: (encoder) => this.dualMaskBuffer.copySourceToDest(encoder),
        dispatchBatch: (encoder, dabs) =>
          this.computeDualTextureMaskPipeline.dispatch(
            encoder,
            this.dualMaskBuffer.source,
            this.dualMaskBuffer.dest,
            currentTexture.texture,
            dabs
          ),
        onDispatchFailed: () => {
          this.requestCpuFallback('GPU dual texture mask compute failed');
        },
        swap: () => this.dualMaskBuffer.swap(),
        submit: (encoder) => this.submitEncoder(encoder, 'Dual Texture Mask Batch Encoder'),
      });
      if (this.fallbackRequest) {
        return false;
      }
      didFlush = didFlush || secondaryTextureDidFlush;
    }

    return didFlush;
  }

  private applyDualBlend(): void {
    if (!this.dualBrushMode || !this.dualMaskActive) {
      return;
    }

    const rect = this.getCombinedDirtyRect();
    if (!this.hasDirtyRect(rect)) {
      return;
    }

    const encoder = this.device.createCommandEncoder({
      label: 'Dual Blend Encoder',
    });

    const primaryInputTexture = this.applyStrokeLevelPatternPass(
      encoder,
      this.pingPongBuffer.source,
      this.pingPongBuffer.display,
      rect
    );
    if (!primaryInputTexture) {
      return;
    }

    this.pushDiagnosticEvent('dual-blend-dispatch', {
      mode: this.dualBrushMode,
      rectWidth: Math.max(0, rect.right - rect.left),
      rectHeight: Math.max(0, rect.bottom - rect.top),
      renderScale: this.currentRenderScale,
    });

    this.computeDualBlendPipeline.dispatch(
      encoder,
      primaryInputTexture,
      this.dualMaskBuffer.source,
      this.dualBlendTexture,
      rect,
      mapDualBlendMode(this.dualBrushMode),
      this.currentRenderScale
    );

    if (this.wetEdgeEnabled && this.wetEdgeStrength > 0.01) {
      const wetDebug = this.beginWetEdgeDebug('dual');
      const hardness = this.strokeMode === 'texture' ? 0.0 : this.wetEdgeHardness;
      this.wetEdgePipeline.dispatch(
        encoder,
        this.dualBlendTexture,
        this.pingPongBuffer.display,
        rect,
        hardness,
        this.wetEdgeStrength,
        this.currentRenderScale
      );
      this.endWetEdgeDebug('dual', wetDebug.start, wetDebug.label);
    }

    this.submitEncoder(encoder, 'Dual Blend Encoder');

    this.requestPreviewUpdate(null);
  }

  private requestCpuFallback(reason: string): void {
    if (this.fallbackRequest) return;
    this.fallbackRequest = reason;
  }

  /**
   * Async update preview canvas from GPU texture
   * Uses Promise storage and buffer state guard to prevent race conditions
   * Optimization 5: Mark retry when buffer busy instead of silent skip
   * Optimization 8: Handle buffer deadlock defense
   */
  private async updatePreview(): Promise<void> {
    if (!this.previewReadbackEnabled) {
      this.previewNeedsUpdate = false;
      this.previewUpdatePending = false;
      return;
    }
    // Optimization 1: If already running, return existing promise (most efficient wait)
    if (this.currentPreviewPromise) {
      return this.currentPreviewPromise;
    }

    this.flushPendingReadbackBufferRecreate();

    if (!this.previewReadbackBuffer) {
      return;
    }

    if (!this.previewNeedsUpdate && !this.pendingPreviewRect) {
      return;
    }

    // Optimization 8: If buffer is mapped but no promise (shouldn't happen), try to unmap
    if (this.previewReadbackBuffer.mapState === 'mapped') {
      try {
        this.previewReadbackBuffer.unmap();
      } catch {
        // Ignore unmap errors
      }
    }

    // Optimization 5: If buffer is pending, mark retry instead of silent skip
    if (this.previewReadbackBuffer.mapState !== 'unmapped') {
      const pendingMs =
        this.previewPendingSinceMs === null ? 0 : this.nowMs() - this.previewPendingSinceMs;
      this.pushDiagnosticEvent('preview-buffer-busy', {
        mapState: this.previewReadbackBuffer.mapState,
        pendingMs,
        pendingRectArea: this.rectArea(this.pendingPreviewRect),
      });
      this.previewNeedsUpdate = true; // Ensure next call will retry
      this.previewUpdateSkipCount++;
      this.diagPreviewSkipCount++;
      return;
    }

    this.previewUpdatePending = true;
    this.previewNeedsUpdate = false;
    this.previewPendingSinceMs = this.nowMs();

    // Store the promise for concurrent access

    this.currentPreviewPromise = (async () => {
      const updateStart = this.nowMs();
      let previewDiagContext: Record<string, unknown> = {};
      try {
        const preferred = this.getPreviewUpdateRect();
        const scale = this.currentRenderScale;
        const maxBufferSize = this.device.limits.maxBufferSize;
        const selectionState = useSelectionStore.getState();
        const result = await runPreviewReadbackUpdate({
          preferredRect: preferred.rect,
          source: preferred.source,
          width: this.width,
          height: this.height,
          scale,
          textureWidth: this.pingPongBuffer.textureWidth,
          textureHeight: this.pingPongBuffer.textureHeight,
          maxBufferSize,
          ensureReadbackBufferCapacity: (minBytes) =>
            this.ensurePreviewReadbackBufferCapacity(minBytes),
          getReadbackBuffer: () => this.previewReadbackBuffer,
          device: this.device,
          presentableTexture: this.getPresentableTexture(),
          previewCtx: this.previewCtx,
          selectionMask: selectionState.hasSelection ? selectionState.selectionMask : null,
          submitEncoder: (encoder, label) => this.submitEncoder(encoder, label),
          nowMs: () => this.nowMs(),
        });
        if (!result) {
          return;
        }
        const { plan, mapMs, diagContext } = result;

        this.previewMaxCopyBytes = Math.max(this.previewMaxCopyBytes, plan.copyBytes);
        this.diagPreviewMaxCopyBytes = Math.max(this.diagPreviewMaxCopyBytes, plan.copyBytes);
        previewDiagContext = diagContext;
        if (
          isLargePreviewReadback({
            plan,
            copyBytesThreshold: this.getDiagnosticCopyBytesThreshold(),
          })
        ) {
          this.pushDiagnosticEvent('preview-copy-large', previewDiagContext);
        }

        this.lastPreviewUpdateRect = plan.rect;
        this.lastPreviewUpdateSource = preferred.source;
        this.previewUpdateCount += 1;
        this.diagPreviewUpdateCount += 1;
        this.lastPreviewUpdateMs = this.nowMs() - updateStart;
        if (
          this.lastPreviewUpdateMs >= this.getDiagnosticPendingThresholdMs() ||
          plan.copyBytes >= this.getDiagnosticCopyBytesThreshold()
        ) {
          this.pushDiagnosticEvent('preview-update-timing', {
            ...previewDiagContext,
            mapMs,
            totalMs: this.lastPreviewUpdateMs,
            pendingRectArea: this.rectArea(this.pendingPreviewRect),
          });
        }
      } catch (e) {
        this.previewNeedsUpdate = true;
        this.pushDiagnosticEvent(
          'preview-update-failed',
          {
            ...previewDiagContext,
            mapState: this.previewReadbackBuffer?.mapState ?? 'unknown',
            pendingMs:
              this.previewPendingSinceMs === null ? 0 : this.nowMs() - this.previewPendingSinceMs,
            error: this.serializeError(e),
          },
          true
        );
        console.error('[GPUStrokeAccumulator] Preview update failed:', e);
      } finally {
        this.currentPreviewPromise = null;
        this.previewUpdatePending = false;
        this.previewPendingSinceMs = null;
        this.lastPreviewPendingWarnMs = 0;
        this.flushPendingReadbackBufferRecreate();
        // If more updates were requested while we were updating, do another round
        if (this.previewNeedsUpdate) {
          void this.updatePreview();
        }
      }
    })();

    await this.currentPreviewPromise;
  }

  /**
   * End stroke and composite to layer (legacy API for backward compatibility)
   * Uses previewCanvas as source to ensure WYSIWYG (preview = composite)
   * @returns The dirty rectangle that was modified
   */
  async endStroke(
    layerCtx: CanvasRenderingContext2D,
    opacity: number,
    compositeMode: StrokeCompositeMode = 'paint'
  ): Promise<Rect> {
    await this.prepareEndStroke();
    return this.compositeToLayer(layerCtx, opacity, compositeMode);
  }

  /**
   * Finish a preview-only stroke without compositing into the layer.
   * Keeps the scratch texture and preview canvas intact for continued display.
   */
  async finishPreviewStroke(): Promise<Rect> {
    await this.prepareEndStroke();
    this.active = false;
    return {
      left: Math.max(0, this.dirtyRect.left),
      top: Math.max(0, this.dirtyRect.top),
      right: Math.min(this.width, this.dirtyRect.right),
      bottom: Math.min(this.height, this.dirtyRect.bottom),
    };
  }

  /**
   * Prepare for end stroke - flush remaining dabs and wait for GPU/preview ready
   * This is the async part that can be awaited before the sync composite
   * Optimization 2: Split async preparation from sync composite for atomic transaction
   * Optimization 6: Always execute updatePreview to ensure data completeness
   */
  async prepareEndStroke(): Promise<void> {
    if (!this.active) {
      return;
    }

    if (this.fallbackRequest) {
      return;
    }

    // Optimization 3: Context Lost defense
    if (this.deviceLost) {
      console.warn('[GPUStrokeAccumulator] GPU device lost during prepareEndStroke');
      return;
    }

    // Flush any remaining dabs (including dual brush if active)
    this.flush();

    // Wait for GPU to complete all submitted work
    await this.device.queue.onSubmittedWorkDone();

    // Wait for any in-progress preview update to complete (using Promise, not polling)
    if (this.currentPreviewPromise) {
      await this.currentPreviewPromise;
    }

    // Optimization 6: Always execute updatePreview to ensure final batch is readback
    // Even if previewNeedsUpdate is false, we need to guarantee data completeness
    if (this.previewReadbackEnabled) {
      await this.updatePreview();
    }
  }

  /**
   * Composite stroke to layer - synchronous operation
   * Must be called after prepareEndStroke() completes
   * Optimization 2: This is the sync part that should be in same JS task as clear()
   * Optimization 4: Removed !this.active check - caller guarantees correctness
   * @returns The dirty rectangle that was modified
   */
  compositeToLayer(
    layerCtx: CanvasRenderingContext2D,
    opacity: number,
    compositeMode: StrokeCompositeMode = 'paint'
  ): Rect {
    // Optimization 4: No active check here - caller (useBrushRenderer) guarantees
    // this is called immediately after prepareEndStroke() in same sync block.
    // The old check caused stroke loss when user started new stroke during await.

    const selectionState = useSelectionStore.getState();
    compositePreviewToLayer({
      previewCanvas: this.previewCanvas,
      previewCtx: this.previewCtx,
      layerCtx,
      dirtyRect: this.dirtyRect,
      width: this.width,
      height: this.height,
      opacity,
      compositeMode,
      selectionMask: selectionState.hasSelection ? selectionState.selectionMask : null,
    });

    this.active = false;

    // Return clamped dirty rect
    return {
      left: Math.max(0, this.dirtyRect.left),
      top: Math.max(0, this.dirtyRect.top),
      right: Math.min(this.width, this.dirtyRect.right),
      bottom: Math.min(this.height, this.dirtyRect.bottom),
    };
  }

  /**
   * Get preview canvas for display during stroke
   * Updated asynchronously via updatePreview() after each flushBatch()
   */
  getCanvas(): HTMLCanvasElement {
    return this.previewCanvas;
  }

  setPreviewReadbackEnabled(enabled: boolean): void {
    this.previewReadbackEnabled = enabled;
    if (!enabled) {
      this.previewNeedsUpdate = false;
      this.previewUpdatePending = false;
    }
  }

  getScratchTexture(): GPUTexture {
    return this.getPresentableTexture();
  }

  getRenderScale(): number {
    return this.currentRenderScale;
  }

  /**
   * Get the dirty rectangle
   */
  getDirtyRect(): Rect {
    return { ...this.dirtyRect };
  }

  getDebugRects(): DebugRect[] {
    const combined = this.getCombinedDirtyRect();
    return buildStrokeAccumulatorDebugRects({
      combined,
      hasCombined: this.hasDirtyRect(combined),
      lastPreviewUpdateRect: this.lastPreviewUpdateRect,
      lastPreviewUpdateSource: this.lastPreviewUpdateSource,
      previewUpdateCount: this.previewUpdateCount,
      lastPreviewUpdateMs: this.lastPreviewUpdateMs,
      previewUpdateSkipCount: this.previewUpdateSkipCount,
      lastPrimaryBatchRect: this.lastPrimaryBatchRect,
      lastPrimaryBatchLabel: this.lastPrimaryBatchLabel,
      lastDualBatchRect: this.lastDualBatchRect,
      lastDualBatchLabel: this.lastDualBatchLabel,
    });
  }

  /**
   * Get buffer dimensions
   */
  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /**
   * Get performance summary
   */
  getPerformanceSummary() {
    return this.profiler.getSummary();
  }

  resetDiagnostics(): void {
    this.diagnosticsSessionId += 1;
    this.diagnosticsResetAtMs = this.nowMs();
    this.uncapturedErrors = [];
    this.diagnosticEvents = [];
    this.submitHistory = [];
    this.lastSubmitLabel = null;
    this.lastSubmitAtMs = null;
    this.previewUpdateCount = 0;
    this.previewUpdateSkipCount = 0;
    this.previewMaxCopyBytes = 0;
    this.diagDualMaskCopyCount = 0;
    this.diagDualMaskCopyPixels = 0;
    this.diagPreviewUpdateCount = 0;
    this.diagPreviewSkipCount = 0;
    this.diagPreviewMaxCopyBytes = 0;
    this.dualMaskCopyCount = 0;
    this.dualMaskCopyPixels = 0;
    this.lastPrimaryBatchLabel = null;
    this.lastDualBatchLabel = null;
  }

  getDiagnosticSnapshot(): Record<string, unknown> {
    return buildStrokeAccumulatorDiagnosticSnapshot({
      diagnosticsSessionId: this.diagnosticsSessionId,
      resetAtMs: this.diagnosticsResetAtMs,
      width: this.width,
      height: this.height,
      currentRenderScale: this.currentRenderScale,
      previewReadbackEnabled: this.previewReadbackEnabled,
      previewUpdateCount: this.previewUpdateCount,
      previewUpdateSkipCount: this.previewUpdateSkipCount,
      diagPreviewUpdateCount: this.diagPreviewUpdateCount,
      diagPreviewSkipCount: this.diagPreviewSkipCount,
      lastPreviewUpdateSource: this.lastPreviewUpdateSource,
      lastPreviewUpdateMs: this.lastPreviewUpdateMs,
      previewMaxCopyBytes: this.previewMaxCopyBytes,
      diagPreviewMaxCopyBytes: this.diagPreviewMaxCopyBytes,
      previewUpdatePending: this.previewUpdatePending,
      previewPendingSinceMs: this.previewPendingSinceMs,
      nowMs: this.nowMs(),
      dualMaskCopyCount: this.dualMaskCopyCount,
      dualMaskCopyPixels: this.dualMaskCopyPixels,
      diagDualMaskCopyCount: this.diagDualMaskCopyCount,
      diagDualMaskCopyPixels: this.diagDualMaskCopyPixels,
      lastPrimaryBatchLabel: this.lastPrimaryBatchLabel,
      lastDualBatchLabel: this.lastDualBatchLabel,
      lastSubmitLabel: this.lastSubmitLabel,
      lastSubmitAtMs: this.lastSubmitAtMs,
      submitHistory: this.submitHistory,
      uncapturedErrors: this.uncapturedErrors,
      events: this.diagnosticEvents,
      fallbackRequest: this.fallbackRequest,
      deviceLost: this.deviceLost,
    });
  }

  /**
   * Get the presentable texture for preview/composite.
   * Returns the display texture (with wet edge applied) if wet edge is enabled,
   * otherwise returns the raw accumulator texture.
   */
  public getPresentableTexture(): GPUTexture {
    if (this.wetEdgeEnabled && this.wetEdgeStrength > 0.01) {
      return this.pingPongBuffer.display; // Wet edge applied texture
    }
    if (this.dualMaskActive) {
      return this.dualBlendTexture;
    }
    if (this.strokeLevelPatternPreviewActive) {
      return this.pingPongBuffer.display; // Stroke-level pattern post-process output
    }
    return this.pingPongBuffer.source; // Raw accumulator texture
  }

  /**
   * Release all GPU resources
   */
  destroy(): void {
    if (this.uncapturedErrorHandler) {
      this.device.removeEventListener('uncapturederror', this.uncapturedErrorHandler);
      this.uncapturedErrorHandler = null;
    }
    this.pingPongBuffer.destroy();
    this.instanceBuffer.destroy();
    this.computeBrushPipeline.destroy();
    this.textureInstanceBuffer.destroy();
    this.computeTextureBrushPipeline.destroy();
    this.textureAtlas.destroy();
    this.secondaryInstanceBuffer.destroy();
    this.secondaryTextureInstanceBuffer.destroy();
    this.dualMaskBuffer.destroy();
    this.dualBlendTexture.destroy();
    this.dualTextureAtlas.destroy();
    this.computeDualMaskPipeline.destroy();
    this.computeDualTextureMaskPipeline.destroy();
    this.computeDualBlendPipeline.destroy();
    this.wetEdgePipeline.destroy();
    this.noiseTexture.destroy();
    this.previewReadbackBuffer?.destroy();
    this.profiler.destroy();
  }
}
