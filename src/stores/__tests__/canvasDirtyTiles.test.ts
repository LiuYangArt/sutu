import { beforeEach, describe, expect, it } from 'vitest';
import {
  getCanvasDirtyTileCount,
  getCanvasDirtyTileSnapshot,
  resetCanvasDirtyTiles,
  trackCanvasDirtyTiles,
} from '@/stores/canvasDirtyTiles';
import { useDocumentStore } from '@/stores/document';

describe('canvasDirtyTiles store', () => {
  beforeEach(() => {
    resetCanvasDirtyTiles();
    useDocumentStore.getState().reset();
  });

  it('deduplicates dirty tiles per layer and preserves layer buckets', () => {
    trackCanvasDirtyTiles('layer-a', [
      { x: 1, y: 2 },
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ]);
    trackCanvasDirtyTiles('layer-b', [{ x: 0, y: 0 }]);

    expect(getCanvasDirtyTileCount()).toBe(3);
    expect(getCanvasDirtyTileSnapshot()).toEqual({
      'layer-a': [
        { x: 1, y: 2 },
        { x: 3, y: 4 },
      ],
      'layer-b': [{ x: 0, y: 0 }],
    });
  });

  it('expands larger source tiles into 256px workspace tiles', () => {
    trackCanvasDirtyTiles('layer-a', [{ x: 1, y: 0 }], 512);

    expect(getCanvasDirtyTileSnapshot()).toEqual({
      'layer-a': [
        { x: 2, y: 0 },
        { x: 3, y: 0 },
        { x: 2, y: 1 },
        { x: 3, y: 1 },
      ],
    });
    expect(getCanvasDirtyTileCount()).toBe(4);
  });

  it('clears dirty tiles when the document is marked clean', () => {
    resetCanvasDirtyTiles();
    expect(getCanvasDirtyTileCount()).toBe(0);
    trackCanvasDirtyTiles('layer-a', [{ x: 5, y: 6 }]);

    useDocumentStore.getState().setDirty(false);

    expect(getCanvasDirtyTileCount()).toBe(0);
    expect(getCanvasDirtyTileSnapshot()).toEqual({});
  });
});
