import { beforeEach, describe, expect, it } from 'vitest';
import { FAN_BRUSH_STYLES, useFanBrushStore } from '../fanBrush';

describe('fan brush session settings', () => {
  beforeEach(() => useFanBrushStore.getState().setStyle('fan-charcoal'));
  it('loads and resets the active style defaults', () => {
    useFanBrushStore.getState().setStyle('color-fan');
    useFanBrushStore.getState().setColorJitter(3);
    useFanBrushStore.getState().reset();
    expect(useFanBrushStore.getState()).toMatchObject({ styleId: 'color-fan', textureId: 'wide-rake', colorJitter: FAN_BRUSH_STYLES['color-fan'].colorJitter });
  });
  it('keeps a session texture override isolated to the fan tool', () => {
    useFanBrushStore.getState().setTexture('dry-fibers');
    expect(useFanBrushStore.getState().textureId).toBe('dry-fibers');
    useFanBrushStore.getState().reset();
    expect(useFanBrushStore.getState().textureId).toBe('charcoal-taper');
  });
});
