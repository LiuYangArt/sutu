/**
 * @description 功能测试: [Feature]: 实现 Free Transform（自由变形）功能，对标 Photoshop
 * @issue #130
 */
import { describe, it, expect } from 'vitest';
import { FloatingEditPresentationOwner } from '@/components/Canvas/floatingEdit/presentationOwner';

describe('[Feature]: 实现 Free Transform（自由变形）功能，对标 Photoshop', () => {
  it('keeps one presentation owner across Move and Transform', () => {
    const owner = new FloatingEditPresentationOwner();
    const canvas = document.createElement('canvas');
    owner.present({ kind: 'move', payload: { layerId: 'layer-1', canvas } });
    owner.present({ kind: 'transform', payload: { activeLayerId: 'layer-1', transforms: [] } });

    expect(owner.current()?.kind).toBe('transform');
  });
});
