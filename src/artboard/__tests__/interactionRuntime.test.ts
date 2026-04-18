import { describe, expect, it } from 'vitest';
import {
  collectMoveSnap,
  collectScaleSnap,
  computeZoomedViewport,
  createMoveSnapTargetCache,
  createScaleSnapTargetCache,
} from '@/artboard/interactionRuntime';
import type { ArtboardItemV1 } from '@/artboard/types';

function createItem(args: {
  id: string;
  x: number;
  y: number;
  scale?: number;
  width?: number;
  height?: number;
}): ArtboardItemV1 {
  return {
    id: args.id,
    kind: 'canvas',
    name: args.id,
    source: {
      ownership: 'managed',
      runtime: 'desktop-file',
      format: 'ora',
    },
    documentSize: {
      width: args.width ?? 200,
      height: args.height ?? 100,
      dpi: 72,
    },
    transform: {
      x: args.x,
      y: args.y,
      scale: args.scale ?? 1,
    },
    preview: {
      cacheKey: `preview-${args.id}`,
      width: args.width ?? 200,
      height: args.height ?? 100,
      updatedAtMs: 1,
      sourceVersion: null,
    },
  };
}

describe('interactionRuntime', () => {
  it('snaps move calculations against cached sibling targets', () => {
    const activeItem = createItem({ id: 'active', x: 0, y: 0 });
    const sibling = createItem({ id: 'sibling', x: 300, y: 100 });
    const snapTargets = createMoveSnapTargetCache([activeItem, sibling], activeItem.id);

    const snapped = collectMoveSnap({
      item: activeItem,
      snapTargets,
      proposedX: 295,
      proposedY: 96,
      gridEnabled: false,
      snapEnabled: true,
    });

    expect(snapped.x).toBe(300);
    expect(snapped.y).toBe(100);
    expect(snapped.guides).toEqual([
      { axis: 'x', value: 300 },
      { axis: 'y', value: 100 },
    ]);
  });

  it('snaps move calculations to the grid when sibling targets are absent', () => {
    const activeItem = createItem({ id: 'active', x: 0, y: 0 });
    const snapTargets = createMoveSnapTargetCache([activeItem], activeItem.id);

    const snapped = collectMoveSnap({
      item: activeItem,
      snapTargets,
      proposedX: 58,
      proposedY: 130,
      gridEnabled: true,
      snapEnabled: true,
    });

    expect(snapped).toEqual({
      x: 64,
      y: 128,
      guides: [
        { axis: 'x', value: 64 },
        { axis: 'y', value: 128 },
      ],
    });
  });

  it('snaps scale calculations against cached sibling sizes', () => {
    const activeItem = createItem({ id: 'active', x: 0, y: 0, width: 200, height: 100 });
    const sibling = createItem({ id: 'sibling', x: 300, y: 100, width: 300, height: 150 });
    const snapTargets = createScaleSnapTargetCache([activeItem, sibling], activeItem.id);

    const nextScale = collectScaleSnap({
      item: { documentSize: activeItem.documentSize },
      snapTargets,
      nextScale: 1.48,
      snapEnabled: true,
    });

    expect(nextScale).toBe(1.5);
  });

  it('keeps zoom math transient and centered around the pointer', () => {
    const nextViewport = computeZoomedViewport({
      viewport: { scale: 1, offsetX: 10, offsetY: 20 },
      scale: 2,
      centerX: 200,
      centerY: 150,
    });

    expect(nextViewport).toEqual({
      scale: 2,
      offsetX: -180,
      offsetY: -110,
    });
  });
});
