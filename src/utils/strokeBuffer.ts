/**
 * StrokeAccumulator - Frontend implementation of the three-level rendering pipeline
 *
 * This implements the Flow/Opacity separation mechanism:
 * - Flow: Per-dab opacity, accumulates within a stroke
 * - Opacity: Ceiling for the entire stroke, applied when compositing to layer
 *
 * Architecture:
 * 1. Dab Level: Individual brush stamps with Flow-controlled alpha
 * 2. Stroke Accumulator: Accumulates dabs within a single stroke
 * 3. Layer Level: Composites stroke with Opacity as ceiling
 *
 * Performance optimization:
 * - Soft brushes (hardness < 95%) use Rust SIMD backend for mask calculation
 * - Persistent buffer avoids frequent getImageData/putImageData calls
 */

import { invoke } from '@/platform/adapter';
import { MaskCache, type MaskCacheParams } from './maskCache';
import { TextureMaskCache } from './textureMaskCache';
import type { BrushTexture, DualBrushSettings } from '@/stores/tool';
import type { TextureSettings } from '@/components/BrushPanel/types';
import { patternManager, type PatternData } from './patternManager';
import { getNoisePattern } from './noiseTexture';
import { useSelectionStore } from '@/stores/selection';
import {
  applyDualBrushBlend,
  applyTextureBlendStrokeLevel,
  applyWetEdgeEffect,
  compositeStrokeRegionToLayer,
  createNoiseTextureSettings,
  hexToRgb,
  resolveSelectionWeightAt,
  stampSecondaryDabToDualAccumulator,
} from './strokeBufferHelpers';
import type { StrokeCompositeMode } from './strokeBufferHelpers';

export type MaskType = 'gaussian';
export { compositeStrokePixel } from './strokeBufferHelpers';
export type { StrokeCompositeMode } from './strokeBufferHelpers';

export interface DabParams {
  x: number;
  y: number;
  size: number;
  flow: number; // Per-dab accumulation rate (0-1)
  hardness: number; // Edge hardness (0-1)
  maskType?: MaskType; // Kept for compatibility, unified runtime profile is gaussian
  color: string; // Hex color
  dabOpacity?: number; // Krita-style: multiplier for entire dab (preserves gradient)
  roundness?: number; // Brush roundness (0-1, 1 = circle, <1 = ellipse)
  angle?: number; // Brush angle in degrees (0-360)
  texture?: BrushTexture; // Texture for sampled brushes (from ABR import)
  textureSettings?: TextureSettings | null; // Texture pattern settings (Mode, Scale, Depth, etc.)
  noiseEnabled?: boolean; // Procedural noise (Photoshop Noise panel compatible)
  noiseSize?: number; // 1-100 (%)
  noiseSizeJitter?: number; // 0-100 (%)
  noiseDensityJitter?: number; // 0-100 (%)
  // Shape Dynamics: flip flags for sampled/texture brushes
  flipX?: boolean; // Flip horizontally
  flipY?: boolean; // Flip vertically
  // Wet Edge: hollow center effect (Photoshop-compatible)
  wetEdge?: number; // Wet edge strength (0-1), 0 = off
  // Dual Brush
  dualBrush?: DualBrushSettings & {
    brushTexture?: BrushTexture; // Secondary brush texture
  };
  // Context for relative scaling
  baseSize?: number; // Main brush base size (slider value)
  spacing?: number; // Main brush spacing (0-10, fraction of tip short edge)
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type StrokeFinalizeReason =
  | 'no_active_stroke'
  | 'no_pending_segment'
  | 'segment_below_threshold'
  | 'emitted_segment';

export interface StrokeFinalizeDebugSnapshot {
  reason: StrokeFinalizeReason;
  speedPxPerMs: number;
  normalizedSpeed: number;
  finalSegmentDistance: number;
  emittedDabCount: number;
  remainingDistancePx: number;
  remainingTimeMs: number;
}

const HARD_BRUSH_THRESHOLD = 0.99;
const ROUNDNESS_HARD_PATH_THRESHOLD = 0.999;
const ROUNDNESS_AA_HARDNESS_CLAMP = 0.98;

/**
 * StrokeAccumulator class for accumulating dabs within a single stroke
 */
export class StrokeAccumulator {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private width: number;
  private height: number;
  private active: boolean = false;
  private dirtyRect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };

