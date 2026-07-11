import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuStrokeHistoryTileSnapshot } from '@/gpu';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  finalizeFloatingSelectionSession,
  invalidateFloatingSelectionSession,
  peekFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '../floatingSelectionSession';

function createOwner(width = 4, height = 3) {
  const mask = new ImageData(width, height);
  const floatingCanvas = document.createElement('canvas');
  floatingCanvas.width = width;
  floatingCanvas.height = height;
  return { mask, floatingCanvas };
}

function createSession() {
  const owner = createOwner();
  return upsertFloatingSelectionSession({
    sessionId: 'session-1',
    layerId: 'layer-1',
    ownerTool: 'transform',
    sourceBounds: { x: 10, y: 12, width: 4, height: 3 },
    ...owner,
    offsetX: 2,
    offsetY: -1,
    canvasWidth: 100,
    canvasHeight: 80,
    revision: 7,
  });
}

describe('floatingSelectionSession', () => {
  beforeEach(clearFloatingSelectionSession);

  it('owns bounds-sized mask and floating canvas without cloning pixels', () => {
    const created = createSession();
    const peeked = peekFloatingSelectionSession();
    const bound = bindFloatingSelectionSession({
      sessionId: 'session-1',
      layerId: 'layer-1',
      revision: 7,
    });

    expect(created.mask.width).toBe(4);
    expect(created.floatingCanvas.height).toBe(3);
    expect(peeked).toBe(created);
    expect(bound).toBe(created);
    expect(bound?.mask).toBe(created.mask);
    expect(bound?.floatingCanvas).toBe(created.floatingCanvas);
  });

  it('binds only by session, layer, and selection revision', () => {
    createSession();
    expect(
      bindFloatingSelectionSession({ sessionId: 'other', layerId: 'layer-1', revision: 7 })
    ).toBeNull();
    expect(
      bindFloatingSelectionSession({ sessionId: 'session-1', layerId: 'other', revision: 7 })
    ).toBeNull();
    expect(
      bindFloatingSelectionSession({ sessionId: 'session-1', layerId: 'layer-1', revision: 8 })
    ).toBeNull();
  });

  it('keeps revision binding strict so lasso selection changes invalidate reuse', () => {
    const created = createSession();
    const persisted = upsertFloatingSelectionSession({
      sessionId: created.sessionId,
      layerId: created.layerId,
      ownerTool: created.ownerTool,
      sourceBounds: created.sourceBounds,
      mask: created.mask,
      floatingCanvas: created.floatingCanvas,
      sourceId: 'gpu-source-1',
      offsetX: 5,
      offsetY: 6,
      canvasWidth: created.canvasWidth,
      canvasHeight: created.canvasHeight,
      revision: 8,
    });

    expect(
      bindFloatingSelectionSession({
        sessionId: created.sessionId,
        layerId: 'layer-1',
        revision: 8,
      })
    ).toBe(persisted);
    expect(persisted.sourceId).toBe('gpu-source-1');
    expect(persisted.offsetX).toBe(5);
    expect(persisted.offsetY).toBe(6);
    expect(
      bindFloatingSelectionSession({
        sessionId: created.sessionId,
        layerId: 'layer-1',
        revision: 9,
      })
    ).toBeNull();
  });

  it('rejects owner pixels that do not match source bounds', () => {
    const owner = createOwner(5, 3);
    expect(() =>
      upsertFloatingSelectionSession({
        layerId: 'layer-1',
        ownerTool: 'move',
        sourceBounds: { x: 0, y: 0, width: 4, height: 3 },
        ...owner,
        offsetX: 0,
        offsetY: 0,
        canvasWidth: 20,
        canvasHeight: 20,
        revision: 1,
      })
    ).toThrow('mask must match source bounds');
  });

  it('destroys stored dest-before tiles when clearing a move session', () => {
    const owner = createOwner();
    const textureDestroy = vi.fn();
    const texture = { destroy: textureDestroy } as unknown as GPUTexture;
    const lastDestBeforeTiles = {
      layerId: 'layer-1',
      tiles: [{ coord: { x: 0, y: 0 }, texture }],
    };
    upsertFloatingSelectionSession({
      sessionId: 'session-with-tiles',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 10, y: 12, width: 4, height: 3 },
      ...owner,
      offsetX: 2,
      offsetY: -1,
      canvasWidth: 100,
      canvasHeight: 80,
      revision: 7,
      lastDestBeforeTiles,
    });
    const destroyTileSnapshot = vi.fn((snapshot: GpuStrokeHistoryTileSnapshot) => {
      for (const item of snapshot.tiles) {
        item.texture?.destroy();
      }
      snapshot.tiles.length = 0;
    });

    clearFloatingSelectionSession(destroyTileSnapshot);

    expect(destroyTileSnapshot).toHaveBeenCalledWith(lastDestBeforeTiles);
    expect(textureDestroy).toHaveBeenCalledTimes(1);
    expect(lastDestBeforeTiles.tiles).toEqual([]);
    expect(peekFloatingSelectionSession()).toBeNull();
  });
  it('finalizes and invalidates by moving the same owner object out of the store', () => {
    const created = createSession();
    const finalized = finalizeFloatingSelectionSession('commit');
    expect(finalized).toBe(created);
    expect(finalized?.status).toBe('finalizing');
    expect(peekFloatingSelectionSession()).toBeNull();

    const next = createSession();
    const invalidated = invalidateFloatingSelectionSession('cancel');
    expect(invalidated).toBe(next);
    expect(invalidated?.status).toBe('closed');
  });
});
