import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { GradientToolbar } from '../GradientToolbar';
import { useGradientStore } from '@/stores/gradient';
import { usePanelStore } from '@/stores/panel';
import { useToolStore } from '@/stores/tool';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) =>
      (
        ({
          'common.clickToEditValue': 'Click to edit value',
          'toolbar.gradient.opacity': 'Opacity',
          'toolbar.gradient.mode': 'Mode',
          'toolbar.gradient.blendMode': 'Blend Mode',
          'toolbar.gradient.openGradientEditor': 'Open Gradient Editor',
          'toolbar.gradient.quickPresets': 'Quick Presets',
          'toolbar.gradient.gradientPresets': 'Gradient Presets',
          'toolbar.gradient.reverseGradient': 'Reverse Gradient',
          'toolbar.gradient.reverse': 'Reverse',
          'toolbar.gradient.ditherGradient': 'Dither Gradient',
          'toolbar.gradient.dither': 'Dither',
          'toolbar.gradient.useOpacityStops': 'Use Opacity Stops',
          'toolbar.gradient.transparency': 'Transparency',
          'toolbar.gradient.shape.linear': 'Linear',
          'toolbar.gradient.shape.radial': 'Radial',
          'toolbar.gradient.shape.angle': 'Angle',
          'toolbar.gradient.shape.reflected': 'Reflected',
          'toolbar.gradient.shape.diamond': 'Diamond',
          'blendMode.normal': 'Normal',
        }) as Record<string, string>
      )[key] ?? key,
  }),
}));

describe('GradientToolbar', () => {
  beforeEach(() => {
    usePanelStore.setState((state) => ({
      ...state,
      panels: {
        ...state.panels,
        'gradient-panel': { id: 'gradient-panel', isOpen: false },
      },
    }));
    useGradientStore.setState((state) => ({
      ...state,
      settings: {
        ...state.settings,
        opacity: 1,
        blendMode: 'normal',
        shape: 'linear',
        reverse: false,
        dither: false,
        transparency: true,
      },
    }));
    useToolStore.setState((state) => ({
      ...state,
      brushColor: '#000000',
      backgroundColor: '#ffffff',
    }));
  });

  it('updates opacity from numeric input', () => {
    render(<GradientToolbar />);

    fireEvent.click(screen.getByText('100%'));
    const input = screen.getByRole('textbox', { name: 'Opacity' });
    fireEvent.change(input, { target: { value: '42' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(useGradientStore.getState().settings.opacity).toBeCloseTo(0.42);
  });
});
