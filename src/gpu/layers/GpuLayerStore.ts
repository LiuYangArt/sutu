import { TileResidencyManager } from './TileResidencyManager';
import { alignTo } from '../utils/textureCopyRect';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';

export interface TileCoord {
  x: number;
  y: number;
}

export interface TileRect {
  originX: number;
  originY: number;
  width: number;
  height: number;
}

export interface TileHandle {
  key: string;
  coord: TileCoord;
  texture: GPUTexture;
  view: GPUTextureView;
}

export function getLayerTileResidencyKey(layerId: string, coord: TileCoord): string {
  return `${layerId}:${coord.x}_${coord.y}`;
}

export function getLayerTileResidencyKeyFromTileKey(layerId: string, tileKey: string): string {
  return `${layerId}:${tileKey}`;
}

function parseTileKeyCoord(tileKey: string): TileCoord | null {
  const sepIndex = tileKey.indexOf('_');
  if (sepIndex <= 0 || sepIndex >= tileKey.length - 1) return null;
  const x = Number.parseInt(tileKey.slice(0, sepIndex), 10);
  const y = Number.parseInt(tileKey.slice(sepIndex + 1), 10);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

const BYTES_PER_PIXEL: Partial<Record<GPUTextureFormat, number>> = {
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  bgra8unorm: 4,
  rgba16float: 8,
  rgba32float: 16,
};

export class GpuLayerStore {
  private device: GPUDevice;
  private layers: Map<string, Map<string, TileHandle>> = new Map();
  private evictedCleanTiles: Map<string, Set<string>> = new Map();
  private residency: TileResidencyManager;
  private _tileSize: number;
  private _format: GPUTextureFormat;
  private _width: number;
  private _height: number;

  constructor(args: {
    device: GPUDevice;
    tileSize: number;
    format: GPUTextureFormat;
    width: number;
    height: number;
    residency: TileResidencyManager;
  }) {
    this.device = args.device;
    this._tileSize = args.tileSize;
    this._format = args.format;
    this._width = args.width;
    this._height = args.height;
    this.residency = args.residency;
  }

  get tileSize(): number {
    return this._tileSize;
  }

  get format(): GPUTextureFormat {
    return this._format;
  }

  get width(): number {
    return this._width;
  }

  get height(): number {
    return this._height;
  }

  resize(width: number, height: number): void {
    if (this._width === width && this._height === height) return;
    this._width = width;
    this._height = height;
    this.evictedCleanTiles.clear();
  }

  clear(): void {
    const texturesToDestroy: GPUTexture[] = [];
    for (const layer of this.layers.values()) {
      for (const handle of layer.values()) {
        texturesToDestroy.push(handle.texture);
      }
    }
    this.layers.clear();
    this.evictedCleanTiles.clear();
    this.residency.clear();
    deferGpuResourceDestroy(this.device, ...texturesToDestroy);
  }

  ensureLayer(layerId: string): Map<string, TileHandle> {
    let layer = this.layers.get(layerId);
    if (!layer) {
      layer = new Map();
      this.layers.set(layerId, layer);
    }
    return layer;
  }

  removeLayer(layerId: string): void {
    const layer = this.layers.get(layerId);
    const texturesToDestroy: GPUTexture[] = [];
    if (layer) {
      for (const handle of layer.values()) {
        this.residency.release(getLayerTileResidencyKeyFromTileKey(layerId, handle.key));
        texturesToDestroy.push(handle.texture);
      }
      this.layers.delete(layerId);
    }
    this.residency.releaseByPrefix(`${layerId}:`);
    this.evictedCleanTiles.delete(layerId);
    deferGpuResourceDestroy(this.device, ...texturesToDestroy);
  }

  setTilePinned(layerId: string, coord: TileCoord, pinned: boolean): void {
    this.residency.setPinned(getLayerTileResidencyKey(layerId, coord), pinned);
  }

  setTilesPinned(layerId: string, coords: readonly TileCoord[], pinned: boolean): void {
    for (const coord of coords) {
      this.residency.setPinned(getLayerTileResidencyKey(layerId, coord), pinned);
    }
  }

  isTilePinned(layerId: string, coord: TileCoord): boolean {
    return this.residency.isPinned(getLayerTileResidencyKey(layerId, coord));
  }

  unpinLayer(layerId: string): void {
    this.residency.unpinByPrefix(`${layerId}:`);
  }

  isTileEvictedClean(layerId: string, coord: TileCoord): boolean {
    return this.evictedCleanTiles.get(layerId)?.has(this.getTileKey(coord)) ?? false;
  }

  listEvictedCleanTiles(layerId: string): TileCoord[] {
    const keys = this.evictedCleanTiles.get(layerId);
    if (!keys || keys.size === 0) return [];
    const coords: TileCoord[] = [];
    for (const key of keys) {
      const parsed = parseTileKeyCoord(key);
      if (parsed) coords.push(parsed);
    }
    return coords;
  }

  getEvictedCleanTileCount(layerId?: string): number {
    if (layerId !== undefined) {
      return this.evictedCleanTiles.get(layerId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.evictedCleanTiles.values()) {
      total += set.size;
    }
    return total;
  }

  getTile(layerId: string, coord: TileCoord): TileHandle | null {
    const layer = this.layers.get(layerId);
    if (!layer) return null;
    const key = this.getTileKey(coord);
    const handle = layer.get(key) ?? null;
    if (handle) {
      this.residency.touch(getLayerTileResidencyKeyFromTileKey(layerId, key));
    }
    return handle;
  }

  ensureTileResident(
    layerId: string,
    coord: TileCoord,
    canvas?: HTMLCanvasElement | null
  ): TileHandle | null {
    const existing = this.getTile(layerId, coord);
    if (existing) return existing;
    if (!canvas || !this.isTileEvictedClean(layerId, coord)) {
      return null;
    }
    this.uploadTileFromCanvas(layerId, coord, canvas);
    return this.getTile(layerId, coord);
  }

  ensureEvictedTilesResident(
    layerId: string,
    canvas?: HTMLCanvasElement | null,
    coords?: readonly TileCoord[]
  ): number {
    if (!canvas) return 0;
    const targets = coords ?? this.listEvictedCleanTiles(layerId);
    let restored = 0;
    for (const coord of targets) {
      if (this.getTile(layerId, coord)) continue;
      if (!this.isTileEvictedClean(layerId, coord)) continue;
      this.uploadTileFromCanvas(layerId, coord, canvas);
      restored += 1;
    }
    return restored;
  }

  getOrCreateTile(layerId: string, coord: TileCoord): TileHandle {
    const layer = this.ensureLayer(layerId);
    const key = this.getTileKey(coord);
    const residencyKey = getLayerTileResidencyKeyFromTileKey(layerId, key);
    const existing = layer.get(key);
    if (existing) {
      this.residency.touch(residencyKey);
      return existing;
    }

    this.clearEvictedCleanTile(layerId, key);
    const texture = this.createTileTexture();
    const view = texture.createView();
    const handle: TileHandle = { key, coord, texture, view };

    layer.set(key, handle);
    this.residency.registerTile(residencyKey, this.estimateTileBytes(), () => {
      const currentLayer = this.layers.get(layerId);
      if (currentLayer?.get(key) === handle) {
        currentLayer.delete(key);
        this.markTileEvictedClean(layerId, key);
      }
      deferGpuResourceDestroy(this.device, texture);
    });

    return handle;
  }

  setTile(layerId: string, handle: TileHandle): void {
    const layer = this.ensureLayer(layerId);
    this.clearEvictedCleanTile(layerId, handle.key);
    layer.set(handle.key, handle);
    this.residency.touch(getLayerTileResidencyKeyFromTileKey(layerId, handle.key));
  }

  listTiles(layerId: string): TileHandle[] {
    const layer = this.layers.get(layerId);
    if (!layer) return [];
    return Array.from(layer.values());
  }

  getTileRect(coord: TileCoord): TileRect {
    const originX = coord.x * this._tileSize;
    const originY = coord.y * this._tileSize;
    const width = Math.min(this._tileSize, Math.max(0, this._width - originX));
    const height = Math.min(this._tileSize, Math.max(0, this._height - originY));
    return { originX, originY, width, height };
  }

  uploadLayerFromCanvas(layerId: string, canvas: HTMLCanvasElement): void {
    this.evictedCleanTiles.delete(layerId);
    const tilesX = Math.ceil(this._width / this._tileSize);
    const tilesY = Math.ceil(this._height / this._tileSize);
    for (let ty = 0; ty < tilesY; ty += 1) {
      for (let tx = 0; tx < tilesX; tx += 1) {
        this.uploadTileFromCanvas(layerId, { x: tx, y: ty }, canvas);
      }
    }
  }

  uploadTilesFromCanvas(
    layerId: string,
    canvas: HTMLCanvasElement,
    tiles: TileCoord[],
    options: { onlyMissing?: boolean } = {}
  ): void {
    for (const coord of tiles) {
      if (options.onlyMissing && this.getTile(layerId, coord)) continue;
      this.uploadTileFromCanvas(layerId, coord, canvas);
    }
  }

  uploadTileFromCanvas(layerId: string, coord: TileCoord, canvas: HTMLCanvasElement): void {
    const rect = this.getTileRect(coord);
    if (rect.width <= 0 || rect.height <= 0) return;

    const tileKey = this.getTileKey(coord);
    this.clearEvictedCleanTile(layerId, tileKey);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      const handle = this.getOrCreateTile(layerId, coord);
      this.device.queue.copyExternalImageToTexture(
        {
          source: canvas,
          origin: { x: rect.originX, y: rect.originY },
        },
        { texture: handle.texture },
        { width: rect.width, height: rect.height }
      );
      return;
    }

    const image = ctx.getImageData(rect.originX, rect.originY, rect.width, rect.height);
    if (this.isTransparentImageData(image.data)) {
      this.releaseTile(layerId, tileKey);
      return;
    }

    const handle = this.getOrCreateTile(layerId, coord);
    const { upload, bytesPerRow } = this.createUploadBuffer(image.data, rect.width, rect.height);

    this.device.queue.writeTexture(
      { texture: handle.texture },
      upload,
      { bytesPerRow, rowsPerImage: rect.height },
      { width: rect.width, height: rect.height }
    );
  }

  private isTransparentImageData(data: Uint8ClampedArray): boolean {
    if (data.byteLength >= 4 && (data.byteOffset & 3) === 0 && (data.byteLength & 3) === 0) {
      const words = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2);
      for (let i = 0; i < words.length; i += 1) {
        if (words[i] !== 0) return false;
      }
      return true;
    }
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 0) return false;
    }
    return true;
  }

  private releaseTile(layerId: string, tileKey: string): void {
    const layer = this.layers.get(layerId);
    if (!layer) return;
    const existing = layer.get(tileKey);
    if (!existing) return;
    layer.delete(tileKey);
    this.residency.release(getLayerTileResidencyKeyFromTileKey(layerId, tileKey));
    deferGpuResourceDestroy(this.device, existing.texture);
  }

  private markTileEvictedClean(layerId: string, tileKey: string): void {
    let evicted = this.evictedCleanTiles.get(layerId);
    if (!evicted) {
      evicted = new Set<string>();
      this.evictedCleanTiles.set(layerId, evicted);
    }
    evicted.add(tileKey);
  }

  private clearEvictedCleanTile(layerId: string, tileKey: string): void {
    const evicted = this.evictedCleanTiles.get(layerId);
    if (!evicted) return;
    evicted.delete(tileKey);
    if (evicted.size === 0) {
      this.evictedCleanTiles.delete(layerId);
    }
  }

  private createUploadBuffer(
    source: Uint8ClampedArray,
    width: number,
    height: number
  ): { upload: Uint8Array<ArrayBuffer>; bytesPerRow: number } {
    const rowBytes = width * 4;
    const bytesPerRow = alignTo(rowBytes, 256);
    if (bytesPerRow === rowBytes) {
      const upload = new Uint8Array(new ArrayBuffer(source.length));
      upload.set(source);
      return { upload, bytesPerRow };
    }

    const upload = new Uint8Array(new ArrayBuffer(bytesPerRow * height));
    for (let y = 0; y < height; y += 1) {
      const srcStart = y * rowBytes;
      const dstStart = y * bytesPerRow;
      upload.set(source.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
    return { upload, bytesPerRow };
  }

  private getTileKey(coord: TileCoord): string {
    return `${coord.x}_${coord.y}`;
  }

  private estimateTileBytes(): number {
    const bpp = BYTES_PER_PIXEL[this._format] ?? 4;
    return this._tileSize * this._tileSize * bpp;
  }

  private createTileTexture(): GPUTexture {
    return this.device.createTexture({
      label: 'Layer Tile',
      size: [this._tileSize, this._tileSize],
      format: this._format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    });
  }
}
