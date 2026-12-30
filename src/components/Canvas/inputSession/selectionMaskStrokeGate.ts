import { useSelectionStore } from '@/stores/selection';
import { waitForSelectionMaskBuild } from '../useSelectionHandler';

/**
 * Waits for any in-flight selection mask build to settle (or for the selection
 * to be cancelled/cleared) before emitting buffered stroke dabs.
 *
 * Intentionally has NO timeout bypass: releasing a stroke while
 * `selectionMaskPending === true` would either drop dabs at the renderer guard
 * or leak ink outside the selection boundary.
 */
export async function waitForPendingSelectionMaskBeforeStroke(): Promise<void> {
  let state = useSelectionStore.getState();
  while (state.hasSelection && state.selectionMaskPending) {
    await waitForSelectionMaskBuild(state.selectionMaskBuildId);
    state = useSelectionStore.getState();
  }
}
