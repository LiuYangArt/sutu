import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('./appLazyComponents', () => ({
  LazyCanvas: () => <div data-testid="lazy-canvas" />,
}));

vi.mock('./i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

import { AppCanvasWorkspace } from './AppCanvasWorkspace';

describe('AppCanvasWorkspace', () => {
  it('shows the loading overlay immediately for shell-ready canvas entry', () => {
    const { container, getByText } = render(
      <AppCanvasWorkspace
        isBackground={false}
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
      />
    );

    expect(container.querySelector('.canvas-entry-overlay')).not.toBeNull();
    expect(getByText('artboard.canvasLoading.loadingProject')).toBeTruthy();
  });
});
