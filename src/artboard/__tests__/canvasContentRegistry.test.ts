import { describe, expect, it, vi } from 'vitest';
import {
  createCanvasContentRegistry,
  type CanvasContentRegistry,
} from '@/artboard/content/canvasContentRegistry';
import { normalizeSnapshot, type CanvasSnapshot } from '@/artboard/content/snapshotCodec';

function snapshot(tag: number): CanvasSnapshot {
  return normalizeSnapshot(
    {
      width: 8,
      height: 8,
      dpi: 72,
      layers: [
        {
          id: 'layer-1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 1,
          blendMode: 'normal',
          offsetX: 0,
          offsetY: 0,
          layerPngBytes: [tag],
        },
      ],
    },
    'stored'
  );
}

function loadEmptyBoard(): CanvasContentRegistry {
  const registry = createCanvasContentRegistry();
  registry.loadBoard({
    boardId: 'board-1',
    boardMeta: { version: 0, persisted: { workspace: 0, sutu: 0 } },
    items: [],
  });
  return registry;
}

function markItems(
  registry: CanvasContentRegistry,
  target: 'workspace' | 'sutu',
  items: Array<{ itemId: string; version: number }>
): void {
  registry.markPersisted(target, {
    epoch: registry.getEpoch(),
    boardVersion: null,
    items,
    tombstones: [],
  });
}

