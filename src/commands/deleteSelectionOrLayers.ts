import { dispatchStackAction } from '@/document/stackActions';
import { dispatchDocumentAction } from '@/document/actions';
import { useDocumentStore } from '@/stores/document';
import { useSelectionStore } from '@/stores/selection';

export function removeActiveLayerOrClearSelection(): void {
  const { hasSelection, selectionMaskPending } = useSelectionStore.getState();
  if (selectionMaskPending || hasSelection) {
    void dispatchDocumentAction({ type: 'selection.clear' });
    return;
  }

  const { activeLayerId, layers, selectedLayerIds } = useDocumentStore.getState();
  if (selectedLayerIds.length > 1) {
    void dispatchStackAction({ type: 'layer.delete', ids: selectedLayerIds });
    return;
  }
  if (!activeLayerId) return;
  const activeLayer = layers.find((layer) => layer.id === activeLayerId);
  if (activeLayer && !activeLayer.isBackground) {
    void dispatchStackAction({ type: 'layer.delete', ids: [activeLayerId] });
  }
}
