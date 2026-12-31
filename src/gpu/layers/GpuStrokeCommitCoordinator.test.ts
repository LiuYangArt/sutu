import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuStrokePrepareResult } from '../types';
import type { GpuCanvasRenderer } from './GpuCanvasRenderer';
import { GpuStrokeCommitCoordinator } from './GpuStrokeCommitCoordinator';
import type { GpuStrokeHistoryStore } from './GpuStrokeHistoryStore';

async function acknowledge({
  tiles,
  onTileWritten,
}: Parameters<GpuCanvasRenderer['readbackTilesToLayer']>[0]) {
  for (const tile of tiles) onTileWritten?.(tile);
}
function makeScratchPrepareResult(): GpuStrokePrepareResult {
  return {
    dirtyRect: { left: 0, top: 0, right: 10, bottom: 10 },
    strokeOpacity: 1,
    compositeMode: 'paint',
    scratch: {
      texture: {} as GPUTexture,
      renderScale: 1,
    },
  };
}

describe('GpuStrokeCommitCoordinator', () => {
  beforeEach(() => {
    let ms = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => {
      ms += 10;
      return ms;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aggregates commit metrics for all commit outcomes and readback modes', async () => {
    const commitStroke = vi.fn(() => [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ]);
    const readbackTilesToLayer = vi.fn(acknowledge);
    const gpuRenderer = {
      commitStroke,
      readbackTilesToLayer,
      getTilesForRect: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;

    const prepareQueue: GpuStrokePrepareResult[] = [
      { dirtyRect: null, strokeOpacity: 1, compositeMode: 'paint', scratch: null },
      makeScratchPrepareResult(),
      makeScratchPrepareResult(),
      makeScratchPrepareResult(),
    ];
    const prepareStrokeEndGpu = vi.fn(
      async () => prepareQueue.shift() ?? makeScratchPrepareResult()
    );
    const clearScratchGpu = vi.fn();

    let layerAvailable = false;
    const getTargetLayer = vi.fn(() =>
      layerAvailable
        ? ({ canvas: {} as HTMLCanvasElement, ctx: {} as CanvasRenderingContext2D } as const)
        : null
    );

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu,
      clearScratchGpu,
      getTargetLayer,
    });

    await coordinator.commit('layer-1');
    await coordinator.commit('layer-1');
    layerAvailable = true;
    const success = await coordinator.commit('layer-1');
    coordinator.setReadbackMode('disabled');
    const successWithoutReadback = await coordinator.commit('layer-1');

    expect(success.committed).toBe(true);
    expect(successWithoutReadback.committed).toBe(true);
    expect(clearScratchGpu).toHaveBeenCalledTimes(4);
    expect(commitStroke).toHaveBeenCalledTimes(2);
    expect(readbackTilesToLayer).toHaveBeenCalledTimes(1);

    const snapshot = coordinator.getCommitMetricsSnapshot();
    expect(snapshot.attemptCount).toBe(4);
    expect(snapshot.committedCount).toBe(2);
    expect(snapshot.avgPrepareMs).toBeCloseTo(10);
    expect(snapshot.avgCommitMs).toBeCloseTo(20 / 4);
    expect(snapshot.avgReadbackMs).toBeCloseTo(10 / 4);
    expect(snapshot.avgTotalMs).toBeCloseTo((10 + 10 + 30 + 20) / 4);
    expect(snapshot.maxTotalMs).toBe(30);
    expect(snapshot.totalDirtyTiles).toBe(4);
    expect(snapshot.avgDirtyTiles).toBeCloseTo(1);
    expect(snapshot.maxDirtyTiles).toBe(2);
    expect(snapshot.lastCommitAtMs).toBe(180);
    expect(snapshot.readbackMode).toBe('disabled');
    expect(snapshot.readbackBypassedCount).toBe(1);

    coordinator.resetCommitMetrics();
    const resetSnapshot = coordinator.getCommitMetricsSnapshot();
    expect(resetSnapshot).toEqual({
      attemptCount: 0,
      committedCount: 0,
      avgPrepareMs: 0,
      avgCommitMs: 0,
      avgReadbackMs: 0,
      avgTotalMs: 0,
      maxTotalMs: 0,
      totalDirtyTiles: 0,
      avgDirtyTiles: 0,
      maxDirtyTiles: 0,
      lastCommitAtMs: null,
      readbackMode: 'disabled',
      readbackBypassedCount: 0,
    });
  });

  it('accumulates readbackBypassedCount across multiple disabled commits', async () => {
    const commitStroke = vi.fn(() => [{ x: 0, y: 0 }]);
    const readbackTilesToLayer = vi.fn(acknowledge);
    const gpuRenderer = {
      commitStroke,
      readbackTilesToLayer,
    } as unknown as GpuCanvasRenderer;

    const prepareStrokeEndGpu = vi.fn(async () => makeScratchPrepareResult());
    const clearScratchGpu = vi.fn();
    const getTargetLayer = vi.fn(
      () => ({ canvas: {} as HTMLCanvasElement, ctx: {} as CanvasRenderingContext2D }) as const
    );

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu,
      clearScratchGpu,
      getTargetLayer,
    });

    coordinator.setReadbackMode('disabled');
    await coordinator.commit('layer-1');
    await coordinator.commit('layer-1');

    const snapshot = coordinator.getCommitMetricsSnapshot();
    expect(snapshot.attemptCount).toBe(2);
    expect(snapshot.committedCount).toBe(2);
    expect(snapshot.readbackMode).toBe('disabled');
    expect(snapshot.readbackBypassedCount).toBe(2);
    expect(readbackTilesToLayer).not.toHaveBeenCalled();
  });

  it('forwards history capture params and finalizes history entry', async () => {
    const commitStroke = vi.fn(() => [{ x: 0, y: 0 }]);
    const readbackTilesToLayer = vi.fn(acknowledge);
    const gpuRenderer = {
      commitStroke,
      readbackTilesToLayer,
      getTilesForRect: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;

    const prepareStrokeEndGpu = vi.fn(async () => makeScratchPrepareResult());
    const clearScratchGpu = vi.fn();
    const getTargetLayer = vi.fn(
      () => ({ canvas: {} as HTMLCanvasElement, ctx: {} as CanvasRenderingContext2D }) as const
    );
    const historyStore = {
      finalizeStroke: vi.fn(),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
      evictOldestCommittedUntilFits: vi.fn(() => ['history-old']),
      getUsedBytes: vi.fn(() => 0),
      getBudgetBytes: vi.fn(() => 4096),
    } as unknown as GpuStrokeHistoryStore;

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu,
      clearScratchGpu,
      getTargetLayer,
    });
    coordinator.setReadbackMode('disabled');

    const onHistoryEntriesEvicted = vi.fn();
    const result = await coordinator.commit('layer-1', {
      historyEntryId: 'history-entry-1',
      historyStore,
      onHistoryEntriesEvicted,
    });

    expect(result.committed).toBe(true);
    expect(commitStroke).toHaveBeenCalledWith(
      expect.objectContaining({
        compositeMode: 'paint',
        historyCapture: {
          entryId: 'history-entry-1',
          store: historyStore,
        },
      })
    );
    expect(historyStore.evictOldestCommittedUntilFits).toHaveBeenCalledWith(2048);
    expect(onHistoryEntriesEvicted).toHaveBeenCalledWith(['history-old']);
    expect(historyStore.finalizeStroke).toHaveBeenCalledWith('history-entry-1');
  });

  it('falls back to CPU history online without throwing or evicting existing GPU entries when a giant stroke exceeds budget', async () => {
    const dirtyTiles = Array.from({ length: 144 }, (_, index) => ({
      x: index % 12,
      y: Math.floor(index / 12),
    }));
    const commitStroke = vi.fn(() => dirtyTiles);
    const readbackTilesToLayer = vi.fn(acknowledge);
    const estimateStrokeHistoryBytes = vi.fn(() => 288 * 1024 * 1024);
    const gpuRenderer = {
      commitStroke,
      readbackTilesToLayer,
      getTilesForRect: vi.fn(() => dirtyTiles),
      estimateStrokeHistoryBytes,
    } as unknown as GpuCanvasRenderer;

    const prepareStrokeEndGpu = vi.fn(async () => ({
      dirtyRect: { left: 0, top: 0, right: 6000, bottom: 6000 },
      strokeOpacity: 1,
      compositeMode: 'paint' as const,
      scratch: {
        texture: {} as GPUTexture,
        renderScale: 1,
      },
    }));
    const clearScratchGpu = vi.fn();
    const getTargetLayer = vi.fn(
      () => ({ canvas: {} as HTMLCanvasElement, ctx: {} as CanvasRenderingContext2D }) as const
    );

    const historyStore = {
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(() => true),
      recordFallback: vi.fn(),
      getBytesPerTileSnapshot: vi.fn(() => 1024 * 1024),
      evictOldestCommittedUntilFits: vi.fn(() => ['should-not-evict']),
      getUsedBytes: vi.fn(() => 8 * 1024 * 1024),
      getBudgetBytes: vi.fn(() => 256 * 1024 * 1024),
    } as unknown as GpuStrokeHistoryStore;

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu,
      clearScratchGpu,
      getTargetLayer,
    });
    coordinator.setReadbackMode('disabled');

    const callOrder: string[] = [];
    const onHistoryEntriesEvicted = vi.fn();
    const onHistoryFallbackToCpu = vi.fn(async () => {
      callOrder.push('fallback-to-cpu');
      return true;
    });
    commitStroke.mockImplementation(() => {
      callOrder.push('commit-stroke');
      return dirtyTiles;
    });

    const result = await coordinator.commit('layer-1', {
      historyEntryId: 'giant-stroke-entry',
      historyStore,
      onHistoryEntriesEvicted,
      onHistoryFallbackToCpu,
    });

    expect(result.committed).toBe(true);
    expect(result.dirtyTiles).toHaveLength(144);
    expect(estimateStrokeHistoryBytes).toHaveBeenCalledTimes(1);
    expect(historyStore.evictOldestCommittedUntilFits).not.toHaveBeenCalled();
    expect(onHistoryEntriesEvicted).not.toHaveBeenCalled();
    expect(historyStore.discardStroke).toHaveBeenCalledTimes(1);
    expect(historyStore.discardStroke).toHaveBeenCalledWith('giant-stroke-entry');
    expect(historyStore.recordFallback).toHaveBeenCalledTimes(1);
    expect(onHistoryFallbackToCpu).toHaveBeenCalledWith('layer-1', 'giant-stroke-entry', {
      left: 0,
      top: 0,
      right: 6000,
      bottom: 6000,
    });
    expect(callOrder).toEqual(['fallback-to-cpu', 'commit-stroke']);
    expect(commitStroke).toHaveBeenCalledWith(
      expect.objectContaining({
        layerId: 'layer-1',
        historyCapture: undefined,
      })
    );
    expect(historyStore.finalizeStroke).not.toHaveBeenCalled();
    expect(clearScratchGpu).toHaveBeenCalledTimes(1);
  });

  it('commits without throwing when over-budget and no CPU fallback handler is provided', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const commitStroke = vi.fn(() => [{ x: 0, y: 0 }]);
    const gpuRenderer = {
      commitStroke,
      readbackTilesToLayer: vi.fn(acknowledge),
      getTilesForRect: vi.fn(() => [{ x: 0, y: 0 }]),
      estimateStrokeHistoryBytes: vi.fn(() => 512 * 1024 * 1024),
    } as unknown as GpuCanvasRenderer;

    const clearScratchGpu = vi.fn();
    const historyStore = {
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(() => true),
      recordFallback: vi.fn(),
      getBytesPerTileSnapshot: vi.fn(() => 1024 * 1024),
      evictOldestCommittedUntilFits: vi.fn(() => []),
      getUsedBytes: vi.fn(() => 0),
      getBudgetBytes: vi.fn(() => 256 * 1024 * 1024),
    } as unknown as GpuStrokeHistoryStore;

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu: vi.fn(async () => makeScratchPrepareResult()),
      clearScratchGpu,
      getTargetLayer: vi.fn(
        () => ({ canvas: {} as HTMLCanvasElement, ctx: {} as CanvasRenderingContext2D }) as const
      ),
    });
    coordinator.setReadbackMode('disabled');

    const result = await coordinator.commit('layer-1', {
      historyEntryId: 'standalone-giant-entry',
      historyStore,
    });

    expect(result.committed).toBe(true);
    expect(commitStroke).toHaveBeenCalledWith(
      expect.objectContaining({ historyCapture: undefined })
    );
    expect(clearScratchGpu).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('always clears scratch and discards active GPU history if commitStroke throws', async () => {
    const commitStroke = vi.fn(() => {
      throw new Error('simulated GPU commit failure');
    });
    const gpuRenderer = {
      commitStroke,
      readbackTilesToLayer: vi.fn(acknowledge),
      getTilesForRect: vi.fn(() => [{ x: 0, y: 0 }]),
    } as unknown as GpuCanvasRenderer;

    const clearScratchGpu = vi.fn();
    const historyStore = {
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(() => true),
      recordFallback: vi.fn(),
      getBytesPerTileSnapshot: vi.fn(() => 1024),
      evictOldestCommittedUntilFits: vi.fn(() => []),
      getUsedBytes: vi.fn(() => 0),
      getBudgetBytes: vi.fn(() => 4096),
    } as unknown as GpuStrokeHistoryStore;

    const coordinator = new GpuStrokeCommitCoordinator({
      gpuRenderer,
      prepareStrokeEndGpu: vi.fn(async () => makeScratchPrepareResult()),
      clearScratchGpu,
      getTargetLayer: vi.fn(
        () => ({ canvas: {} as HTMLCanvasElement, ctx: {} as CanvasRenderingContext2D }) as const
      ),
    });
    coordinator.setReadbackMode('disabled');

    await expect(
      coordinator.commit('layer-1', {
        historyEntryId: 'failing-entry',
        historyStore,
      })
    ).rejects.toThrow('simulated GPU commit failure');

    expect(clearScratchGpu).toHaveBeenCalledTimes(1);
    expect(historyStore.finalizeStroke).not.toHaveBeenCalled();
    expect(historyStore.discardStroke).toHaveBeenCalledTimes(1);
    expect(historyStore.discardStroke).toHaveBeenCalledWith('failing-entry');
  });
});

