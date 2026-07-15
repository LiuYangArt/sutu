import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject, RefObject } from 'react';
import type { Layer } from '@/stores/document';
import type { ToolType } from '@/stores/tool';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { GpuTransformRenderParams } from '@/gpu';
import type {
  FreeTransformGpuCommitPayload,
  FreeTransformGpuPreviewPayload,
} from '../useFreeTransformTool';
import { useCanvasFreeTransformRuntime } from './useCanvasFreeTransformRuntime';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';

const mocks = vi.hoisted(() => ({
  useFreeTransformTool: vi.fn(),
}));

vi.mock('../useFreeTransformTool', () => ({
  useFreeTransformTool: mocks.useFreeTransformTool,
}));

type FreeTransformRuntimeParams = Parameters<typeof useCanvasFreeTransformRuntime>[0];

function createLayer(id: string): Layer {
  return {
    id,
    name: id,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    isBackground: false,
  };
}

function createFreeTransformMock(openSession: () => boolean) {
  return {
    openSession,
    handleLocalUndo: vi.fn(() => false),
    handleLocalRedo: vi.fn(() => false),
    setModeLock: vi.fn(),
    setLinkEnabled: vi.fn(),
    updateProperties: vi.fn(),
    commitSession: vi.fn(async () => true),
    cancelSession: vi.fn(() => true),
    isActive: false,
    session: null,
    displayBounds: null,
    displayAngleDeg: 0,
    canLocalUndo: false,
    canLocalRedo: false,
  };
}

function createParams(
  overrides: Partial<FreeTransformRuntimeParams> = {}
): FreeTransformRuntimeParams {
  const openFreeTransformRef = {
    current: () => false,
  } as MutableRefObject<() => boolean | Promise<boolean>>;
  return {
    currentTool: 'brush' as ToolType,
    setTool: vi.fn(),
    activeLayerId: 'layer-1',
    selectedLayerIds: ['layer-1'],
    layers: [createLayer('layer-1')],
    width: 64,
    height: 64,
    displayScale: 1,
    layerRendererRef: { current: null } as RefObject<LayerRenderer | null>,
    gpuDisplayActive: true,
    onBeforeCanvasMutation: vi.fn(),
    compositeAndRender: vi.fn(),
    markLayerDirty: vi.fn(),
    updateThumbnail: vi.fn(),
    gpuTransformPipelineV1Enabled: true,
    gpuTransformWarpV1Enabled: true,
    renderGpuTransformPreview: vi.fn<[FreeTransformGpuPreviewPayload], boolean>(() => true),
    commitGpuTransform: vi.fn<[FreeTransformGpuCommitPayload], Promise<boolean>>(async () => true),
    clearGpuTransformPreview: vi.fn(),
    transformGpuSelectionMask: vi.fn<
      [params: { selectionMask: ImageData; transform: GpuTransformRenderParams }],
      ImageData | null
    >(() => null),
    onGpuTransformFallback: vi.fn(),
    openFreeTransformRef,
    activeGpuTransformPreviewRef: {
      current: null,
    } as MutableRefObject<FreeTransformGpuPreviewPayload | null>,
    onBeforeSelectionMutation: vi.fn(),
    gpuSelectionPipelineV2Enabled: false,
    setGpuSelectionPipelineV2Enabled: vi.fn(),
    setGpuTransformPipelineV1Enabled: vi.fn(),
    setGpuTransformWarpV1Enabled: vi.fn(),
    gpuTransformMetricsRef: {
      current: {
        previewFrames: 0,
        previewTotalMs: 0,
        commitCount: 0,
        commitTotalMs: 0,
        fallbackCount: 0,
        lastFallbackReason: null,
      },
    } as MutableRefObject<{
      previewFrames: number;
      previewTotalMs: number;
      commitCount: number;
      commitTotalMs: number;
      fallbackCount: number;
      lastFallbackReason: string | null;
    }>,
    isGpuTransformDiagEnabled: vi.fn(() => false),
    setGpuTransformDiagEnabled: vi.fn(() => true),
    getGpuTransformDiagEvents: vi.fn(() => []),
    getGpuTransformDiagSnapshot: vi.fn(() => ({
      enabled: false,
      count: 0,
      nextSeq: 1,
      previewActive: false,
      lastClearReason: null,
      lastFallbackReason: null,
      sessionOwner: null,
      events: [],
    })),
    resetGpuTransformDiagEvents: vi.fn(() => true),
    ...overrides,
  };
}

