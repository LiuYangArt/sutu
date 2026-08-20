import { describe, expect, it, vi } from 'vitest';
import { GpuStrokeHistoryStore } from './GpuStrokeHistoryStore';
import {
  MIN_GPU_HISTORY_BUDGET_BYTES,
  resolveGpuHistoryBudgetBytes,
} from '@/components/Canvas/canvasRuntime/shared';

interface MockTexture {
  destroy: ReturnType<typeof vi.fn>;
  createView: ReturnType<typeof vi.fn<[], GPUTextureView>>;
}

function createMockTexture(): MockTexture {
  return {
    destroy: vi.fn(),
    createView: vi.fn(() => ({}) as GPUTextureView),
  };
}

function createMockDevice(): { device: GPUDevice; textures: MockTexture[] } {
  const textures: MockTexture[] = [];
  const device = {
    createTexture: vi.fn(() => {
      const texture = createMockTexture();
      textures.push(texture);
      return texture as unknown as GPUTexture;
    }),
    createCommandEncoder: vi.fn(() => createMockEncoder()),
    queue: { submit: vi.fn() },
  } as unknown as GPUDevice;
  return { device, textures };
}

function createMockEncoder(): GPUCommandEncoder {
  return {
    copyTextureToTexture: vi.fn(),
    finish: vi.fn(() => ({}) as GPUCommandBuffer),
  } as unknown as GPUCommandEncoder;
}

function ensureGpuTextureUsageGlobal(): void {
  const g = globalThis as unknown as {
    GPUTextureUsage?: {
      COPY_SRC: number;
      COPY_DST: number;
      TEXTURE_BINDING: number;
    };
  };
  if (!g.GPUTextureUsage) {
    g.GPUTextureUsage = {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
    };
  }
}

