// The mounted canvas owns interaction settlement and history restoration.
type CanvasHistoryActions = {
  undo: () => void;
  redo: () => void;
  jump?: (targetIndex: number) => Promise<boolean>;
};
let current: CanvasHistoryActions | undefined;

export function registerCanvasHistory(actions: CanvasHistoryActions) {
  current = actions;
  return () => {
    if (current === actions) current = undefined;
  };
}

export function runCanvasHistory(action: 'undo' | 'redo') {
  current?.[action]();
}

export async function jumpCanvasHistory(index: number) {
  if (!Number.isSafeInteger(index)) return false;
  return (await current?.jump?.(index)) ?? false;
}
