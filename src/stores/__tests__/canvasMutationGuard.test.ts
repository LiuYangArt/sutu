import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerCanvasMutationGuard,
  resetCanvasMutationGuardForTests,
  withCanvasMutationGuardBypass,
  withSelectionMutationGuardBypass,
} from '../canvasMutationGuard';
import { useDocumentStore } from '../document';
import { useSelectionStore } from '../selection';

describe('canvasMutationGuard store wiring', () => {
  beforeEach(() => {
    resetCanvasMutationGuardForTests();
    useDocumentStore.getState().reset();
    useSelectionStore.getState().deselectAll();
  });

  afterEach(() => {
    resetCanvasMutationGuardForTests();
  });

  it('guards document store mutations', () => {
    const handler = vi.fn();
    registerCanvasMutationGuard(handler);

    useDocumentStore.getState().markDirty();

    expect(handler).toHaveBeenCalledWith('canvas', 'mark-dirty');
  });

  it('guards selection geometry mutations', () => {
    const handler = vi.fn();
    registerCanvasMutationGuard(handler);

    useSelectionStore.getState().deselectAll();

    expect(handler).toHaveBeenCalledWith('selection', 'deselect-all');
  });

  it('supports scoped bypass for machine-owned commits', () => {
    const handler = vi.fn();
    registerCanvasMutationGuard(handler);

    withCanvasMutationGuardBypass(() => {
      useDocumentStore.getState().markDirty();
    });
    withSelectionMutationGuardBypass(() => {
      useSelectionStore.getState().deselectAll();
    });

    expect(handler).not.toHaveBeenCalled();
  });
});
