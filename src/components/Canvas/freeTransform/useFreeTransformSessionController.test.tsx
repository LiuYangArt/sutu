import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSelectionStore } from '@/stores/selection';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useFreeTransformSessionController } from './useFreeTransformSessionController';
import type { TransformSessionState } from '@/types/transform';
import type { LayerRenderer } from '@/utils/layerRenderer';

describe('useFreeTransformSessionController', () => {
  beforeEach(() => {
    clearFloatingSelectionSession();
    useSelectionStore.getState().deselectAll();
  });

  it('queues the first handed-off GPU preview behind pending move frames', () => {
    const selectionMask = new ImageData(16, 16);
    for (let y = 2; y < 8; y += 1) {
      for (let x = 2; x < 8; x += 1) {
        selectionMask.data[(y * 16 + x) * 4 + 3] = 255;
      }
    }
    useSelectionStore.getState().applySnapshot({
      hasSelection: true,
      selectionMask,
      selectionMaskPending: false,
      selectionPath: [
        [
          { x: 2, y: 2 },
          { x: 8, y: 2 },
          { x: 8, y: 8 },
          { x: 2, y: 8 },
        ],
      ],
      bounds: { x: 2, y: 2, width: 6, height: 6 },
      marchingAntsOutline: null,
    });
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 6;
    floatingCanvas.height = 6;
    upsertFloatingSelectionSession({
      sessionId: 'move-first-frame',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 2, y: 2, width: 6, height: 6 },
      mask: new ImageData(6, 6),
      floatingCanvas,
      sourceId: 'move-source-first-frame',
      offsetX: 3,
      offsetY: 1,
      canvasWidth: 16,
      canvasHeight: 16,
      revision: useSelectionStore.getState().selectionMaskBuildId,
      historyEntryId: 'move-history-first-frame',
      historySnapshotMode: 'gpu',
    });
    const applyPreview = vi.fn(() => true);
    const scheduleGpuPreview = vi.fn();
    const sessionRef = { current: null as TransformSessionState | null };
    const sourceMapRef = { current: new Map() };
    const setSession = vi.fn();
    const { result } = renderHook(() =>
      useFreeTransformSessionController({
        currentTool: 'move',
        setTool: vi.fn(),
        activeLayerId: 'layer-1',
        selectedLayerIds: ['layer-1'],
        layers: [
          {
            id: 'layer-1',
            name: 'Layer 1',
            type: 'raster',
            visible: true,
            locked: false,
            opacity: 100,
            blendMode: 'normal',
            isBackground: false,
          },
        ],
        width: 16,
        height: 16,
        gpuDisplayActive: true,
        layerRendererRef: { current: {} as LayerRenderer },
        sourceMapRef,
        sessionRef,
        prevToolRef: { current: null },
        pushToast: vi.fn(),
        t: (key) => key,
        setSession,
        markLayerDirty: vi.fn(),
        compositeAndRender: vi.fn(),
        markDocumentDirty: vi.fn(),
        updateThumbnail: vi.fn(),
        applyPreview,
        scheduleGpuPreview,
        applyPreviewCpu: vi.fn(() => true),
        canUseGpuProjectivePath: vi.fn(() => true),
        cancelScheduledCpuPreview: vi.fn(),
        cancelScheduledGpuPreview: vi.fn(),
        clearSession: vi.fn(),
        notifyGpuFallback: vi.fn(),
        restoreSource: vi.fn(),
        resolveGpuTransformLayerPayload: vi.fn(() => null),
        resolveTargets: () => [{ id: 'layer-1', beforeImage: new ImageData(16, 16) }],
      })
    );

    act(() => expect(result.current.openSession()).toBe(true));

    expect(applyPreview).not.toHaveBeenCalled();
    expect(scheduleGpuPreview).toHaveBeenCalledOnce();
    expect(scheduleGpuPreview).toHaveBeenCalledWith(sessionRef.current);
    expect(sessionRef.current?.sourceBounds).toEqual({ x: 5, y: 3, width: 6, height: 6 });
  });
});
