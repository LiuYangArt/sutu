type CanvasMutationKind = 'canvas' | 'selection';

type CanvasMutationHandler = (kind: CanvasMutationKind, reason: string) => void;

let activeHandler: CanvasMutationHandler | null = null;
let canvasBypassDepth = 0;
let selectionBypassDepth = 0;

export function registerCanvasMutationGuard(handler: CanvasMutationHandler): () => void {
  activeHandler = handler;
  return () => {
    if (activeHandler === handler) {
      activeHandler = null;
    }
  };
}

export function guardCanvasMutation(reason = 'canvas-mutation'): void {
  if (canvasBypassDepth > 0) return;
  activeHandler?.('canvas', reason);
}

export function guardSelectionMutation(reason = 'selection-mutation'): void {
  if (selectionBypassDepth > 0) return;
  activeHandler?.('selection', reason);
}

export function withCanvasMutationGuardBypass<T>(fn: () => T): T {
  canvasBypassDepth += 1;
  try {
    return fn();
  } finally {
    canvasBypassDepth -= 1;
  }
}

export function withSelectionMutationGuardBypass<T>(fn: () => T): T {
  selectionBypassDepth += 1;
  try {
    return fn();
  } finally {
    selectionBypassDepth -= 1;
  }
}

export function resetCanvasMutationGuardForTests(): void {
  activeHandler = null;
  canvasBypassDepth = 0;
  selectionBypassDepth = 0;
}
