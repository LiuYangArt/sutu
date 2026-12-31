// The mounted canvas owns interaction settlement and history restoration.
type CanvasHistoryActions = { undo: () => void; redo: () => void };
let current: CanvasHistoryActions | undefined;

export function registerCanvasHistory(actions: CanvasHistoryActions) {
  current = actions;
  return () => {
    if (current === actions) current = undefined;
  };
}

export function runCanvasHistory(action: keyof CanvasHistoryActions) {
  current?.[action]();
}
