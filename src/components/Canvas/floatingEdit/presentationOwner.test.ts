import { describe, expect, it } from 'vitest';
import { floatingEditPresentationOwner, FloatingEditPresentationOwner } from './presentationOwner';

describe('FloatingEditPresentationOwner', () => {
  it('exposes only the latest Move or Transform presentation', () => {
    const owner = new FloatingEditPresentationOwner();
    const moveCanvas = document.createElement('canvas');
    owner.present({ kind: 'move', payload: { layerId: 'layer-1', canvas: moveCanvas } });
    owner.present({ kind: 'transform', payload: { activeLayerId: 'layer-1', transforms: [] } });

    expect(owner.current()).toMatchObject({ kind: 'transform' });
  });

  it('does not let Move cleanup clear a newer Transform presentation', () => {
    const owner = new FloatingEditPresentationOwner();
    owner.present({ kind: 'transform', payload: { activeLayerId: 'layer-1', transforms: [] } });

    owner.clear('move');

    expect(owner.current()).toMatchObject({ kind: 'transform' });
  });

  it('matches the canvas singleton used by Move and Transform pipelines', () => {
    floatingEditPresentationOwner.resetForTests();
    floatingEditPresentationOwner.present({
      kind: 'move',
      payload: { layerId: 'layer-1', canvas: document.createElement('canvas') },
    });
    floatingEditPresentationOwner.present({
      kind: 'transform',
      payload: { activeLayerId: 'layer-1', transforms: [] },
    });
    floatingEditPresentationOwner.clear('move');

    expect(floatingEditPresentationOwner.current()).toMatchObject({ kind: 'transform' });
  });

  it('rejects a stale Move generation after Transform takes ownership', () => {
    const owner = new FloatingEditPresentationOwner();
    const moveGeneration = owner.currentGeneration() + 1;
    owner.beginTransform({ activeLayerId: 'layer-1', transforms: [] });
    owner.presentMove(
      { layerId: 'layer-1', canvas: document.createElement('canvas') },
      moveGeneration
    );

    expect(owner.current()).toMatchObject({ kind: 'transform' });
  });
});
