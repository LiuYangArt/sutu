import type { PointerClickDragAdapter } from '@/shortcuts/pointerGestureSession';

/**
 * Registry of continuous Click Drag adapters, keyed by command id. Surfaces
 * (Canvas / Artboard) register their mounted capabilities here; the returned
 * cleanup must run on unmount so a torn-down surface can never be driven.
 */
const adapters = new Map<string, PointerClickDragAdapter<PointerEvent>>();

export function registerPointerClickDragAdapter(
  commandId: string,
  adapter: PointerClickDragAdapter<PointerEvent>
): () => void {
  adapters.set(commandId, adapter);
  return () => {
    if (adapters.get(commandId) === adapter) {
      adapters.delete(commandId);
    }
  };
}

export function getPointerClickDragAdapter(
  commandId: string
): PointerClickDragAdapter<PointerEvent> | null {
  return adapters.get(commandId) ?? null;
}
