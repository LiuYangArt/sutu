import { transformPixelsChanged } from './gpuTransformHistory';
import type { Rect } from '@/utils/strokeBuffer';
import type { TileCoord } from './GpuLayerStore';

export type GpuStrokeHistorySnapshotMode = 'gpu' | 'cpu';
export type GpuStrokeHistoryDirection = 'undo' | 'redo';

export interface GpuStrokeHistoryTileApplyItem {
  coord: TileCoord;
  texture: GPUTexture | null;
}

export interface GpuStrokeHistoryTileSnapshotItem {
  coord: TileCoord;
  texture: GPUTexture | null;
  owned?: boolean;
}

export interface GpuStrokeHistoryTileSnapshot {
  layerId: string;
  tiles: GpuStrokeHistoryTileSnapshotItem[];
  dirtyRect?: Rect;
}

export interface GpuStrokeHistoryApplyPayload {
  entryId: string;
  layerId: string;
  direction: GpuStrokeHistoryDirection;
  tiles: GpuStrokeHistoryTileApplyItem[];
}

export interface GpuStrokeHistoryStats {
  budgetBytes: number;
  usedBytes: number;
  entryCount: number;
  activeStrokeCount: number;
  fallbackCount: number;
  captureBeforeCount: number;
  captureAfterCount: number;
  applyCount: number;
  lastFallbackAtMs: number | null;
  lastApplyAtMs: number | null;
}

interface StrokeTileSnapshotPair {
  coord: TileCoord;
  beforeTexture: GPUTexture | null;
  afterTexture: GPUTexture | null;
  beforeCaptured: boolean;
  afterCaptured: boolean;
}

interface MutableGpuStrokeHistoryTileSnapshotItem {
  coord: TileCoord;
  texture: GPUTexture | null;
  owned?: boolean;
}

interface ActiveStrokeEntry {
  entryId: string;
  layerId: string;
  mode: GpuStrokeHistorySnapshotMode;
  createdAtMs: number;
  tiles: Map<string, StrokeTileSnapshotPair>;
}

interface CommittedStrokeEntry {
  entryId: string;
  layerId: string;
  createdAtMs: number;
  tiles: Map<string, StrokeTileSnapshotPair>;
}

interface GpuStrokeHistoryStoreOptions {
  device: GPUDevice;
  tileSize: number;
  layerFormat: GPUTextureFormat;
  budgetBytes: number;
}

export interface GpuStrokeHistoryBeginOptions {
  forceCpu?: boolean;
  expectedBytes?: number;
}

const FORMAT_BYTES_PER_PIXEL: Partial<Record<GPUTextureFormat, number>> = {
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  bgra8unorm: 4,
  rgba16float: 8,
  rgba32float: 16,
};

function coordKey(coord: TileCoord): string {
  return `${coord.x},${coord.y}`;
}

export class GpuStrokeHistoryStore {
  private device: GPUDevice;
  private tileSize: number;
  private layerFormat: GPUTextureFormat;
  private budgetBytes: number;
  private usedBytes = 0;
  private bytesPerTileSnapshot: number;

  private activeStrokes = new Map<string, ActiveStrokeEntry>();
  private committedEntries = new Map<string, CommittedStrokeEntry>();

  private fallbackCount = 0;
  private captureBeforeCount = 0;
  private captureAfterCount = 0;
  private applyCount = 0;
  private lastFallbackAtMs: number | null = null;
  private lastApplyAtMs: number | null = null;

  hasActiveStroke(entryId: string, layerId?: string): boolean {
    const entry = this.activeStrokes.get(entryId);
    if (!entry) return false;
    return layerId === undefined || entry.layerId === layerId;
  }

  constructor(options: GpuStrokeHistoryStoreOptions) {
    this.device = options.device;
    this.tileSize = options.tileSize;
    this.layerFormat = options.layerFormat;
    this.budgetBytes = Math.max(0, Math.floor(options.budgetBytes));
    const bytesPerPixel = FORMAT_BYTES_PER_PIXEL[this.layerFormat] ?? 4;
    this.bytesPerTileSnapshot = this.tileSize * this.tileSize * bytesPerPixel;
  }

