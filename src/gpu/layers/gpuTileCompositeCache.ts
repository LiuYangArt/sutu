import type { Rect } from '@/utils/strokeBuffer';
import type {
  GpuRenderableLayer,
  SparseScratchCompositeSource,
  StrokeCompositeMode,
} from '../types';
import type { TileCoord, TileRect } from './GpuLayerStore';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import type { TilingPreviewLayout } from './gpuCanvasRendererComposite';

export const DEFAULT_TILE_CACHE_LRU_LIMIT = 96;
export const MAX_ADAPTIVE_TILE_CACHE_LRU_LIMIT = 256;
export const VIEWPORT_CULL_MARGIN_PX = 16;

export interface CachedTileTextureEntry {
  texture: GPUTexture;
  view: GPUTextureView;
  dirty: boolean;
}

/**
 * Bounded LRU texture cache for 512x512 compositing intermediates (belowCache,
 * aboveCache, composedTileCache). Evicted textures are always released via
 * deferGpuResourceDestroy so in-flight GPU work never observes destroyed textures.
 */
export class LruTileTextureCache {
  private entries = new Map<string, CachedTileTextureEntry>();
  private maxEntries: number;
  private device: GPUDevice;

  constructor(device: GPUDevice, maxEntries: number = DEFAULT_TILE_CACHE_LRU_LIMIT) {
    this.device = device;
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  get capacity(): number {
    return this.maxEntries;
  }

  setCapacity(nextMaxEntries: number, deferTrim: boolean = false): number {
    this.maxEntries = Math.max(1, Math.floor(nextMaxEntries));
    return deferTrim ? 0 : this.trimToCapacity();
  }

  getClean(key: string): CachedTileTextureEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.touch(key, entry);
    return entry.dirty ? null : entry;
  }

  /**
   * Acquires an entry for writing. When an existing entry exists (even if dirty),
   * its texture and view are reused in place to avoid allocations and preserve
   * WeakMap GPUBindGroup cache hits.
   */
  acquireForWrite(
    key: string,
    createTexture: () => GPUTexture,
    deferTrim: boolean = false
  ): CachedTileTextureEntry {
    const existing = this.entries.get(key);
    if (existing) {
      existing.dirty = false;
      this.touch(key, existing);
      return existing;
    }

    const texture = createTexture();
    const view = texture.createView();
    const entry: CachedTileTextureEntry = { texture, view, dirty: false };
    this.entries.set(key, entry);
    if (!deferTrim) {
      this.trimToCapacity(key);
    }
    return entry;
  }

  markDirty(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      entry.dirty = true;
    }
  }

  markAllDirty(): void {
    for (const entry of this.entries.values()) {
      entry.dirty = true;
    }
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    deferGpuResourceDestroy(this.device, entry.texture);
    return true;
  }

  clear(): number {
    if (this.entries.size === 0) return 0;
    const textures = Array.from(this.entries.values(), (entry) => entry.texture);
    this.entries.clear();
    deferGpuResourceDestroy(this.device, ...textures);
    return textures.length;
  }

  trimToCapacity(protectedKey?: string): number {
    if (this.entries.size <= this.maxEntries) return 0;
    const evictedTextures: GPUTexture[] = [];
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break;
      if (key === protectedKey) continue;
      this.entries.delete(key);
      evictedTextures.push(entry.texture);
    }
    if (evictedTextures.length > 0) {
      deferGpuResourceDestroy(this.device, ...evictedTextures);
    }
    return evictedTextures.length;
  }

  private touch(key: string, entry: CachedTileTextureEntry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }
}

export function resolveAdaptiveTileCacheLimit(
  activeVisibleTileCount: number,
  baseLimit: number = DEFAULT_TILE_CACHE_LRU_LIMIT,
  maxLimit: number = MAX_ADAPTIVE_TILE_CACHE_LRU_LIMIT
): number {
  const clampedVisible = Math.max(0, Math.floor(activeVisibleTileCount));
  return Math.max(baseLimit, Math.min(maxLimit, clampedVisible));
}

/**
 * Porter-Duff source-over is associative ONLY for blendMode === 'normal' (blend_mode == 0u).
 * 'dissolve' (blend_mode == 1u) applies nonlinear pixel-hash alpha dithering and MUST be
 * excluded along with all other non-normal blend modes.
 */
