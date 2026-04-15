import { cleanup, render } from '@testing-library/react';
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
  useArtboardStore.setState({
    currentBoard: createBoard(),
    selectedItemId: 'item-1',
    previewUrls: {},
    itemSyncStatuses: {},
    canvasEntryState: 'idle',
    returnCommitState: 'idle',
    returnCommitItemId: null,
    returnCommitSessionId: null,
    setWorkspaceSize,
    setViewport,
    updateItemTransform,
    selectItem: vi.fn(),
    createCanvasFromBoard: vi.fn(async () => true),
    deleteSelected: vi.fn(async () => true),
    enterSelectedCanvas: vi.fn(async () => true),
    toggleSnap: vi.fn(),
    toggleGrid: vi.fn(),
  });
  return {
    setWorkspaceSize,
    setViewport,
    updateItemTransform,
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

describe('ArtboardWorkspace', () => {
  beforeEach(() => {
    primeStore();
  });

  afterEach(() => {
    cleanup();
    useArtboardStore.setState(initialState);
    vi.restoreAllMocks();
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
  });
});
