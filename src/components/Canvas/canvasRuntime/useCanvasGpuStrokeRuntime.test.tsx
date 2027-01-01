import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCanvasGpuStrokeRuntime } from './useCanvasGpuStrokeRuntime';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useHistoryStore } from '@/stores/history';

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function createRuntimeParams(overrides: Record<string, unknown> = {}) {
  return {
    activeLayerId: 'layerA',
    gpuDisplayActive: true,
    tilingEnabled: false,
    tilingPreviewEnabled: false,
    tilingPreviewLayout: 'tileXY',
    isDrawingRef: { current: false },
    tilingPreviewOverBudgetStreakRef: { current: 0 },
    tilingPreviewStrokeEndOnlyRef: { current: false },
    activeGpuTransformPreviewRef: { current: null },
    pendingGpuHistoryEntryIdRef: { current: null },
    gpuRendererRef: { current: { renderLayerStackFrame: vi.fn() } },
    layerRendererRef: { current: { getLayer: vi.fn() } },
    gpuCommitCoordinatorRef: { current: null },
    gpuStrokeHistoryStoreRef: { current: null },
    getScratchHandle: () => null,
    getPreviewOpacity: () => 1,
    getPreviewCompositeMode: () => 'paint',
    getGpuRenderScale: () => 1,
    getVisibleGpuRenderableLayers: () => [],
    resolveGpuTilingPreviewEnabled: () => false,
    compositeAndRender: vi.fn(),
    clearPendingGpuHistoryEntry: vi.fn(),
    trackPendingGpuCpuSyncTiles: vi.fn(),
    schedulePendingGpuCpuSync: vi.fn(),
    ...overrides,
  } as unknown as Parameters<typeof useCanvasGpuStrokeRuntime>[0];
}

describe('useCanvasGpuStrokeRuntime', () => {
  afterEach(() => {
    clearFloatingSelectionSession();
  });

  it('redirects generic GPU redraws through composite when an idle move overlay is active', () => {
    upsertFloatingSelectionSession({
      sessionId: 'floating-visible',
      layerId: 'layerA',
      ownerTool: 'move',
      sourceBounds: { x: 1, y: 1, width: 4, height: 4 },
      mask: new ImageData(4, 4),
      floatingCanvas: createCanvas(4, 4),
      baseCanvas: createCanvas(32, 32),
      sourceId: 'move-selection-source',
      offsetX: 8,
      offsetY: 3,
      canvasWidth: 32,
      canvasHeight: 32,
      revision: 1,
      historyEntryId: 'move-history-entry',
    });
    const renderLayerStackFrame = vi.fn();
    const compositeAndRender = vi.fn();
    const params = createRuntimeParams({
      gpuRendererRef: { current: { renderLayerStackFrame } },
      compositeAndRender,
    });
    const { result } = renderHook(() => useCanvasGpuStrokeRuntime(params));

    act(() => {
      result.current.renderGpuFrame(false);
    });

    expect(compositeAndRender).toHaveBeenCalledTimes(1);
    expect(renderLayerStackFrame).not.toHaveBeenCalled();
  });

  it('uses the plain GPU frame path when no idle move overlay is active', () => {
    const renderLayerStackFrame = vi.fn();
    const compositeAndRender = vi.fn();
    const params = createRuntimeParams({
      gpuRendererRef: { current: { renderLayerStackFrame } },
      compositeAndRender,
    });
    const { result } = renderHook(() => useCanvasGpuStrokeRuntime(params));

    act(() => {
      result.current.renderGpuFrame(false);
    });

    expect(renderLayerStackFrame).toHaveBeenCalledTimes(1);
    expect(compositeAndRender).not.toHaveBeenCalled();
  });

  it('removes GPU history entries evicted for the actual dirty tiles', async () => {
    const removeEntriesById = vi
      .spyOn(useHistoryStore.getState(), 'removeEntriesById')
      .mockImplementation(() => undefined);
    const commit = vi.fn(
      async (
        _layerId: string,
        options?: {
          onHistoryEntriesEvicted?: (entryIds: readonly string[]) => void;
        }
      ) => {
        options?.onHistoryEntriesEvicted?.(['history-old']);
        return {
          committed: true,
          dirtyRect: { left: 0, top: 0, right: 8, bottom: 8 },
          dirtyTiles: [{ x: 0, y: 0 }],
          timings: { prepareMs: 0, commitMs: 0, readbackMs: 0 },
        };
      }
    );
    const params = createRuntimeParams({
      pendingGpuHistoryEntryIdRef: { current: 'history-current' },
      gpuStrokeHistoryStoreRef: { current: {} },
      gpuCommitCoordinatorRef: {
        current: { commit, getReadbackMode: () => 'enabled' },
      },
    });
    const { result } = renderHook(() => useCanvasGpuStrokeRuntime(params));

    await act(async () => {
      await result.current.commitStrokeGpu('layerA');
    });

    expect(removeEntriesById).toHaveBeenCalledWith(['history-old']);
    removeEntriesById.mockRestore();
  });

  it('commits to the layer locked by the caller', async () => {
    const commit = vi.fn(async () => ({
      committed: true,
      dirtyRect: { left: 0, top: 0, right: 8, bottom: 8 },
      dirtyTiles: [{ x: 0, y: 0 }],
      timings: { prepareMs: 0, commitMs: 0, readbackMs: 0 },
    }));
    const params = createRuntimeParams({
      gpuCommitCoordinatorRef: {
        current: { commit, getReadbackMode: () => 'enabled' },
      },
    });
    const { result } = renderHook(() => useCanvasGpuStrokeRuntime(params));

    await act(async () => {
      await result.current.commitStrokeGpu('layer-at-pointer-down');
    });

    expect(commit).toHaveBeenCalledWith(
      'layer-at-pointer-down',
      expect.objectContaining({
        isCurrent: expect.any(Function),
        onRecoveryRequired: expect.any(Function),
      })
    );
  });

  it('forwards downgradeCapturedStrokeHistoryToCpu as onHistoryFallbackToCpu', async () => {
    const downgradeCapturedStrokeHistoryToCpu = vi.fn(async () => true);
    const commit = vi.fn(
      async (
        layerId: string,
        options?: {
          historyEntryId?: string | null;
          onHistoryFallbackToCpu?: (layerId: string, entryId: string) => Promise<boolean>;
        }
      ) => {
        await options?.onHistoryFallbackToCpu?.(layerId, options.historyEntryId ?? '');
        return {
          committed: true,
          dirtyRect: { left: 0, top: 0, right: 8, bottom: 8 },
          dirtyTiles: [{ x: 0, y: 0 }],
          timings: { prepareMs: 0, commitMs: 0, readbackMs: 0 },
        };
      }
    );
    const params = createRuntimeParams({
      pendingGpuHistoryEntryIdRef: { current: 'giant-entry-1' },
      gpuStrokeHistoryStoreRef: { current: {} },
      gpuCommitCoordinatorRef: {
        current: { commit, getReadbackMode: () => 'disabled' },
      },
      downgradeCapturedStrokeHistoryToCpu,
    });
    const { result } = renderHook(() => useCanvasGpuStrokeRuntime(params));

    await act(async () => {
      await result.current.commitStrokeGpu('layerA');
    });

    expect(downgradeCapturedStrokeHistoryToCpu).toHaveBeenCalledWith('layerA', 'giant-entry-1');
  });
});
