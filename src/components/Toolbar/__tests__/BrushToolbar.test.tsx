import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BrushToolbar } from '../BrushToolbar';
import { useToolStore } from '@/stores/tool';
import { usePanelStore } from '@/stores/panel';
import { useToastStore } from '@/stores/toast';
import { useDocumentStore } from '@/stores/document';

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
          'toolbar.brush.skysphereTiling': 'Horizontal seamless tiling',
          'toolbar.brush.skysphereTilingForced':
            'Skysphere documents always use horizontal seamless tiling',
          'toolbar.brush.skysphereTilingPreview': 'Preview horizontal seam',
          'toolbar.brush.tilingPreviewDisabledHint': 'Enable Tiling first to use preview',
          'toolbar.brush.tilingPreviewUnsupportedHint':
            "Current canvas exceeds this device's GPU tiling preview limit.",
          'toolbar.brush.tilingPreviewUnsupportedToast':
            'GPU tiling preview is unavailable for the current canvas size.',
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
    useToastStore.setState({ toasts: [] });
    useDocumentStore.setState((state) => ({
      ...state,
      metadata: { documentKind: 'canvas' },
      width: 4000,
      height: 3000,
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
      gpuTilingPreviewSupported: true,
      gpuTilingPreviewMaxCanvasDimension: null,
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

  it('shows forced active tiling for skysphere documents', () => {
    useDocumentStore.setState((state) => ({
      ...state,
      metadata: { documentKind: 'skysphere' },
    }));
    useToolStore.setState((state) => ({
      ...state,
      tilingEnabled: false,
      tilingPreviewEnabled: false,
      gpuTilingPreviewSupported: true,
    }));

    render(<BrushToolbar />);

    const tilingButton = screen.getByRole('button', { name: 'Tiling' });
    expect(tilingButton).toBeDisabled();
    expect(tilingButton).toHaveClass('active');
    expect(tilingButton).toHaveAttribute('aria-pressed', 'true');
    expect(tilingButton).toHaveAttribute(
      'title',
      'Skysphere documents always use horizontal seamless tiling'
    );
    expect(screen.getByRole('button', { name: 'Preview horizontal seam' })).not.toBeDisabled();
  });
  it('toggles skysphere seam preview while tiling is forced active', () => {
    useDocumentStore.setState((state) => ({
      ...state,
      metadata: { documentKind: 'skysphere' },
    }));
    useToolStore.setState((state) => ({
      ...state,
      tilingEnabled: false,
      tilingPreviewEnabled: false,
      gpuTilingPreviewSupported: true,
    }));

    render(<BrushToolbar />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview horizontal seam' }));

    expect(useToolStore.getState().tilingPreviewEnabled).toBe(true);
  });

  it('blocks tiling preview when runtime support reports the canvas is too large', () => {
    useToolStore.setState((state) => ({
      ...state,
      tilingEnabled: true,
      tilingPreviewEnabled: false,
      gpuTilingPreviewSupported: false,
      gpuTilingPreviewMaxCanvasDimension: 2730,
    }));

    render(<BrushToolbar />);

    const button = screen.getByRole('button', { name: 'Tiling Preview' });
    fireEvent.click(button);

    expect(useToolStore.getState().tilingPreviewEnabled).toBe(false);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });
});
