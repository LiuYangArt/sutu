import { invalidateDocumentDevice } from '@/document/transactions';
import { bumpDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_GPU_CPU_SYNC_DEBOUNCE_MS,
  GpuBackgroundSyncController,
  advancePendingVersion,
  afterLayerSync,
  updateWhenLayerReady,
} from './gpuBackgroundSyncScheduler';
import { tileCoordKey } from './shared';
import { prepareStrokeAccumulatorEnd } from '@/gpu/strokeAccumulator/finalize';
import { InstanceBuffer } from '@/gpu/resources/InstanceBuffer';
import { TextureInstanceBuffer } from '@/gpu/resources/TextureInstanceBuffer';
import type { GpuCanvasRenderer } from '@/gpu';
import type { LayerRenderer } from '@/utils/layerRenderer';

describe('Phase 2.3 debounced background GPU->CPU sync, finalize wait bypass, and zero-upload instance buffers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    'device',
    'switch',
    'missing-ack',
    'same-set',
    'replacement-set',
    'replacement-layer',
    'failure',
  ])('protects the newer tile against %s', async (mode) => {
    const key = tileCoordKey(0, 0);
    const keys = new Set([key]);
    const pending = new Map([['a', keys]]);
    let layer = { id: 'a', ctx: { putImageData: vi.fn() } };
    const pinned = vi.fn();
    const readbackTilesToLayer = vi.fn(
      async (args: {
        shouldAbort: () => boolean;
        onTileWritten: (tile: { x: number; y: number }) => void;
      }) => {
        if (mode === 'device') invalidateDocumentDevice();
        if (mode === 'switch') bumpDocumentSessionEpoch();
        if (mode === 'missing-ack') return;
        if (mode === 'failure') throw new Error('injected readback failure');
        if (mode === 'same-set') advancePendingVersion(keys);
        if (mode === 'replacement-set') {
          keys.clear();
          pending.set('a', new Set([key]));
        }
        if (mode === 'replacement-layer') layer = { ...layer };
        if (args.shouldAbort()) return;
        layer.ctx.putImageData();
        pinned(false);
        args.onTileWritten({ x: 0, y: 0 });
      }
    );
    const controller = new GpuBackgroundSyncController({
      pendingGpuCpuSyncTilesRef: { current: pending },
      pendingGpuCpuSyncLayerRef: { current: 'a' },
      pendingGpuCpuSyncRafRef: { current: null },
      isDrawingRef: { current: false },
      layerRendererRef: { current: { getLayer: () => layer } as unknown as LayerRenderer },
      gpuRendererRef: {
        current: {
          readbackTilesToLayer,
          setLayerTilesPinned: pinned,
        } as unknown as GpuCanvasRenderer,
      },
    });
    expect(await controller.syncLayerToCpuForced('a')).toBe(false);
    expect(layer.ctx.putImageData).not.toHaveBeenCalled();
    expect(pinned).not.toHaveBeenCalled();
    expect(pending.get('a')?.has(key)).toBe(true);
    readbackTilesToLayer.mockImplementationOnce(async (args) => {
      args.onTileWritten({ x: 0, y: 0 });
    });
    expect(await controller.syncLayerToCpuForced('a')).toBe(true);
    controller.dispose();
  });

  it('debounces background GPU->CPU sync across rapid consecutive strokes and supports immediate forced sync', async () => {
    const pendingTiles = new Map<string, Set<string>>([
      ['layer-1', new Set([tileCoordKey(0, 0), tileCoordKey(1, 0)])],
    ]);
    const pendingLayerRef = { current: null as string | null };
    const pendingRafRef = { current: null as number | null };
    const isDrawingRef = { current: false };
    const readbackTilesToLayer = vi.fn(
      async (params: {
        tiles: Array<{ x: number; y: number }>;
        onTileWritten?: (c: { x: number; y: number }) => void;
      }) => {
        for (const tile of params.tiles) {
          params.onTileWritten?.(tile);
        }
      }
    );

    const controller = new GpuBackgroundSyncController({
      pendingGpuCpuSyncTilesRef: { current: pendingTiles },
      pendingGpuCpuSyncLayerRef: pendingLayerRef,
      pendingGpuCpuSyncRafRef: pendingRafRef,
      isDrawingRef,
      layerRendererRef: {
        current: {
          getLayer: () => ({ ctx: {} as CanvasRenderingContext2D }),
        } as unknown as LayerRenderer,
      },
      gpuRendererRef: {
        current: {
          readbackTilesToLayer,
          setLayerTilesPinned: vi.fn(),
        } as unknown as GpuCanvasRenderer,
      },
    });

    // Simulate 5 strokes at 40ms intervals -> debounce resets each time, 0 readbacks during rapid strokes
    for (let i = 0; i < 5; i += 1) {
      controller.schedule('layer-1');
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(readbackTilesToLayer).not.toHaveBeenCalled();

    // After idle >= 400ms, background sync fires
    await vi.advanceTimersByTimeAsync(BACKGROUND_GPU_CPU_SYNC_DEBOUNCE_MS);
    expect(readbackTilesToLayer).toHaveBeenCalledTimes(1);
    expect(pendingTiles.size).toBe(0);

    // On-demand forced sync does NOT wait for 400ms debounce
    pendingTiles.set('layer-1', new Set([tileCoordKey(2, 0)]));
    controller.schedule('layer-1');
    const synced = await controller.syncLayerToCpuForced('layer-1');
    expect(synced).toBe(true);
    expect(readbackTilesToLayer).toHaveBeenCalledTimes(2);
    expect(pendingTiles.size).toBe(0);

    controller.dispose();
  });

  it('prepareStrokeAccumulatorEnd skips waitForSubmittedWork when preview readback is disabled', async () => {
    const flush = vi.fn();
    const waitForSubmittedWork = vi.fn(async () => undefined);
    const updatePreview = vi.fn(async () => undefined);

    await prepareStrokeAccumulatorEnd({
      isActive: () => true,
      hasFallbackRequest: () => false,
      isDeviceLost: () => false,
      onDeviceLost: vi.fn(),
      flush,
      waitForSubmittedWork,
      getCurrentPreviewPromise: () => null,
      isPreviewReadbackEnabled: () => false,
      updatePreview,
    });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(waitForSubmittedWork).not.toHaveBeenCalled();
    expect(updatePreview).not.toHaveBeenCalled();

    await prepareStrokeAccumulatorEnd({
      isActive: () => true,
      hasFallbackRequest: () => false,
      isDeviceLost: () => false,
      onDeviceLost: vi.fn(),
      flush,
      waitForSubmittedWork,
      getCurrentPreviewPromise: () => null,
      isPreviewReadbackEnabled: () => true,
      updatePreview,
    });

    expect(waitForSubmittedWork).toHaveBeenCalledTimes(1);
    expect(updatePreview).toHaveBeenCalledTimes(1);
  });

  it('InstanceBuffer and TextureInstanceBuffer skip redundant writeBuffer and preserve dabs across immediate flush', () => {
    const writeBuffer = vi.fn();
    const createBuffer = vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer);
    const device = {
      createBuffer,
      queue: { writeBuffer },
    } as unknown as GPUDevice;

    const inst = new InstanceBuffer(device);
    inst.push({
      x: 10,
      y: 20,
      size: 15,
      hardness: 0.8,
      r: 1,
      g: 0.5,
      b: 0.25,
      dabOpacity: 1,
      flow: 0.9,
      roundness: 1,
      angleCos: 1,
      angleSin: 0,
    });
    const dabs = inst.getDabsData();
    inst.flush();
    expect(dabs).toHaveLength(1);
    expect(dabs[0]?.x).toBe(10);
    expect(inst.count).toBe(0);
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(createBuffer).not.toHaveBeenCalled();

    const texInst = new TextureInstanceBuffer(device);
    texInst.push({
      x: 30,
      y: 40,
      size: 24,
      roundness: 0.8,
      angle: 0.5,
      r: 0.2,
      g: 0.4,
      b: 0.6,
      dabOpacity: 1,
      flow: 0.7,
      texWidth: 64,
      texHeight: 64,
    });
    const texDabs = texInst.getDabsData();
    texInst.flush();
    expect(texDabs).toHaveLength(1);
    expect(texDabs[0]?.x).toBe(30);
    expect(texInst.count).toBe(0);
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(createBuffer).not.toHaveBeenCalled();
  });
});

