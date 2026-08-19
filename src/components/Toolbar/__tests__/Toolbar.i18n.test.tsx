import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Toolbar } from '../index';
import { useI18nStore } from '@/stores/i18n';
import { useSettingsStore } from '@/stores/settings';
import { useFileStore } from '@/stores/file';
import { useDocumentStore } from '@/stores/document';
import { useToolStore } from '@/stores/tool';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import { useViewportStore } from '@/stores/viewport';
import { useToastStore } from '@/stores/toast';
import { useArtboardStore } from '@/stores/artboard';

function seedI18n(): void {
  useI18nStore.setState((state) => ({
    ...state,
    catalogs: {
      'en-US': {
        meta: { code: 'en-US', displayName: 'English', nativeName: 'English' },
        source: 'builtin',
        messages: {
          'toolbar.menu.title': 'Menu',
          'toolbar.menu.new': 'New',
          'toolbar.menu.newArtboard': 'New Artboard',
          'toolbar.skyspherePreview.toggle': 'Toggle skysphere preview',
          'toolbar.skyspherePreview.sphere': 'Show sphere preview',
          'toolbar.skyspherePreview.plane': 'Show plane canvas',
          'toolbar.skysphereEnter.title': 'Enter skysphere mode',
          'toolbar.skysphereEnter.requires2to1':
            'Skysphere mode requires a 2:1 canvas. Resize the image ratio first.',
          'toolbar.menu.open': 'Open',
          'toolbar.menu.openRecent': 'Open Recent',
          'toolbar.menu.noRecentFiles': 'No recent files',
          'toolbar.menu.save': 'Save',
          'toolbar.menu.saveAs': 'Save As',
          'toolbar.menu.saveArtboardWorkspace': 'Save Artboard Workspace',
          'toolbar.menu.saveArtboardWorkspaceAs': 'Save Artboard Workspace As .sutu',
          'toolbar.menu.export': 'Quick Export',
          'toolbar.menu.settings': 'Settings',
          'toolbar.menu.about': 'About',
          'toolbar.menu.panels': 'Panels',
          'toolbar.menu.panels.brushSettings': 'Brush Settings',
          'toolbar.menu.panels.gradientEditor': 'Gradient Editor',
          'toolbar.menu.panels.history': 'History',
          'toolbar.menu.panels.patternLibrary': 'Pattern Library',
          'toolbar.menu.panels.brushLibrary': 'Brush Library',
          'toolbar.menu.exit': 'Exit',
          'toolbar.aiGenerator': 'Nano Banana AI',
          'toolbar.canvasSize': 'Canvas Size',
          'toolbar.quickExportShortcutTitle': 'Quick Export (Ctrl+Shift+E)',
          'toolbar.zoomOut': 'Zoom Out',
          'toolbar.zoomIn': 'Zoom In',
          'toolbar.resetZoom': 'Reset Zoom',
          'toolbar.undo': 'Undo',
          'toolbar.redo': 'Redo',
          'toolbar.transform.mode': 'Transform Mode',
          'toolbar.brush.size': 'Size',
          'toolbar.brush.flow': 'Flow',
          'toolbar.brush.opacity': 'Opacity',
          'toolbar.brush.clickToEdit': 'Click to edit',
          'toolbar.brush.pressureAffectsSize': 'Pressure affects size',
          'toolbar.brush.pressureAffectsFlow': 'Pressure affects flow',
          'toolbar.brush.pressureAffectsOpacity': 'Pressure affects opacity',
          'toolbar.brush.basicSmoothing': 'Basic Smoothing',
          'common.clickToEditValue': 'Click to edit value',
          'toolbar.brush.lineMode': 'Line Mode',
          'toolbar.brush.lineMode.classic': 'Classic',
          'toolbar.brush.lineMode.ruler': 'Ruler',
          'toolbar.brush.tiling': 'Tiling',
          'toolbar.brush.tilingPreview': 'Tiling Preview',
          'toolbar.brush.skysphereTiling': 'Panorama Seam',
          'toolbar.brush.skysphereTilingPreview': 'Seam Preview',
          'toolbar.brush.tilingPreviewDisabledHint': 'Enable Tiling first to use preview',
          'toolbar.brush.openBrushLibrary': 'Brush Library (Ctrl+F5)',
          'toolbar.brush.openBrushSettings': 'Brush Settings',
          'toolbar.eyedropper.sampleSize': 'Sample Size',
          'toolbar.eyedropper.sampleSize.point': 'Point Sample',
          'toolbar.eyedropper.sampleSize.3': '3 by 3 Average',
          'toolbar.eyedropper.sampleSize.5': '5 by 5 Average',
          'toolbar.eyedropper.sampleSize.11': '11 by 11 Average',
          'toolbar.eyedropper.sampleSize.31': '31 by 31 Average',
          'toolbar.eyedropper.sampleSize.51': '51 by 51 Average',
          'toolbar.eyedropper.sampleSize.101': '101 by 101 Average',
          'transform.mode.auto': 'Auto',
          'transform.mode.scale': 'Scale',
          'transform.mode.rotate': 'Rotate',
          'transform.mode.skew': 'Skew',
          'transform.mode.distort': 'Distort',
          'transform.mode.perspective': 'Perspective',
          'transform.mode.warp': 'Warp',
          'transform.property.x': 'X',
          'transform.property.y': 'Y',
          'transform.property.w': 'W',
          'transform.property.h': 'H',
          'transform.property.angle': 'Angle',
          'transform.property.link': 'Link',
          'transform.action.commit': 'Commit',
          'transform.action.cancel': 'Cancel',
        },
      },
    },
    availableLocales: [{ code: 'en-US', displayName: 'English', nativeName: 'English' }],
    currentLocale: 'en-US',
    initialized: true,
  }));
}

