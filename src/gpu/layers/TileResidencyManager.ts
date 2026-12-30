export interface TileResidencyEntry {
  key: string;
  bytes: number;
  lastUsed: number;
  lastUsedSeq: number;
  pinned: boolean;
  onEvict: () => void;
}

export class TileResidencyManager {
  private maxBytes: number;
  private usedBytes: number = 0;
  private entries: Map<string, TileResidencyEntry> = new Map();
  private pinnedKeys: Set<string> = new Set();
  private evictionCount: number = 0;
  private pinnedSkipCount: number = 0;
  private accessSeq: number = 0;

  constructor(maxBytes: number = Number.POSITIVE_INFINITY) {
    this.maxBytes = maxBytes;
  }

  setBudgetBytes(maxBytes: number): void {
    this.maxBytes = Math.max(0, maxBytes);
    this.evictIfNeeded();
  }

  getBudgetBytes(): number {
    return this.maxBytes;
  }

  getUsedBytes(): number {
    return this.usedBytes;
  }

  setPinned(key: string, pinned: boolean): void {
    if (pinned) {
      this.pinnedKeys.add(key);
      const entry = this.entries.get(key);
      if (entry) {
        entry.pinned = true;
      }
      return;
    }

    this.pinnedKeys.delete(key);
    const entry = this.entries.get(key);
    if (entry) {
      entry.pinned = false;
    }
    this.evictIfNeeded();
  }

  isPinned(key: string): boolean {
    return this.pinnedKeys.has(key);
  }

  getPinnedCount(): number {
    return this.pinnedKeys.size;
  }

  getPinnedSkipCount(): number {
    return this.pinnedSkipCount;
  }

  registerTile(key: string, bytes: number, onEvict: () => void): void {
    const existing = this.entries.get(key);
    if (existing) {
      existing.lastUsed = performance.now();
      existing.lastUsedSeq = ++this.accessSeq;
      existing.pinned = this.pinnedKeys.has(key);
      return;
    }

    const entry: TileResidencyEntry = {
      key,
      bytes,
      lastUsed: performance.now(),
      lastUsedSeq: ++this.accessSeq,
      pinned: this.pinnedKeys.has(key),
      onEvict,
    };

    this.entries.set(key, entry);
    this.usedBytes += bytes;
    this.evictIfNeeded(key);
  }

  touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.lastUsed = performance.now();
    entry.lastUsedSeq = ++this.accessSeq;
  }

  release(key: string): void {
    this.pinnedKeys.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.usedBytes = Math.max(0, this.usedBytes - entry.bytes);
  }

  releaseByPrefix(prefix: string): void {
    for (const key of Array.from(this.pinnedKeys)) {
      if (key.startsWith(prefix)) {
        this.pinnedKeys.delete(key);
      }
    }
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (!key.startsWith(prefix)) continue;
      this.entries.delete(key);
      this.usedBytes = Math.max(0, this.usedBytes - entry.bytes);
    }
  }

  unpinByPrefix(prefix: string): void {
    let changed = false;
    for (const key of Array.from(this.pinnedKeys)) {
      if (!key.startsWith(prefix)) continue;
      this.pinnedKeys.delete(key);
      const entry = this.entries.get(key);
      if (entry) {
        entry.pinned = false;
      }
      changed = true;
    }
    if (changed) {
      this.evictIfNeeded();
    }
  }

  clear(): void {
    this.entries.clear();
    this.pinnedKeys.clear();
    this.usedBytes = 0;
    this.evictionCount = 0;
    this.pinnedSkipCount = 0;
    this.accessSeq = 0;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  getEntryCount(): number {
    return this.entries.size;
  }

  getEvictionCount(): number {
    return this.evictionCount;
  }

  resetEvictionCount(): void {
    this.evictionCount = 0;
    this.pinnedSkipCount = 0;
  }

  private evictIfNeeded(protectedKey?: string): void {
    if (this.usedBytes <= this.maxBytes) return;

    const entries = Array.from(this.entries.values()).sort(
      (a, b) => a.lastUsed - b.lastUsed || a.lastUsedSeq - b.lastUsedSeq
    );
    for (const entry of entries) {
      if (this.usedBytes <= this.maxBytes) break;
      if (protectedKey && entry.key === protectedKey) continue;
      if (entry.pinned || this.pinnedKeys.has(entry.key)) {
        this.pinnedSkipCount += 1;
        continue;
      }
      this.entries.delete(entry.key);
      this.usedBytes = Math.max(0, this.usedBytes - entry.bytes);
      this.evictionCount += 1;
      entry.onEvict();
    }
  }
}