it('defers and coalesces thumbnail work until the last pending tile is visible', async () => {
  const pending = new Map([['a', new Set([tileCoordKey(0, 0), tileCoordKey(1, 0)])]]);
  const layer = { id: 'a', ctx: {} };
  const readbackTilesToLayer = vi.fn(
    async (params: {
      tiles: { x: number; y: number }[];
      onTileWritten: (tile: { x: number; y: number }) => void;
    }) => {
      for (const tile of params.tiles) params.onTileWritten(tile);
    }
  );
  const controller = new GpuBackgroundSyncController({
    pendingGpuCpuSyncTilesRef: { current: pending },
    pendingGpuCpuSyncLayerRef: { current: 'a' },
    pendingGpuCpuSyncRafRef: { current: null },
    isDrawingRef: { current: false },
    layerRendererRef: { current: { getLayer: () => layer } as unknown as LayerRenderer },
    gpuRendererRef: { current: { readbackTilesToLayer } as unknown as GpuCanvasRenderer },
  });
  const old = vi.fn(),
    latest = vi.fn();
  afterLayerSync(layer, old);
  afterLayerSync(layer, latest);
  expect(readbackTilesToLayer).not.toHaveBeenCalled();
  await controller.syncLayerTilesToCpu('a', [{ x: 0, y: 0 }], { cooperative: true });
  expect(latest).not.toHaveBeenCalled();
  await controller.syncLayerTilesToCpu('a', [{ x: 1, y: 0 }], { cooperative: true });
  expect(latest).toHaveBeenCalledOnce();
  expect(old).not.toHaveBeenCalled();
  expect(pending.size).toBe(0);
  controller.dispose();
});

