import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';
import type { SparseScratchCompositeSource, SparseScratchTileRef } from '@/gpu/types';

export const SPARSE_SCRATCH_TILE_SIZE = 512;
export const SPARSE_SCRATCH_BYTES_PER_TEXEL = 8; // rgba16float
export const SPARSE_SCRATCH_BYTES_PER_TILE =
  SPARSE_SCRATCH_TILE_SIZE * SPARSE_SCRATCH_TILE_SIZE * SPARSE_SCRATCH_BYTES_PER_TEXEL;
export const DEFAULT_MAX_IDLE_SCRATCH_TILES = 48; // 48 * 2 MiB = 96 MiB warm ceiling

export interface SparseScratchTile {
  readonly id: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
}

export interface SparseScratchPoolStats {
  tileSize: number;
  bytesPerTile: number;
  maxIdleTiles: number;
  activeTileCount: number;
  idleTileCount: number;
  liveTileCount: number;
  sharedWorkTileBytes: number;
  allocatedBytes: number;
  totalAllocations: number;
  totalRecycles: number;
  totalEvictions: number;
  maxTextureDimensionCreated: number;
}

export function getSparseTileKey(sx: number, sy: number): string {
  return `${sx}_${sy}`;
}

export function resolveSparseTileCoordForDocTile(
  docTileOriginX: number,
  docTileOriginY: number,
  renderScale: number,
  tileSize: number = SPARSE_SCRATCH_TILE_SIZE
): { sx: number; sy: number; originX: number; originY: number } {
  const safeScale = renderScale > 0 && Number.isFinite(renderScale) ? renderScale : 1.0;
  const scaledOriginX = Math.floor(docTileOriginX * safeScale);
  const scaledOriginY = Math.floor(docTileOriginY * safeScale);
  const sx = Math.floor(scaledOriginX / tileSize);
  const sy = Math.floor(scaledOriginY / tileSize);
  return {
    sx,
    sy,
    originX: sx * tileSize,
    originY: sy * tileSize,
  };
}

/**
 * Pool of 512x512 rgba16float scratch tiles shared across all planes of a GPUStrokeAccumulator.
 *
 * - Never allocates any texture larger than 512x512 (works on 16K+ canvases even when
 *   device.limits.maxTextureDimension2D === 8192).
 * - Maintains a single shared 512x512 work tile (2 MiB) for sequential compute output + copy-back,
 *   eliminating per-tile A/B ping-pong duplication.
 * - Maintains a 1x1 zero-filled rgba16float texture for read-only fallbacks on untouched tiles.
 */
export class SparseScratchTilePool {
  readonly format: GPUTextureFormat = 'rgba16float';
  readonly tileSize: number;
  readonly maxIdleTiles: number;

  private readonly device: GPUDevice;
  private readonly idleTiles: SparseScratchTile[] = [];
  private readonly planes = new Set<SparseScratchPlane>();
  private readonly sharedWorkTile: SparseScratchTile;
  private readonly zeroReadTile: SparseScratchTile;
  private nextTileId = 1;
  private totalAllocations = 0;
  private totalRecycles = 0;
  private totalEvictions = 0;
  private maxTextureDimensionCreated = 0;
  private destroyed = false;

  constructor(device: GPUDevice, options?: { tileSize?: number; maxIdleTiles?: number }) {
    this.device = device;
    this.tileSize = options?.tileSize ?? SPARSE_SCRATCH_TILE_SIZE;
    this.maxIdleTiles = Math.max(0, options?.maxIdleTiles ?? DEFAULT_MAX_IDLE_SCRATCH_TILES);
    this.sharedWorkTile = this.createTileTexture('SparseScratch SharedWorkTile', this.tileSize);
    this.zeroReadTile = this.createZeroReadTile();
  }

  get workTile(): SparseScratchTile {
    return this.sharedWorkTile;
  }

  get zeroTile(): SparseScratchTile {
    return this.zeroReadTile;
  }

  registerPlane(plane: SparseScratchPlane): void {
    this.planes.add(plane);
  }

  unregisterPlane(plane: SparseScratchPlane): void {
    this.planes.delete(plane);
  }

