import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { useCanvasMoveRuntime } from './useCanvasMoveRuntime';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useHistoryStore } from '@/stores/history';
import type { Layer } from '@/stores/document';

const layerA = { id: 'layer-a', visible: true, locked: false, opacity: 100 } as Layer;
const layerB = { id: 'layer-b', visible: true, locked: false, opacity: 100 } as Layer;

function upsertFloatingMoveSession(): void {
  const floatingCanvas = document.createElement('canvas');
  floatingCanvas.width = 2;
  floatingCanvas.height = 2;
  upsertFloatingSelectionSession({
    sessionId: 'floating-active-layer-change',
    layerId: layerA.id,
    ownerTool: 'move',
    sourceBounds: { x: 0, y: 0, width: 2, height: 2 },
    mask: new ImageData(2, 2),
    floatingCanvas,
    offsetX: 1,
    offsetY: 0,
    canvasWidth: 10,
    canvasHeight: 10,
    revision: 1,
    historyEntryId: 'move-entry-active-layer',
  });
}

describe('useCanvasMoveRuntime floating session triggers', () => {
  beforeEach(() => {
    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
  });

  afterEach(() => {
    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
    vi.restoreAllMocks();
  });

  it('anchors a floating move session before active layer changes', () => {
    const anchorMoveSelectionGpu = vi.fn(() => ({
      entryId: 'move-entry-active-layer',
      committedTiles: [{ x: 0, y: 0 }],
    }));
    const finalizeFloatingSelectionSessionRef = { current: vi.fn() };
    const hasFloatingSelectionSessionRef = { current: vi.fn(() => false) };
    const { rerender } = renderHook(
      ({ activeLayerId }: { activeLayerId: string }) =>
        useCanvasMoveRuntime({
          layerRendererRef: { current: null },
          currentTool: 'move',
          layers: [layerA, layerB],
          activeLayerId,
          width: 10,
          height: 10,
          displayScale: 1,
          offsetX: 0,
          offsetY: 0,
          containerRef: { current: null },
          setActiveLayer: vi.fn(),
          syncAllPendingGpuLayersToCpu: vi.fn(async () => 0),
          captureBeforeImage: vi.fn(async () => undefined),
          discardCapturedStrokeHistory: vi.fn(),
          useGpuSelectionMovePreview: true,
          moveGpuPreview: {
            prepareMoveSelectionGpuPreview: vi.fn(() => null),
            renderMoveSelectionGpuPreview: vi.fn(() => true),
            anchorMoveSelectionGpu,
            discardMoveSelectionGpuCommit: vi.fn(),
            clearMoveSelectionGpuPreview: vi.fn(),
          },
          saveStrokeToHistory: vi.fn(),
          markLayerDirty: vi.fn(),
          compositeAndRender: vi.fn(),
          updateThumbnail: vi.fn(),
          finalizeFloatingSelectionSessionRef,
          hasFloatingSelectionSessionRef,
        }),
      { initialProps: { activeLayerId: layerA.id } }
    );

    upsertFloatingMoveSession();
    rerender({ activeLayerId: layerB.id });

    expect(anchorMoveSelectionGpu).toHaveBeenCalledWith(
      expect.objectContaining({ entryId: 'move-entry-active-layer', dx: 1, dy: 0 })
    );
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });
});