  setBudgetBytes(nextBudgetBytes: number): void {
    this.budgetBytes = Math.max(0, Math.floor(nextBudgetBytes));
  }

  getBudgetBytes(): number {
    return this.budgetBytes;
  }

  getUsedBytes(): number {
    return this.usedBytes;
  }

  getBytesPerTileSnapshot(): number {
    return this.bytesPerTileSnapshot;
  }

  recordFallback(): void {
    this.fallbackCount += 1;
    this.lastFallbackAtMs = performance.now();
  }

  evictOldestCommittedUntilFits(expectedBytes: number): string[] {
    const requiredBytes = Math.max(0, Math.floor(expectedBytes));
    const evictedEntryIds: string[] = [];
    while (requiredBytes <= this.budgetBytes && this.usedBytes + requiredBytes > this.budgetBytes) {
      const oldest = this.committedEntries.entries().next().value as
        | [string, CommittedStrokeEntry]
        | undefined;
      if (!oldest) break;
      const [entryId, entry] = oldest;
      this.committedEntries.delete(entryId);
      this.destroyTilePairs(entry.tiles);
      evictedEntryIds.push(entryId);
    }
    return evictedEntryIds;
  }

  beginStroke(
    entryId: string,
    layerId: string,
    options: GpuStrokeHistoryBeginOptions = {}
  ): GpuStrokeHistorySnapshotMode {
    if (this.activeStrokes.has(entryId) || this.committedEntries.has(entryId)) {
      this.discardStroke(entryId);
    }

    const expectedBytes = Math.max(0, Math.floor(options.expectedBytes ?? 0));
    const budgetRejected =
      this.usedBytes >= this.budgetBytes ||
      (expectedBytes > 0 && this.usedBytes + expectedBytes > this.budgetBytes);
    const mode: GpuStrokeHistorySnapshotMode =
      options.forceCpu === true || budgetRejected ? 'cpu' : 'gpu';
    if (mode === 'cpu') {
      this.recordFallback();
      return mode;
    }

    this.activeStrokes.set(entryId, {
      entryId,
      layerId,
      mode,
      createdAtMs: performance.now(),
      tiles: new Map(),
    });
    return mode;
  }

  captureBeforeTile(
    entryId: string,
    encoder: GPUCommandEncoder,
    layerId: string,
    coord: TileCoord,
    sourceTexture: GPUTexture | null
  ): boolean {
    const entry = this.getActiveGpuStroke(entryId, layerId);
    if (!entry) return false;
    const pair = this.getOrCreateTileSnapshotPair(entry, coord);
    if (pair.beforeCaptured) {
      return true;
    }
    pair.beforeCaptured = true;
    if (sourceTexture === null) {
      this.captureBeforeCount += 1;
      return true;
    }

    const snapshotTexture = this.createSnapshotTexture('History Before Snapshot');
    encoder.copyTextureToTexture({ texture: sourceTexture }, { texture: snapshotTexture }, [
      this.tileSize,
      this.tileSize,
      1,
    ]);
    pair.beforeTexture = snapshotTexture;
    this.usedBytes += this.bytesPerTileSnapshot;
    this.captureBeforeCount += 1;
    return true;
  }

  captureAfterTile(
    entryId: string,
    encoder: GPUCommandEncoder,
    layerId: string,
    coord: TileCoord,
    sourceTexture: GPUTexture | null,
    options: { overwrite?: boolean } = {}
  ): boolean {
    const entry = this.getActiveGpuStroke(entryId, layerId);
    if (!entry) return false;
    const pair = this.getOrCreateTileSnapshotPair(entry, coord);
    if (pair.afterCaptured) {
      if (!options.overwrite) return true;
      if (pair.afterTexture) {
        pair.afterTexture.destroy();
        pair.afterTexture = null;
        this.usedBytes = Math.max(0, this.usedBytes - this.bytesPerTileSnapshot);
      }
    }
    pair.afterCaptured = true;
    if (sourceTexture === null) {
      this.captureAfterCount += 1;
      return true;
    }

    const snapshotTexture = this.createSnapshotTexture('History After Snapshot');
    encoder.copyTextureToTexture({ texture: sourceTexture }, { texture: snapshotTexture }, [
      this.tileSize,
      this.tileSize,
      1,
    ]);
    pair.afterTexture = snapshotTexture;
    this.usedBytes += this.bytesPerTileSnapshot;
    this.captureAfterCount += 1;
    return true;
  }

