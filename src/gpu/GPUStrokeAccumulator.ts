import type { Rect } from '@/utils/strokeBuffer';
import type {
  GPUDabParams,
  StrokeCompositeMode,
  GPUPatternSettings,
  SparseScratchCompositeSource,
} from './types';
import {
  areSkysphereProjectionContextsEqual,
  type SkysphereStrokeProjectionContext,
  type StrokeSurfaceMode,
} from '@/types/skysphere';
import { calculateEffectiveRadius } from './types';
import {
  SparseScratchPlane,
  SparseScratchTilePool,
  type SparseScratchPoolStats,
} from './resources/SparseScratchPool';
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
} from './gpuStrokeAccumulatorReadback';
import { mergeStrokeAccumulatorPendingPreviewRect } from './gpuStrokeAccumulatorPreview';
export { computeAutoDownsampleDecision, resolveAutoRenderScale } from './strokeAccumulator/shared';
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
  createStrokeAccumulatorNoiseTexture,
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
import {
  getStrokeAccumulatorPresentableSparsePlane,
  getStrokeAccumulatorPresentableTexture,
} from './strokeAccumulator/presentableTexture';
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
  private scratchPool: SparseScratchTilePool;
  private primaryScratch: SparseScratchPlane;
  private displayScratch: SparseScratchPlane;
  private dualMaskScratch: SparseScratchPlane;
  private dualBlendScratch: SparseScratchPlane;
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
  protected lastDualBlendRect: Rect | null = null;
  protected pendingDisplayUpdateRect: Rect | null = null;
  protected strokeSessionId = 0;
  protected fullPostProcessDirty = false;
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

    this.scratchPool = new SparseScratchTilePool(device);
    this.primaryScratch = new SparseScratchPlane(this.scratchPool, width, height);
    this.displayScratch = new SparseScratchPlane(this.scratchPool, width, height);
    this.dualMaskScratch = new SparseScratchPlane(this.scratchPool, width, height);
    this.dualBlendScratch = new SparseScratchPlane(this.scratchPool, width, height);

    this.instanceBuffer = new InstanceBuffer(device);
    this.computeBrushPipeline = new ComputeBrushPipeline(device);
    this.fanBrush = new FanBrushAccumulatorExtension(device, this.scratchPool.format, this);
    this.lassoStroke = createLassoStrokeAccumulatorExtension(device, this);
    this.computeBrushPipeline.updateCanvasSize(width, height);
    this.textureInstanceBuffer = new TextureInstanceBuffer(device);
    this.computeTextureBrushPipeline = new ComputeTextureBrushPipeline(device);
    this.computeTextureBrushPipeline.updateCanvasSize(width, height);
    this.textureAtlas = new TextureAtlas(device);
    this.patternCache = new GPUPatternCache(device);
    this.noiseTexture = createStrokeAccumulatorNoiseTexture(this.device);

    this.secondaryInstanceBuffer = new InstanceBuffer(device);
    this.secondaryTextureInstanceBuffer = new TextureInstanceBuffer(device);
    this.dualTextureAtlas = new TextureAtlas(device);
    this.computeDualMaskPipeline = new ComputeDualMaskPipeline(device);
    this.computeDualMaskPipeline.updateCanvasSize(width, height);
    this.computeDualTextureMaskPipeline = new ComputeDualTextureMaskPipeline(device);
    this.computeDualTextureMaskPipeline.updateCanvasSize(width, height);
    this.computeDualBlendPipeline = new ComputeDualBlendPipeline(device);
    this.computeDualBlendPipeline.updateCanvasSize(width, height);

    this.wetEdgePipeline = new ComputeWetEdgePipeline(device);
    this.wetEdgePipeline.updateCanvasSize(width, height);

    // Lazy 1x1 preview canvas: avoids allocating 1 GB 2D backing store on 16K documents
    // when GPU display mode runs with previewReadbackEnabled = false.
    this.previewCanvas = document.createElement('canvas');
    this.previewCanvas.width = 1;
    this.previewCanvas.height = 1;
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
      const errorInfo = serializeStrokeAccumulatorError(gpuEvent.error);
      const snapshot: GpuUncapturedErrorSnapshot = {
        atMs: getStrokeAccumulatorNowMs(),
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
            this.previewPendingSinceMs === null
              ? 0
              : getStrokeAccumulatorNowMs() - this.previewPendingSinceMs,
        },
        true
      );
    };
    this.device.addEventListener('uncapturederror', this.uncapturedErrorHandler);
    this.resetDiagnostics();

    prewarmStrokeAccumulatorPipelines({
      device: this.device,
      format: this.scratchPool.format,
      computeDualMaskPipeline: this.computeDualMaskPipeline,
      computeDualTextureMaskPipeline: this.computeDualTextureMaskPipeline,
      computeDualBlendPipeline: this.computeDualBlendPipeline,
      wetEdgePipeline: this.wetEdgePipeline,
    });
  }

  protected ensurePreviewCanvasSize(): void {
    if (this.previewCanvas.width !== this.width || this.previewCanvas.height !== this.height) {
      this.previewCanvas.width = this.width;
      this.previewCanvas.height = this.height;
    }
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
    if (!next) return;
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
    if (!dualBrush) return;

    const key = dualBrush.texture?.id ?? 'parametric';
    if (this.dualStrokePrewarmKey === key) return;

    if (this.dualStrokePrewarmPromise) {
      await this.dualStrokePrewarmPromise;
      if (this.dualStrokePrewarmKey === key) return;
    }

    this.dualStrokePrewarmPromise = (async () => {
      if (dualBrush.texture) {
        await this.prewarmDualBrushTextureAsync(dualBrush.texture);
      }
      if (this.active) return;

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
    inputPlane: SparseScratchPlane,
    outputPlane: SparseScratchPlane,
    logicalRect: Rect
  ): SparseScratchPlane | null {
    return applyStrokeAccumulatorPatternPass(this, {
      encoder,
      inputPlane,
      outputPlane,
      logicalRect,
    });
  }

  protected applyWetEdgeToDisplay(
    encoder: GPUCommandEncoder,
    inputPlane: SparseScratchPlane,
    context: 'primary' | 'primary-texture',
    hardness: number,
    logicalRect?: Rect | null
  ): void {
    applyStrokeAccumulatorWetEdgeDisplay(this, {
      encoder,
      inputPlane,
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
    return { rect: result.rect, source: result.source };
  }

  protected nowMs(): number {
    return getStrokeAccumulatorNowMs();
  }

  protected getDiagnosticCopyBytesThreshold(): number {
    return getStrokeAccumulatorDiagnosticCopyBytesThreshold();
  }

  protected getDiagnosticPendingThresholdMs(): number {
    return getStrokeAccumulatorDiagnosticPendingThresholdMs();
  }

  protected rectArea(rect: Rect | null): number {
    return getStrokeAccumulatorRectArea(rect);
  }

  protected serializeError(error: unknown) {
    return serializeStrokeAccumulatorError(error);
  }

  protected beginWetEdgeDebug(_context: string): { start: number; label: string | null } {
    return { start: this.nowMs(), label: null };
  }

  protected endWetEdgeDebug(_context: string, _start: number, _label: string | null): void {}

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
      logDiagnostics: shouldLogStrokeAccumulatorDiagnostics(),
    });
  }

  protected submitEncoder(encoder: GPUCommandEncoder, label: string): void {
    const commandBuffer = encoder.finish();
    const atMs = this.nowMs();
    this.lastSubmitLabel = label;
    this.lastSubmitAtMs = atMs;
    recordStrokeAccumulatorSubmit({ submitHistory: this.submitHistory, label, atMs });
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
    if (!this.previewReadbackEnabled) return;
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

  flush(finalize = false): void {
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
    if (this.fallbackRequest) return;

    const secondaryDidFlush = this.flushSecondaryBatches();
    if (this.fallbackRequest) return;

    if (!this.dualMaskActive) return;
    const changed = primaryDidFlush || secondaryDidFlush || this.dualPostPending;
    if (finalize) {
      // Resolve the complete primary footprint from the accumulated planes.
      // Fold any queued tail dabs into this pass and skip it if already complete.
      const bounds = clampStrokeAccumulatorDirtyRect(this.dirtyRect, this.width, this.height);
      const last = this.lastDualBlendRect;
      if (!this.hasDirtyRect(bounds)) return;
      if (
        !changed &&
        last &&
        last.left <= bounds.left &&
        last.top <= bounds.top &&
        last.right >= bounds.right &&
        last.bottom >= bounds.bottom
      )
        return;
      this.pendingDualBlendRect = bounds;
    } else if (!changed) {
      return;
    }
    this.applyDualBlend();
    this.dualPostPending = false;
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
      flush: () => this.flush(true),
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
    this.ensurePreviewCanvasSize();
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
    this.ensurePreviewCanvasSize();
    return this.previewCanvas;
  }

  setPreviewReadbackEnabled(enabled: boolean): void {
    this.previewReadbackEnabled = enabled;
    if (!enabled) {
      this.previewNeedsUpdate = false;
      this.previewUpdatePending = false;
    }
  }

  getScratchSource(): SparseScratchCompositeSource {
    const plane = getStrokeAccumulatorPresentableSparsePlane(this);
    return plane ?? this.primaryScratch;
  }

  getScratchPoolStats(): SparseScratchPoolStats {
    return this.scratchPool.getStats();
  }

  /** Legacy single-texture accessor retained for unit-test compatibility. */
  getScratchTexture(): GPUTexture {
    const legacy = this as unknown as { pingPongBuffer?: { source: GPUTexture } };
    if (legacy.pingPongBuffer) {
      if (this.fanBrushActive) return legacy.pingPongBuffer.source;
      return this.getPresentableTexture();
    }
    return this.scratchPool.zeroTile.texture;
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
      sparseScratch: this.scratchPool.getStats() as unknown as Record<string, unknown>,
    });
  }

  /** Legacy single-texture accessor retained for unit-test compatibility. */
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
      this.primaryScratch,
      this.displayScratch,
      this.dualMaskScratch,
      this.dualBlendScratch,
    ];
    destroyStrokeAccumulatorResources(this);
  }
}