  // Persistent ImageData buffer - avoids getImageData/putImageData per dab
  // This is the key optimization: we keep the buffer in memory during the stroke
  private imageData: ImageData | null = null;
  private bufferData: Uint8ClampedArray | null = null;

  // Mask cache for pre-computed brush masks (Krita-style optimization)
  private maskCache: MaskCache = new MaskCache();

  // Texture mask cache for sampled brushes (from ABR import)
  private textureMaskCache: TextureMaskCache = new TextureMaskCache();

  // Dual Brush support
  // Secondary caches (independent state for secondary brush)
  private secondaryMaskCache: MaskCache = new MaskCache();
  private secondaryTextureMaskCache: TextureMaskCache = new TextureMaskCache();

  // Stroke-level Dual Mask Accumulators for PS-compatible layer blending
  // Both brushes render to independent alpha buffers, then blend globally
  private primaryMaskAccumulator: Float32Array | null = null;
  private dualMaskAccumulator: Float32Array | null = null;
  private dualMaskAccumulatorDirty: Rect = { left: 0, top: 0, right: 0, bottom: 0 };

  // Dual brush settings for stroke-level blending
  private dualBrushMode: import('@/stores/tool').DualBlendMode | null = null;
  private dualBrushEnabled: boolean = false;
  // Texture settings for stroke-level blending when textureEachTip is OFF
  private strokeTextureSettings: TextureSettings | null = null;
  private strokeTexturePattern: PatternData | null = null;

  // Canvas sync throttling - sync every N dabs instead of every dab
  private syncCounter: number = 0;
  private static readonly SYNC_INTERVAL = 1; // Sync every dab for correct CPU preview

  // Accumulated dirty rect for batched syncing
  private pendingDirtyRect: Rect = { left: 0, top: 0, right: 0, bottom: 0 };

  // Reusable ImageData for sync operations - avoids allocation per sync
  private syncImageData: ImageData | null = null;
  private syncImageDataWidth: number = 0;
  private syncImageDataHeight: number = 0;

  // Legacy fields (kept for compatibility)
  private persistentBuffer: Uint8ClampedArray | null = null;
  private useRustPath: boolean = false;

  // Wet Edge settings (Photoshop-compatible stroke-level effect)
  private wetEdgeEnabled: boolean = false;
  private wetEdgeStrength: number = 1.0;
  private wetEdgeHardness: number = 0; // Current brush hardness for adaptive wet edge

  // Wet Edge effect buffer - stores the processed result for preview