export function isAssociativeAboveBlendMode(blendMode: GpuRenderableLayer['blendMode']): boolean {
  return blendMode === 'normal';
}

export type AboveStackStep =
  | { kind: 'layer'; layer: GpuRenderableLayer }
  | { kind: 'normal-run'; runId: string; layers: GpuRenderableLayer[] };

/**
 * Partitions visible above layers into direct single-layer steps and cacheable
 * contiguous 'normal' runs (length >= 2). Non-normal modes (including 'dissolve')
 * are never merged into any cached run.
 */
export function planAboveLayerStack(aboveLayers: readonly GpuRenderableLayer[]): AboveStackStep[] {
  const steps: AboveStackStep[] = [];
  let currentNormalRun: GpuRenderableLayer[] = [];
  let runIndex = 0;

  const flushNormalRun = (): void => {
    if (currentNormalRun.length === 0) return;
    if (currentNormalRun.length === 1) {
      steps.push({ kind: 'layer', layer: currentNormalRun[0]! });
    } else {
      steps.push({
        kind: 'normal-run',
        runId: `r${runIndex}`,
        layers: currentNormalRun,
      });
      runIndex += 1;
    }
    currentNormalRun = [];
  };

  for (const layer of aboveLayers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    if (isAssociativeAboveBlendMode(layer.blendMode)) {
      currentNormalRun.push(layer);
    } else {
      flushNormalRun();
      steps.push({ kind: 'layer', layer });
    }
  }
  flushNormalRun();
  return steps;
}

export function isNonEmptyRect(rect: Rect | null | undefined): rect is Rect {
  return Boolean(
    rect &&
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.bottom) &&
    rect.right > rect.left &&
    rect.bottom > rect.top
  );
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function tileRectIntersectsRect(tileRect: TileRect, rect: Rect): boolean {
  return (
    tileRect.originX < rect.right &&
    tileRect.originX + tileRect.width > rect.left &&
    tileRect.originY < rect.bottom &&
    tileRect.originY + tileRect.height > rect.top
  );
}

export function unionOptionalRects(
  a: Rect | null | undefined,
  b: Rect | null | undefined
): Rect | null {
  const validA = isNonEmptyRect(a) ? a : null;
  const validB = isNonEmptyRect(b) ? b : null;
  if (!validA) return validB ? { ...validB } : null;
  if (!validB) return { ...validA };
  return {
    left: Math.min(validA.left, validB.left),
    top: Math.min(validA.top, validB.top),
    right: Math.max(validA.right, validB.right),
    bottom: Math.max(validA.bottom, validB.bottom),
  };
}

