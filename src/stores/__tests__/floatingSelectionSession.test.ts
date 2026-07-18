import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelectionSnapshot } from '@/stores/selection';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  closeFinalizedFloatingSelectionSession,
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

function createSelectionSnapshot(): SelectionSnapshot {
  return {
    hasSelection: true,
    selectionMask: new ImageData(10, 10),
    selectionMaskPending: false,
    selectionPath: [[{ x: 1, y: 1 }]],
    bounds: { x: 1, y: 1, width: 2, height: 2 },
    marchingAntsOutline: null,
  };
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
  beforeEach(() => clearFloatingSelectionSession());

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

  it('stores the move session history entry and selection snapshot until clear', () => {
    const owner = createOwner();
    const selectionBefore = createSelectionSnapshot();
    upsertFloatingSelectionSession({
      sessionId: 'session-with-history',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 10, y: 12, width: 4, height: 3 },
      ...owner,
      offsetX: 2,
      offsetY: -1,
      canvasWidth: 100,
      canvasHeight: 80,
      revision: 7,
      historyEntryId: 'history-entry-1',
      selectionBefore,
    });

    const session = peekFloatingSelectionSession();
    expect(session?.historyEntryId).toBe('history-entry-1');
    expect(session?.selectionBefore).toBe(selectionBefore);

    const discardHistoryEntry = vi.fn();
    clearFloatingSelectionSession(discardHistoryEntry);

    expect(discardHistoryEntry).toHaveBeenCalledWith('history-entry-1');
    expect(peekFloatingSelectionSession()).toBeNull();
  });

  it('invalidates cancel sessions without creating history ownership side effects', () => {
    const owner = createOwner();
    upsertFloatingSelectionSession({
      sessionId: 'cancel-session',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 10, y: 12, width: 4, height: 3 },
      ...owner,
      offsetX: 2,
      offsetY: -1,
      canvasWidth: 100,
      canvasHeight: 80,
      revision: 7,
      historyEntryId: 'history-entry-1',
    });

    const cancelled = invalidateFloatingSelectionSession('cancel');
    expect(cancelled?.status).toBe('closed');
    expect(cancelled?.historyEntryId).toBe('history-entry-1');
    expect(peekFloatingSelectionSession()).toBeNull();
  });

  it('keeps finalizing sessions observable until the commit closes them', () => {
    const created = createSession();
    const finalized = finalizeFloatingSelectionSession('commit');
    expect(finalized).toBe(created);
    expect(finalized?.status).toBe('finalizing');
    expect(peekFloatingSelectionSession()).toBe(created);
    expect(closeFinalizedFloatingSelectionSession(created.sessionId)).toBe(true);
    expect(peekFloatingSelectionSession()).toBeNull();

    const next = createSession();
    const invalidated = invalidateFloatingSelectionSession('cancel');
    expect(invalidated).toBe(next);
    expect(invalidated?.status).toBe('closed');
  });
});
