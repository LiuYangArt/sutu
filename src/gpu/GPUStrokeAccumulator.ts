import type { Rect } from '@/utils/strokeBuffer';
import type { GPUDabParams, StrokeCompositeMode, GPUPatternSettings } from './types';
import {
  areSkysphereProjectionContextsEqual,
  type SkysphereStrokeProjectionContext,
  type StrokeSurfaceMode,
} from '@/types/skysphere';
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
import type { BrushTexture, DualBlendMode, DualBrushSettings } from '@/stores/tool';
import { type GPURenderScaleMode } from '@/stores/settings';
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
import { mergeStrokeAccumulatorPendingPreviewRect } from './gpuStrokeAccumulatorPreview';
export { computeAutoDownsampleDecision } from './strokeAccumulator/shared';
import { hasStrokeAccumulatorRect } from './strokeAccumulator/shared';
import { compositePreviewToLayer } from './strokeAccumulator/utils';
import { type PreviewReadbackSource } from './strokeAccumulator/previewReadback';
import { updateStrokeAccumulatorPreview } from './strokeAccumulator/previewUpdate';
import {
  applyStrokeAccumulatorDualBlend,
  flushStrokeAccumulatorSecondaryBatches,
} from './strokeAccumulator/dualPost';
import {
  stampStrokeAccumulatorSecondaryDab,
  type StrokeAccumulatorSecondaryDabArgs,
} from './strokeAccumulator/dualStamp';
import { stampStrokeAccumulatorDab } from './strokeAccumulator/stamp';
import { destroyStrokeAccumulatorResources } from './strokeAccumulator/destroy';
import {
  flushStrokeAccumulatorPrimaryBatch,
  flushStrokeAccumulatorTextureBatch,
} from './strokeAccumulator/primaryFlush';
import {
  clearStrokeAccumulatorTexture,
  createStrokeAccumulatorDualBlendTexture,
  createStrokeAccumulatorNoiseTexture,
  initializeStrokeAccumulatorPresentableTextures,
  prewarmStrokeAccumulatorDualMaskCompute,
  prewarmStrokeAccumulatorPipelines,
} from './strokeAccumulator/startup';
import {
  clampStrokeAccumulatorDirtyRect,
  prepareStrokeAccumulatorEnd,
} from './strokeAccumulator/finalize';
import {
  applyStrokeAccumulatorPatternPass,
  applyStrokeAccumulatorWetEdgeDisplay,
  getStrokeAccumulatorCombinedDirtyRect,
  getStrokeAccumulatorPreviewUpdateRect,
  shouldUseStrokeAccumulatorPatternPass,
  submitStrokeAccumulatorPatternPostProcess,
} from './strokeAccumulator/postProcess';
import { getStrokeAccumulatorPresentableTexture } from './strokeAccumulator/presentableTexture';
import {
  beginStrokeAccumulator,
  clearStrokeAccumulator,
  consumeStrokeAccumulatorDisplayDirtyInfo,
  resizeStrokeAccumulator,
} from './strokeAccumulator/runtimeLifecycle';
import { deferGpuResourceDestroy } from './utils/deferGpuResourceDestroy';
import { FanBrushAccumulatorExtension } from './fanBrush/fanBrushAccumulatorHost';
import {
  createLassoStrokeAccumulatorExtension,
  type LassoStrokeAccumulatorExtension,
} from './lassoStroke/lassoStrokeAccumulatorExtension';
export class GPUStrokeAccumulator {
  private device: GPUDevice;
  private pingPongBuffer: PingPongBuffer;
  private instanceBuffer: InstanceBuffer;
  private computeBrushPipeline: ComputeBrushPipeline;
  readonly fanBrush: FanBrushAccumulatorExtension;
  readonly lassoStroke: LassoStrokeAccumulatorExtension;
  private textureInstanceBuffer: TextureInstanceBuffer;
  private computeTextureBrushPipeline: ComputeTextureBrushPipeline;
  private textureAtlas: TextureAtlas;
  protected patternCache: GPUPatternCache;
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
  protected dualBrushMode: DualBlendMode | null = null;
  private dualDirtyRect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };
  private dualPostPending: boolean = false;
  private dualBrushTextureId: string | null = null;
  private dualStrokePrewarmKey: string | null = null;
  private dualStrokePrewarmPromise: Promise<void> | null = null;
  private fallbackRequest: string | null = null;
  private strokeMode: 'parametric' | 'texture' = 'parametric';
  private fanBrushActive = false;
  private currentPatternSettings: GPUPatternSettings | null = null;
  private strokeLevelPatternPreviewActive: boolean = false;
  protected currentNoiseEnabled: boolean = false;
  protected currentNoiseSize: number = 100;
  protected currentNoiseSizeJitter: number = 0;
  protected currentNoiseDensityJitter: number = 0;
  private noiseTexture: GPUTexture;
  private width: number;
  private height: number;
  private active = false;
  private dirtyRect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };
  private lastPrimaryBatchRect: Rect | null = null;
  private lastPrimaryBatchLabel: string | null = null;
  private lastDualBatchRect: Rect | null = null;
  private lastDualBatchLabel: string | null = null;
  protected pendingDualBlendRect: Rect | null = null;
  protected pendingDisplayUpdateRect: Rect | null = null;
  protected strokeSessionId = 0;
  protected fullPostProcessDirty = false;
  protected dualBlendTouched = false;
  protected primaryClearInitialized = false;
  protected dualClearInitialized = false;
  protected lastPrimaryClearRect: Rect | null = null;
  protected lastDualClearRect: Rect | null = null;
  protected lastDualBlendClearRect: Rect | null = null;
  private lastPreviewUpdateRect: Rect | null = null;
  private lastPreviewUpdateSource: PreviewReadbackSource | null = null;
  private lastPreviewUpdateMs: number | null = null;
  private previewUpdateCount: number = 0;
  private previewUpdateSkipCount: number = 0;
  private pendingPreviewRect: Rect | null = null;
  private previewPendingSinceMs: number | null = null;
  private lastPreviewPendingWarnMs: number = 0;
  private previewCanvas: HTMLCanvasElement;
  private previewCtx: CanvasRenderingContext2D;
  protected dabsSinceLastFlush: number = 0;

  private previewReadbackBuffer: GPUBuffer | null = null;
  private previewReadbackBufferSizeBytes: number = 0;
  private previewUpdatePending: boolean = false;
  private previewNeedsUpdate: boolean = false;
  private previewReadbackEnabled: boolean = true;
  private previewReadbackRecreatePending: boolean = false;

  private currentPreviewPromise: Promise<void> | null = null;
  private deviceLost: boolean = false;
  private uncapturedErrorHandler: ((event: Event) => void) | null = null;

  protected cachedRenderScaleMode: GPURenderScaleMode = 'off';
  private currentRenderScale = 1.0;
  private currentSurfaceMode: StrokeSurfaceMode = 'plane';
  private currentSkysphereProjection: SkysphereStrokeProjectionContext | null = null;

  private diagnosticEvents: GpuDiagnosticEvent[] = [];
  private uncapturedErrors: GpuUncapturedErrorSnapshot[] = [];
  private submitHistory: Array<{ label: string; atMs: number }> = [];
  private lastSubmitLabel: string | null = null;
  private lastSubmitAtMs: number | null = null;
  private dualMaskCopyCount: number = 0;
  private dualMaskCopyPixels: number = 0;
  private dualResourcesMatchCanvas = true;
  private previewMaxCopyBytes: number = 0;
  private diagDualMaskCopyCount: number = 0;
  private diagDualMaskCopyPixels: number = 0;
  private diagPreviewUpdateCount: number = 0;
  private diagPreviewSkipCount: number = 0;
  private diagPreviewMaxCopyBytes: number = 0;
  private diagnosticsSessionId: number = 0;
  private diagnosticsResetAtMs: number = 0;

  private wetEdgePipeline: ComputeWetEdgePipeline;
  private wetEdgeEnabled = false;
  private wetEdgeStrength = 0;
  protected wetEdgeHardness: number = 0;

  constructor(device: GPUDevice, width: number, height: number) {
    this.device = device;
    this.width = width;
    this.height = height;

    this.pingPongBuffer = new PingPongBuffer(device, width, height);
    this.instanceBuffer = new InstanceBuffer(device);
    this.computeBrushPipeline = new ComputeBrushPipeline(device);
    this.fanBrush = new FanBrushAccumulatorExtension(device, this.pingPongBuffer.format, this);
    this.lassoStroke = createLassoStrokeAccumulatorExtension(device, this);
    this.computeBrushPipeline.updateCanvasSize(width, height);
    this.textureInstanceBuffer = new TextureInstanceBuffer(device);
    this.computeTextureBrushPipeline = new ComputeTextureBrushPipeline(device);
    this.computeTextureBrushPipeline.updateCanvasSize(width, height);
    this.textureAtlas = new TextureAtlas(device);
    this.patternCache = new GPUPatternCache(device);
    this.noiseTexture = this.createNoiseTexture();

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

    this.wetEdgePipeline = new ComputeWetEdgePipeline(device);
    this.wetEdgePipeline.updateCanvasSize(width, height);

    this.previewCanvas = document.createElement('canvas');
    this.previewCanvas.width = width;
    this.previewCanvas.height = height;
    const ctx = this.previewCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('[GPUStrokeAccumulator] Failed to create preview canvas context');
    }
    this.previewCtx = ctx;

    this.createReadbackBuffer();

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
    this.primaryClearInitialized = true;
    this.dualClearInitialized = true;
  }

  private createDualBlendTexture(): GPUTexture {
    return createStrokeAccumulatorDualBlendTexture({
      device: this.device,
      format: this.pingPongBuffer.format,
      textureWidth: this.pingPongBuffer.capacityWidth,
      textureHeight: this.pingPongBuffer.capacityHeight,
    });
  }

  protected clearDualBlendTexture(): void {
    clearStrokeAccumulatorTexture({ device: this.device, texture: this.dualBlendTexture });
  }

  private createNoiseTexture(): GPUTexture {
    return createStrokeAccumulatorNoiseTexture(this.device);
  }

  protected recreateDualBlendTexture(): void {
    const previousTexture = this.dualBlendTexture;
    this.dualBlendTexture = this.createDualBlendTexture();
    deferGpuResourceDestroy(this.device, previousTexture);
  }

  protected ensureDualResourcesAtCanvasSize(): void {
    if (this.dualResourcesMatchCanvas) return;
    this.dualMaskBuffer.resize(this.width, this.height, this.currentRenderScale);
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
    this.dualResourcesMatchCanvas = true;
    this.dualClearInitialized = false;
    this.lastDualClearRect = null;
    this.lastDualBlendClearRect = null;
  }

  private prewarmPipelines(): void {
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
    const previousReadbackBuffer = this.previewReadbackBuffer;
    this.previewReadbackBuffer = null;
    this.previewReadbackBufferSizeBytes = 0;
    this.createReadbackBuffer();
    deferGpuResourceDestroy(this.device, previousReadbackBuffer);
  }

  protected ensurePreviewReadbackBufferCapacity(minBytes: number): void {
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

  protected recreateReadbackBuffers(): void {
    if (this.currentPreviewPromise) {
      this.previewReadbackRecreatePending = true;
      return;
    }
    this.previewReadbackRecreatePending = false;
    this.recreateReadbackBuffersNow();
  }

  protected flushPendingReadbackBufferRecreate(): void {
    if (!this.previewReadbackRecreatePending || this.currentPreviewPromise) {
      return;
    }
    this.previewReadbackRecreatePending = false;
    this.recreateReadbackBuffersNow();
  }

  resize(width: number, height: number): void {
    resizeStrokeAccumulator(this, width, height);
    this.lassoStroke.resize();
  }

  beginStroke(): void {
    this.fanBrushActive = false;
    this.lassoStroke.resetSession();
    beginStrokeAccumulator(this);
  }

  clear(): void {
    this.lassoStroke.resetSession();
    clearStrokeAccumulator(this);
  }

  isActive(): boolean {
    return this.active;
  }

  setDualBrushState(
    enabled: boolean,
    mode?: DualBlendMode | null,
    texture?: BrushTexture | null
  ): void {
    if (enabled) this.ensureDualResourcesAtCanvasSize();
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
    if (!this.dualTextureAtlas.setTextureSync(texture)) {
      void this.dualTextureAtlas.setTexture(texture);
    }
  }

  private async prewarmDualBrushTextureAsync(texture: BrushTexture): Promise<void> {
    if (!this.dualTextureAtlas.setTextureSync(texture)) {
      await this.dualTextureAtlas.setTexture(texture);
    }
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
      this.stampSecondaryDab({
        x: 1,
        y: 1,
        size: Math.max(1, prewarmBrush.size),
        dualBrush: prewarmBrush,
        strokeAngle: 0,
      });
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

  stampSecondaryDab(args: StrokeAccumulatorSecondaryDabArgs): void {
    stampStrokeAccumulatorSecondaryDab(this, args);
  }

  stampDab(params: GPUDabParams): void {
    const nextSurfaceMode = params.surfaceMode ?? 'plane';
    const nextProjection = params.skysphereProjection ?? null;
    if (
      nextSurfaceMode !== this.currentSurfaceMode ||
      !areSkysphereProjectionContextsEqual(nextProjection, this.currentSkysphereProjection)
    ) {
      this.flush();
      this.currentSurfaceMode = nextSurfaceMode;
      this.currentSkysphereProjection = nextProjection;
    }
    stampStrokeAccumulatorDab(this, params);
  }

  protected expandDirtyRectTexture(x: number, y: number, effectiveRadius: number): void {
    const margin = 2;
    this.dirtyRect.left = Math.min(this.dirtyRect.left, Math.floor(x - effectiveRadius - margin));
    this.dirtyRect.top = Math.min(this.dirtyRect.top, Math.floor(y - effectiveRadius - margin));
    this.dirtyRect.right = Math.max(this.dirtyRect.right, Math.ceil(x + effectiveRadius + margin));
    this.dirtyRect.bottom = Math.max(
      this.dirtyRect.bottom,
      Math.ceil(y + effectiveRadius + margin)
    );
  }

  protected expandDirtyRect(x: number, y: number, radius: number, hardness: number): void {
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

  protected expandDirtyRectForRect(rect: Rect): void {
    this.dirtyRect.left = Math.min(this.dirtyRect.left, rect.left);
    this.dirtyRect.top = Math.min(this.dirtyRect.top, rect.top);
    this.dirtyRect.right = Math.max(this.dirtyRect.right, rect.right);
    this.dirtyRect.bottom = Math.max(this.dirtyRect.bottom, rect.bottom);
    this.pendingDisplayUpdateRect = { ...this.dirtyRect };
  }

  protected expandDualDirtyRect(x: number, y: number, radius: number): void {
    const margin = 2;
    this.dualDirtyRect.left = Math.min(this.dualDirtyRect.left, Math.floor(x - radius - margin));
    this.dualDirtyRect.top = Math.min(this.dualDirtyRect.top, Math.floor(y - radius - margin));
    this.dualDirtyRect.right = Math.max(this.dualDirtyRect.right, Math.ceil(x + radius + margin));
    this.dualDirtyRect.bottom = Math.max(this.dualDirtyRect.bottom, Math.ceil(y + radius + margin));
  }

  protected shouldUseStrokeLevelPatternPass(): boolean {
    return shouldUseStrokeAccumulatorPatternPass(this.currentPatternSettings);
  }

  protected applyStrokeLevelPatternPass(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    outputTexture: GPUTexture,
    logicalRect: Rect
  ): GPUTexture | null {
    return applyStrokeAccumulatorPatternPass(this, {
      encoder,
      inputTexture,
      outputTexture,
      logicalRect,
    });
  }

  protected applyWetEdgeToDisplay(
    encoder: GPUCommandEncoder,
    inputTexture: GPUTexture,
    context: 'primary' | 'primary-texture',
    hardness: number,
    logicalRect?: Rect | null
  ): void {
    applyStrokeAccumulatorWetEdgeDisplay(this, {
      encoder,
      inputTexture,
      context,
      hardness,
      logicalRect,
    });
  }
  protected submitStrokeLevelPostProcess(args: {
    runPostProcessPass: boolean;
    wetEdgeActive: boolean;
    context: 'primary' | 'primary-texture';
    wetEdgeHardness: number;
    postEncoderLabel: string;
    submitLabel: string;
    brushTexture?: GPUBrushTexture | null;
    logicalRect?: Rect | null;
  }): boolean {
    return submitStrokeAccumulatorPatternPostProcess(this, args);
  }

  private getCombinedDirtyRect(): Rect {
    return getStrokeAccumulatorCombinedDirtyRect({
      dirtyRect: this.dirtyRect,
      dualDirtyRect: this.dualDirtyRect,
      dualMaskActive: this.dualMaskActive,
      hasDirtyRect: (rect) => hasStrokeAccumulatorRect(rect),
    });
  }

  protected shouldLogUploadDebug(): boolean {
    if (typeof window === 'undefined') return false;
    return Boolean(
      (window as unknown as { __gpuBrushUploadDebug?: boolean }).__gpuBrushUploadDebug
    );
  }

  protected getPreviewUpdateRect(): { rect: Rect; source: 'combined-dirty' | 'batch-union' } {
    const result = getStrokeAccumulatorPreviewUpdateRect({
      combinedDirtyRect: this.getCombinedDirtyRect(),
      pendingPreviewRect: this.pendingPreviewRect,
      hasDirtyRect: (rect) => hasStrokeAccumulatorRect(rect),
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

  protected getDiagnosticCopyBytesThreshold(): number {
    return getStrokeAccumulatorDiagnosticCopyBytesThreshold();
  }

  private getDiagnosticPendingThresholdMs(): number {
    return getStrokeAccumulatorDiagnosticPendingThresholdMs();
  }

  private rectArea(rect: Rect | null): number {
    return getStrokeAccumulatorRectArea(rect);
  }

  protected beginWetEdgeDebug(_context: string): { start: number; label: string | null } {
    return { start: this.nowMs(), label: null };
  }
  protected endWetEdgeDebug(_context: string, _start: number, _label: string | null): void {}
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

  protected submitEncoder(encoder: GPUCommandEncoder, label: string): void {
    const commandBuffer = encoder.finish();
    this.recordSubmit(label);
    this.device.queue.submit([commandBuffer]);
  }

  private addPendingPreviewRect(rect: Rect | null): void {
    this.pendingPreviewRect = mergeStrokeAccumulatorPendingPreviewRect({
      currentRect: this.pendingPreviewRect,
      nextRect: rect,
      hasDirtyRect: (candidate) => hasStrokeAccumulatorRect(candidate),
    });
  }

  protected requestPreviewUpdate(rect: Rect | null): void {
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

  flush(): void {
    if (this.fanBrushActive) return;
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

  private flushBatch(deferPost: boolean = false): boolean {
    return flushStrokeAccumulatorPrimaryBatch(this, deferPost);
  }

  private flushTextureBatch(deferPost: boolean = false): boolean {
    return flushStrokeAccumulatorTextureBatch(this, deferPost);
  }

  private flushSecondaryBatches(): boolean {
    return flushStrokeAccumulatorSecondaryBatches(this);
  }

  private applyDualBlend(): void {
    applyStrokeAccumulatorDualBlend(this);
  }

  protected hasDirtyRect(rect: Rect): boolean {
    return hasStrokeAccumulatorRect(rect);
  }
  private requestCpuFallback(reason: string): void {
    if (this.fallbackRequest) return;
    this.fallbackRequest = reason;
  }

  private async updatePreview(): Promise<void> {
    await updateStrokeAccumulatorPreview(this);
  }

  async endStroke(
    layerCtx: CanvasRenderingContext2D,
    opacity: number,
    compositeMode: StrokeCompositeMode = 'paint'
  ): Promise<Rect> {
    await this.prepareEndStroke();
    return this.compositeToLayer(layerCtx, opacity, compositeMode);
  }

  async finishPreviewStroke(): Promise<Rect> {
    await this.prepareEndStroke();
    this.active = false;
    return clampStrokeAccumulatorDirtyRect(this.dirtyRect, this.width, this.height);
  }

  async prepareEndStroke(): Promise<void> {
    await prepareStrokeAccumulatorEnd({
      isActive: () => this.active,
      hasFallbackRequest: () => Boolean(this.fallbackRequest),
      isDeviceLost: () => this.deviceLost,
      onDeviceLost: () => {
        console.warn('[GPUStrokeAccumulator] GPU device lost during prepareEndStroke');
      },
      flush: () => this.flush(),
      waitForSubmittedWork: () => this.device.queue.onSubmittedWorkDone(),
      getCurrentPreviewPromise: () => this.currentPreviewPromise,
      isPreviewReadbackEnabled: () => this.previewReadbackEnabled,
      updatePreview: () => this.updatePreview(),
    });
  }

  compositeToLayer(
    layerCtx: CanvasRenderingContext2D,
    opacity: number,
    compositeMode: StrokeCompositeMode = 'paint'
  ): Rect {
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

    return clampStrokeAccumulatorDirtyRect(this.dirtyRect, this.width, this.height);
  }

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
    if (this.fanBrushActive) return this.pingPongBuffer.source;
    return this.getPresentableTexture();
  }

  getRenderScale(): number {
    return this.currentRenderScale;
  }

  getDirtyRect(): Rect {
    return { ...this.dirtyRect };
  }

  consumeDisplayDirtyInfo() {
    return consumeStrokeAccumulatorDisplayDirtyInfo(this);
  }

  getDebugRects(): DebugRect[] {
    const combined = this.getCombinedDirtyRect();
    return buildStrokeAccumulatorDebugRects({
      combined,
      hasCombined: hasStrokeAccumulatorRect(combined),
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

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  resetDiagnostics(): void {
    this.diagnosticsSessionId += 1;
    this.diagnosticsResetAtMs = this.nowMs();
    this.uncapturedErrors = [];
    this.diagnosticEvents = [];
    this.submitHistory = [];
    this.lastSubmitLabel = this.lastPrimaryBatchLabel = this.lastDualBatchLabel = null;
    this.lastSubmitAtMs = null;
    this.previewUpdateCount = this.previewUpdateSkipCount = this.previewMaxCopyBytes = 0;
    this.diagDualMaskCopyCount = this.diagDualMaskCopyPixels = 0;
    this.diagPreviewUpdateCount = this.diagPreviewSkipCount = this.diagPreviewMaxCopyBytes = 0;
    this.dualMaskCopyCount = this.dualMaskCopyPixels = 0;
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

  /** Read by the presentable-texture policy module to keep output selection out of this host. */
  public getPresentableTexture(): GPUTexture {
    void [this.strokeLevelPatternPreviewActive, this.wetEdgeEnabled, this.wetEdgeStrength];
    return getStrokeAccumulatorPresentableTexture(this);
  }

  destroy(): void {
    void [
      this.instanceBuffer,
      this.textureInstanceBuffer,
      this.textureAtlas,
      this.secondaryInstanceBuffer,
      this.secondaryTextureInstanceBuffer,
      this.noiseTexture,
    ];
    destroyStrokeAccumulatorResources(this);
  }
}