  /**
   * Acquires a 512x512 rgba16float tile and guarantees its contents are cleared to transparent 0.
   * Full-texture hardware fast-clear (loadOp: 'clear') is valid and optimal because the entire
   * 512x512 tile is being initialized before first touch in the stroke.
   */
  acquireTile(encoder?: GPUCommandEncoder): SparseScratchTile {
    let tile = this.idleTiles.pop();
    if (tile) {
      this.totalRecycles += 1;
    } else {
      tile = this.createTileTexture(`SparseScratchTile#${this.nextTileId}`, this.tileSize);
      this.totalAllocations += 1;
    }
    this.clearFullTile(tile, encoder);
    return tile;
  }

  releaseTiles(tiles: Iterable<SparseScratchTile>): void {
    const evicted: GPUTexture[] = [];
    for (const tile of tiles) {
      if (this.destroyed || this.idleTiles.length >= this.maxIdleTiles) {
        evicted.push(tile.texture);
        this.totalEvictions += 1;
      } else {
        this.idleTiles.push(tile);
      }
    }
    if (evicted.length > 0) {
      deferGpuResourceDestroy(this.device, ...evicted);
    }
  }

  getActiveTileCount(): number {
    let count = 0;
    for (const plane of this.planes) {
      count += plane.getTileCount();
    }
    return count;
  }

  getStats(): SparseScratchPoolStats {
    const bytesPerTile = this.tileSize * this.tileSize * SPARSE_SCRATCH_BYTES_PER_TEXEL;
    const activeTileCount = this.getActiveTileCount();
    const idleTileCount = this.idleTiles.length;
    const liveTileCount = activeTileCount + idleTileCount;
    const sharedWorkTileBytes = this.destroyed ? 0 : bytesPerTile;
    return {
      tileSize: this.tileSize,
      bytesPerTile,
      maxIdleTiles: this.maxIdleTiles,
      activeTileCount,
      idleTileCount,
      liveTileCount,
      sharedWorkTileBytes,
      allocatedBytes: liveTileCount * bytesPerTile + sharedWorkTileBytes,
      totalAllocations: this.totalAllocations,
      totalRecycles: this.totalRecycles,
      totalEvictions: this.totalEvictions,
      maxTextureDimensionCreated: this.maxTextureDimensionCreated,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const plane of Array.from(this.planes)) {
      plane.releaseAll();
    }
    this.planes.clear();

    const toDestroy: GPUTexture[] = this.idleTiles.map((tile) => tile.texture);
    this.idleTiles.length = 0;
    toDestroy.push(this.sharedWorkTile.texture, this.zeroReadTile.texture);
    deferGpuResourceDestroy(this.device, ...toDestroy);
  }