  overwriteCommittedAfterTile(
    entryId: string,
    encoder: GPUCommandEncoder,
    layerId: string,
    coord: TileCoord,
    sourceTexture: GPUTexture | null
  ): boolean {
    const entry = this.committedEntries.get(entryId);
    if (!entry || entry.layerId !== layerId) return false;
    const pair = entry.tiles.get(coordKey(coord));
    if (!pair?.beforeCaptured) return false;
    if (pair.afterTexture) {
      pair.afterTexture.destroy();
      this.usedBytes = Math.max(0, this.usedBytes - this.bytesPerTileSnapshot);
    }
    pair.afterCaptured = true;
    pair.afterTexture = null;
    if (sourceTexture) {
      const snapshotTexture = this.createSnapshotTexture('History Committed After Snapshot');
      encoder.copyTextureToTexture({ texture: sourceTexture }, { texture: snapshotTexture }, [
        this.tileSize,
        this.tileSize,
        1,
      ]);
      pair.afterTexture = snapshotTexture;
      this.usedBytes += this.bytesPerTileSnapshot;
    }
    this.captureAfterCount += 1;
    return true;
  }

  captureBeforeSnapshot(params: {
    entryId: string;
    layerId: string;
    tiles: readonly TileCoord[];
  }): GpuStrokeHistoryTileSnapshot | null {
    const entry = this.getActiveGpuStroke(params.entryId, params.layerId);
    if (!entry || params.tiles.length === 0) return null;

    const snapshotTiles: MutableGpuStrokeHistoryTileSnapshotItem[] = [];
    for (const coord of params.tiles) {
      const pair = entry.tiles.get(coordKey(coord));
      if (!pair?.beforeCaptured) {
        continue;
      }
      if (!pair.beforeTexture) {
        snapshotTiles.push({ coord, texture: null });
        continue;
      }
      snapshotTiles.push({ coord, texture: pair.beforeTexture, owned: false });
    }
    return { layerId: params.layerId, tiles: snapshotTiles };
  }
  captureTileSnapshot(params: {
    encoder: GPUCommandEncoder;
    layerId: string;
    tiles: readonly { coord: TileCoord; texture: GPUTexture | null }[];
    dirtyRect?: Rect;
  }): GpuStrokeHistoryTileSnapshot {
    const snapshotTiles: MutableGpuStrokeHistoryTileSnapshotItem[] = [];
    for (const item of params.tiles) {
      if (!item.texture) {
        snapshotTiles.push({ coord: item.coord, texture: null });
        continue;
      }
      const snapshotTexture = this.createSnapshotTexture('Floating Selection Dest Snapshot');
      params.encoder.copyTextureToTexture({ texture: item.texture }, { texture: snapshotTexture }, [
        this.tileSize,
        this.tileSize,
        1,
      ]);
      this.usedBytes += this.bytesPerTileSnapshot;
      snapshotTiles.push({ coord: item.coord, texture: snapshotTexture });
    }
    return { layerId: params.layerId, tiles: snapshotTiles, dirtyRect: params.dirtyRect };
  }

  destroyTileSnapshot(snapshot: GpuStrokeHistoryTileSnapshot | null | undefined): void {
    if (!snapshot) return;
    for (const item of snapshot.tiles as MutableGpuStrokeHistoryTileSnapshotItem[]) {
      if (!item.texture) continue;
      if (item.owned === false) {
        item.texture = null;
        continue;
      }
      item.texture.destroy();
      item.texture = null;
      this.usedBytes = Math.max(0, this.usedBytes - this.bytesPerTileSnapshot);
    }
    (snapshot.tiles as MutableGpuStrokeHistoryTileSnapshotItem[]).length = 0;
  }

