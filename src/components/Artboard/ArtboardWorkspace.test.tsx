import { cleanup, fireEvent, render } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtboardDocumentV1 } from '@/artboard/types';

vi.mock('@/components/Toolbar', () => ({
  AppMenu: () => null,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (state: { appearance: { canvasBgColor: string } }) => unknown) =>
    selector({ appearance: { canvasBgColor: 'dark' } }),
}));

import { ArtboardWorkspace } from '@/components/Artboard/ArtboardWorkspace';
import { useArtboardStore } from '@/stores/artboard';

const initialState = useArtboardStore.getState();

function createBoard(): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board-test',
    title: 'Board',
    viewport: { scale: 1, offsetX: 20, offsetY: 30 },
    storageKind: 'desktop-file',
    items: [
      {
        id: 'item-1',
        kind: 'canvas',
        name: 'Canvas 1',
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          format: 'ora',
        },
        documentSize: { width: 200, height: 100, dpi: 72 },
        transform: { x: 100, y: 120, scale: 1 },
        preview: {
          cacheKey: 'preview-1',
          width: 200,
          height: 100,
          updatedAtMs: 1,
          sourceVersion: null,
        },
      },
      {
        id: 'item-2',
        kind: 'canvas',
        name: 'Canvas 2',
        source: {
          ownership: 'managed',
          runtime: 'desktop-file',
          format: 'ora',
        },
        documentSize: { width: 180, height: 120, dpi: 72 },
        transform: { x: 420, y: 260, scale: 1 },
        preview: {
          cacheKey: 'preview-2',
          width: 180,
          height: 120,
          updatedAtMs: 1,
          sourceVersion: null,
        },
      },
    ],
    lastOpenedItemId: 'item-1',
    snapEnabled: false,
    gridEnabled: false,
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function primeStore() {
  const setWorkspaceSize = vi.fn();
  const setViewport = vi.fn();
  const updateItemTransform = vi.fn();
  const enterSelectedCanvas = vi.fn(async () => true);
  const createCanvasFromBoard = vi.fn(async () => true);
  const requestDeleteSelected = vi.fn();
  const cancelDeleteSelected = vi.fn();
  const deleteSelected = vi.fn(async () => true);
  useArtboardStore.setState({
    appMode: 'artboard-browse',
    currentBoard: createBoard(),
    linkedSession: null,
    selectedItemId: 'item-1',
    previewUrls: {
      'item-1': 'blob:preview-1',
      'item-2': 'blob:preview-2',
    },
    displayPreviewCanvases: {},
    itemSyncStatuses: {},
    canvasEntryState: 'idle',
    canvasHydrationError: null,
    returnCommitState: 'idle',
    returnCommitItemId: null,
    returnCommitSessionId: null,
    pendingDeleteItemId: null,
    setWorkspaceSize,
    setViewport,
    updateItemTransform,
    selectItem: vi.fn(),
    createCanvasFromBoard,
    requestDeleteSelected,
    cancelDeleteSelected,
    deleteSelected,
    enterSelectedCanvas,
    toggleSnap: vi.fn(),
    toggleGrid: vi.fn(),
  });
  return {
    setWorkspaceSize,
    setViewport,
    updateItemTransform,
    enterSelectedCanvas,
    createCanvasFromBoard,
    requestDeleteSelected,
    cancelDeleteSelected,
    deleteSelected,
  };
}

function dispatchPointerEvent(
  target: Window | Element,
  type: string,
  init: { pointerId: number; clientX?: number; clientY?: number; button?: number }
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, 'pointerId', {
    value: init.pointerId,
  });
  target.dispatchEvent(event);
}
function dispatchKeyboardEvent(type: 'keydown' | 'keyup', init: { code: string }) {
  const event = new KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    code: init.code,
    key: init.code === 'Space' ? ' ' : init.code,
  });
  window.dispatchEvent(event);
}

