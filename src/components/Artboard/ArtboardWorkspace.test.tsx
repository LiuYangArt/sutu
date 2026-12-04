import { cleanup, fireEvent, render } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtboardDocumentV1 } from '@/artboard/types';

vi.mock('@/components/Toolbar/AppMenu', () => ({
  AppMenu: () => null,
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/stores/settings', () => {
  const settingsState = {
    isOpen: false,
    appearance: { canvasBgColor: 'dark' },
  };
  const useSettingsStore = (selector: (state: typeof settingsState) => unknown) =>
    selector(settingsState);
  useSettingsStore.getState = () => settingsState;
  return { useSettingsStore };
});

import { ArtboardWorkspace } from '@/components/Artboard/ArtboardWorkspace';
import { attachShortcutRuntime, dispatchShortcutKeyboardEvent } from '@/commands/runtime';
import { useArtboardStore } from '@/stores/artboard';
import { useShortcutStore } from '@/shortcuts/store';

const initialState = useArtboardStore.getState();
const initialShortcutState = useShortcutStore.getState();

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
  init: {
    pointerId: number;
    clientX?: number;
    clientY?: number;
    button?: number;
    altKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    isPrimary?: boolean;
  }
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
    altKey: init.altKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    metaKey: init.metaKey ?? false,
  });
  Object.defineProperty(event, 'pointerId', {
    value: init.pointerId,
  });
  if (init.isPrimary !== undefined) {
    Object.defineProperty(event, 'isPrimary', {
      value: init.isPrimary,
    });
  }
  target.dispatchEvent(event);
  return event;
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

  describe('unified pointer navigation gestures', () => {
    function mockCanvasRect(canvas: HTMLElement) {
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
    }

    function restoreShortcutBindings() {
      useShortcutStore.setState({
        bindings: initialShortcutState.defaultBindings,
        bindingLabels: initialShortcutState.bindingLabels,
        commandIdsByBinding: initialShortcutState.commandIdsByBinding,
        paletteOpen: false,
        recording: false,
      });
    }

    afterEach(() => {
      restoreShortcutBindings();
    });

    it('pans the viewport with Alt+Shift+left drag starting on empty space', () => {
      const { setViewport, updateItemTransform } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 41,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 41,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 41 });
      });

      expect(updateItemTransform).not.toHaveBeenCalled();
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it('pans the viewport with Alt+Shift+left drag starting on a canvas card', () => {
      const { setViewport, updateItemTransform } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(item, 'pointerdown', {
          button: 0,
          pointerId: 42,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 42,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 42 });
      });

      expect(updateItemTransform).not.toHaveBeenCalled();
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it.each([
      ['empty space', '.artboard-canvas'],
      ['a canvas card', '[data-artboard-item-id="item-1"]'],
    ])(
      'zooms the viewport around the pointerdown position with Ctrl+Alt+left drag from %s',
      (_label, selector) => {
        const { setViewport, updateItemTransform } = primeStore();
        const { container } = render(<ArtboardWorkspace />);
        const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
        const startTarget = container.querySelector(selector) as HTMLDivElement;
        mockCanvasRect(canvas);

        act(() => {
          dispatchPointerEvent(startTarget, 'pointerdown', {
            button: 0,
            pointerId: 43,
            clientX: 400,
            clientY: 300,
            ctrlKey: true,
            altKey: true,
          });
          dispatchPointerEvent(canvas, 'pointermove', {
            pointerId: 43,
            clientX: 400,
            clientY: 250,
          });
          dispatchPointerEvent(canvas, 'pointerup', { pointerId: 43 });
        });

        expect(updateItemTransform).not.toHaveBeenCalled();
        expect(setViewport).toHaveBeenCalledTimes(1);
        expect(setViewport).toHaveBeenCalledWith({ scale: 1.5, offsetX: -170, offsetY: -105 });
      }
    );

    it('pans the viewport with a right-button drag starting on a canvas card', () => {
      const { setViewport, updateItemTransform } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(item, 'pointerdown', {
          button: 2,
          pointerId: 44,
          clientX: 40,
          clientY: 60,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 44,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 44 });
      });

      expect(updateItemTransform).not.toHaveBeenCalled();
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it('ignores a second pointerdown while a drag session is active', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
      mockCanvasRect(canvas);

      let secondDown: Event | null = null;
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 45,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        secondDown = dispatchPointerEvent(item, 'pointerdown', {
          button: 0,
          pointerId: 46,
          clientX: 200,
          clientY: 200,
        });
        // Movement from the second pointer must not affect the active session.
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 46,
          clientX: 400,
          clientY: 400,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 45,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 46 });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 45 });
      });

      expect(secondDown!.defaultPrevented).toBe(true);
      expect(useArtboardStore.getState().selectItem).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it('does not update or commit for a mismatched pointerId', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 47,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 99,
          clientX: 200,
          clientY: 220,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 99 });
      });
      expect(setViewport).not.toHaveBeenCalled();

      act(() => {
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 47,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 47 });
      });
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it('commits once on pointerup and treats the trailing lostpointercapture as a no-op', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 48,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 48,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 48 });
        dispatchPointerEvent(canvas, 'lostpointercapture', { pointerId: 48 });
      });

      expect(setViewport).toHaveBeenCalledTimes(1);
    });

    it('rolls back a viewport pan on pointercancel without committing', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 49,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 49,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointercancel', { pointerId: 49 });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 49 });
      });
      expect(setViewport).not.toHaveBeenCalled();

      // A follow-up pan must start from the committed viewport, proving the
      // cancelled transient viewport was rolled back.
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 50,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 50,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 50 });
      });
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it('does not pan or zoom while the drag stays inside the click drag threshold', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      // 18x24 px is exactly 30px — still inside the default 30px threshold.
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 58,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 58,
          clientX: 58,
          clientY: 84,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 58 });
      });
      expect(setViewport).not.toHaveBeenCalled();

      // 31px crosses the threshold and pans with the original down origin.
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 59,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 59,
          clientX: 71,
          clientY: 60,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 59 });
      });
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 51, offsetY: 30 });
    });

    it('rolls back a move-item drag on pointercancel without committing', () => {
      const { updateItemTransform } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(item, 'pointerdown', {
          button: 0,
          pointerId: 51,
          clientX: 40,
          clientY: 60,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 51,
          clientX: 80,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointercancel', { pointerId: 51 });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 51 });
      });

      expect(updateItemTransform).not.toHaveBeenCalled();
    });

    it('rolls back an active session on window blur without committing', () => {
      const { setViewport, updateItemTransform } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const item = container.querySelector('[data-artboard-item-id="item-1"]') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(item, 'pointerdown', {
          button: 0,
          pointerId: 52,
          clientX: 40,
          clientY: 60,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 52,
          clientX: 80,
          clientY: 110,
        });
        window.dispatchEvent(new Event('blur'));
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 52 });
      });

      expect(updateItemTransform).not.toHaveBeenCalled();
      expect(setViewport).not.toHaveBeenCalled();
    });

    it('does not start any gesture while interactions are blocked', () => {
      const { setViewport, updateItemTransform } = primeStore();
      useArtboardStore.setState({ canvasEntryState: 'persisting-board' });
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      let down: Event | null = null;
      act(() => {
        down = dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 53,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 53,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 53 });
      });

      expect(down!.defaultPrevented).toBe(false);
      expect(setViewport).not.toHaveBeenCalled();
      expect(updateItemTransform).not.toHaveBeenCalled();
      expect(useArtboardStore.getState().selectItem).not.toHaveBeenCalled();
    });

    it('ignores non-primary pointerdowns for navigation gestures', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 54,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
          isPrimary: false,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 54,
          clientX: 90,
          clientY: 110,
          isPrimary: false,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 54, isPrimary: false });
      });

      expect(setViewport).not.toHaveBeenCalled();
    });

    it('follows rebound bindings and stops when the pan binding is cleared', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        const result = useShortcutStore
          .getState()
          .setCommandBindings('artboard.panViewport', [
            { kind: 'pointer', chord: 'Ctrl+Shift+MouseLeft', gesture: 'clickDrag' },
          ]);
        expect(result.ok).toBe(true);
      });

      // The old default binding no longer pans: it falls through to deselect.
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 55,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 55,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 55 });
      });
      expect(setViewport).not.toHaveBeenCalled();
      expect(useArtboardStore.getState().selectItem).toHaveBeenCalledWith(null);

      // The rebound binding pans.
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 56,
          clientX: 40,
          clientY: 60,
          ctrlKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 56,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 56 });
      });
      expect(setViewport).toHaveBeenCalledTimes(1);
      expect(setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });

      // Clearing the binding disables the gesture entirely.
      act(() => {
        const result = useShortcutStore.getState().setCommandBindings('artboard.panViewport', []);
        expect(result.ok).toBe(true);
      });
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 57,
          clientX: 40,
          clientY: 60,
          ctrlKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 57,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 57 });
      });
      expect(setViewport).toHaveBeenCalledTimes(1);
    });

    it('does not consume gestures while a shortcut recording is active', () => {
      const { setViewport } = primeStore();
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      mockCanvasRect(canvas);

      act(() => {
        useShortcutStore.setState({ recording: true });
      });
      act(() => {
        dispatchPointerEvent(canvas, 'pointerdown', {
          button: 0,
          pointerId: 58,
          clientX: 40,
          clientY: 60,
          altKey: true,
          shiftKey: true,
        });
        dispatchPointerEvent(canvas, 'pointermove', {
          pointerId: 58,
          clientX: 90,
          clientY: 110,
        });
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 58 });
      });

      expect(setViewport).not.toHaveBeenCalled();
    });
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
      dispatchPointerEvent(canvas, 'pointermove', {
        pointerId: 1,
        clientX: 80,
        clientY: 110,
      });
    });

    expect(updateItemTransform).not.toHaveBeenCalled();

    act(() => {
      dispatchPointerEvent(canvas, 'pointerup', {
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
      dispatchPointerEvent(canvas, 'pointermove', {
        pointerId: 11,
        clientX: 90,
        clientY: 110,
      });
      dispatchPointerEvent(canvas, 'pointerup', {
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
  describe('Enter command via unified runtime', () => {
    let detachRuntime: (() => void) | null = null;

    function restoreShortcutBindings() {
      useShortcutStore.setState({
        bindings: initialShortcutState.defaultBindings,
        bindingLabels: initialShortcutState.bindingLabels,
        commandIdsByBinding: initialShortcutState.commandIdsByBinding,
        paletteOpen: false,
        recording: false,
      });
    }

    function dispatchEnterKeyDown(init?: {
      code?: 'Enter' | 'NumpadEnter';
      repeat?: boolean;
      composing?: boolean;
      target?: EventTarget;
    }) {
      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: init?.code ?? 'Enter',
        key: 'Enter',
        repeat: init?.repeat ?? false,
      });
      if (init?.composing) {
        Object.defineProperty(event, 'isComposing', { value: true });
      }
      (init?.target ?? window).dispatchEvent(event);
      return event;
    }

    function beginSpacePan(canvas: HTMLElement): () => void {
      dispatchPointerEvent(canvas, 'pointerdown', {
        button: 0,
        pointerId: 31,
        clientX: 40,
        clientY: 60,
      });
      dispatchPointerEvent(canvas, 'pointermove', {
        pointerId: 31,
        clientX: 90,
        clientY: 110,
      });
      return () => {
        dispatchPointerEvent(canvas, 'pointerup', { pointerId: 31 });
      };
    }

    function trackCallOrder(mocks: {
      setViewport: { mockImplementation: (fn: () => void) => void };
      enterSelectedCanvas: { mockImplementation: (fn: () => Promise<boolean>) => void };
    }): string[] {
      const order: string[] = [];
      mocks.setViewport.mockImplementation(() => {
        order.push('setViewport');
      });
      mocks.enterSelectedCanvas.mockImplementation(async () => {
        order.push('enterSelectedCanvas');
        return true;
      });
      return order;
    }

    beforeEach(() => {
      detachRuntime = attachShortcutRuntime();
    });

    afterEach(() => {
      detachRuntime?.();
      detachRuntime = null;
      restoreShortcutBindings();
    });

    it('enters canvas edit once via main Enter and once via Numpad Enter', () => {
      const { enterSelectedCanvas } = primeStore();
      render(<ArtboardWorkspace />);

      act(() => {
        dispatchEnterKeyDown({ code: 'Enter' });
      });
      expect(enterSelectedCanvas).toHaveBeenCalledTimes(1);

      act(() => {
        dispatchEnterKeyDown({ code: 'NumpadEnter' });
      });
      expect(enterSelectedCanvas).toHaveBeenCalledTimes(2);
    });

    it('does not trigger without a selection, in inline edit, or while persisting', () => {
      const { enterSelectedCanvas } = primeStore();
      const { rerender } = render(<ArtboardWorkspace />);

      act(() => {
        useArtboardStore.setState({ selectedItemId: null });
      });
      act(() => {
        dispatchEnterKeyDown();
      });
      expect(enterSelectedCanvas).not.toHaveBeenCalled();

      act(() => {
        useArtboardStore.setState({
          selectedItemId: 'item-1',
          canvasEntryState: 'persisting-board',
        });
      });
      act(() => {
        dispatchEnterKeyDown();
      });
      expect(enterSelectedCanvas).not.toHaveBeenCalled();

      act(() => {
        useArtboardStore.setState({
          canvasEntryState: 'idle',
          appMode: 'artboard-inline-edit',
        });
      });
      rerender(<ArtboardWorkspace />);
      act(() => {
        dispatchEnterKeyDown();
      });
      expect(enterSelectedCanvas).not.toHaveBeenCalled();
    });

    it('ignores Enter from editable inputs, IME composition, and key repeat', () => {
      const { enterSelectedCanvas } = primeStore();
      render(<ArtboardWorkspace />);

      const input = document.createElement('input');
      document.body.appendChild(input);

      act(() => {
        dispatchEnterKeyDown({ target: input });
        dispatchEnterKeyDown({ composing: true });
        dispatchEnterKeyDown({ repeat: true });
      });

      expect(enterSelectedCanvas).not.toHaveBeenCalled();
      input.remove();
    });

    it('stops triggering for both physical Enters after the binding is cleared', () => {
      const { enterSelectedCanvas } = primeStore();
      render(<ArtboardWorkspace />);

      act(() => {
        const result = useShortcutStore.getState().setCommandBindings('artboard.editSelected', []);
        expect(result.ok).toBe(true);
      });

      act(() => {
        dispatchEnterKeyDown({ code: 'Enter' });
        dispatchEnterKeyDown({ code: 'NumpadEnter' });
      });

      expect(enterSelectedCanvas).not.toHaveBeenCalled();
    });

    it('flushes the transient viewport before entering via the Enter command', () => {
      const mocks = primeStore();
      const order = trackCallOrder(mocks);
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;

      act(() => {
        dispatchKeyboardEvent('keydown', { code: 'Space' });
      });
      let finishPan: () => void = () => undefined;
      act(() => {
        finishPan = beginSpacePan(canvas);
      });
      act(() => {
        dispatchEnterKeyDown();
      });
      act(() => {
        finishPan();
        dispatchKeyboardEvent('keyup', { code: 'Space' });
      });

      expect(order).toEqual(['setViewport', 'enterSelectedCanvas']);
      expect(mocks.setViewport).toHaveBeenCalledWith({ scale: 1, offsetX: 70, offsetY: 80 });
    });

    it('flushes the transient viewport before entering via the toolbar button', () => {
      const mocks = primeStore();
      const order = trackCallOrder(mocks);
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const editButton = container.querySelector(
        'button[title="artboard.toolbar.editCanvas"]'
      ) as HTMLButtonElement;

      act(() => {
        dispatchKeyboardEvent('keydown', { code: 'Space' });
      });
      let finishPan: () => void = () => undefined;
      act(() => {
        finishPan = beginSpacePan(canvas);
      });
      act(() => {
        fireEvent.click(editButton);
      });
      act(() => {
        finishPan();
        dispatchKeyboardEvent('keyup', { code: 'Space' });
      });

      expect(order).toEqual(['setViewport', 'enterSelectedCanvas']);
    });

    it('flushes the transient viewport before entering via double-click', () => {
      const mocks = primeStore();
      const order = trackCallOrder(mocks);
      const { container } = render(<ArtboardWorkspace />);
      const canvas = container.querySelector('.artboard-canvas') as HTMLDivElement;
      const item = container.querySelector('[data-artboard-item-id="item-2"]') as HTMLDivElement;

      act(() => {
        dispatchKeyboardEvent('keydown', { code: 'Space' });
      });
      let finishPan: () => void = () => undefined;
      act(() => {
        finishPan = beginSpacePan(canvas);
      });
      act(() => {
        fireEvent.doubleClick(item);
      });
      act(() => {
        finishPan();
        dispatchKeyboardEvent('keyup', { code: 'Space' });
      });

      expect(order).toEqual(['setViewport', 'enterSelectedCanvas']);
    });

    it('leaves no bridge residue after the workspace unmounts', () => {
      primeStore();
      const { unmount } = render(<ArtboardWorkspace />);
      unmount();

      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        code: 'Enter',
        key: 'Enter',
      });
      expect(() => dispatchShortcutKeyboardEvent(event)).toThrowError(/artboard\.editSelected/);
    });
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
});