  // Wet Edge LUT - precomputed alpha mapping for performance (v4 optimization)
  private wetEdgeLut: Uint8Array = new Uint8Array(256);
  private wetEdgeLutValid: boolean = false;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Failed to create 2D context for StrokeAccumulator');
    }
    this.ctx = ctx;
    this.clear();
  }

  /**
   * Resize the buffer (clears content)
   */
  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this.clear();
  }

  /**
   * Begin a new stroke
   * @param hardness - Brush hardness (0-1), determines if Rust SIMD path is used
   * @param wetEdge - Wet edge strength (0-1), 0 = disabled
   */
  beginStroke(hardness: number = 1, wetEdge: number = 0): void {
    this.clear();
    this.active = true;

    // Wet Edge settings
    this.wetEdgeEnabled = wetEdge > 0;
    this.wetEdgeStrength = wetEdge;
    this.wetEdgeHardness = hardness;

    // Initialize persistent ImageData buffer for the entire canvas
    // This avoids getImageData/putImageData per dab - major performance win
    this.imageData = this.ctx.createImageData(this.width, this.height);
    this.bufferData = this.imageData.data;

    // Initialize wet edge buffer if enabled
    if (this.wetEdgeEnabled) {
      // Build LUT for this stroke's hardness/strength combination
      this.buildWetEdgeLut(hardness, wetEdge);
    }

    // DISABLED: Rust SIMD path has too much IPC overhead
    this.useRustPath = false;
    this.persistentBuffer = null;
  }

  /**
   * Build wet edge LUT with hardness-adaptive edge boost (v4 optimization)
   *
   * Key insight: Hard brushes have only ~1px anti-aliased edge.
   * The original 2.2x edgeBoost darkens this thin edge, causing visible aliasing.
   *
   * Solution: Reduce edgeBoost toward centerOpacity as hardness increases.
   * When edgeBoost = centerOpacity, the formula becomes uniform scaling,
   * preserving the original anti-aliasing perfectly.
   */
  private buildWetEdgeLut(hardness: number, strength: number): void {
    // Photoshop-matched parameters (tuned from PS sampling):
    // - PS center opacity is around 60-65%
    // - PS edge is clearly visible even on hard brushes
    const centerOpacity = 0.65; // Center keeps 65% of original opacity
    const maxBoost = 1.8; // Maximum edge boost for soft brushes (reduced to avoid harsh edges)
    // Minimum boost for hard brushes - must be noticeably higher than centerOpacity
    // to create visible edge contrast
    const minBoost = 1.4;

    // Dynamic edgeBoost based on hardness (v4 core algorithm)
    // - hardness < 0.7: full wet edge effect
    // - hardness 0.7-1.0: gradual fade to minBoost
    let effectiveBoost: number;
    if (hardness > 0.7) {
      // Transition zone: smooth interpolation
      const t = (hardness - 0.7) / 0.3; // 0.0 -> 1.0
      effectiveBoost = maxBoost * (1 - t) + minBoost * t;
    } else {
      // Soft brushes: full wet edge effect
      effectiveBoost = maxBoost;
    }

    // Build LUT - NO gamma for hard brushes to preserve AA
    for (let i = 0; i < 256; i++) {
      const alphaNorm = i / 255;

      // Skip gamma shaping for hard brushes - preserve original AA gradient
      const shapedAlpha = hardness > 0.7 ? alphaNorm : Math.pow(alphaNorm, 1.3);

      // Core tone mapping: edge (low alpha) -> boost, center (high alpha) -> fade
      const multiplier = effectiveBoost - (effectiveBoost - centerOpacity) * shapedAlpha;

      let wetAlpha = i * multiplier;

      // Blend with original based on strength
      wetAlpha = i * (1 - strength) + wetAlpha * strength;

      this.wetEdgeLut[i] = Math.min(255, Math.round(wetAlpha));
    }

    this.wetEdgeLutValid = true;
  }

  /**
   * Clear the buffer
   */
  clear(): void {
    this.ctx.clearRect(0, 0, this.width, this.height);
    this.dirtyRect = {
      left: this.width,
      top: this.height,
      right: 0,
      bottom: 0,
    };
    this.pendingDirtyRect = {
      left: this.width,
      top: this.height,
      right: 0,
      bottom: 0,
    };
    this.syncCounter = 0;
    this.active = false;
    this.imageData = null;
    this.bufferData = null;
    this.persistentBuffer = null;
    this.useRustPath = false;
    this.wetEdgeEnabled = false;
    this.wetEdgeStrength = 1.0;
    this.wetEdgeHardness = 0;

    this.wetEdgeLutValid = false;

    // Clear stroke-level dual mask accumulators
    this.primaryMaskAccumulator = null;
    this.dualMaskAccumulator = null;
    this.dualMaskAccumulatorDirty = {
      left: this.width,
      top: this.height,
      right: 0,
      bottom: 0,
    };
    this.dualBrushEnabled = false;
    this.dualBrushMode = null;
    this.strokeTextureSettings = null;
    this.strokeTexturePattern = null;

    // Don't clear syncImageData - it can be reused across strokes
  }

  /**
   * Check if stroke is active
   */
  isActive(): boolean {
    return this.active;
  }

  /**
   * Expand dirty rect from Rust dirty rect tuple (left, top, width, height)
   */
  private expandDirtyRectFromRust(rect: [number, number, number, number]): void {
    const [left, top, width, height] = rect;
    if (width === 0 || height === 0) return;
    this.dirtyRect.left = Math.min(this.dirtyRect.left, left);
    this.dirtyRect.top = Math.min(this.dirtyRect.top, top);
    this.dirtyRect.right = Math.max(this.dirtyRect.right, left + width);
    this.dirtyRect.bottom = Math.max(this.dirtyRect.bottom, top + height);
  }

  /**
   * Stamp a dab using Rust SIMD backend (for soft brushes)
   * Uses persistent buffer to avoid IPC overhead per dab
   */
  async stampDabRust(params: DabParams): Promise<void> {
    if (!this.persistentBuffer) {
      // Fallback to JS path if buffer not initialized
      this.stampDab(params);
      return;
    }

    const rgb = hexToRgb(params.color);
    const radius = params.size / 2;

    try {
      const [newBuffer, dirtyRect] = await invoke<[number[], [number, number, number, number]]>(
        'stamp_soft_dab',
        {
          buffer: Array.from(this.persistentBuffer),
          bufferWidth: this.width,
          bufferHeight: this.height,
          cx: params.x,
          cy: params.y,
          radius: radius,
          hardness: params.hardness,
          roundness: params.roundness ?? 1,
          color: [rgb.r, rgb.g, rgb.b] as [number, number, number],
          flow: params.flow,
          dabOpacity: params.dabOpacity ?? 1,
        }
      );

      // Update persistent buffer
      this.persistentBuffer = new Uint8ClampedArray(newBuffer);
      this.expandDirtyRectFromRust(dirtyRect);
    } catch (error) {
      console.error('Rust dab stamp failed, falling back to JS:', error);
      this.stampDab(params);
    }
  }

  /**
   * Check if using Rust SIMD path
   */
  isUsingRustPath(): boolean {
    return this.useRustPath;
  }

  /**
   * Sync persistent buffer to canvas (call before endStroke when using Rust path)
   */
  private syncBufferToCanvas(): void {
    if (!this.persistentBuffer) return;

    // Create ImageData from the persistent buffer
    const imageData = this.ctx.createImageData(this.width, this.height);
    imageData.data.set(this.persistentBuffer);
    this.ctx.putImageData(imageData, 0, 0);
  }

  /**
   * Stamp an elliptical dab onto the buffer with anti-aliasing
   * Uses cached mask for performance (Krita-style optimization)
   * Hard brushes (hardness >= 0.99) use a fast path that skips mask caching
   *
   * Krita-style unified formula: dabAlpha = maskShape * flow * dabOpacity
   * - maskShape: pure geometric gradient (0-1), center always = 1.0
   * - flow: per-dab accumulation rate
   * - dabOpacity: per-dab transparency multiplier
   */
  stampDab(params: DabParams): void {
    if (params.size < 1) return;
    if (!this.bufferData) return;

    const rgb = hexToRgb(params.color);
    const roundness = params.roundness ?? 1;
    const isHardBrush = params.hardness >= HARD_BRUSH_THRESHOLD;
    const isSquashedRoundness = roundness < ROUNDNESS_HARD_PATH_THRESHOLD;

    // Resolve pattern if enabled
    let pattern: PatternData | undefined;
    if (params.textureSettings?.patternId) {
      pattern = patternManager.getPattern(params.textureSettings.patternId);
    }
    this.updateStrokeTextureBlendState(params.textureSettings, pattern);

    // Resolve built-in noise pattern (independent from Texture patterns)
    const noisePattern = params.noiseEnabled ? getNoisePattern() : undefined;
    const noiseSettings = params.noiseEnabled ? createNoiseTextureSettings(params) : undefined;

    // Initialize stroke-level dual brush state if enabled
    if (params.dualBrush?.enabled && !this.dualBrushEnabled) {
      this.dualBrushEnabled = true;
      this.dualBrushMode = params.dualBrush.mode;
      // Lazy-init primary accumulator
      if (!this.primaryMaskAccumulator) {
        this.primaryMaskAccumulator = new Float32Array(this.width * this.height);
      }
    }

    let dabDirtyRect: Rect;

    if (params.texture) {
      dabDirtyRect = this.stampTextureBrush(params, rgb, pattern, noiseSettings, noisePattern);
    } else if (isHardBrush && !isSquashedRoundness) {
      dabDirtyRect = this.stampHardBrush(params, rgb, pattern, noiseSettings, noisePattern);
    } else {
      const hardnessOverride =
        isHardBrush && isSquashedRoundness
          ? Math.min(params.hardness, ROUNDNESS_AA_HARDNESS_CLAMP)
          : undefined;
      dabDirtyRect = this.stampSoftBrush(
        params,
        rgb,
        pattern,
        noiseSettings,
        noisePattern,
        hardnessOverride
      );
    }

    // When dual brush is enabled, also write primary alpha to accumulator
    if (this.dualBrushEnabled && this.primaryMaskAccumulator) {
      this.stampToPrimaryAccumulator(params, dabDirtyRect);
    }

    this.accumulateDirtyRect(dabDirtyRect);
    this.checkAutoSync();
  }

  private updateStrokeTextureBlendState(
    textureSettings: TextureSettings | null | undefined,
    pattern: PatternData | undefined
  ): void {
    const useStrokeLevelTexture = Boolean(
      textureSettings && pattern && !textureSettings.textureEachTip
    );
    if (useStrokeLevelTexture) {
      this.strokeTextureSettings = textureSettings!;
      this.strokeTexturePattern = pattern!;
      return;
    }

    this.strokeTextureSettings = null;
    this.strokeTexturePattern = null;
  }

  /**
   * Write primary brush alpha to stroke-level accumulator (for dual brush blending)
   */
  private stampToPrimaryAccumulator(_params: DabParams, dirtyRect: Rect): void {
    if (!this.primaryMaskAccumulator || !this.bufferData) return;

    const left = Math.max(0, dirtyRect.left);
    const top = Math.max(0, dirtyRect.top);
    const right = Math.min(this.width, dirtyRect.right);
    const bottom = Math.min(this.height, dirtyRect.bottom);

    // Copy alpha from RGBA buffer to primary mask accumulator (max blend)
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const idx = y * this.width + x;
        const alphaIdx = idx * 4 + 3;
        const alphaValue = this.bufferData[alphaIdx]! / 255;
        // Max blending - keep strongest alpha
        if (alphaValue > this.primaryMaskAccumulator[idx]!) {
          this.primaryMaskAccumulator[idx] = alphaValue;
        }
      }
    }
  }

  /**
   * Stamp a secondary brush dab to the stroke-level dual mask accumulator.
   * This is called independently from primary dabs - secondary brush has its own spacing/path.
   *
   * The accumulator covers the entire canvas and secondary dabs are stamped at their
   * absolute canvas coordinates. When primary dabs render, they sample from this accumulator.
   *
   * @param x - Canvas X coordinate
   * @param y - Canvas Y coordinate
   * @param size - Secondary brush size (already scaled by caller)
   * @param dualBrush - Dual brush settings (for texture, scatter, etc.)
   */
  stampSecondaryDab(
    x: number,
    y: number,
    size: number,
    dualBrush: DualBrushSettings & { brushTexture?: BrushTexture },
    strokeAngle: number = 0,
    random: () => number = Math.random
  ): void {
    const result = stampSecondaryDabToDualAccumulator({
      x,
      y,
      size,
      dualBrush,
      strokeAngle,
      random,
      width: this.width,
      height: this.height,
      dualMaskAccumulator: this.dualMaskAccumulator,
      dualMaskAccumulatorDirty: this.dualMaskAccumulatorDirty,
      secondaryMaskCache: this.secondaryMaskCache,
      secondaryTextureMaskCache: this.secondaryTextureMaskCache,
      roundnessHardPathThreshold: ROUNDNESS_HARD_PATH_THRESHOLD,
      roundnessAaHardnessClamp: ROUNDNESS_AA_HARDNESS_CLAMP,
    });
    this.dualMaskAccumulator = result.dualMaskAccumulator;
    this.dualMaskAccumulatorDirty = result.dualMaskAccumulatorDirty;
  }

  /**
   * Handle stamping for texture-based brushes
   */
  private stampTextureBrush(
    params: DabParams,
    rgb: { r: number; g: number; b: number },
    pattern?: PatternData,
    noiseSettings?: TextureSettings | null,
    noisePattern?: PatternData
  ): Rect {
    const {
      texture,
      size,
      roundness = 1,
      angle = 0,
      flow,
      dabOpacity = 1.0,
      textureSettings,
    } = params;

    if (!texture) return { left: 0, top: 0, right: 0, bottom: 0 };

    // Fix for Wet Edge on Texture Brushes (v4 regression fix)
    // If we are using a texture brush, we MUST use soft-brush wet edge settings (hardness=0)
    // to ensure full edge boost and gamma are applied.
    // If the stroke started with hardness > 0 (e.g. default 1.0), we need to rebuild the LUT now.
    if (this.wetEdgeEnabled && this.wetEdgeHardness > 0) {
      this.wetEdgeHardness = 0;
      this.buildWetEdgeLut(0, this.wetEdgeStrength);
    }

    // Always try to set texture - TextureMaskCache handles change detection internally
    // This ensures we switch to the new texture when brush preset changes
    if (!this.textureMaskCache.setTextureSync(texture)) {
      // Async loading - skip this dab (texture will be ready for next)
      void this.textureMaskCache.setTexture(texture);
      return { left: 0, top: 0, right: 0, bottom: 0 };
    }

    const textureParams = { size, roundness, angle };
    if (this.textureMaskCache.needsUpdate(textureParams)) {
      this.textureMaskCache.generateMask(textureParams);
    }

    // NOTE: Dual brush blend is now applied at stroke-level in applyDualBrushBlend()
    // This fixes the clipping issue where secondary dabs were cut by primary mask bounds

    return this.textureMaskCache.stampToBuffer(
      this.bufferData!,
      this.width,
      this.height,
      params.x,
      params.y,
      flow,
      dabOpacity,
      rgb.r,
      rgb.g,
      rgb.b,
      textureSettings,
      pattern,
      noiseSettings,
      noisePattern,
      null, // dualMask - now handled at stroke level
      undefined // dualMode
    );
  }

  /**
   * Handle stamping for hard brushes (hardness >= 0.99)
   */
  private stampHardBrush(
    params: DabParams,
    rgb: { r: number; g: number; b: number },
    pattern?: PatternData,
    noiseSettings?: TextureSettings | null,
    noisePattern?: PatternData
  ): Rect {
    const radius = params.size / 2;

    // NOTE: Dual brush blend is now applied at stroke-level in applyDualBrushBlend()

    return this.maskCache.stampHardBrush(
      this.bufferData!,
      this.width,
      this.height,
      params.x,
      params.y,
      radius,
      params.roundness ?? 1,
      params.angle ?? 0,
      params.flow,
      params.dabOpacity ?? 1.0,
      rgb.r,
      rgb.g,
      rgb.b,
      params.wetEdge ?? 0,
      params.textureSettings,
      pattern,
      noiseSettings,
      noisePattern,
      null, // dualMask - now handled at stroke level
      undefined // dualMode
    );
  }

  /**
   * Handle stamping for soft brushes
   */
  private stampSoftBrush(
    params: DabParams,
    rgb: { r: number; g: number; b: number },
    pattern?: PatternData,
    noiseSettings?: TextureSettings | null,
    noisePattern?: PatternData,
    hardnessOverride?: number
  ): Rect {
    // Soft brushes use cached mask
    const hardness = hardnessOverride ?? params.hardness;
    const cacheParams: MaskCacheParams = {
      size: params.size,
      hardness,
      roundness: params.roundness ?? 1,
      angle: params.angle ?? 0,
    };

    // Only regenerate mask when parameters change (major performance win)
    if (this.maskCache.needsUpdate(cacheParams)) {
      this.maskCache.generateMask(cacheParams);
    }

    // NOTE: Dual brush blend is now applied at stroke-level in applyDualBrushBlend()

    // Use cached mask for fast blending
    return this.maskCache.stampToBuffer(
      this.bufferData!,
      this.width,
      this.height,
      params.x,
      params.y,
      params.flow,
      params.dabOpacity ?? 1.0,
      rgb.r,
      rgb.g,
      rgb.b,
      params.wetEdge ?? 0,
      params.textureSettings,
      pattern,
      noiseSettings,
      noisePattern,
      null, // dualMask - now handled at stroke level
      undefined // dualMode
    );
  }

  /**
   * Accumulate the dirty rectangle from a single dab
   */
  private accumulateDirtyRect(dabDirtyRect: Rect): void {
    if (dabDirtyRect.right > dabDirtyRect.left && dabDirtyRect.bottom > dabDirtyRect.top) {
      this.dirtyRect.left = Math.min(this.dirtyRect.left, dabDirtyRect.left);
      this.dirtyRect.top = Math.min(this.dirtyRect.top, dabDirtyRect.top);
      this.dirtyRect.right = Math.max(this.dirtyRect.right, dabDirtyRect.right);
      this.dirtyRect.bottom = Math.max(this.dirtyRect.bottom, dabDirtyRect.bottom);

      // Accumulate pending dirty rect for batched sync
      this.pendingDirtyRect.left = Math.min(this.pendingDirtyRect.left, dabDirtyRect.left);
      this.pendingDirtyRect.top = Math.min(this.pendingDirtyRect.top, dabDirtyRect.top);
      this.pendingDirtyRect.right = Math.max(this.pendingDirtyRect.right, dabDirtyRect.right);
      this.pendingDirtyRect.bottom = Math.max(this.pendingDirtyRect.bottom, dabDirtyRect.bottom);
    }
  }

  /**
   * Check if we should sync to canvas (throttled)
   */
  private checkAutoSync(): void {
    // Throttled canvas sync - sync every N dabs instead of every dab
    this.syncCounter++;
    if (this.syncCounter >= StrokeAccumulator.SYNC_INTERVAL) {
      this.syncPendingToCanvas();
      this.syncCounter = 0;
    }
  }

  /**
   * Sync pending dirty region to canvas for preview
   */
  private syncPendingToCanvas(): void {
    if (!this.bufferData) return;

    const hasPending =
      this.pendingDirtyRect.right > this.pendingDirtyRect.left &&
      this.pendingDirtyRect.bottom > this.pendingDirtyRect.top;
    const hasDualDirty =
      this.dualBrushEnabled &&
      this.dualMaskAccumulator &&
      this.dualMaskAccumulatorDirty.right > this.dualMaskAccumulatorDirty.left &&
      this.dualMaskAccumulatorDirty.bottom > this.dualMaskAccumulatorDirty.top;

    if (!hasPending && !hasDualDirty) return;

    let left = hasPending ? this.pendingDirtyRect.left : this.dualMaskAccumulatorDirty.left;
    let top = hasPending ? this.pendingDirtyRect.top : this.dualMaskAccumulatorDirty.top;
    let right = hasPending ? this.pendingDirtyRect.right : this.dualMaskAccumulatorDirty.right;
    let bottom = hasPending ? this.pendingDirtyRect.bottom : this.dualMaskAccumulatorDirty.bottom;

    if (hasPending && hasDualDirty) {
      left = Math.min(left, this.dualMaskAccumulatorDirty.left);
      top = Math.min(top, this.dualMaskAccumulatorDirty.top);
      right = Math.max(right, this.dualMaskAccumulatorDirty.right);
      bottom = Math.max(bottom, this.dualMaskAccumulatorDirty.bottom);
    }

    left = Math.max(0, left);
    top = Math.max(0, top);
    right = Math.min(this.width, right);
    bottom = Math.min(this.height, bottom);

    const width = right - left;
    const height = bottom - top;

    if (width <= 0 || height <= 0) return;

    // Reuse ImageData if dimensions match, otherwise allocate new one
    if (
      !this.syncImageData ||
      this.syncImageDataWidth !== width ||
      this.syncImageDataHeight !== height
    ) {
      this.syncImageData = new ImageData(width, height);
      this.syncImageDataWidth = width;
      this.syncImageDataHeight = height;
    }

    // Extract region from persistent buffer and sync to canvas
    const regionData = this.syncImageData;
    for (let py = 0; py < height; py++) {
      const srcStart = ((top + py) * this.width + left) * 4;
      const dstStart = py * width * 4;
      regionData.data.set(this.bufferData.subarray(srcStart, srcStart + width * 4), dstStart);
    }

    applyTextureBlendStrokeLevel({
      regionData,
      left,
      top,
      width,
      height,
      settings: this.strokeTextureSettings,
      pattern: this.strokeTexturePattern,
    });

    // Apply dual brush blend on the preview region (do not mutate bufferData)
    if (this.dualBrushEnabled) {
      applyDualBrushBlend({
        regionData,
        left,
        top,
        width,
        height,
        canvasWidth: this.width,
        primaryMaskAccumulator: this.primaryMaskAccumulator,
        dualMaskAccumulator: this.dualMaskAccumulator,
        dualBrushMode: this.dualBrushMode,
      });
    }

    // Apply wet edge effect after dual blend (preview-only)
    if (this.wetEdgeEnabled) {
      applyWetEdgeEffect({
        regionData,
        wetEdgeLut: this.wetEdgeLut,
        wetEdgeLutValid: this.wetEdgeLutValid,
      });
    }

    // Clip preview to current selection so in-stroke visualization matches final commit.
    const selectionState = useSelectionStore.getState();
    const selectionMask = selectionState.hasSelection ? selectionState.selectionMask : null;
    const hasSelectionPathFallback = selectionState.hasSelection && !selectionMask;
    if (selectionMask || hasSelectionPathFallback) {
      const data = regionData.data;
      for (let py = 0; py < height; py += 1) {
        const globalY = top + py;
        const rowStart = py * width * 4;
        for (let px = 0; px < width; px += 1) {
          const globalX = left + px;
          const alphaIdx = rowStart + px * 4 + 3;
          const previewAlpha = data[alphaIdx] ?? 0;
          if (previewAlpha === 0) continue;

          const selectionWeight = resolveSelectionWeightAt({
            selectionState,
            selectionMask,
            hasSelectionPathFallback,
            globalX,
            globalY,
          });
          if (selectionWeight <= 0) {
            data[alphaIdx] = 0;
            continue;
          }

          if (selectionWeight < 1) {
            data[alphaIdx] = Math.round(previewAlpha * selectionWeight);
          }
        }
      }
    }

    this.ctx.putImageData(regionData, left, top);

    // Reset pending dirty rect
    this.pendingDirtyRect = {
      left: this.width,
      top: this.height,
      right: 0,
      bottom: 0,
    };

    if (hasDualDirty) {
      this.dualMaskAccumulatorDirty = {
        left: this.width,
        top: this.height,
        right: 0,
        bottom: 0,
      };
    }
  }

  /**
   * End the stroke and composite to layer with opacity ceiling
   *
   * @param layerCtx - Target layer context
   * @param opacity - Maximum opacity (ceiling) for this stroke
   * @param compositeMode - paint: source-over, erase: destination-out
   * @returns The dirty rectangle that was modified
   */
  endStroke(
    layerCtx: CanvasRenderingContext2D,
    opacity: number,
    compositeMode: StrokeCompositeMode = 'paint'
  ): Rect {
    if (!this.active) {
      return { left: 0, top: 0, right: 0, bottom: 0 };
    }

    // Flush any pending canvas sync before compositing
    this.syncPendingToCanvas();

    // Sync persistent buffer to canvas (for Rust path)
    if (this.useRustPath) {
      this.syncBufferToCanvas();
    }

    this.active = false;

    // Clamp dirty rect to buffer bounds
    const rect: Rect = {
      left: Math.max(0, this.dirtyRect.left),
      top: Math.max(0, this.dirtyRect.top),
      right: Math.min(this.width, this.dirtyRect.right),
      bottom: Math.min(this.height, this.dirtyRect.bottom),
    };

    const rectWidth = rect.right - rect.left;
    const rectHeight = rect.bottom - rect.top;

    if (rectWidth <= 0 || rectHeight <= 0) {
      return rect;
    }

    // Get stroke buffer data
    const strokeData = this.ctx.getImageData(rect.left, rect.top, rectWidth, rectHeight);

    // Get layer data
    const layerData = layerCtx.getImageData(rect.left, rect.top, rectWidth, rectHeight);

    const selectionState = useSelectionStore.getState();
    const selectionMask = selectionState.hasSelection ? selectionState.selectionMask : null;
    const hasSelectionPathFallback = selectionState.hasSelection && !selectionMask;

    compositeStrokeRegionToLayer({
      strokeData,
      layerData,
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth,
      opacity,
      compositeMode,
      selectionState,
      selectionMask,
      hasSelectionPathFallback,
    });

    // Write back to layer
    layerCtx.putImageData(layerData, rect.left, rect.top);

    return rect;
  }

  /**
   * Finish a preview-only stroke without compositing into the layer.
   * Keeps the preview canvas content intact so callers can continue displaying it.
   */
  finishPreviewStroke(): Rect {
    if (!this.active) {
      return { left: 0, top: 0, right: 0, bottom: 0 };
    }

    this.syncPendingToCanvas();

    if (this.useRustPath) {
      this.syncBufferToCanvas();
    }

    this.active = false;

    return {
      left: Math.max(0, this.dirtyRect.left),
      top: Math.max(0, this.dirtyRect.top),
      right: Math.min(this.width, this.dirtyRect.right),
      bottom: Math.min(this.height, this.dirtyRect.bottom),
    };
  }

  /**
   * Get the dirty rectangle
   */
  getDirtyRect(): Rect {
    return { ...this.dirtyRect };
  }

  /**
   * Get buffer dimensions
   */
  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /**
   * Get the internal canvas (for preview rendering)
   */
  getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }
}