  private createTileTexture(label: string, size: number): SparseScratchTile {
    const id = this.nextTileId++;
    this.maxTextureDimensionCreated = Math.max(this.maxTextureDimensionCreated, size);
    const texture = this.device.createTexture({
      label,
      size: [size, size],
      format: this.format,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
    return {
      id,
      texture,
      view: texture.createView(),
    };
  }

  private createZeroReadTile(): SparseScratchTile {
    const id = this.nextTileId++;
    this.maxTextureDimensionCreated = Math.max(this.maxTextureDimensionCreated, 1);
    const texture = this.device.createTexture({
      label: 'SparseScratch ZeroReadTile 1x1',
      size: [1, 1],
      format: this.format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture(
      { texture },
      new Uint16Array([0, 0, 0, 0]),
      { bytesPerRow: 8 },
      { width: 1, height: 1 }
    );
    return {
      id,
      texture,
      view: texture.createView(),
    };
  }

  private clearFullTile(tile: SparseScratchTile, encoder?: GPUCommandEncoder): void {
    const targetEncoder =
      encoder ??
      this.device.createCommandEncoder({
        label: `Clear ${tile.texture.label || 'SparseScratchTile'}`,
      });
    const pass = targetEncoder.beginRenderPass({
      colorAttachments: [
        {
          view: tile.view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.end();
    if (!encoder) {
      this.device.queue.submit([targetEncoder.finish()]);
    }
  }
}

interface SparsePlaneEntry {
  readonly sx: number;
  readonly sy: number;
  readonly tile: SparseScratchTile;
  readonly ref: SparseScratchTileRef;
}

/**
 * Sparse 2D grid of 512x512 rgba16float scratch tiles backed by a shared SparseScratchTilePool.
 * Implements SparseScratchCompositeSource so GpuCanvasRenderer can sample touched tiles directly
 * and skip untouched tiles in both real-time preview and commitStroke.
 */
export class SparseScratchPlane implements SparseScratchCompositeSource {
  readonly kind = 'sparse-tile-scratch' as const;
  readonly tileSize: number;

  private readonly pool: SparseScratchTilePool;
  private readonly tiles = new Map<string, SparsePlaneEntry>();
  private _textureWidth: number;
  private _textureHeight: number;
  private _version = 1;

  constructor(pool: SparseScratchTilePool, textureWidth: number, textureHeight: number) {
    this.pool = pool;
    this.tileSize = pool.tileSize;
    this._textureWidth = Math.max(1, Math.floor(textureWidth));
    this._textureHeight = Math.max(1, Math.floor(textureHeight));
    pool.registerPlane(this);
  }

  get textureWidth(): number {
    return this._textureWidth;
  }

  get textureHeight(): number {
    return this._textureHeight;
  }

  get version(): number {
    return this._version;
  }

  get format(): GPUTextureFormat {
    return this.pool.format;
  }

  setLogicalTexelDimensions(textureWidth: number, textureHeight: number): void {
    const nextW = Math.max(1, Math.floor(textureWidth));
    const nextH = Math.max(1, Math.floor(textureHeight));
    if (nextW === this._textureWidth && nextH === this._textureHeight) {
      return;
    }
    this._textureWidth = nextW;
    this._textureHeight = nextH;
    this.releaseAll();
  }

  getTile(sx: number, sy: number): SparseScratchTile | null {
    return this.tiles.get(getSparseTileKey(sx, sy))?.tile ?? null;
  }

  getTileRef(sx: number, sy: number): SparseScratchTileRef | null {
    return this.tiles.get(getSparseTileKey(sx, sy))?.ref ?? null;
  }

  getTileAtTexelCoords(sx: number, sy: number): SparseScratchTileRef | null {
    return this.getTileRef(sx, sy);
  }

  hasTileForTexelCoords(sx: number, sy: number): boolean {
    return this.tiles.has(getSparseTileKey(sx, sy));
  }

  getTileForDocTile(
    docTileOriginX: number,
    docTileOriginY: number,
    renderScale: number
  ): SparseScratchTileRef | null {
    const safeScale = renderScale > 0 && Number.isFinite(renderScale) ? renderScale : 1.0;
    const clampedTexX = Math.min(
      Math.floor(docTileOriginX * safeScale),
      Math.max(0, this._textureWidth - 1)
    );
    const clampedTexY = Math.min(
      Math.floor(docTileOriginY * safeScale),
      Math.max(0, this._textureHeight - 1)
    );
    const sx = Math.floor(clampedTexX / this.tileSize);
    const sy = Math.floor(clampedTexY / this.tileSize);
    return this.getTileRef(sx, sy);
  }

  getOrAllocateTile(sx: number, sy: number, encoder?: GPUCommandEncoder): SparseScratchTile {
    const key = getSparseTileKey(sx, sy);
    const existing = this.tiles.get(key);
    if (existing) {
      return existing.tile;
    }
    const tile = this.pool.acquireTile(encoder);
    const ref: SparseScratchTileRef = {
      texture: tile.texture,
      view: tile.view,
      originX: sx * this.tileSize,
      originY: sy * this.tileSize,
    };
    this.tiles.set(key, { sx, sy, tile, ref });
    this._version += 1;
    return tile;
  }

  hasAnyTiles(): boolean {
    return this.tiles.size > 0;
  }

  getTileCount(): number {
    return this.tiles.size;
  }

  forEachTile(fn: (sx: number, sy: number, tile: SparseScratchTile) => void): void {
    for (const entry of this.tiles.values()) {
      fn(entry.sx, entry.sy, entry.tile);
    }
  }

  /**
   * O(1) stroke clear: returns all active tiles to the shared pool with zero GPU clear passes.
   */
  releaseAll(): void {
    if (this.tiles.size === 0) {
      return;
    }
    const released: SparseScratchTile[] = [];
    for (const entry of this.tiles.values()) {
      released.push(entry.tile);
    }
    this.tiles.clear();
    this._version += 1;
    this.pool.releaseTiles(released);
  }

  destroy(): void {
    this.releaseAll();
    this.pool.unregisterPlane(this);
  }
}
