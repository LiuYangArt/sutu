import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SelectionMaskOperationAdapter } from '../selectionMaskOperations';
import {
  cancelActiveSelectionMaskOperation,
  isSelectionMaskOperationCancelled,
  runSelectionMaskOperation,
  setSelectionMaskOperationAdapterForTests,
} from '../selectionMaskOperations';

const squarePath = [
  { x: 4, y: 4, type: 'polygonal' as const },
  { x: 12, y: 4, type: 'polygonal' as const },
  { x: 12, y: 12, type: 'polygonal' as const },
  { x: 4, y: 12, type: 'polygonal' as const },
  { x: 4, y: 4, type: 'polygonal' as const },
];

describe('selection mask operation runner', () => {
  afterEach(() => {
    cancelActiveSelectionMaskOperation('test-cleanup');
    setSelectionMaskOperationAdapterForTests(null);
  });

  it('submits one adapter job for one explicit operation', async () => {
    const run = vi.fn(async () => ({
      mask: new ImageData(16, 16),
      hasSelection: false,
      path: [],
      bounds: null,
    }));
    const adapter: SelectionMaskOperationAdapter = {
      run,
      terminate: vi.fn(),
    };
    setSelectionMaskOperationAdapterForTests(adapter);

    await runSelectionMaskOperation(
      {
        kind: 'commit-shape',
        path: squarePath,
        mode: 'new',
        featherRadiusPx: 5,
        baseMask: null,
        baseBounds: null,
        documentWidth: 16,
        documentHeight: 16,
      },
      41
    );

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'commit-shape' }), 41);
  });

  it('terminates the active job before starting a replacement', async () => {
    const first = new Promise<never>(() => {});
    const adapter: SelectionMaskOperationAdapter = {
      run: vi
        .fn()
        .mockReturnValueOnce(first)
        .mockResolvedValueOnce({
          mask: new ImageData(16, 16),
          hasSelection: false,
          path: [],
          bounds: null,
        }),
      terminate: vi.fn(),
    };
    setSelectionMaskOperationAdapterForTests(adapter);

    const stale = runSelectionMaskOperation(
      {
        kind: 'commit-shape',
        path: squarePath,
        mode: 'new',
        featherRadiusPx: 1,
        baseMask: null,
        baseBounds: null,
        documentWidth: 16,
        documentHeight: 16,
      },
      1
    );
    const replacement = runSelectionMaskOperation(
      {
        kind: 'commit-shape',
        path: squarePath,
        mode: 'new',
        featherRadiusPx: 2,
        baseMask: null,
        baseBounds: null,
        documentWidth: 16,
        documentHeight: 16,
      },
      2
    );

    expect(adapter.terminate).toHaveBeenCalledTimes(1);
    await replacement;
    const cancelled = await stale.catch((error: unknown) => error);
    expect(isSelectionMaskOperationCancelled(cancelled)).toBe(true);
    expect(cancelled).toMatchObject({ reason: 'superseded' });
  });
});
