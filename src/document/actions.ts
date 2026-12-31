import type { WriteTarget } from './transactions';
// A mounted canvas owns execution. A stale React cleanup must not detach its successor.
export type DocumentAction = { type: 'selection.clear'; target?: Readonly<WriteTarget> };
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
  if (!execute || action.type !== 'selection.clear') return false;
  try {
    return (await execute(action)) !== false;
  } catch (error) {
    console.error('[Document] Action failed', action.type, error);
    return false;
  }
}
