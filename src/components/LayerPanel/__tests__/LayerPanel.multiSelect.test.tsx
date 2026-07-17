import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { LayerPanel } from '../index';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useToastStore } from '@/stores/toast';

function createLayer(id: string, name: string, overrides?: Partial<Layer>): Layer {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    ...overrides,
  };
}

describe('LayerPanel multi selection', () => {
  beforeEach(() => {
    useDocumentStore.getState().reset();
    useToastStore.setState({ toasts: [] });
    const win = window as Window & {
      __canvasPreviewLayerBlendMode?: (ids: string[], value: Layer['blendMode']) => number;
      __canvasClearLayerBlendModePreview?: () => number;
      __canvasCommitTransformBeforeLayerSwitch?: (nextLayerId: string) => Promise<boolean>;
      __canvasSetLayerOpacity?: (ids: string[], value: number) => number;
      __canvasSetLayerBlendMode?: (ids: string[], value: Layer['blendMode']) => number;
      __canvasBeforeLayerMutation?: (reason?: string) => void;
    };
    delete win.__canvasPreviewLayerBlendMode;
    delete win.__canvasClearLayerBlendModePreview;
    delete win.__canvasCommitTransformBeforeLayerSwitch;
    delete win.__canvasSetLayerOpacity;
    delete win.__canvasSetLayerBlendMode;
    delete win.__canvasBeforeLayerMutation;

    const layers: Layer[] = [
      createLayer('layer_a', 'A'),
      createLayer('layer_b', 'B', { isBackground: true }),
      createLayer('layer_c', 'C', { locked: true }),
      createLayer('layer_d', 'D'),
    ];
    useDocumentStore.setState({
      layers,
      activeLayerId: 'layer_d',
      selectedLayerIds: ['layer_d'],
      layerSelectionAnchorId: 'layer_d',
      width: 800,
      height: 600,
    });
  });

  it('supports Shift range select and Ctrl toggle', () => {
    render(<LayerPanel />);

    const items = screen.getAllByTestId('layer-item');
    expect(items).toHaveLength(4);

    fireEvent.click(items[0]!);
    fireEvent.click(items[3]!, { shiftKey: true });

    expect(useDocumentStore.getState().selectedLayerIds).toEqual([
      'layer_d',
      'layer_c',
      'layer_b',
      'layer_a',
    ]);

    fireEvent.click(items[1]!, { ctrlKey: true });
    expect(useDocumentStore.getState().selectedLayerIds).toEqual(['layer_d', 'layer_b', 'layer_a']);
  });

  it('batch renames selected layers with F2 dialog from top to bottom', () => {
    render(<LayerPanel />);
    const items = screen.getAllByTestId('layer-item');

    fireEvent.click(items[0]!);
    fireEvent.click(items[1]!, { ctrlKey: true });
    fireEvent.keyDown(document, { key: 'F2' });
    expect(screen.getByRole('dialog', { name: /batch rename layers/i })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/base name/i), { target: { value: 'newname' } });
    fireEvent.click(screen.getByRole('button', { name: /apply/i }));

    const state = useDocumentStore.getState();
    const top = state.layers.find((layer) => layer.id === 'layer_d');
    const next = state.layers.find((layer) => layer.id === 'layer_c');
    expect(top?.name).toBe('newname');
    expect(next?.name).toBe('newname_001');
    expect(screen.queryByRole('dialog', { name: /batch rename layers/i })).not.toBeInTheDocument();
  });

  it('shows key layer operations in context menu', () => {
    const mergeAllSpy = vi.fn(() => 1);
    const win = window as Window & { __canvasMergeAllLayers?: () => number };
    win.__canvasMergeAllLayers = mergeAllSpy;

    render(<LayerPanel />);
    const items = screen.getAllByTestId('layer-item');

    fireEvent.click(items[0]!);
    fireEvent.click(items[1]!, { ctrlKey: true });
    fireEvent.contextMenu(items[0]!);

    const contextMenu = document.querySelector('.layer-context-menu') as HTMLElement | null;
    expect(contextMenu).toBeTruthy();
    if (!contextMenu) return;
    const menu = within(contextMenu);
    expect(menu.getByRole('button', { name: /new layer/i })).toBeInTheDocument();
    expect(menu.getByRole('button', { name: /batch rename/i })).toBeInTheDocument();
    expect(menu.getByRole('button', { name: /curves adjustment/i })).toBeEnabled();
    expect(menu.getByRole('button', { name: /free transform/i })).toBeEnabled();
    expect(menu.getByRole('button', { name: /copy active layer image/i })).toBeEnabled();
    expect(menu.getByRole('button', { name: /merge selected layers/i })).toBeEnabled();
    expect(menu.getByRole('button', { name: /merge all layers/i })).toBeEnabled();

    fireEvent.click(menu.getByRole('button', { name: /merge all layers/i }));
    expect(mergeAllSpy).toHaveBeenCalledTimes(1);

    delete win.__canvasMergeAllLayers;
  });

  it('invokes canvas free transform entry from context menu', () => {
    const openTransformSpy = vi.fn(() => true);
    const win = window as Window & { __canvasOpenFreeTransform?: () => boolean };
    win.__canvasOpenFreeTransform = openTransformSpy;

    render(<LayerPanel />);
    const items = screen.getAllByTestId('layer-item');

    fireEvent.contextMenu(items[0]!);

    const contextMenu = document.querySelector('.layer-context-menu') as HTMLElement | null;
    expect(contextMenu).toBeTruthy();
    if (!contextMenu) return;

    fireEvent.click(within(contextMenu).getByRole('button', { name: /free transform/i }));
    expect(openTransformSpy).toHaveBeenCalledTimes(1);
  });

  it('invokes canvas copy image entry from context menu', () => {
    const copyImageSpy = vi.fn();
    const win = window as Window & { __canvasCopyImage?: () => void };
    win.__canvasCopyImage = copyImageSpy;

    render(<LayerPanel />);
    const items = screen.getAllByTestId('layer-item');

    fireEvent.contextMenu(items[0]!);

    const contextMenu = document.querySelector('.layer-context-menu') as HTMLElement | null;
    expect(contextMenu).toBeTruthy();
    if (!contextMenu) return;

    fireEvent.click(within(contextMenu).getByRole('button', { name: /copy active layer image/i }));
    expect(copyImageSpy).toHaveBeenCalledTimes(1);
  });

  it('opens context menu on layer list empty area', () => {
    render(<LayerPanel />);
    const layerList = document.querySelector('.layer-list') as HTMLElement | null;
    expect(layerList).toBeTruthy();
    if (!layerList) return;

    fireEvent.contextMenu(layerList);

    const contextMenu = document.querySelector('.layer-context-menu') as HTMLElement | null;
    expect(contextMenu).toBeTruthy();
    if (!contextMenu) return;

    const menu = within(contextMenu);
    expect(menu.getByRole('button', { name: /new layer/i })).toBeInTheDocument();
  });

  it('applies batch opacity/blend and skips locked/background layers', () => {
    render(<LayerPanel />);
    const items = screen.getAllByTestId('layer-item');

    fireEvent.click(items[0]!);
    fireEvent.click(items[1]!, { ctrlKey: true });
    fireEvent.click(items[2]!, { ctrlKey: true });

    const opacitySlider = screen.getByRole('slider');
    fireEvent.change(opacitySlider, { target: { value: '40' } });

    let state = useDocumentStore.getState();
    expect(state.layers.find((layer) => layer.id === 'layer_d')?.opacity).toBe(40);
    expect(state.layers.find((layer) => layer.id === 'layer_c')?.opacity).toBe(100);
    expect(state.layers.find((layer) => layer.id === 'layer_b')?.opacity).toBe(100);

    fireEvent.click(screen.getByRole('button', { name: /normal/i }));
    fireEvent.click(screen.getByRole('option', { name: /multiply/i }));

    state = useDocumentStore.getState();
    expect(state.layers.find((layer) => layer.id === 'layer_d')?.blendMode).toBe('multiply');
    expect(state.layers.find((layer) => layer.id === 'layer_c')?.blendMode).toBe('normal');
    expect(state.layers.find((layer) => layer.id === 'layer_b')?.blendMode).toBe('normal');
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });
  it('anchors floating selections before fallback layer property edits', () => {
    const beforeLayerMutation = vi.fn();
    const win = window as Window & { __canvasBeforeLayerMutation?: (reason?: string) => void };
    win.__canvasBeforeLayerMutation = beforeLayerMutation;

    render(<LayerPanel />);
    const opacitySlider = screen.getByRole('slider');
    fireEvent.change(opacitySlider, { target: { value: '40' } });

    fireEvent.click(screen.getByRole('button', { name: /normal/i }));
    fireEvent.click(screen.getByRole('option', { name: /multiply/i }));

    expect(beforeLayerMutation).toHaveBeenCalledWith('layer-opacity');
    expect(beforeLayerMutation).toHaveBeenCalledWith('layer-blend-mode');
  });
  it('does not double-anchor layer property edits when canvas handlers are registered', () => {
    const beforeLayerMutation = vi.fn();
    const setOpacity = vi.fn(() => 1);
    const setBlendMode = vi.fn(() => 1);
    const win = window as Window & {
      __canvasBeforeLayerMutation?: (reason?: string) => void;
      __canvasSetLayerOpacity?: (ids: string[], value: number) => number;
      __canvasSetLayerBlendMode?: (ids: string[], value: Layer['blendMode']) => number;
    };
    win.__canvasBeforeLayerMutation = beforeLayerMutation;
    win.__canvasSetLayerOpacity = setOpacity;
    win.__canvasSetLayerBlendMode = setBlendMode;

    render(<LayerPanel />);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: /normal/i }));
    fireEvent.click(screen.getByRole('option', { name: /multiply/i }));

    expect(setOpacity).toHaveBeenCalledWith(['layer_d'], 40);
    expect(setBlendMode).toHaveBeenCalledWith(['layer_d'], 'multiply');
    expect(beforeLayerMutation).not.toHaveBeenCalled();
  });
  it('anchors floating selections before fallback layer reordering', () => {
    const beforeLayerMutation = vi.fn();
    const win = window as Window & { __canvasBeforeLayerMutation?: (reason?: string) => void };
    win.__canvasBeforeLayerMutation = beforeLayerMutation;

    render(<LayerPanel />);
    const items = screen.getAllByTestId('layer-item');
    const dragHandle = items[0]!.querySelector('.drag-handle') as HTMLElement;
    const dataTransfer = { setData: vi.fn(), dropEffect: 'move' } as unknown as DataTransfer;
    fireEvent.mouseDown(dragHandle);
    fireEvent.dragStart(items[0]!, { dataTransfer });
    fireEvent.dragOver(items[3]!, { dataTransfer });
    fireEvent.drop(items[3]!, { dataTransfer });

    expect(beforeLayerMutation).toHaveBeenCalledWith('layer-reorder');
  });

  it('previews blend mode on hover and clears preview when leaving dropdown', () => {
    const previewSpy = vi.fn(() => 1);
    const clearSpy = vi.fn(() => 1);
    const win = window as Window & {
      __canvasPreviewLayerBlendMode?: (ids: string[], value: Layer['blendMode']) => number;
      __canvasClearLayerBlendModePreview?: () => number;
    };
    win.__canvasPreviewLayerBlendMode = previewSpy;
    win.__canvasClearLayerBlendModePreview = clearSpy;

    render(<LayerPanel />);

    fireEvent.click(screen.getByRole('button', { name: /normal/i }));
    fireEvent.mouseEnter(screen.getByRole('option', { name: /multiply/i }));
    expect(previewSpy).toHaveBeenCalledWith(['layer_d'], 'multiply');

    const dropdown = document.querySelector('.blend-mode-dropdown') as HTMLElement | null;
    expect(dropdown).toBeTruthy();
    if (!dropdown) return;

    fireEvent.mouseLeave(dropdown);
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('commits active free transform before switching layer', async () => {
    const commitSpy = vi.fn(async () => true);
    const win = window as Window & {
      __canvasCommitTransformBeforeLayerSwitch?: (nextLayerId: string) => Promise<boolean>;
    };
    win.__canvasCommitTransformBeforeLayerSwitch = commitSpy;

    render(<LayerPanel />);

    const items = screen.getAllByTestId('layer-item');
    fireEvent.click(items[1]!);

    expect(commitSpy).toHaveBeenCalledWith('layer_c');
    await waitFor(() => {
      expect(useDocumentStore.getState().activeLayerId).toBe('layer_c');
    });
  });

  it('blocks layer switch when free transform auto-commit fails', async () => {
    const commitSpy = vi.fn(async () => false);
    const win = window as Window & {
      __canvasCommitTransformBeforeLayerSwitch?: (nextLayerId: string) => Promise<boolean>;
    };
    win.__canvasCommitTransformBeforeLayerSwitch = commitSpy;

    render(<LayerPanel />);

    const items = screen.getAllByTestId('layer-item');
    fireEvent.click(items[1]!);

    await waitFor(() => {
      expect(useDocumentStore.getState().activeLayerId).toBe('layer_d');
    });
    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
  });

  it('activates the layer on a plain thumbnail click', () => {
    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');

    fireEvent.click(thumbnails[2]!);

    expect(useDocumentStore.getState().activeLayerId).toBe('layer_b');
  });

  it('loads alpha selection on Ctrl+thumbnail click without changing layer selection', () => {
    const loadAlphaSpy = vi.fn(async () => 'applied' as const);
    window.__canvasLoadLayerAlphaSelection = loadAlphaSpy;

    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');
    // layer_c is locked; loading its alpha must still work.
    fireEvent.click(thumbnails[1]!, { ctrlKey: true });

    expect(loadAlphaSpy).toHaveBeenCalledTimes(1);
    expect(loadAlphaSpy).toHaveBeenCalledWith('layer_c');
    const state = useDocumentStore.getState();
    expect(state.activeLayerId).toBe('layer_d');
    expect(state.selectedLayerIds).toEqual(['layer_d']);
    expect(state.layerSelectionAnchorId).toBe('layer_d');
    expect(useToastStore.getState().toasts).toHaveLength(0);

    delete window.__canvasLoadLayerAlphaSelection;
  });

  it('treats Meta+thumbnail click the same as Ctrl', () => {
    const loadAlphaSpy = vi.fn(async () => 'applied' as const);
    window.__canvasLoadLayerAlphaSelection = loadAlphaSpy;

    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');
    fireEvent.click(thumbnails[2]!, { metaKey: true });

    expect(loadAlphaSpy).toHaveBeenCalledTimes(1);
    expect(loadAlphaSpy).toHaveBeenCalledWith('layer_b');
    expect(useDocumentStore.getState().activeLayerId).toBe('layer_d');

    delete window.__canvasLoadLayerAlphaSelection;
  });

  it('loads alpha for hidden layers too', () => {
    const loadAlphaSpy = vi.fn(async () => 'applied' as const);
    window.__canvasLoadLayerAlphaSelection = loadAlphaSpy;
    useDocumentStore.setState((state) => ({
      layers: state.layers.map((layer) =>
        layer.id === 'layer_b' ? { ...layer, visible: false } : layer
      ),
    }));

    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');
    fireEvent.click(thumbnails[2]!, { ctrlKey: true });

    expect(loadAlphaSpy).toHaveBeenCalledWith('layer_b');

    delete window.__canvasLoadLayerAlphaSelection;
  });

  it('keeps range selection on Shift+thumbnail click', () => {
    const loadAlphaSpy = vi.fn(async () => 'applied' as const);
    window.__canvasLoadLayerAlphaSelection = loadAlphaSpy;

    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');
    fireEvent.click(thumbnails[1]!, { shiftKey: true });

    expect(loadAlphaSpy).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().selectedLayerIds).toEqual(['layer_d', 'layer_c']);

    delete window.__canvasLoadLayerAlphaSelection;
  });

  it('ignores Ctrl+Shift+thumbnail for alpha loading and keeps row semantics', () => {
    const loadAlphaSpy = vi.fn(async () => 'applied' as const);
    window.__canvasLoadLayerAlphaSelection = loadAlphaSpy;

    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');
    fireEvent.click(thumbnails[2]!, { ctrlKey: true, shiftKey: true });

    expect(loadAlphaSpy).not.toHaveBeenCalled();
    expect(useDocumentStore.getState().selectedLayerIds).toEqual(['layer_d', 'layer_c', 'layer_b']);

    delete window.__canvasLoadLayerAlphaSelection;
  });

  it('shows an error toast when the canvas bridge is missing', () => {
    render(<LayerPanel />);
    const thumbnails = screen.getAllByTestId('layer-thumbnail');
    fireEvent.click(thumbnails[0]!, { ctrlKey: true });

    expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
    expect(useDocumentStore.getState().activeLayerId).toBe('layer_d');
  });
});
