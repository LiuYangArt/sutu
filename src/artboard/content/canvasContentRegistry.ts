import type { CanvasSnapshot } from '@/artboard/content/snapshotCodec';

/**
 * The single in-memory copy of every canvas of the open board, with persisted versions.
 *
 * Rules (plan §4):
 * - content is append-only: every commit gets a new version from one global counter;
 * - an item is dirty for a target when `version > persisted[target]`;
 * - saves only move `persisted[target]` forward (`markPersisted`);
 * - only load operations replace the whole content (`loadBoard`);
 * - a snapshot is unloaded only after the workspace holds its version (`evictClean`).
 *
 * Kept out of zustand on purpose: snapshots are large and a stale `set()` could swap them
 * for an older reference.
 */
export type PersistTarget = 'workspace' | 'sutu';

export const PERSIST_TARGETS: readonly PersistTarget[] = ['workspace', 'sutu'];

export type PersistedVersions = Readonly<Record<PersistTarget, number>>;

export interface CanvasContentEntry {
  readonly itemId: string;
  readonly version: number;
  /** null: unloaded; read it back from the workspace (it holds `version`). */
  readonly snapshot: CanvasSnapshot | null;
  readonly persisted: PersistedVersions;
}

export interface BoardMetaEntry {
  /** Version of the board document (items, transforms, viewport, added/removed canvases). */
  readonly version: number;
  readonly persisted: PersistedVersions;
}

export interface CanvasTombstone {
  readonly itemId: string;
  /** Workspace object to delete, or null when the canvas never reached the workspace. */
  readonly workspaceObjectId: string | null;
  readonly version: number;
}

export interface LoadedCanvasContent {
  readonly itemId: string;
  readonly snapshot: CanvasSnapshot | null;
  readonly version: number;
  readonly persisted: PersistedVersions;
}

export interface LoadedBoardContent {
  readonly boardId: string;
  readonly boardMeta: BoardMetaEntry;
  readonly items: readonly LoadedCanvasContent[];
}

export interface DirtyCanvas {
  readonly itemId: string;
  readonly version: number;
  /** null when unloaded; only possible for the `sutu` target (workspace holds it). */
  readonly snapshot: CanvasSnapshot | null;
}

export interface DirtySet {
  readonly target: PersistTarget;
  /** Identifies the loaded board; `markPersisted` ignores results from an older load. */
  readonly epoch: number;
  readonly boardId: string;
  /** Board document version to write, or null when the board document is clean. */
  readonly boardVersion: number | null;
  readonly items: readonly DirtyCanvas[];
  /** Workspace target only: canvases whose stored object must be deleted. */
  readonly tombstones: readonly CanvasTombstone[];
}

export interface WrittenVersions {
  readonly epoch: number;
  readonly boardVersion: number | null;
  readonly items: ReadonlyArray<Pick<DirtyCanvas, 'itemId' | 'version'>>;
  readonly tombstones: ReadonlyArray<Pick<CanvasTombstone, 'itemId' | 'version'>>;
}

export interface CanvasContentRegistry {
  /** Load operations only: replace the whole content. Starts a new epoch. */
  loadBoard(content: LoadedBoardContent): void;
  /** Store a new snapshot for a canvas (new or existing) and return its version. */
  commitSnapshot(itemId: string, snapshot: CanvasSnapshot): number;
  /** Put back a snapshot read from the workspace for an unloaded entry. Keeps the version. */
  restoreUnloadedSnapshot(itemId: string, version: number, snapshot: CanvasSnapshot): boolean;
  bumpBoardMeta(): number;
  removeItem(itemId: string, workspaceObjectId: string | null): void;
  get(itemId: string): CanvasContentEntry | null;
  getBoardMeta(): BoardMetaEntry;
  getBoardId(): string | null;
  getEpoch(): number;
  listEntries(): CanvasContentEntry[];
  isDirty(target: PersistTarget): boolean;
  collectDirty(target: PersistTarget): DirtySet;
  markPersisted(target: PersistTarget, written: WrittenVersions): void;
  /** Treat every canvas and the board as never written to `target` (new `.sutu` path). */
  resetPersisted(target: PersistTarget): void;
  /** Unload the oldest clean snapshots, keeping at most `keep` loaded. */
  evictClean(keep: number): void;
  subscribe(listener: () => void): () => void;
}

interface MutableEntry {
  itemId: string;
  version: number;
  snapshot: CanvasSnapshot | null;
  persisted: Record<PersistTarget, number>;
  lastUsed: number;
}

const ZERO_PERSISTED: PersistedVersions = Object.freeze({ workspace: 0, sutu: 0 });

function freezeEntry(entry: MutableEntry): CanvasContentEntry {
  return Object.freeze({
    itemId: entry.itemId,
    version: entry.version,
    snapshot: entry.snapshot,
    persisted: Object.freeze({ ...entry.persisted }),
  });
}