describe('Toolbar i18n rendering', () => {
  beforeEach(() => {
    seedI18n();
    useSettingsStore.setState((state) => ({
      ...state,
      general: {
        ...state.general,
        recentFiles: [],
      },
    }));
    useFileStore.setState((state) => ({
      ...state,
      isSaving: false,
      isLoading: false,
    }));
    useDocumentStore.setState((state) => ({
      ...state,
      width: 4000,
      height: 3000,
      metadata: { documentKind: 'canvas' },
      isDirty: false,
      filePath: null,
    }));
    useViewportStore.setState((state) => ({
      ...state,
      skysphereViewMode: 'plane',
    }));
    useToastStore.setState({ toasts: [] });
    useToolStore.setState((state) => ({
      ...state,
      currentTool: 'brush',
      eyedropperSampleSize: 1,
      lineMode: 'ruler',
      toolSmoothingMode: 'none',
      tilingEnabled: false,
      tilingPreviewEnabled: false,
    }));
    useTransformToolbarStore.getState().reset();
    useArtboardStore.setState((state) => ({
      ...state,
      appMode: 'canvas-edit',
      currentBoard: null,
      currentBoardPath: null,
      linkedSession: null,
    }));
  });

  it('renders translated menu labels', () => {
    render(<Toolbar />);

    expect(screen.getByTitle('Nano Banana AI')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Menu'));

    expect(screen.getByText('New')).toBeInTheDocument();
    expect(screen.queryByText('New Skysphere')).not.toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Quick Export')).toBeInTheDocument();
    expect(screen.getByText('Settings')).toBeInTheDocument();
    expect(screen.getByText('Ctrl+Alt+Shift+U')).toBeInTheDocument();
  });

  it('uses explicit workspace save labels while browsing an artboard', () => {
    useArtboardStore.setState((state) => ({
      ...state,
      appMode: 'artboard-browse',
      currentBoard: {
        version: 1,
        boardId: 'board-1',
        title: 'Board',
        viewport: { scale: 1, offsetX: 0, offsetY: 0 },
        storageKind: 'web-managed',
        items: [],
        lastOpenedItemId: null,
        snapEnabled: false,
        gridEnabled: false,
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    }));

    render(<Toolbar />);
    fireEvent.click(screen.getByTitle('Menu'));

    expect(screen.getByText('Save Artboard Workspace')).toBeInTheDocument();
    expect(screen.getByText('Save Artboard Workspace As .sutu')).toBeInTheDocument();
    expect(screen.queryByText('Save')).not.toBeInTheDocument();
  });

  it('keeps canvas save actions and adds workspace actions during artboard canvas editing', () => {
    useArtboardStore.setState((state) => ({
      ...state,
      appMode: 'artboard-inline-edit',
      currentBoard: {
        version: 1,
        boardId: 'board-1',
        title: 'Board',
        viewport: { scale: 1, offsetX: 0, offsetY: 0 },
        storageKind: 'web-managed',
        items: [],
        lastOpenedItemId: null,
        snapEnabled: false,
        gridEnabled: false,
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    }));

    render(<Toolbar />);
    fireEvent.click(screen.getByTitle('Menu'));

    expect(screen.getByText((_, element) => element?.textContent === 'Save *')).toBeInTheDocument();
    expect(screen.getByText('Save As')).toBeInTheDocument();
    expect(screen.getByText('Save Artboard Workspace')).toBeInTheDocument();
    expect(screen.getByText('Save Artboard Workspace As .sutu')).toBeInTheDocument();
  });

  it('disables workspace save actions while an artboard save is pending', () => {
    useArtboardStore.setState((state) => ({
      ...state,
      appMode: 'artboard-browse',
      isSaving: true,
    }));

    render(<Toolbar />);
    fireEvent.click(screen.getByTitle('Menu'));

    expect(screen.getByRole('button', { name: 'Save Artboard Workspace Ctrl+S' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Save Artboard Workspace As .sutu Ctrl+Shift+S' })
    ).toBeDisabled();
  });

  it('enters skysphere mode only for 2:1 canvases', () => {
    useDocumentStore.setState((state) => ({
      ...state,
      width: 4096,
      height: 2048,
      metadata: { documentKind: 'canvas' },
    }));

    const { rerender } = render(<Toolbar />);

    fireEvent.click(screen.getByRole('button', { name: 'Enter skysphere mode' }));

    expect(useDocumentStore.getState().metadata.documentKind).toBe('skysphere');
    expect(useViewportStore.getState().skysphereViewMode).toBe('sphere');

    act(() => {
      useDocumentStore.setState((state) => ({
        ...state,
        width: 4000,
        height: 3000,
        metadata: { documentKind: 'canvas' },
      }));
      useViewportStore.setState((state) => ({ ...state, skysphereViewMode: 'plane' }));
      useToastStore.setState({ toasts: [] });
    });
    rerender(<Toolbar />);

    fireEvent.click(screen.getByRole('button', { name: 'Enter skysphere mode' }));

    expect(useDocumentStore.getState().metadata.documentKind).toBe('canvas');
    expect(useToastStore.getState().toasts[0]?.message).toBe(
      'Skysphere mode requires a 2:1 canvas. Resize the image ratio first.'
    );
  });
  it('renders eyedropper sample size selector only for eyedropper tool', () => {
    const { rerender } = render(<Toolbar />);

    expect(screen.queryByRole('button', { name: 'Point Sample ▾' })).not.toBeInTheDocument();

    act(() => {
      useToolStore.setState((state) => ({
        ...state,
        currentTool: 'eyedropper',
        eyedropperSampleSize: 1,
      }));
    });
    rerender(<Toolbar />);

    fireEvent.click(screen.getByRole('button', { name: 'Point Sample' }));
    fireEvent.click(screen.getByRole('option', { name: '5 by 5 Average' }));

    expect(useToolStore.getState().eyedropperSampleSize).toBe(5);
  });

  it('renders transform controls in top toolbar when current tool is transform', () => {
    useToolStore.setState((state) => ({
      ...state,
      currentTool: 'transform',
    }));
    useTransformToolbarStore.getState().setSnapshot({
      isActive: true,
      modeLock: 'auto',
      linkEnabled: true,
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      displayAngleDeg: 0,
      canLocalUndo: true,
      canLocalRedo: true,
    });

    render(<Toolbar />);

    expect(screen.getByTestId('transform-toolbar')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Transform Mode' }));
    expect(screen.getAllByRole('option').map((option) => option.textContent?.trim())).toEqual([
      'Auto',
      'Warp',
    ]);
    expect(screen.getByRole('button', { name: 'Commit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('renders tiling controls and keeps preview disabled before tiling is enabled', () => {
    render(<Toolbar />);

    const tilingButton = screen.getByRole('button', { name: 'Tiling' });
    const previewButton = screen.getByRole('button', { name: 'Tiling Preview' });

    expect(previewButton).toBeDisabled();

    fireEvent.click(tilingButton);
    expect(useToolStore.getState().tilingEnabled).toBe(true);
    expect(previewButton).not.toBeDisabled();

    fireEvent.click(previewButton);
    expect(useToolStore.getState().tilingPreviewEnabled).toBe(true);
  });

  it('renders brush smoothing toggle and toggles active state', () => {
    render(<Toolbar />);

    const button = screen.getByRole('button', { name: 'Basic Smoothing' });
    expect(button).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(button);

    expect(useToolStore.getState().toolSmoothingMode).toBe('basic');
  });

  it('renders ruler toggle button and updates store when toggled', () => {
    render(<Toolbar />);

    const rulerToggleButton = screen.getByRole('button', { name: 'Ruler' });
    expect(rulerToggleButton.className).toContain('active');
    expect(useToolStore.getState().lineMode).toBe('ruler');

    fireEvent.click(rulerToggleButton);
    expect(useToolStore.getState().lineMode).toBe('classic');
    expect(rulerToggleButton.className).not.toContain('active');

    fireEvent.click(rulerToggleButton);
    expect(useToolStore.getState().lineMode).toBe('ruler');
    expect(rulerToggleButton.className).toContain('active');
  });

  it('restores preview preference when tiling is toggled off and on', () => {
    render(<Toolbar />);

    const tilingButton = screen.getByRole('button', { name: 'Tiling' });
    const previewButton = screen.getByRole('button', { name: 'Tiling Preview' });

    fireEvent.click(tilingButton);
    fireEvent.click(previewButton);
    expect(useToolStore.getState().tilingPreviewEnabled).toBe(true);

    fireEvent.click(tilingButton);
    expect(useToolStore.getState().tilingEnabled).toBe(false);
    expect(useToolStore.getState().tilingPreviewEnabled).toBe(true);
    expect(previewButton).toBeDisabled();

    fireEvent.click(tilingButton);
    expect(useToolStore.getState().tilingEnabled).toBe(true);
    expect(useToolStore.getState().tilingPreviewEnabled).toBe(true);
    expect(previewButton).not.toBeDisabled();
  });
});
