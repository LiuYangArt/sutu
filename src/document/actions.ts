import type { BlendMode } from '@/stores/document';
import type { WriteTarget } from './transactions';
// A mounted canvas owns execution. A stale React cleanup must not detach its successor.
export type DocumentAction =
  | { type: 'layer.fill'; color: string }
  | { type: 'selection.clear'; target?: Readonly<WriteTarget> };
type Execute = (action: DocumentAction) => Promise<boolean> | void;
let active: Execute | undefined;

export function registerDocumentActions(execute: Execute) {
  active = execute;
  return () => {
    if (active === execute) active = undefined;
  };
}

export async function dispatchDocumentAction(action: DocumentAction): Promise<boolean> {
  const execute = active;
  if (!execute || (action.type !== 'selection.clear' && action.type !== 'layer.fill')) return false;
  try {
    return (await execute(action)) !== false;
  } catch (error) {
    console.error('[Document] Action failed', action.type, error);
    return false;
  }
}

export type LayerAction =
  | { type: 'layer.opacity'; ids: string[]; value: number }
  | { type: 'layer.blendMode'; ids: string[]; value: BlendMode };
type LayerHandler = (action: LayerAction) => number;
let layerHandler: LayerHandler | undefined;
export function registerLayerActions(handler: LayerHandler) {
  layerHandler = handler;
  return () => {
    if (layerHandler === handler) layerHandler = undefined;
  };
}
// Undefined means there is no mounted renderer. Zero means the write was rejected.
export function dispatchLayerAction(action: LayerAction) {
  return layerHandler?.(action);
}