describe('GpuStrokeHistoryStore', () => {
  it('captures before/after snapshots and applies undo/redo payloads', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-1', 'layer-1')).toBe('gpu');
    expect(
      store.captureBeforeTile('entry-1', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture)
    ).toBe(true);
    expect(
      store.captureAfterTile('entry-1', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture)
    ).toBe(true);
    store.finalizeStroke('entry-1');

    const undoPayload = store.apply('entry-1', 'undo');
    const redoPayload = store.apply('entry-1', 'redo');
    expect(undoPayload?.entryId).toBe('entry-1');
    expect(undoPayload?.tiles).toHaveLength(1);
    expect(undoPayload?.tiles[0]?.texture).toBeTruthy();
    expect(redoPayload?.entryId).toBe('entry-1');
    expect(redoPayload?.tiles).toHaveLength(1);
    expect(redoPayload?.tiles[0]?.texture).toBeTruthy();

    const statsAfterCapture = store.getStats();
    expect(statsAfterCapture.entryCount).toBe(1);
    expect(statsAfterCapture.captureBeforeCount).toBe(1);
    expect(statsAfterCapture.captureAfterCount).toBe(1);
    expect(statsAfterCapture.usedBytes).toBe(2048);
    expect(statsAfterCapture.applyCount).toBe(2);

    expect(store.pruneExcept(new Set())).toBe(1);
    const statsAfterPrune = store.getStats();
    expect(statsAfterPrune.entryCount).toBe(0);
    expect(statsAfterPrune.usedBytes).toBe(0);
    expect(textures).toHaveLength(2);
    expect(textures[0]?.destroy).toHaveBeenCalledTimes(1);
    expect(textures[1]?.destroy).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest committed GPU entries before admitting new history work', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 2048,
    });

    for (const entryId of ['entry-oldest', 'entry-newer']) {
      expect(store.beginStroke(entryId, 'layer-1')).toBe('gpu');
      store.captureBeforeTile(entryId, encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
      store.finalizeStroke(entryId);
    }

    expect(store.getStats().usedBytes).toBe(2048);
    expect(store.evictOldestCommittedUntilFits(1024)).toEqual(['entry-oldest']);
    expect(store.apply('entry-oldest', 'undo')).toBeNull();
    expect(store.apply('entry-newer', 'undo')).not.toBeNull();
    expect(store.getStats().usedBytes).toBe(1024);
    expect(textures[0]?.destroy).toHaveBeenCalledOnce();
  });

  it('releases consumed floating destination snapshots so used bytes stay bounded', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    for (let index = 0; index < 5; index += 1) {
      const entryId = 'entry-' + index;
      expect(store.beginStroke(entryId, 'layer-1')).toBe('gpu');
      store.captureBeforeTile(entryId, encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
      const snapshot = store.captureBeforeSnapshot({
        entryId,
        layerId: 'layer-1',
        tiles: [{ x: 0, y: 0 }],
      });
      store.discardStroke(entryId);
      store.destroyTileSnapshot(snapshot);
    }

    expect(store.getStats().usedBytes).toBe(0);
    expect(textures.every((texture) => texture.destroy.mock.calls.length === 1)).toBe(true);
  });
  it('falls back to CPU mode when budget is exhausted', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 0,
    });

    expect(store.beginStroke('entry-2', 'layer-1')).toBe('cpu');
    const stats = store.getStats();
    expect(stats.fallbackCount).toBe(1);
    expect(stats.lastFallbackAtMs).not.toBeNull();
  });

  it('keeps Plan C GPU history budget floor at the pre-hack value', () => {
    expect(MIN_GPU_HISTORY_BUDGET_BYTES).toBe(256 * 1024 * 1024);
    expect(resolveGpuHistoryBudgetBytes(64 * 1024 * 1024)).toBe(256 * 1024 * 1024);
  });

  it('falls back to CPU mode when expected bytes exceed the remaining budget', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 1024,
    });

    expect(store.beginStroke('entry-too-large', 'layer-1', { expectedBytes: 2048 })).toBe('cpu');
    expect(store.getStats().activeStrokeCount).toBe(0);
    expect(store.getStats().fallbackCount).toBe(1);
  });
  it('rejects incomplete GPU undo snapshots instead of clearing uncaptured tiles', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(store.beginStroke('entry-incomplete', 'layer-1')).toBe('gpu');
    store.captureAfterTile('entry-incomplete', encoder, 'layer-1', { x: 1, y: 0 }, layerTexture);
    store.finalizeStroke('entry-incomplete');

    expect(store.apply('entry-incomplete', 'undo')).toBeNull();
    expect(consoleError).toHaveBeenCalledWith(
      '[move-diag] GPU history apply rejected due to incomplete tile snapshots',
      expect.objectContaining({
        entryId: 'entry-incomplete',
        layerId: 'layer-1',
        direction: 'undo',
        missingTileCount: 1,
        missingTiles: [{ x: 1, y: 0 }],
        tiles: [
          expect.objectContaining({
            coord: { x: 1, y: 0 },
            beforeCaptured: false,
            afterCaptured: true,
          }),
        ],
      })
    );
    consoleError.mockRestore();
  });
  it('keeps captured nonexistent tiles explicit so active undo can clear them to transparent', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-new-tile', 'layer-1')).toBe('gpu');
    store.captureBeforeTile('entry-new-tile', encoder, 'layer-1', { x: 2, y: 0 }, null);
    store.captureAfterTile('entry-new-tile', encoder, 'layer-1', { x: 2, y: 0 }, layerTexture);

    const activeUndo = store.applyActiveStroke('entry-new-tile', 'undo');
    expect(activeUndo?.tiles).toEqual([{ coord: { x: 2, y: 0 }, texture: null }]);
    store.discardStroke('entry-new-tile');
    expect(store.getStats()).toMatchObject({ activeStrokeCount: 0, usedBytes: 0 });
  });
  it('keeps committed nonexistent tiles explicit so undo clears them to transparent', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-committed-new-tile', 'layer-1')).toBe('gpu');
    store.captureBeforeTile('entry-committed-new-tile', encoder, 'layer-1', { x: 3, y: 0 }, null);
    store.captureAfterTile(
      'entry-committed-new-tile',
      encoder,
      'layer-1',
      { x: 3, y: 0 },
      layerTexture
    );
    store.finalizeStroke('entry-committed-new-tile');

    const undo = store.apply('entry-committed-new-tile', 'undo');
    expect(undo?.tiles).toEqual([{ coord: { x: 3, y: 0 }, texture: null }]);
  });
  it('can overwrite intermediate after snapshots with the final committed tile', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-overwrite-after', 'layer-1')).toBe('gpu');
    store.captureBeforeTile(
      'entry-overwrite-after',
      encoder,
      'layer-1',
      { x: 0, y: 0 },
      layerTexture
    );
    store.captureAfterTile(
      'entry-overwrite-after',
      encoder,
      'layer-1',
      { x: 0, y: 0 },
      layerTexture
    );
    const intermediateAfter = textures[1];
    store.captureAfterTile(
      'entry-overwrite-after',
      encoder,
      'layer-1',
      { x: 0, y: 0 },
      layerTexture,
      { overwrite: true }
    );
    store.finalizeStroke('entry-overwrite-after');

    expect(intermediateAfter?.destroy).toHaveBeenCalledTimes(1);
    expect(store.apply('entry-overwrite-after', 'redo')?.tiles[0]?.texture).toBe(textures[2]);
  });
  it('can overwrite a committed move after snapshot with the final transform tile', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });
    store.beginStroke('move-transform', 'layer-1');
    store.captureBeforeTile('move-transform', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
    store.captureAfterTile('move-transform', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
    store.finalizeStroke('move-transform');
    const moveAfter = textures[1];

    expect(
      store.overwriteCommittedAfterTile(
        'move-transform',
        encoder,
        'layer-1',
        { x: 0, y: 0 },
        layerTexture
      )
    ).toBe(true);

    expect(moveAfter?.destroy).toHaveBeenCalledTimes(1);
    expect(store.apply('move-transform', 'undo')?.tiles[0]?.texture).toBe(textures[0]);
    expect(store.apply('move-transform', 'redo')?.tiles[0]?.texture).toBe(textures[2]);
  });
  it('evicts committed entries from oldest to newest when undo history is pruned', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 8192,
    });

    for (let index = 0; index < 3; index += 1) {
      const entryId = `entry-${index}`;
      expect(store.beginStroke(entryId, 'layer-1')).toBe('gpu');
      store.captureBeforeTile(entryId, encoder, 'layer-1', { x: index, y: 0 }, layerTexture);
      store.captureAfterTile(entryId, encoder, 'layer-1', { x: index, y: 0 }, layerTexture);
      store.finalizeStroke(entryId);
    }

    expect(store.pruneExcept(new Set(['entry-1', 'entry-2']))).toBe(1);
    expect(store.apply('entry-0', 'undo')).toBeNull();
    expect(store.apply('entry-1', 'undo')).not.toBeNull();
    expect(store.apply('entry-2', 'undo')).not.toBeNull();
    expect(textures[0]?.destroy).toHaveBeenCalledTimes(1);
    expect(textures[1]?.destroy).toHaveBeenCalledTimes(1);
    expect(textures[2]?.destroy).not.toHaveBeenCalled();
    expect(textures[3]?.destroy).not.toHaveBeenCalled();
  });

  it('discards an active stroke and releases captured textures', () => {
    ensureGpuTextureUsageGlobal();
    const { device, textures } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-discard', 'layer-1')).toBe('gpu');
    store.captureBeforeTile('entry-discard', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
    store.captureAfterTile('entry-discard', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);

    expect(store.discardStroke('entry-discard')).toBe(true);
    expect(store.discardStroke('entry-discard')).toBe(false);
    expect(store.apply('entry-discard', 'undo')).toBeNull();
    expect(store.getStats()).toMatchObject({ activeStrokeCount: 0, entryCount: 0, usedBytes: 0 });
    expect(textures[0]?.destroy).toHaveBeenCalledTimes(1);
    expect(textures[1]?.destroy).toHaveBeenCalledTimes(1);
  });
  it('applies active stroke snapshots before discard so forced anchor failure restores pixels', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-active-rollback', 'layer-1')).toBe('gpu');
    store.captureBeforeTile(
      'entry-active-rollback',
      encoder,
      'layer-1',
      { x: 0, y: 0 },
      layerTexture
    );

    const activeUndoPayload = store.applyActiveStroke('entry-active-rollback', 'undo');
    expect(activeUndoPayload).toMatchObject({
      entryId: 'entry-active-rollback',
      layerId: 'layer-1',
      direction: 'undo',
    });
    expect(activeUndoPayload?.tiles[0]?.texture).toBeTruthy();
    expect(store.apply('entry-active-rollback', 'undo')).toBeNull();

    store.discardStroke('entry-active-rollback');
    expect(store.getStats()).toMatchObject({ activeStrokeCount: 0, usedBytes: 0 });
  });
  it('requires finalizeStroke before apply becomes available', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('entry-need-finalize', 'layer-1')).toBe('gpu');
    expect(
      store.captureBeforeTile(
        'entry-need-finalize',
        encoder,
        'layer-1',
        { x: 0, y: 0 },
        layerTexture
      )
    ).toBe(true);
    expect(
      store.captureAfterTile(
        'entry-need-finalize',
        encoder,
        'layer-1',
        { x: 0, y: 0 },
        layerTexture
      )
    ).toBe(true);

    expect(store.apply('entry-need-finalize', 'undo')).toBeNull();

    store.finalizeStroke('entry-need-finalize');
    expect(store.apply('entry-need-finalize', 'undo')).not.toBeNull();
  });
  it('keeps used bytes constant while reusing one move session across ten moves', () => {
    ensureGpuTextureUsageGlobal();
    const { device } = createMockDevice();
    const encoder = createMockEncoder();
    const layerTexture = createMockTexture() as unknown as GPUTexture;
    const store = new GpuStrokeHistoryStore({
      device,
      tileSize: 16,
      layerFormat: 'rgba8unorm',
      budgetBytes: 4096,
    });

    expect(store.beginStroke('move-session', 'layer-1', { expectedBytes: 2048 })).toBe('gpu');
    store.captureBeforeTile('move-session', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
    const usedAfterCut = store.getStats().usedBytes;

    for (let index = 0; index < 10; index += 1) {
      expect(store.getStats().usedBytes).toBe(usedAfterCut);
    }

    store.captureAfterTile('move-session', encoder, 'layer-1', { x: 0, y: 0 }, layerTexture);
    store.finalizeStroke('move-session');
    expect(store.getStats()).toMatchObject({ entryCount: 1, usedBytes: 2048 });
  });
});