describe('ArtboardWorkspace', () => {
  beforeEach(() => {
    primeStore();
  });

  afterEach(() => {
    cleanup();
    useArtboardStore.setState(initialState);
    vi.restoreAllMocks();
  });

  it('renders a live preview canvas when one is available', () => {
    const livePreviewCanvas = document.createElement('canvas');
    livePreviewCanvas.width = 32;
    livePreviewCanvas.height = 24;
    const canvasContext = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvasContext as any);
    useArtboardStore.setState({
      displayPreviewCanvases: {
        'item-1': livePreviewCanvas,
      },
    });

    const { container } = render(<ArtboardWorkspace />);
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;

    expect(item.querySelector('canvas[data-artboard-live-preview="true"]')).not.toBeNull();
    expect(item.querySelector('img')).toBeNull();
  });

  it('keeps window pointer listeners stable when board state changes', () => {
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
    const removeEventListenerSpy = vi.spyOn(window, 'removeEventListener');

    render(<ArtboardWorkspace />);

    const pointerMoveAddCount = addEventListenerSpy.mock.calls.filter(
      ([type]) => type === 'pointermove'
    ).length;
    const pointerUpAddCount = addEventListenerSpy.mock.calls.filter(
      ([type]) => type === 'pointerup'
    ).length;
    const pointerCancelAddCount = addEventListenerSpy.mock.calls.filter(
      ([type]) => type === 'pointercancel'
    ).length;

    act(() => {
      useArtboardStore.setState((state) => ({
        currentBoard: state.currentBoard
          ? {
              ...state.currentBoard,
              items: state.currentBoard.items.map((item) =>
                item.id === 'item-1'
                  ? {
                      ...item,
                      transform: { ...item.transform, x: item.transform.x + 10 },
                    }
                  : item
              ),
            }
          : null,
      }));
    });

    expect(addEventListenerSpy.mock.calls.filter(([type]) => type === 'pointermove').length).toBe(
      pointerMoveAddCount
    );
    expect(addEventListenerSpy.mock.calls.filter(([type]) => type === 'pointerup').length).toBe(
      pointerUpAddCount
    );
    expect(addEventListenerSpy.mock.calls.filter(([type]) => type === 'pointercancel').length).toBe(
      pointerCancelAddCount
    );
    expect(
      removeEventListenerSpy.mock.calls.some(
        ([type]) => type === 'pointermove' || type === 'pointerup' || type === 'pointercancel'
      )
    ).toBe(false);
  });

  it('keeps move updates transient until pointerup commits once', () => {
    const { updateItemTransform } = primeStore();
    const { container } = render(<ArtboardWorkspace />);
    const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;

    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      toJSON: () => ({}),
    } as DOMRect);

    act(() => {
      dispatchPointerEvent(item, 'pointerdown', {
        button: 0,
        pointerId: 1,
        clientX: 40,
        clientY: 60,
      });
    });

    act(() => {
      dispatchPointerEvent(window, 'pointermove', {
        pointerId: 1,
        clientX: 80,
        clientY: 110,
      });
    });

    expect(updateItemTransform).not.toHaveBeenCalled();

    act(() => {
      dispatchPointerEvent(window, 'pointerup', {
        pointerId: 1,
      });
    });

    expect(updateItemTransform).toHaveBeenCalledTimes(1);
    expect(updateItemTransform).toHaveBeenCalledWith(
      'item-1',
      expect.objectContaining({ x: 140, y: 170, scale: 1 })
    );
  });
  it('starts viewport pan with Space plus drag even when the pointer starts on a canvas item', () => {
    const { setViewport, updateItemTransform } = primeStore();
    const { container } = render(<ArtboardWorkspace />);
    const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;

    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      toJSON: () => ({}),
    } as DOMRect);

    act(() => {
      dispatchKeyboardEvent('keydown', { code: 'Space' });
    });

    act(() => {
      dispatchPointerEvent(item, 'pointerdown', {
        button: 0,
        pointerId: 11,
        clientX: 40,
        clientY: 60,
      });
      dispatchPointerEvent(window, 'pointermove', {
        pointerId: 11,
        clientX: 90,
        clientY: 110,
      });
      dispatchPointerEvent(window, 'pointerup', {
        pointerId: 11,
      });
    });

    act(() => {
      dispatchKeyboardEvent('keyup', { code: 'Space' });
    });

    expect(updateItemTransform).not.toHaveBeenCalled();
    expect(setViewport).toHaveBeenCalledTimes(1);
    expect(setViewport).toHaveBeenCalledWith({
      scale: 1,
      offsetX: 70,
      offsetY: 80,
    });
  });
  it('enters canvas edit when a canvas is selected and Enter is pressed in artboard browse', () => {
    const { enterSelectedCanvas } = primeStore();
    const { container } = render(<ArtboardWorkspace />);
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;

    act(() => {
      dispatchPointerEvent(item, 'pointerdown', {
        button: 0,
        pointerId: 21,
        clientX: 40,
        clientY: 60,
      });
      dispatchPointerEvent(window, 'pointerup', {
        pointerId: 21,
      });
    });

    act(() => {
      dispatchKeyboardEvent('keydown', { code: 'Enter' });
    });

    expect(enterSelectedCanvas).toHaveBeenCalledTimes(1);
  });

  it('does not enter canvas edit from Enter while board persistence is still blocking interactions', () => {
    const { enterSelectedCanvas } = primeStore();
    useArtboardStore.setState({
      canvasEntryState: 'persisting-board',
      returnCommitState: 'saving-board',
      returnCommitItemId: 'item-1',
    });

    render(<ArtboardWorkspace />);

    act(() => {
      dispatchKeyboardEvent('keydown', { code: 'Enter' });
    });

    expect(enterSelectedCanvas).not.toHaveBeenCalled();
  });

  it('enters canvas edit when a canvas card is double-clicked', () => {
    const { enterSelectedCanvas } = primeStore();
    const { container } = render(<ArtboardWorkspace />);
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;

    act(() => {
      fireEvent.doubleClick(item);
    });

    expect(enterSelectedCanvas).toHaveBeenCalledTimes(1);
  });

  it('creates a canvas immediately when the artboard selection already exists', () => {
    const { createCanvasFromBoard } = primeStore();
    const { container } = render(<ArtboardWorkspace onRequestCreateCanvas={vi.fn()} />);
    const createButton = container.querySelector(
      'button[title="artboard.toolbar.newCanvas"]'
    ) as HTMLButtonElement;

    act(() => {
      fireEvent.click(createButton);
    });

    expect(createCanvasFromBoard).toHaveBeenCalledTimes(1);
  });

  it('opens the reused new file dialog flow when no canvas is selected', () => {
    const { createCanvasFromBoard } = primeStore();
    const requestCreateCanvas = vi.fn();
    useArtboardStore.setState({ selectedItemId: null });
    const { container } = render(<ArtboardWorkspace onRequestCreateCanvas={requestCreateCanvas} />);
    const createButton = container.querySelector(
      'button[title="artboard.toolbar.newCanvas"]'
    ) as HTMLButtonElement;

    act(() => {
      fireEvent.click(createButton);
    });

    expect(requestCreateCanvas).toHaveBeenCalledTimes(1);
    expect(createCanvasFromBoard).not.toHaveBeenCalled();
  });

  it('opens a confirmation dialog before deleting the selected canvas', () => {
    const { requestDeleteSelected, deleteSelected } = primeStore();
    const { container, getByText } = render(<ArtboardWorkspace />);
    const deleteButton = container.querySelector(
      'button[title="artboard.toolbar.delete"]'
    ) as HTMLButtonElement;

    act(() => {
      fireEvent.click(deleteButton);
    });

    expect(requestDeleteSelected).toHaveBeenCalledTimes(1);
    expect(deleteSelected).not.toHaveBeenCalled();

    act(() => {
      useArtboardStore.setState({ pendingDeleteItemId: 'item-1' });
    });

    expect(getByText('artboard.deleteConfirm.title')).toBeTruthy();
    expect(getByText('artboard.deleteConfirm.delete')).toBeTruthy();
  });

  it('confirms deletion only after the destructive action is pressed', async () => {
    const { deleteSelected } = primeStore();
    act(() => {
      useArtboardStore.setState({ pendingDeleteItemId: 'item-1' });
    });
    const { getByText } = render(<ArtboardWorkspace />);

    await act(async () => {
      fireEvent.click(getByText('artboard.deleteConfirm.delete'));
    });

    expect(deleteSelected).toHaveBeenCalledTimes(1);
  });

  it('closes the delete confirmation when cancel is pressed', () => {
    const { cancelDeleteSelected } = primeStore();
    act(() => {
      useArtboardStore.setState({ pendingDeleteItemId: 'item-1' });
    });
    const { getByText } = render(<ArtboardWorkspace />);

    act(() => {
      fireEvent.click(getByText('common.cancel'));
    });

    expect(cancelDeleteSelected).toHaveBeenCalledTimes(1);
  });

  it('does not render sync dots or scale handles for artboard selections', () => {
    const { container } = render(<ArtboardWorkspace />);
    const selectedItem = container.querySelector(
      '[data-artboard-item-id="item-1"]'
    ) as HTMLDivElement;

    expect(selectedItem.className).toContain('is-selected');
    expect(selectedItem.querySelector('.artboard-item__sync-indicator')).toBeNull();
    expect(selectedItem.querySelector('.artboard-item__scale-handle')).toBeNull();
  });
  it('positions artboard labels in screen space while the board is zoomed', () => {
    const board = createBoard();
    board.viewport = { scale: 2, offsetX: 20, offsetY: 30 };
    useArtboardStore.setState({ currentBoard: board });

    const { container } = render(<ArtboardWorkspace />);
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
    const label = container.querySelector('[data-artboard-label-for="item-1"]') as HTMLDivElement;

    expect(item.querySelector('.artboard-item__label')).toBeNull();
    expect(label).not.toBeNull();
    expect(label.style.left).toBe('230px');
    expect(label.style.top).toBe('280px');
  });

  it('keeps other canvases visible while showing the active inline canvas border and external label', () => {
    primeStore();
    useArtboardStore.setState({
      appMode: 'artboard-inline-edit',
      linkedSession: {
        boardId: 'board-test',
        boardPath: 'C:/boards/board.sutu',
        itemId: 'item-1',
        viewport: { scale: 1, offsetX: 20, offsetY: 30 },
        selectedItemId: 'item-1',
        storageKind: 'desktop-file',
        sourcePath: 'C:/boards/item-1.ora',
        sourceWebObjectId: null,
        sourceFormat: 'ora',
        isBoardTempPath: false,
      },
    });

    const { container } = render(<ArtboardWorkspace />);
    const activeItem = container.querySelector(
      '[data-artboard-item-id="item-1"]'
    ) as HTMLDivElement;
    const inactiveItem = container.querySelector(
      '[data-artboard-item-id="item-2"]'
    ) as HTMLDivElement;
    const activeLabel = container.querySelector(
      '[data-artboard-label-for="item-1"]'
    ) as HTMLDivElement;

    expect(container.querySelector('.toolbar')).toBeNull();
    expect(activeItem.className).toContain('is-inline-edit-placeholder');
    expect(activeItem.className).toContain('is-inline-edit-active');
    expect(activeItem.className).toContain('is-selected');
    expect(activeItem.querySelector('img')).toBeNull();
    expect(activeItem.querySelector('.artboard-item__label')).toBeNull();
    expect(activeLabel).not.toBeNull();
    expect(activeLabel.className).toContain('artboard-item__label--outside-top-left');
    expect(activeItem.querySelector('.artboard-item__sync-indicator')).toBeNull();
    expect(activeItem.querySelector('.artboard-item__scale-handle')).toBeNull();
    expect(inactiveItem.querySelector('img')).not.toBeNull();
  });

  it('keeps browse dragging interactive while a return commit is still saving', () => {
    const { updateItemTransform } = primeStore();
    useArtboardStore.setState({
      returnCommitState: 'saving-board',
      returnCommitItemId: 'item-2',
      returnCommitSessionId: 'return_commit_1',
    });
    const { container } = render(<ArtboardWorkspace />);
    const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
    const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
    const savingItem = container.querySelector(
      '[data-artboard-item-id="item-2"]'
    ) as HTMLDivElement;

    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      toJSON: () => ({}),
    } as DOMRect);

    act(() => {
      dispatchPointerEvent(item, 'pointerdown', {
        button: 0,
        pointerId: 2,
        clientX: 40,
        clientY: 60,
      });
      dispatchPointerEvent(window, 'pointermove', {
        pointerId: 2,
        clientX: 90,
        clientY: 120,
      });
      dispatchPointerEvent(window, 'pointerup', {
        pointerId: 2,
      });
    });

    expect(updateItemTransform).toHaveBeenCalledTimes(1);
    expect(savingItem.querySelector('.artboard-item__saving-indicator')).toBeNull();
    expect(savingItem.className).not.toContain('is-saving');
  });
});
