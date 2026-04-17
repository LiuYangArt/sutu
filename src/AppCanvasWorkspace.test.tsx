import { cleanup, render } from '@testing-library/react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtboardDocumentV1 } from '@/artboard/types';

vi.mock('./appLazyComponents', () => ({
  LazyCanvas: () => <div data-testid="lazy-canvas" />,
}));

vi.mock('./i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

import { AppCanvasWorkspace } from './AppCanvasWorkspace';
import { useArtboardStore } from './stores/artboard';
import { useViewportStore } from './stores/viewport';

const initialArtboardState = useArtboardStore.getState();
const initialViewportState = useViewportStore.getState();

function createBoard(): ArtboardDocumentV1 {
  return {
    version: 1,
    boardId: 'board-1',
    title: 'Board',
    viewport: { scale: 1, offsetX: 100, offsetY: 80 },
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
        documentSize: { width: 320, height: 240, dpi: 72 },
        transform: { x: 20, y: 30, scale: 2 },
        preview: {
          cacheKey: 'preview-1',
          width: 320,
          height: 240,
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

describe('AppCanvasWorkspace', () => {
  afterEach(() => {
    cleanup();
    useArtboardStore.setState(initialArtboardState);
    useViewportStore.setState(initialViewportState);
    vi.restoreAllMocks();
  });

  it('shows the loading overlay immediately for shell-ready canvas entry', () => {
    const { container, getByText } = render(
      <AppCanvasWorkspace
        isBackground={false}
        isOverlay={false}
        linkedSession={{
          boardId: 'board-1',
          boardPath: 'C:/boards/board.sutu',
          itemId: 'item-1',
          viewport: { scale: 1, offsetX: 0, offsetY: 0 },
          selectedItemId: 'item-1',
          storageKind: 'desktop-file',
          sourcePath: 'C:/boards/item-1.ora',
          sourceWebObjectId: null,
          sourceFormat: 'ora',
          isBoardTempPath: false,
        }}
        canvasEntryState="shell-ready"
        canvasHydrationError={null}
        presentationMode="standalone"
      />
    );

    expect(container.querySelector('.canvas-entry-overlay')).not.toBeNull();
    expect(getByText('artboard.canvasLoading.loadingProject')).toBeTruthy();
  });

  it('projects inline viewport into the canvas store and mirrors edits back to the artboard viewport', () => {
    const setViewport = vi.fn();
    useArtboardStore.setState({
      currentBoard: createBoard(),
      setViewport,
    });
    useViewportStore.setState({
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      pendingCenteringCanvasWidth: null,
      pendingCenteringCanvasHeight: null,
      pendingCenteringMode: 'center',
    });

    render(
      <AppCanvasWorkspace
        isBackground={false}
        isOverlay={true}
        linkedSession={{
          boardId: 'board-1',
          boardPath: 'C:/boards/board.sutu',
          itemId: 'item-1',
          viewport: { scale: 1, offsetX: 0, offsetY: 0 },
          selectedItemId: 'item-1',
          storageKind: 'desktop-file',
          sourcePath: 'C:/boards/item-1.ora',
          sourceWebObjectId: null,
          sourceFormat: 'ora',
          isBoardTempPath: false,
        }}
        canvasEntryState="ready"
        canvasHydrationError={null}
        presentationMode="artboard-inline"
      />
    );

    expect(useViewportStore.getState()).toMatchObject({
      scale: 2,
      offsetX: 120,
      offsetY: 110,
    });

    act(() => {
      useViewportStore.setState({
        scale: 4,
        offsetX: 400,
        offsetY: 300,
      });
    });

    expect(setViewport).toHaveBeenCalledWith({
      scale: 2,
      offsetX: 360,
      offsetY: 240,
    });
  });
});
