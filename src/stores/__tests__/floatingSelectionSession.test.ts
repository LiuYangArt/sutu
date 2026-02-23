import { describe, expect, it, beforeEach } from 'vitest';
import {
  bindFloatingSelectionSession,
  clearFloatingSelectionSession,
  finalizeFloatingSelectionSession,
  hasFloatingSelectionSession,
  invalidateFloatingSelectionSession,
  peekFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '../floatingSelectionSession';

function createMask(width: number, height: number, alpha: number = 255): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i + 3] = alpha;
  }
  return new ImageData(data, width, height);
}

function cloneMask(mask: ImageData): ImageData {
  return new ImageData(new Uint8ClampedArray(mask.data), mask.width, mask.height);
}

function createImage(width: number, height: number, alpha: number = 255): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 100;
    data[i + 1] = 120;
    data[i + 2] = 140;
    data[i + 3] = alpha;
  }
  return new ImageData(data, width, height);
}

describe('floatingSelectionSession', () => {
  beforeEach(() => {
    clearFloatingSelectionSession();
  });

  it('stores and binds an active floating selection session', () => {
    const selectionMask = createMask(8, 8);
    const baseImage = createImage(8, 8);
    const floatingImage = createImage(8, 8);

    upsertFloatingSelectionSession({
      layerId: 'layer-1',
      selectionMask,
      baseImage,
      floatingImage,
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: 8,
      canvasHeight: 8,
    });

    expect(hasFloatingSelectionSession()).toBe(true);
    const bound = bindFloatingSelectionSession('layer-1', selectionMask);
    expect(bound).toBeTruthy();
    expect(bound?.layerId).toBe('layer-1');
  });

  it('matches selection by alpha content instead of object reference', () => {
    const selectionMask = createMask(6, 6);
    const clonedMask = cloneMask(selectionMask);

    upsertFloatingSelectionSession({
      layerId: 'layer-a',
      selectionMask,
      baseImage: createImage(6, 6),
      floatingImage: createImage(6, 6),
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: 6,
      canvasHeight: 6,
    });

    const bound = bindFloatingSelectionSession('layer-a', clonedMask);
    expect(bound).toBeTruthy();
  });

  it('rejects bind on layer mismatch or alpha mismatch', () => {
    const selectionMask = createMask(10, 10);
    upsertFloatingSelectionSession({
      layerId: 'layer-a',
      selectionMask,
      baseImage: createImage(10, 10),
      floatingImage: createImage(10, 10),
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'move',
      canvasWidth: 10,
      canvasHeight: 10,
    });

    expect(bindFloatingSelectionSession('layer-b', selectionMask)).toBeNull();

    const differentMask = cloneMask(selectionMask);
    differentMask.data[3] = 0;
    expect(bindFloatingSelectionSession('layer-a', differentMask)).toBeNull();
  });

  it('finalizes session and clears active state', () => {
    const selectionMask = createMask(12, 12);
    upsertFloatingSelectionSession({
      layerId: 'layer-a',
      selectionMask,
      baseImage: createImage(12, 12),
      floatingImage: createImage(12, 12),
      offsetX: 3,
      offsetY: -2,
      ownerTool: 'move',
      canvasWidth: 12,
      canvasHeight: 12,
    });

    const finalized = finalizeFloatingSelectionSession('test-finalize');
    expect(finalized).toBeTruthy();
    expect(finalized?.status).toBe('finalizing');
    expect(hasFloatingSelectionSession()).toBe(false);
    expect(peekFloatingSelectionSession()).toBeNull();
  });

  it('invalidates session and clears active state', () => {
    const selectionMask = createMask(14, 14);
    upsertFloatingSelectionSession({
      layerId: 'layer-a',
      selectionMask,
      baseImage: createImage(14, 14),
      floatingImage: createImage(14, 14),
      offsetX: 0,
      offsetY: 0,
      ownerTool: 'transform',
      canvasWidth: 14,
      canvasHeight: 14,
    });

    const invalidated = invalidateFloatingSelectionSession('test-invalidate');
    expect(invalidated).toBeTruthy();
    expect(invalidated?.status).toBe('closed');
    expect(hasFloatingSelectionSession()).toBe(false);
    expect(peekFloatingSelectionSession()).toBeNull();
  });
});
