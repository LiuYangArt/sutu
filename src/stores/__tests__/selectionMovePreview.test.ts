import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useSelectionMovePreviewStore } from '../selectionMovePreview';

describe('selectionMovePreview store', () => {
  beforeEach(() => {
    useSelectionMovePreviewStore.getState().clearPreview();
  });

  afterEach(() => {
    useSelectionMovePreviewStore.getState().clearPreview();
  });

  it('rejects a second writer until the active preview is cleared', () => {
    const store = useSelectionMovePreviewStore.getState();

    store.beginPreview('move-1');

    expect(() => store.beginPreview('move-2')).toThrow(
      'Selection move preview already has active session'
    );
    expect(useSelectionMovePreviewStore.getState().sessionId).toBe('move-1');

    store.clearPreview('move-1');
    useSelectionMovePreviewStore.getState().beginPreview('move-2');

    expect(useSelectionMovePreviewStore.getState().sessionId).toBe('move-2');
  });
});
