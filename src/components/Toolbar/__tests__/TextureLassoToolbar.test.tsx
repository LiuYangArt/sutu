import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TextureLassoToolbar } from '../TextureLassoToolbar';
import { useSettingsStore } from '@/stores/settings';

describe('TextureLassoToolbar', () => {
  beforeEach(() => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        textureLassoTextureId: 'radial-grain',
        textureLassoSize: 200,
        textureLassoJitter: 0.44,
        textureLassoColorStroke: 1,
        textureLassoOpacity: 1,
        textureLassoConstrainToLasso: false,
      },
    }));
  });

  it('updates texture lasso settings independently', () => {
    render(<TextureLassoToolbar />);
    fireEvent.click(screen.getByTitle('Texture'));
    fireEvent.click(screen.getByRole('option', { name: 'Dry Fibers' }));
    fireEvent.change(screen.getByRole('slider', { name: 'Size' }), {
      target: { value: '350' },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'Jitter' }), {
      target: { value: '25' },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'Color Stroke' }), {
      target: { value: '60' },
    });
    fireEvent.change(screen.getByRole('slider', { name: 'Opacity' }), {
      target: { value: '75' },
    });
    const constrainButton = screen.getByRole('button', { name: 'Constrain to Lasso' });
    expect(constrainButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(constrainButton);

    expect(useSettingsStore.getState().general).toMatchObject({
      textureLassoTextureId: 'dry-fibers',
      textureLassoSize: 350,
      textureLassoJitter: 0.25,
      textureLassoColorStroke: 0.6,
      textureLassoOpacity: 0.75,
      textureLassoConstrainToLasso: true,
    });
    expect(constrainButton).toHaveAttribute('aria-pressed', 'true');
  });
});