export function createCanvasContentRegistry(): CanvasContentRegistry {
  let boardId: string | null = null;
  let epoch = 0;
  let nextVersion = 1;
  let useCounter = 0;
  const entries = new Map<string, MutableEntry>();
  const tombstones = new Map<string, CanvasTombstone>();
  let boardMeta: { version: number; persisted: Record<PersistTarget, number> } = {
    version: 0,
    persisted: { ...ZERO_PERSISTED },
  };
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const allocateVersion = (): number => nextVersion++;
  const touch = (entry: MutableEntry): void => {
    useCounter += 1;
    entry.lastUsed = useCounter;
  };

  const raiseCounterAbove = (version: number): void => {
    if (version >= nextVersion) nextVersion = version + 1;
  };

  return {
    loadBoard(content) {
      entries.clear();
      tombstones.clear();
      boardId = content.boardId;
      epoch += 1;
      boardMeta = {
        version: content.boardMeta.version,
        persisted: { ...content.boardMeta.persisted },
      };
      raiseCounterAbove(content.boardMeta.version);
      for (const item of content.items) {
        if (item.snapshot === null && item.persisted.workspace < item.version) {
          throw new Error(
            `[artboard] Canvas ${item.itemId} is unloaded but the workspace lacks version ${item.version}`
          );
        }
        raiseCounterAbove(item.version);
        const entry: MutableEntry = {
          itemId: item.itemId,
          version: item.version,
          snapshot: item.snapshot,
          persisted: { ...item.persisted },
          lastUsed: 0,
        };
        touch(entry);
        entries.set(item.itemId, entry);
      }
      notify();
    },

    commitSnapshot(itemId, snapshot) {
      const version = allocateVersion();
      const existing = entries.get(itemId);
      const entry: MutableEntry = existing ?? {
        itemId,
        version,
        snapshot,
        persisted: { ...ZERO_PERSISTED },
        lastUsed: 0,
      };
      entry.version = version;
      entry.snapshot = snapshot;
      touch(entry);
      entries.set(itemId, entry);
      tombstones.delete(itemId);
      notify();
      return version;
    },

    restoreUnloadedSnapshot(itemId, version, snapshot) {
      const entry = entries.get(itemId);
      if (!entry || entry.version !== version || entry.snapshot !== null) return false;
      entry.snapshot = snapshot;
      touch(entry);
      notify();
      return true;
    },

    bumpBoardMeta() {
      boardMeta = { ...boardMeta, version: allocateVersion() };
      notify();
      return boardMeta.version;
    },

    removeItem(itemId, workspaceObjectId) {
      const entry = entries.get(itemId);
      entries.delete(itemId);
      const wasStored = entry ? entry.persisted.workspace > 0 : workspaceObjectId !== null;
      if (wasStored && workspaceObjectId !== null) {
        tombstones.set(itemId, { itemId, workspaceObjectId, version: allocateVersion() });
      }
      notify();
    },

    get(itemId) {
      const entry = entries.get(itemId);
      if (!entry) return null;
      touch(entry);
      return freezeEntry(entry);
    },

    getBoardMeta() {
      return Object.freeze({
        version: boardMeta.version,
        persisted: Object.freeze({ ...boardMeta.persisted }),
      });
    },

    getBoardId() {
      return boardId;
    },

    getEpoch() {
      return epoch;
    },

    listEntries() {
      return [...entries.values()].map(freezeEntry);
    },

    isDirty(target) {
      if (boardMeta.version > boardMeta.persisted[target]) return true;
      if (target === 'workspace' && tombstones.size > 0) return true;
      for (const entry of entries.values()) {
        if (entry.version > entry.persisted[target]) return true;
      }
      return false;
    },

    collectDirty(target) {
      if (boardId === null) throw new Error('[artboard] No board is loaded');
      const items: DirtyCanvas[] = [];
      for (const entry of entries.values()) {
        if (entry.version <= entry.persisted[target]) continue;
        if (entry.snapshot === null && target === 'workspace') {
          throw new Error(`[artboard] Dirty canvas ${entry.itemId} was unloaded before saving`);
        }
        items.push({ itemId: entry.itemId, version: entry.version, snapshot: entry.snapshot });
      }
      return {
        target,
        epoch,
        boardId,
        boardVersion: boardMeta.version > boardMeta.persisted[target] ? boardMeta.version : null,
        items,
        tombstones: target === 'workspace' ? [...tombstones.values()] : [],
      };
    },

    markPersisted(target, written) {
      if (written.epoch !== epoch) return;
      if (written.boardVersion !== null) {
        boardMeta = {
          ...boardMeta,
          persisted: {
            ...boardMeta.persisted,
            [target]: Math.max(boardMeta.persisted[target], written.boardVersion),
          },
        };
      }
      for (const item of written.items) {
        const entry = entries.get(item.itemId);
        if (!entry) continue;
        entry.persisted[target] = Math.max(entry.persisted[target], item.version);
      }
      if (target === 'workspace') {
        for (const tombstone of written.tombstones) {
          if (tombstones.get(tombstone.itemId)?.version === tombstone.version) {
            tombstones.delete(tombstone.itemId);
          }
        }
      }
      notify();
    },

    resetPersisted(target) {
      boardMeta = { ...boardMeta, persisted: { ...boardMeta.persisted, [target]: 0 } };
      for (const entry of entries.values()) entry.persisted[target] = 0;
      notify();
    },

    evictClean(keep) {
      const loaded = [...entries.values()]
        .filter((entry) => entry.snapshot !== null)
        .sort((left, right) => right.lastUsed - left.lastUsed);
      let changed = false;
      for (const entry of loaded.slice(Math.max(0, keep))) {
        if (entry.persisted.workspace < entry.version) continue;
        entry.snapshot = null;
        changed = true;
      }
      if (changed) notify();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The registry of the running app. */
export const canvasContentRegistry: CanvasContentRegistry = createCanvasContentRegistry();