  async verifyTransform(entryId: string, tiles: TileCoord[]): Promise<boolean> {
    const active = this.activeStrokes.get(entryId);
    if (
      !active ||
      active.tiles.size !== tiles.length ||
      !tiles.every((tile) => {
        const pair = active.tiles.get(coordKey(tile));
        return pair?.beforeCaptured && pair.afterCaptured;
      })
    )
      throw new Error('Missing transform tile snapshots');
    return transformPixelsChanged(
      this.device,
      this.buildApplyPayload(active, 'undo').tiles,
      this.buildApplyPayload(active, 'redo').tiles
    );
  }

  finalizeStroke(entryId: string): void {
    const entry = this.activeStrokes.get(entryId);
    if (!entry) return;
    this.activeStrokes.delete(entryId);

    if (entry.mode !== 'gpu' || entry.tiles.size === 0) {
      this.destroyTilePairs(entry.tiles);
      return;
    }

    this.committedEntries.set(entryId, {
      entryId: entry.entryId,
      layerId: entry.layerId,
      createdAtMs: entry.createdAtMs,
      tiles: entry.tiles,
    });
  }

  discardStroke(entryId: string): boolean {
    const activeEntry = this.activeStrokes.get(entryId);
    if (activeEntry) {
      this.activeStrokes.delete(entryId);
      this.destroyTilePairs(activeEntry.tiles);
      return true;
    }
    const committedEntry = this.committedEntries.get(entryId);
    if (!committedEntry) return false;
    this.committedEntries.delete(entryId);
    this.destroyTilePairs(committedEntry.tiles);
    return true;
  }

  apply(
    entryId: string,
    direction: GpuStrokeHistoryDirection
  ): GpuStrokeHistoryApplyPayload | null {
    const entry = this.committedEntries.get(entryId);
    if (!entry) return null;
    const payload = this.buildApplyPayload(entry, direction);
    const missingTileCount = this.countMissingApplySnapshots(entry, direction);
    if (missingTileCount > 0) {
      console.error('[move-diag] GPU history apply rejected due to incomplete tile snapshots', {
        entryId,
        layerId: entry.layerId,
        direction,
        missingTileCount,
        missingTiles: this.describeMissingApplySnapshots(entry, direction),
        tiles: this.describeApplySnapshots(entry),
      });
      return null;
    }
    return payload;
  }

  applyActiveStroke(
    entryId: string,
    direction: GpuStrokeHistoryDirection
  ): GpuStrokeHistoryApplyPayload | null {
    const entry = this.activeStrokes.get(entryId);
    if (!entry || entry.mode !== 'gpu') return null;
    return this.buildApplyPayload(entry, direction);
  }

  pruneExcept(entryIds: Set<string>): number {
    let removed = 0;
    for (const [entryId, entry] of this.committedEntries.entries()) {
      if (entryIds.has(entryId)) continue;
      this.destroyTilePairs(entry.tiles);
      this.committedEntries.delete(entryId);
      removed += 1;
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.activeStrokes.values()) {
      this.destroyTilePairs(entry.tiles);
    }
    this.activeStrokes.clear();

    for (const entry of this.committedEntries.values()) {
      this.destroyTilePairs(entry.tiles);
    }
    this.committedEntries.clear();
    this.usedBytes = 0;
  }

  getStats(): GpuStrokeHistoryStats {
    return {
      budgetBytes: this.budgetBytes,
      usedBytes: this.usedBytes,
      entryCount: this.committedEntries.size,
      activeStrokeCount: this.activeStrokes.size,
      fallbackCount: this.fallbackCount,
      captureBeforeCount: this.captureBeforeCount,
      captureAfterCount: this.captureAfterCount,
      applyCount: this.applyCount,
      lastFallbackAtMs: this.lastFallbackAtMs,
      lastApplyAtMs: this.lastApplyAtMs,
    };
  }