describe('canvasContentRegistry', () => {
  it('gives every commit a new, increasing version', () => {
    const registry = loadEmptyBoard();
    const first = registry.commitSnapshot('a', snapshot(1));
    const second = registry.commitSnapshot('b', snapshot(2));
    const third = registry.commitSnapshot('a', snapshot(3));
    const meta = registry.bumpBoardMeta();

    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(third);
    expect(third).toBeLessThan(meta);
    expect(registry.get('a')?.version).toBe(third);
    expect(registry.get('a')?.snapshot).toEqual(snapshot(3));
  });

  it('counts above every loaded version so versions never go back after a restart', () => {
    const registry = createCanvasContentRegistry();
    registry.loadBoard({
      boardId: 'board-1',
      boardMeta: { version: 40, persisted: { workspace: 40, sutu: 12 } },
      items: [
        {
          itemId: 'a',
          snapshot: snapshot(1),
          version: 57,
          persisted: { workspace: 57, sutu: 30 },
        },
      ],
    });
    expect(registry.commitSnapshot('a', snapshot(2))).toBe(58);
  });

  it('computes dirty canvases per target from versions', () => {
    const registry = loadEmptyBoard();
    const versionA = registry.commitSnapshot('a', snapshot(1));
    registry.commitSnapshot('b', snapshot(2));

    const dirty = registry.collectDirty('workspace');
    expect(dirty.items.map((item) => item.itemId).sort()).toEqual(['a', 'b']);
    expect(dirty.boardVersion).toBeNull();

    markItems(registry, 'workspace', [{ itemId: 'a', version: versionA }]);
    expect(registry.collectDirty('workspace').items.map((item) => item.itemId)).toEqual(['b']);
    expect(
      registry
        .collectDirty('sutu')
        .items.map((item) => item.itemId)
        .sort()
    ).toEqual(['a', 'b']);
  });

  it('keeps a canvas dirty when it changed while its save was running', () => {
    const registry = loadEmptyBoard();
    registry.commitSnapshot('a', snapshot(1));
    const dirty = registry.collectDirty('workspace');
    const newer = registry.commitSnapshot('a', snapshot(2));

    registry.markPersisted('workspace', {
      epoch: dirty.epoch,
      boardVersion: dirty.boardVersion,
      items: dirty.items,
      tombstones: dirty.tombstones,
    });

    const next = registry.collectDirty('workspace');
    expect(next.items).toEqual([{ itemId: 'a', version: newer, snapshot: snapshot(2) }]);
  });

  it('never moves persisted versions backwards', () => {
    const registry = loadEmptyBoard();
    const v1 = registry.commitSnapshot('a', snapshot(1));
    const v2 = registry.commitSnapshot('a', snapshot(2));
    markItems(registry, 'workspace', [{ itemId: 'a', version: v2 }]);
    markItems(registry, 'workspace', [{ itemId: 'a', version: v1 }]);
    expect(registry.get('a')?.persisted.workspace).toBe(v2);
  });

  it('tracks the board document version like a canvas', () => {
    const registry = loadEmptyBoard();
    const meta = registry.bumpBoardMeta();
    const dirty = registry.collectDirty('workspace');
    expect(dirty.boardVersion).toBe(meta);
    registry.markPersisted('workspace', {
      epoch: dirty.epoch,
      boardVersion: dirty.boardVersion,
      items: [],
      tombstones: [],
    });
    expect(registry.isDirty('workspace')).toBe(false);
    expect(registry.isDirty('sutu')).toBe(true);
  });

  it('ignores save results that belong to a board loaded earlier', () => {
    const registry = loadEmptyBoard();
    registry.commitSnapshot('a', snapshot(1));
    const dirty = registry.collectDirty('workspace');
    registry.loadBoard({
      boardId: 'board-2',
      boardMeta: { version: 0, persisted: { workspace: 0, sutu: 0 } },
      items: [],
    });
    registry.commitSnapshot('a', snapshot(9));

    registry.markPersisted('workspace', {
      epoch: dirty.epoch,
      boardVersion: dirty.boardVersion,
      items: dirty.items,
      tombstones: [],
    });
    expect(registry.isDirty('workspace')).toBe(true);
  });

  it('keeps a tombstone for removed canvases until the workspace deletes them', () => {
    const registry = loadEmptyBoard();
    const version = registry.commitSnapshot('a', snapshot(1));
    registry.commitSnapshot('b', snapshot(2));
    markItems(registry, 'workspace', [{ itemId: 'a', version }]);

    registry.removeItem('a', 'object-a');
    registry.removeItem('b', 'object-b');

    const dirty = registry.collectDirty('workspace');
    expect(dirty.tombstones.map((tombstone) => tombstone.workspaceObjectId)).toEqual(['object-a']);
    expect(registry.collectDirty('sutu').tombstones).toEqual([]);
    registry.markPersisted('workspace', {
      epoch: dirty.epoch,
      boardVersion: null,
      items: [],
      tombstones: dirty.tombstones,
    });
    expect(registry.isDirty('workspace')).toBe(false);
    expect(registry.get('a')).toBeNull();
  });

  it('resets persisted versions of one target', () => {
    const registry = loadEmptyBoard();
    const version = registry.commitSnapshot('a', snapshot(1));
    markItems(registry, 'workspace', [{ itemId: 'a', version }]);
    markItems(registry, 'sutu', [{ itemId: 'a', version }]);
    registry.resetPersisted('sutu');
    expect(registry.get('a')?.persisted).toEqual({ workspace: version, sutu: 0 });
  });

  it('unloads only snapshots the workspace already holds, least recently used first', () => {
    const registry = loadEmptyBoard();
    const vA = registry.commitSnapshot('a', snapshot(1));
    const vB = registry.commitSnapshot('b', snapshot(2));
    registry.commitSnapshot('c', snapshot(3));
    markItems(registry, 'workspace', [
      { itemId: 'a', version: vA },
      { itemId: 'b', version: vB },
    ]);
    registry.get('a');

    registry.evictClean(1);

    // `a` was used last and stays; `c` is not in the workspace yet, so it stays too.
    expect(registry.get('a')?.snapshot).not.toBeNull();
    expect(registry.get('b')?.snapshot).toBeNull();
    expect(registry.get('c')?.snapshot).not.toBeNull();
    expect(registry.restoreUnloadedSnapshot('b', vB + 100, snapshot(2))).toBe(false);
    expect(registry.restoreUnloadedSnapshot('b', vB, snapshot(2))).toBe(true);
    expect(registry.get('b')?.version).toBe(vB);
    expect(registry.get('b')?.snapshot).toEqual(snapshot(2));
  });

  it('rejects loading an unloaded canvas the workspace does not hold', () => {
    const registry = createCanvasContentRegistry();
    expect(() =>
      registry.loadBoard({
        boardId: 'board-1',
        boardMeta: { version: 0, persisted: { workspace: 0, sutu: 0 } },
        items: [{ itemId: 'a', snapshot: null, version: 5, persisted: { workspace: 4, sutu: 0 } }],
      })
    ).toThrow(/workspace lacks version 5/);
  });

  it('returns read-only entries and notifies subscribers on change', () => {
    const registry = loadEmptyBoard();
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(listener);
    registry.commitSnapshot('a', snapshot(1));
    const entry = registry.get('a');
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry?.persisted)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    registry.bumpBoardMeta();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