it('keeps other layers scheduled after a forced consumer and rejects obsolete thumbnail versions', async () => {
  vi.useFakeTimers();
  try {
    const layers = new Map(['a', 'b'].map((id) => [id, { id, ctx: {} }]));
    const pending = new Map(['a', 'b'].map((id) => [id, new Set([tileCoordKey(0, 0)])]));
    const readbackTilesToLayer = vi.fn(
      async (params: { onTileWritten: (tile: { x: number; y: number }) => void }) =>
        params.onTileWritten({ x: 0, y: 0 })
    );
    const renderer = {
      current: { getLayer: (id: string) => layers.get(id) } as unknown as LayerRenderer,
    };
    const controller = new GpuBackgroundSyncController({
      pendingGpuCpuSyncTilesRef: { current: pending },
      pendingGpuCpuSyncLayerRef: { current: 'b' },
      pendingGpuCpuSyncRafRef: { current: null },
      isDrawingRef: { current: false },
      layerRendererRef: renderer,
      gpuRendererRef: { current: { readbackTilesToLayer } as unknown as GpuCanvasRenderer },
    });
    const stale = vi.fn(),
      fresh = vi.fn();
    updateWhenLayerReady(renderer, 'a', (id) => pending.has(id), stale);
    updateWhenLayerReady(renderer, 'b', (id) => pending.has(id), fresh);
    const { markLayerContentChanged } = await import('@/stores/canvasContentActivity');
    markLayerContentChanged('a');
    controller.schedule('b');
    expect(await controller.syncLayerToCpuForced('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(399);
    expect(stale).not.toHaveBeenCalled();
    expect(fresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fresh).toHaveBeenCalledWith('b');
    expect(pending.size).toBe(0);
    controller.dispose();
  } finally {
    vi.useRealTimers();
  }
});
