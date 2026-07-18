import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelectionStore } from '../selection';
import {
  setSelectionMaskOperationAdapterForTests,
  type SelectionMaskOperationAdapter,
} from '../selectionMaskOperations';

function createSoftMask(): ImageData {
  const mask = new ImageData(16, 16);
  const alphas = [40, 90, 160, 230];
  for (let x = 4; x < 8; x += 1) {
    const alpha = alphas[x - 4] ?? 0;
    const index = (6 * mask.width + x) * 4;
    mask.data[index] = 255;
    mask.data[index + 1] = 255;
    mask.data[index + 2] = 255;
    mask.data[index + 3] = alpha;
  }
  return mask;
}

describe('SelectionStore feather integration', () => {
  beforeEach(() => {
    useSelectionStore.getState().deselectAll();
    setSelectionMaskOperationAdapterForTests(null);
  });

  it('submits exactly one mask job for an explicit feather action', async () => {
    const sourceMask = createSoftMask();
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: sourceMask,
      selectionMaskPending: false,
      selectionPath: [],
      bounds: { x: 4, y: 6, width: 4, height: 1 },
    });

    const resultMask = createSoftMask();
    const adapter: SelectionMaskOperationAdapter = {
      run: vi.fn(async () => ({
        mask: resultMask,
        hasSelection: true,
        path: [],
        bounds: { x: 4, y: 6, width: 4, height: 1 },
      })),
      terminate: vi.fn(),
    };
    setSelectionMaskOperationAdapterForTests(adapter);

    await useSelectionStore.getState().featherCurrentSelection(8);

    // One feather-current mask job; the mask-origin display outline rebuild
    // is a separate display-only job that never writes history.
    const kinds = vi.mocked(adapter.run).mock.calls.map(([operation]) => operation.kind);
    expect(kinds).toEqual(['feather-current', 'outline-from-mask']);
    expect(useSelectionStore.getState().selectionMask).toBe(resultMask);
    expect(useSelectionStore.getState().selectionMaskPending).toBe(false);
  });

  it('terminates pending feather work on deselect', async () => {
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: createSoftMask(),
      selectionMaskPending: false,
      selectionPath: [],
      bounds: { x: 4, y: 6, width: 4, height: 1 },
    });
    const adapter: SelectionMaskOperationAdapter = {
      run: vi.fn(() => new Promise(() => {})),
      terminate: vi.fn(),
    };
    setSelectionMaskOperationAdapterForTests(adapter);

    const pending = useSelectionStore.getState().featherCurrentSelection(8);
    useSelectionStore.getState().deselectAll();

    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(adapter.terminate).toHaveBeenCalledTimes(1);
    expect(useSelectionStore.getState().selectionMaskPending).toBe(false);
  });
});