  private createSnapshotTexture(label: string): GPUTexture {
    return this.device.createTexture({
      label,
      size: [this.tileSize, this.tileSize, 1],
      format: this.layerFormat,
      usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
    });
  }

  private buildApplyPayload(
    entry: ActiveStrokeEntry | CommittedStrokeEntry,
    direction: GpuStrokeHistoryDirection
  ): GpuStrokeHistoryApplyPayload {
    const tiles: GpuStrokeHistoryTileApplyItem[] = [];
    for (const pair of entry.tiles.values()) {
      tiles.push({
        coord: pair.coord,
        texture: direction === 'undo' ? pair.beforeTexture : pair.afterTexture,
      });
    }

    this.applyCount += 1;
    this.lastApplyAtMs = performance.now();
    return {
      entryId: entry.entryId,
      layerId: entry.layerId,
      direction,
      tiles,
    };
  }

  private describeApplySnapshots(entry: ActiveStrokeEntry | CommittedStrokeEntry): Array<{
    coord: TileCoord;
    beforeCaptured: boolean;
    afterCaptured: boolean;
    beforeTexture: boolean;
    afterTexture: boolean;
  }> {
    return Array.from(entry.tiles.values()).map((pair) => ({
      coord: pair.coord,
      beforeCaptured: pair.beforeCaptured,
      afterCaptured: pair.afterCaptured,
      beforeTexture: pair.beforeTexture !== null,
      afterTexture: pair.afterTexture !== null,
    }));
  }

  private describeMissingApplySnapshots(
    entry: ActiveStrokeEntry | CommittedStrokeEntry,
    direction: GpuStrokeHistoryDirection
  ): TileCoord[] {
    const missing: TileCoord[] = [];
    for (const pair of entry.tiles.values()) {
      if (direction === 'undo') {
        if (!pair.beforeCaptured) missing.push(pair.coord);
      } else if (!pair.afterCaptured) {
        missing.push(pair.coord);
      }
    }
    return missing;
  }
  private countMissingApplySnapshots(
    entry: ActiveStrokeEntry | CommittedStrokeEntry,
    direction: GpuStrokeHistoryDirection
  ): number {
    let missing = 0;
    for (const pair of entry.tiles.values()) {
      if (direction === 'undo') {
        if (!pair.beforeCaptured) missing += 1;
      } else if (!pair.afterCaptured) {
        missing += 1;
      }
    }
    return missing;
  }

  private getActiveGpuStroke(entryId: string, layerId: string): ActiveStrokeEntry | null {
    const entry = this.activeStrokes.get(entryId);
    if (!entry || entry.mode !== 'gpu' || entry.layerId !== layerId) {
      return null;
    }
    return entry;
  }

  private getOrCreateTileSnapshotPair(
    entry: ActiveStrokeEntry,
    coord: TileCoord
  ): StrokeTileSnapshotPair {
    const key = coordKey(coord);
    const existing = entry.tiles.get(key);
    if (existing) return existing;

    const created: StrokeTileSnapshotPair = {
      coord,
      beforeTexture: null,
      afterTexture: null,
      beforeCaptured: false,
      afterCaptured: false,
    };
    entry.tiles.set(key, created);
    return created;
  }

  private destroyTilePairs(tiles: Map<string, StrokeTileSnapshotPair>): void {
    for (const pair of tiles.values()) {
      if (pair.beforeTexture) {
        pair.beforeTexture.destroy();
        pair.beforeTexture = null;
        this.usedBytes = Math.max(0, this.usedBytes - this.bytesPerTileSnapshot);
      }
      if (pair.afterTexture) {
        pair.afterTexture.destroy();
        pair.afterTexture = null;
        this.usedBytes = Math.max(0, this.usedBytes - this.bytesPerTileSnapshot);
      }
    }
    tiles.clear();
  }
}
