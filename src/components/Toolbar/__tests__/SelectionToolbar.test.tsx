import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SelectionToolbar } from '../SelectionToolbar';
import { useSettingsStore } from '@/stores/settings';
import { useSelectionStore } from '@/stores/selection';
import { useToolStore } from '@/stores/tool';

function resetSelectionToolbarSettings(): void {
  useSettingsStore.setState((state) => ({
    ...state,
    general: {
      ...state.general,
      selectionAutoFillEnabled: false,
      selectionAutoFillOpacity: 1,
      selectionFeatherRadiusPx: 0,
      lassoResultMode: 'selection',
      textureLassoTextureId: 'radial-grain',
      textureLassoSize: 200,
      textureLassoJitter: 0.44,
      textureLassoColorStroke: 1,
      textureLassoOpacity: 1,
    },
  }));

  useSelectionStore.getState().setSelectionShape('rect');
  useToolStore.setState((state) => ({
    ...state,
    currentTool: 'select',
  }));
}

function enableAutoFill(tool: 'select' | 'lasso' = 'select'): void {
  useSettingsStore.setState((state) => ({
    ...state,
    general: {
      ...state.general,
      selectionAutoFillEnabled: true,
      selectionAutoFillOpacity: 1,
      selectionFeatherRadiusPx: 0,
    },
  }));
  useToolStore.setState((state) => ({
    ...state,
    currentTool: tool,
  }));
}

describe('SelectionToolbar', () => {
  beforeEach(() => {
    resetSelectionToolbarSettings();
  });

  it('does not render translucent preview toggle', () => {
    render(<SelectionToolbar />);
    expect(screen.queryByRole('button', { name: 'Translucent Preview' })).not.toBeInTheDocument();
  });

  it('updates feather settings without starting a selection operation', () => {
    render(<SelectionToolbar />);

    const slider = screen.getByRole('slider', { name: 'Feather' });
    fireEvent.change(slider, { target: { value: '25' } });

    expect(useSettingsStore.getState().general.selectionFeatherRadiusPx).toBe(25);
    expect(useSelectionStore.getState().selectionMaskPending).toBe(false);
  });

  it('clamps feather numeric input to the hard maximum', () => {
    render(<SelectionToolbar />);

    fireEvent.click(screen.getByText('0px'));
    const input = screen.getByRole('textbox', { name: 'Feather' });
    fireEvent.change(input, { target: { value: '1500' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(useSettingsStore.getState().general.selectionFeatherRadiusPx).toBe(1000);
  });

  it('updates auto fill opacity from slider', () => {
    enableAutoFill();

    render(<SelectionToolbar />);

    const slider = screen.getByRole('slider', { name: 'Opacity' });
    fireEvent.change(slider, { target: { value: '0.37' } });

    expect(useSettingsStore.getState().general.selectionAutoFillOpacity).toBeCloseTo(0.37);
  });

  it('updates auto fill opacity from numeric input', () => {
    enableAutoFill();

    render(<SelectionToolbar />);

    fireEvent.click(screen.getByText('100%'));
    const input = screen.getByRole('textbox', { name: 'Opacity' });
    fireEvent.change(input, { target: { value: '42' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(useSettingsStore.getState().general.selectionAutoFillOpacity).toBeCloseTo(0.42);
  });

  it('shows only feather for lasso selection result', () => {
    useToolStore.setState((state) => ({ ...state, currentTool: 'lasso' }));
    render(<SelectionToolbar />);

    expect(screen.getByRole('slider', { name: 'Feather' })).toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: 'Opacity' })).not.toBeInTheDocument();
  });

  it('switches lasso from selection to solid fill', () => {
    useToolStore.setState((state) => ({ ...state, currentTool: 'lasso' }));
    render(<SelectionToolbar />);

    const trigger = screen.getByRole('button', { name: 'Lasso Result' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: 'Solid' }));

    expect(useSettingsStore.getState().general.lassoResultMode).toBe('solid');
    expect(screen.getByRole('slider', { name: 'Opacity' })).toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: 'Feather' })).not.toBeInTheDocument();
  });

  it('disables opacity slider when auto fill is off and enables it after toggle', () => {
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        selectionAutoFillEnabled: false,
        selectionAutoFillOpacity: 1,
        selectionFeatherRadiusPx: 0,
      },
    }));

    render(<SelectionToolbar />);
    const slider = screen.getByRole('slider', { name: 'Opacity' });
    const autoFillToggle = screen.getByRole('button', { name: 'Auto Fill Selection' });

    expect(slider).toBeDisabled();
    fireEvent.click(autoFillToggle);
    expect(slider).not.toBeDisabled();
  });

  it('keeps opacity numeric value non-editable when auto fill is off', () => {
    render(<SelectionToolbar />);

    fireEvent.click(screen.getByText('100%'));

    expect(screen.queryByRole('textbox', { name: 'Opacity' })).not.toBeInTheDocument();
  });

  it('toggles marquee shape between rect and circle', () => {
    render(<SelectionToolbar />);

    const rectButton = screen.getByRole('button', { name: 'Rectangular Marquee' });
    const circleButton = screen.getByRole('button', { name: 'Elliptical Marquee' });

    expect(rectButton).toHaveAttribute('aria-pressed', 'true');
    expect(circleButton).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(circleButton);

    expect(useSelectionStore.getState().selectionShape).toBe('circle');
    expect(circleButton).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(rectButton);

    expect(useSelectionStore.getState().selectionShape).toBe('rect');
    expect(rectButton).toHaveAttribute('aria-pressed', 'true');
  });
});