it.each(['prepare', 'budget', 'readback', 'lost', 'partial'])(
  'interrupts %s without publishing history',
  async (mode) => {
    const tile = { x: 2, y: 3 },
      commitStroke = vi.fn(() => [tile]),
      readbackTilesToLayer = vi.fn(acknowledge).mockRejectedValueOnce(Error('readback'));
    const applyHistoryTiles = vi.fn(() => (mode === 'partial' ? [{ x: 1, y: 3 }] : [tile]));
    const history = {
      getBytesPerTileSnapshot: () => 1,
      getBudgetBytes: () => (mode === 'budget' ? 0 : 128),
      getUsedBytes: () => 0,
      evictOldestCommittedUntilFits: () => [],
      applyActiveStroke: () => ({ layerId: 'L', tiles: [{ coord: tile }] }),
      finalizeStroke: vi.fn(),
      discardStroke: vi.fn(),
    };
    const onRecoveryRequired = vi.fn();
    const c = new GpuStrokeCommitCoordinator({
      gpuRenderer: {
        commitStroke,
        readbackTilesToLayer,
        applyHistoryTiles,
        getTilesForRect: () => [tile],
      } as unknown as GpuCanvasRenderer,
      prepareStrokeEndGpu: async () => makeScratchPrepareResult(),
      clearScratchGpu: vi.fn(),
      getTargetLayer: () => ({
        canvas: {} as HTMLCanvasElement,
        ctx: {} as CanvasRenderingContext2D,
      }),
    });
    await expect(
      c.commit('L', {
        historyEntryId: 'H',
        historyStore: history as unknown as GpuStrokeHistoryStore,
        isCurrent: () =>
          mode !== 'prepare' && (mode !== 'lost' || !readbackTilesToLayer.mock.calls.length),
        onHistoryFallbackToCpu: () => false,
        onRecoveryRequired,
      })
    ).rejects.toThrow();
    expect(history.finalizeStroke).not.toHaveBeenCalled();
    expect(history.discardStroke).toHaveBeenCalledTimes(1);
    expect(commitStroke).toHaveBeenCalledTimes(['prepare', 'budget'].includes(mode) ? 0 : 1);
    expect(onRecoveryRequired).toHaveBeenCalledTimes(['lost', 'partial'].includes(mode) ? 1 : 0);
    expect(readbackTilesToLayer).toHaveBeenCalledTimes(
      mode === 'readback' ? 2 : commitStroke.mock.calls.length
    );
  }
);