describe('useCanvasFreeTransformRuntime', () => {
  afterEach(() => {
    vi.clearAllMocks();
    clearFloatingSelectionSession();
    delete window.__canvasOpenFreeTransform;
  });

  it('syncs pending GPU tiles to CPU before opening free transform', async () => {
    const order: string[] = [];
    const pending = new Set(['layer-1']);
    const openSession = vi.fn(() => {
      order.push('open');
      return true;
    });
    mocks.useFreeTransformTool.mockReturnValue(createFreeTransformMock(openSession));

    const syncGpuLayerToCpu = vi.fn(async (layerId: string) => {
      order.push(`sync:${layerId}`);
      pending.delete(layerId);
      return true;
    });
    const params = createParams({
      syncGpuLayerToCpu,
      hasPendingGpuCpuSyncTiles: (layerId) => pending.has(layerId),
    });

    renderHook(() => useCanvasFreeTransformRuntime(params));

    let opened = false;
    await act(async () => {
      opened = await params.openFreeTransformRef.current();
    });

    expect(opened).toBe(true);
    expect(syncGpuLayerToCpu).toHaveBeenCalledWith('layer-1');
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['sync:layer-1', 'open']);
  });

  it('hands off existing floating selection without anchoring or CPU sync', async () => {
    const order: string[] = [];
    const pending = new Set(['layer-1']);
    const openSession = vi.fn(() => {
      order.push('open');
      return true;
    });
    mocks.useFreeTransformTool.mockReturnValue(createFreeTransformMock(openSession));

    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 2;
    floatingCanvas.height = 2;
    upsertFloatingSelectionSession({
      sessionId: 'floating-before-transform-sync',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 0, y: 0, width: 2, height: 2 },
      mask: new ImageData(2, 2),
      floatingCanvas,
      offsetX: 1,
      offsetY: 0,
      canvasWidth: 8,
      canvasHeight: 8,
      revision: 1,
      historyEntryId: 'move-entry',
    });

    const onBeforeCanvasMutation = vi.fn(() => {
      order.push('before');
      clearFloatingSelectionSession();
    });
    const syncGpuLayerToCpu = vi.fn(async (layerId: string) => {
      order.push(`sync:${layerId}`);
      pending.delete(layerId);
      return true;
    });
    const params = createParams({
      onBeforeCanvasMutation,
      syncGpuLayerToCpu,
      hasPendingGpuCpuSyncTiles: (layerId) => pending.has(layerId),
    });

    renderHook(() => useCanvasFreeTransformRuntime(params));

    let opened = false;
    await act(async () => {
      opened = await params.openFreeTransformRef.current();
    });

    expect(opened).toBe(true);
    expect(onBeforeCanvasMutation).not.toHaveBeenCalled();
    expect(syncGpuLayerToCpu).not.toHaveBeenCalled();
    expect(order).toEqual(['open']);
  });
  it('does not open free transform if target layer remains pending after sync', async () => {
    const openSession = vi.fn(() => true);
    mocks.useFreeTransformTool.mockReturnValue(createFreeTransformMock(openSession));

    const syncGpuLayerToCpu = vi.fn(async () => false);
    const onGpuTransformFallback = vi.fn();
    const params = createParams({
      syncGpuLayerToCpu,
      hasPendingGpuCpuSyncTiles: (layerId) => layerId === 'layer-1',
      onGpuTransformFallback,
    });

    renderHook(() => useCanvasFreeTransformRuntime(params));

    let opened = true;
    await act(async () => {
      opened = await params.openFreeTransformRef.current();
    });

    expect(opened).toBe(false);
    expect(openSession).not.toHaveBeenCalled();
    expect(onGpuTransformFallback).toHaveBeenCalledWith('free-transform-open-pending-gpu-cpu-sync');
  });
});