export function intersectOptionalRects(
  a: Rect | null | undefined,
  b: Rect | null | undefined
): Rect | null {
  if (!isNonEmptyRect(a) || !isNonEmptyRect(b)) return null;
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

export function rectContainsRect(outer: Rect, inner: Rect): boolean {
  return (
    outer.left <= inner.left &&
    outer.top <= inner.top &&
    outer.right >= inner.right &&
    outer.bottom >= inner.bottom
  );
}

export function computeVisibleDocRect(args: {
  offsetX: number;
  offsetY: number;
  displayScale: number;
  containerWidth: number;
  containerHeight: number;
  docWidth: number;
  docHeight: number;
  marginPx?: number;
}): Rect | null {
  const {
    offsetX,
    offsetY,
    displayScale,
    containerWidth,
    containerHeight,
    docWidth,
    docHeight,
    marginPx = VIEWPORT_CULL_MARGIN_PX,
  } = args;
  if (
    !Number.isFinite(displayScale) ||
    displayScale <= 0 ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    !Number.isFinite(containerHeight) ||
    containerHeight <= 0 ||
    docWidth <= 0 ||
    docHeight <= 0
  ) {
    return null;
  }

  const invScale = 1 / displayScale;
  const rawLeft = -offsetX * invScale - marginPx;
  const rawTop = -offsetY * invScale - marginPx;
  const rawRight = (containerWidth - offsetX) * invScale + marginPx;
  const rawBottom = (containerHeight - offsetY) * invScale + marginPx;

  return {
    left: rawLeft,
    top: rawTop,
    right: rawRight,
    bottom: rawBottom,
  };
}

/**
 * Resolves the document tiles currently visible in the viewport.
 * When visibleDocRect is null (e.g. skysphere3d or uninitialized viewport), returns all tiles.
 * When tileXY tiling preview is active, projects visibleDocRect across all 3x3 cells so
 * wrapped seam tiles are included without rasterizing off-screen tiles.
 */
export function resolveActiveVisibleTiles(args: {
  allTiles: readonly TileCoord[];
  visibleDocRect: Rect | null;
  width: number;
  height: number;
  tilingPreviewEnabled: boolean;
  tilingPreviewLayout?: TilingPreviewLayout;
  getTilesForRect: (rect: Rect) => TileCoord[];
}): TileCoord[] {
  const {
    allTiles,
    visibleDocRect,
    width,
    height,
    tilingPreviewEnabled,
    tilingPreviewLayout,
    getTilesForRect,
  } = args;

  if (!visibleDocRect) {
    return [...allTiles];
  }

  if (!tilingPreviewEnabled) {
    const clamped = intersectOptionalRects(visibleDocRect, {
      left: 0,
      top: 0,
      right: width,
      bottom: height,
    });
    return clamped ? getTilesForRect(clamped) : [];
  }

  if (tilingPreviewLayout === 'panoramaX') {
    // PanoramaX uses fractional horizontal side offsets; conservatively use all visible doc rows.
    const clampedRows = intersectOptionalRects(
      { left: 0, top: visibleDocRect.top, right: width, bottom: visibleDocRect.bottom },
      { left: 0, top: 0, right: width, bottom: height }
    );
    return clampedRows ? getTilesForRect(clampedRows) : [];
  }

  const seen = new Set<string>();
  const result: TileCoord[] = [];
  for (let cy = -1; cy <= 1; cy += 1) {
    for (let cx = -1; cx <= 1; cx += 1) {
      const shifted: Rect = {
        left: visibleDocRect.left - cx * width,
        top: visibleDocRect.top - cy * height,
        right: visibleDocRect.right - cx * width,
        bottom: visibleDocRect.bottom - cy * height,
      };
      const clamped = intersectOptionalRects(shifted, {
        left: 0,
        top: 0,
        right: width,
        bottom: height,
      });
      if (!clamped) continue;
      for (const coord of getTilesForRect(clamped)) {
        const key = `${coord.x}_${coord.y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(coord);
      }
    }
  }
  result.sort((a, b) => a.y - b.y || a.x - b.x);
  return result;
}

export function shouldSkipActiveScratchComposite(args: {
  tileRect: TileRect;
  scratchView: GPUTextureView | null;
  strokeOpacity: number;
  scratchDirtyRect: Rect | null | undefined;
  hasActiveSelectionMask: boolean;
  selectionBounds: Rect | null;
}): boolean {
  const {
    tileRect,
    scratchView,
    strokeOpacity,
    scratchDirtyRect,
    hasActiveSelectionMask,
    selectionBounds,
  } = args;
  if (!scratchView || strokeOpacity <= 0) {
    return true;
  }
  if (scratchDirtyRect !== undefined) {
    if (!isNonEmptyRect(scratchDirtyRect)) {
      return true;
    }
    if (!tileRectIntersectsRect(tileRect, scratchDirtyRect)) {
      return true;
    }
  }
  // Only skip via selection bounds when an actual selection mask is bound (never when 1x1 whiteMaskView fallback is used).
  if (hasActiveSelectionMask) {
    if (!isNonEmptyRect(selectionBounds)) {
      return true;
    }
    if (!tileRectIntersectsRect(tileRect, selectionBounds)) {
      return true;
    }
  }
  return false;
}

export type ComposedOverlayMode = 'none' | 'scratch' | 'gradient' | 'curves' | 'transform';

export interface ComposedFrameOverlayState {
  mode: ComposedOverlayMode;
  scratchTexture: GPUTexture | null;
  scratchSource?: SparseScratchCompositeSource | null;
  strokeSessionId: number | null;
  strokeOpacity: number;
  compositeMode: StrokeCompositeMode;
  renderScale: number;
  selectionMaskGeneration: number;
  hasFullDirtyRect?: boolean;
  dirtyRect: Rect | null;
  updateRect: Rect | null;
}

export interface ComposedOverlayInvalidationPlan {
  invalidateAll: boolean;
  dirtyRect: Rect | null;
}

/**
 * Computes the minimal region of composedTileCache that must be marked dirty when
 * transitioning from prevOverlay to nextOverlay within the same layer stack.
 */
export function resolveComposedOverlayInvalidation(args: {
  prev: ComposedFrameOverlayState | null;
  next: ComposedFrameOverlayState;
  hasActiveSelectionMask: boolean;
  selectionBounds: Rect | null;
}): ComposedOverlayInvalidationPlan {
  const { prev, next, hasActiveSelectionMask, selectionBounds } = args;

  if (!prev) {
    if (next.mode === 'none') {
      return { invalidateAll: false, dirtyRect: null };
    }
    if (next.hasFullDirtyRect) {
      return { invalidateAll: true, dirtyRect: null };
    }
    return { invalidateAll: false, dirtyRect: next.dirtyRect };
  }

  // Preview modes (gradient / curves / transform) change parameters each frame;
  // invalidate union of previous and next preview dirty rects so shrunk regions clear cleanly.
  if (next.mode === 'gradient' || next.mode === 'curves' || next.mode === 'transform') {
    if ((prev.mode !== 'none' && prev.hasFullDirtyRect) || next.hasFullDirtyRect) {
      return { invalidateAll: true, dirtyRect: null };
    }
    if (!next.dirtyRect) {
      return { invalidateAll: true, dirtyRect: null };
    }
    return {
      invalidateAll: false,
      dirtyRect: unionOptionalRects(prev.dirtyRect, next.dirtyRect),
    };
  }

  // Transitioning back to idle ('none'): clear whatever region previously held an overlay.
  if (next.mode === 'none') {
    if (prev.mode === 'none') {
      return { invalidateAll: false, dirtyRect: null };
    }
    if (prev.hasFullDirtyRect) {
      return { invalidateAll: true, dirtyRect: null };
    }
    return { invalidateAll: false, dirtyRect: prev.dirtyRect };
  }

  // next.mode === 'scratch'
  if (prev.mode !== 'scratch') {
    if ((prev.mode !== 'none' && prev.hasFullDirtyRect) || next.hasFullDirtyRect) {
      return { invalidateAll: true, dirtyRect: null };
    }
    return {
      invalidateAll: false,
      dirtyRect: unionOptionalRects(prev.dirtyRect, next.dirtyRect),
    };
  }

  // Both prev and next are in 'scratch' mode.
  const strokeIdentityChanged =
    prev.scratchTexture !== next.scratchTexture ||
    (prev.scratchSource ?? null) !== (next.scratchSource ?? null) ||
    prev.strokeOpacity !== next.strokeOpacity ||
    prev.compositeMode !== next.compositeMode ||
    prev.renderScale !== next.renderScale ||
    prev.selectionMaskGeneration !== next.selectionMaskGeneration ||
    (next.strokeSessionId !== null && prev.strokeSessionId !== next.strokeSessionId) ||
    (isNonEmptyRect(prev.dirtyRect) &&
      isNonEmptyRect(next.dirtyRect) &&
      !rectContainsRect(next.dirtyRect, prev.dirtyRect));

  if (strokeIdentityChanged) {
    if (prev.hasFullDirtyRect || next.hasFullDirtyRect) {
      return { invalidateAll: true, dirtyRect: null };
    }
    return {
      invalidateAll: false,
      dirtyRect: unionOptionalRects(prev.dirtyRect, next.dirtyRect),
    };
  }

  // Same active stroke: only incremental updateRect needs recomposition.
  let incremental = next.updateRect;
  if (incremental === undefined) {
    incremental = next.dirtyRect;
  }
  if (!incremental) {
    return { invalidateAll: false, dirtyRect: null };
  }
  if (hasActiveSelectionMask) {
    incremental = intersectOptionalRects(incremental, selectionBounds);
    if (!incremental) {
      return { invalidateAll: false, dirtyRect: null };
    }
  }
  return { invalidateAll: false, dirtyRect: incremental };
}
