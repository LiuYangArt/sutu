export type StackAction =
  | { type: 'layer.create'; name: string }
  | { type: 'layer.duplicate'; id: string; selectionOnly: boolean }
  | { type: 'layer.delete'; ids: string[] }
  | { type: 'layer.reorder'; ids: string[]; to: number };
type Handler = (action: StackAction) => Promise<boolean>;
let owner: Handler | undefined;
export function registerStackActions(handler: Handler) {
  owner = handler;
  return () => {
    if (owner === handler) owner = undefined;
  };
}
export async function dispatchStackAction(action: StackAction) {
  if (!owner) return false;
  try {
    return await owner(structuredClone(action));
  } catch (error) {
    console.error('[Document] Layer stack action failed', action.type, error);
    return false;
  }
}
