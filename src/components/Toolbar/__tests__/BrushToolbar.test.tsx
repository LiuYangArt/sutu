import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BrushToolbar } from '../BrushToolbar';
import { useToolStore } from '@/stores/tool';
import { usePanelStore } from '@/stores/panel';

vi.mock('@/shortcuts/store', () => ({
  useShortcutLabel: () => 'Ctrl+F5',
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) =>
      (
        ({
          'toolbar.brush.size': 'Size',
          'toolbar.brush.flow': 'Flow',
          'toolbar.brush.opacity': 'Opacity',
          'toolbar.brush.clickToEdit': 'Click to edit',
          'toolbar.brush.pressureAffectsSize': 'Pressure affects size',
          'toolbar.brush.pressureAffectsFlow': 'Pressure affects flow',
          'toolbar.brush.pressureAffectsOpacity': 'Pressure affects opacity',
          'toolbar.brush.basicSmoothing': 'Basic Smoothing',
          'toolbar.brush.lineMode.ruler': 'Ruler',
          'toolbar.brush.tiling': 'Tiling',
          'toolbar.brush.tilingPreview': 'Tiling Preview',
          'toolbar.brush.tilingPreviewDisabledHint': 'Enable Tiling first to use preview',
          'toolbar.brush.openBrushLibrary': 'Brush Library (Ctrl+F5)',
          'toolbar.brush.openBrushSettings': 'Brush Settings',
          'toolbar.brush.eraserBackgroundMode': 'Eraser background mode',
          'toolbar.brush.eraseToBgColor': 'Erase to BG Color',
          'toolbar.brush.eraseToTransparent': 'Erase to Transparent',
        }) as Record<string, string>
      )[key] ?? key,
  }),
}));

describe('BrushToolbar', () => {
  beforeEach(() => {
    usePanelStore.setState((state) => ({
      ...state,
      panels: {
        ...state.panels,
        'brush-panel': { id: 'brush-panel', isOpen: false },
      },
    }));
    useToolStore.setState((state) => ({
      ...state,
      currentTool: 'brush',
      brushSize: 20,
      eraserSize: 20,
      brushFlow: 1,
      brushOpacity: 1,
      pressureSizeEnabled: false,
      pressureFlowEnabled: false,
      pressureOpacityEnabled: true,
      toolSmoothingMode: 'none',
      lineMode: 'classic',
      tilingEnabled: false,
      tilingPreviewEnabled: false,
      eraserBackgroundMode: 'background-color',
    }));
  });

  it('toggles basic smoothing from the toolbar', () => {
    render(<BrushToolbar />);

    const button = screen.getByRole('button', { name: 'Basic Smoothing' });
    expect(button).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(button);

    expect(useToolStore.getState().toolSmoothingMode).toBe('basic');
  });
});
