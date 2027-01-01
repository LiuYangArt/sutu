import {
  applyLayerBatch,
  commitLayerProperties,
  replayLayerProperties,
} from '@/document/layerProperties';
import { documentTarget, documentWriteActive, prepareWrite } from '@/document/transactions';
import { bindLayerCheckpoint, beginLayerEdit } from '@/document/layerRecovery';
import { markLayerContentChanged } from '@/stores/canvasContentActivity';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLayerOperations } from '../useLayerOperations';
import { useDocumentStore, type Layer } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import type { LayerRenderer } from '@/utils/layerRenderer';

function createLayer(id: string, name: string): Layer {
  return {
    id,
    name,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
  };
}

describe('useLayerOperations layer props history', () => {
  beforeEach(() => {
    useHistoryStore.getState().clear();
    useDocumentStore.setState({
      width: 64,
      height: 64,
      dpi: 72,
      backgroundFillColor: '#ffffff',
      pendingHistoryLayerAdds: [],
      filePath: null,
      fileFormat: null,
      isDirty: false,
      layers: [],
      activeLayerId: null,
      selectedLayerIds: [],
      layerSelectionAnchorId: null,
    });
  });

  it('isolates a compound property entry between two opacity drags', () => {
    const layers = [createLayer('a', 'A'), createLayer('b', 'B')];
    useDocumentStore.setState({ layers });
    const effects = {
      renderer: { updateLayer: vi.fn() } as unknown as LayerRenderer,
      refresh: vi.fn(),
    };
    commitLayerProperties(['a'], { opacity: 91 }, effects);
    const target = documentTarget();
    const plan = [
      { type: 'layer.opacity' as const, ids: ['a', 'b'], value: 45 },
      { type: 'layer.blendMode' as const, ids: ['a'], value: 'multiply' as const },
    ];
    expect(applyLayerBatch(plan, target, effects)).toBe(2);
    expect(applyLayerBatch(plan, target, effects)).toBe(0);
    expect(documentTarget().expectedRevision).toBe(target.expectedRevision + 1);
    commitLayerProperties(['a'], { opacity: 12 }, effects);
    expect(useHistoryStore.getState().undoStack).toHaveLength(3);
    for (let i = 0; i < 2; i++) expect(replayLayerProperties('undo', effects)).toBe(true);
    expect(useDocumentStore.getState().layers).toEqual([{ ...layers[0], opacity: 91 }, layers[1]]);
  });
  it('rolls back the entire batch on partial renderer failure and releases the writer', () => {
    const layers = [createLayer('a', 'A'), createLayer('b', 'B')];
    useDocumentStore.setState({ layers });
    const prior = documentTarget();
    const updateLayer = vi.fn((id: string, props: { opacity: number }) => {
      if (id === 'b' && props.opacity === 50) throw Error('lost');
    });
    const effects = { renderer: { updateLayer } as unknown as LayerRenderer, refresh: vi.fn() };
    expect(() => commitLayerProperties(['a', 'b'], { opacity: 50 }, effects)).toThrow('lost');
    expect(updateLayer.mock.calls.map(([id, p]) => [id, p.opacity])).toEqual([
      ['a', 50],
      ['b', 50],
      ['b', 100],
      ['a', 100],
    ]);
    expect(documentWriteActive()).toBe(false);
    expect(documentTarget()).toEqual(prior);
    expect(useDocumentStore.getState().layers).toBe(layers);
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(effects.refresh).not.toHaveBeenCalled();
  });
  it('rejects overlapping writers and incomplete batches, then commits one revision', () => {
    useDocumentStore.setState({ layers: [createLayer('a', 'A'), createLayer('b', 'B')] });
    const prior = documentTarget();
    const writer = prepareWrite(
      { ...prior, layerId: 'a', selectionGeneration: 0, expectedSelectionRevision: null },
      () => true
    );
    const effects = { renderer: null, refresh: vi.fn() };
    try {
      expect(commitLayerProperties(['a'], { opacity: 45 }, effects)).toBe(0);
    } finally {
      writer?.abort();
    }
    expect(commitLayerProperties(['a', 'missing'], { opacity: 45 }, effects)).toBe(0);
    expect(commitLayerProperties(['a', 'b', 'a'], { opacity: 45 }, effects)).toBe(2);
    expect(documentTarget().expectedRevision).toBe(prior.expectedRevision + 1);
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });
  it('allows GPU baseline refresh but stops incremental recovery on pixel writes', () => {
    bindLayerCheckpoint('test');
    try {
      markLayerContentChanged('a', true);
      expect(beginLayerEdit()).toBeTypeOf('function');
      markLayerContentChanged('a');
      expect(beginLayerEdit()).toBeUndefined();
    } finally {
      bindLayerCheckpoint(null);
    }
  });
  it('advances the property history cursor only after successful publication', () => {
    useDocumentStore.setState({ layers: [createLayer('a', 'A')] });
    const renderer = { updateLayer: vi.fn() } as unknown as LayerRenderer;
    const effects = { renderer, refresh: vi.fn() };
    expect(commitLayerProperties(['a'], { opacity: 40 }, effects)).toBe(1);
    const prior = documentTarget();
    vi.mocked(renderer.updateLayer).mockImplementationOnce(() => {
      throw Error('lost');
    });
    expect(() => replayLayerProperties('undo', effects)).toThrow('lost');
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useDocumentStore.getState().layers[0]?.opacity).toBe(40);
    expect(documentTarget()).toEqual(prior);
    expect(replayLayerProperties('undo', effects)).toBe(true);
    expect(replayLayerProperties('redo', effects)).toBe(true);
    expect(documentTarget().expectedRevision).toBe(prior.expectedRevision + 2);
  });
  it('records opacity/blend changes and supports undo/redo', () => {
    const layerA = createLayer('layerA', 'Layer A');
    useDocumentStore.setState({
      layers: [layerA],
      activeLayerId: layerA.id,
      selectedLayerIds: [layerA.id],
      layerSelectionAnchorId: layerA.id,
    });

    const updateLayerSpy = vi.fn();
    const mockRenderer = {
      updateLayer: updateLayerSpy,
    } as unknown as LayerRenderer;

    const compositeAndRender = vi.fn();
    const markLayerDirty = vi.fn();
    const onBeforeCanvasMutation = vi.fn();

    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: mockRenderer },
        activeLayerId: layerA.id,
        layers: [layerA],
        width: 64,
        height: 64,
        compositeAndRender,
        markLayerDirty,
        onBeforeCanvasMutation,
      })
    );

    act(() => {
      result.current.handleSetLayerOpacity([layerA.id], 55);
      result.current.handleSetLayerBlendMode([layerA.id], 'multiply');
    });

    let layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(layerState?.opacity).toBe(55);
    expect(layerState?.blendMode).toBe('multiply');

    const undoStack = useHistoryStore.getState().undoStack;
    const latestEntry = undoStack[undoStack.length - 1];
    expect(latestEntry?.type).toBe('layerProps');

    act(() => {
      result.current.handleUndo();
    });

    layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(layerState?.blendMode).toBe('normal');

    act(() => {
      result.current.handleUndo();
    });

    layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(layerState?.opacity).toBe(100);

    act(() => {
      result.current.handleRedo();
      result.current.handleRedo();
    });

    layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(layerState?.opacity).toBe(55);
    expect(layerState?.blendMode).toBe('multiply');
    expect(updateLayerSpy).toHaveBeenCalled();
    expect(compositeAndRender).toHaveBeenCalled();
    expect(markLayerDirty).toHaveBeenCalled();
    expect(onBeforeCanvasMutation).toHaveBeenCalled();
  });

  it('keeps hover preview out of history and commits click result correctly', () => {
    const layerA = createLayer('layerA', 'Layer A');
    useDocumentStore.setState({
      layers: [layerA],
      activeLayerId: layerA.id,
      selectedLayerIds: [layerA.id],
      layerSelectionAnchorId: layerA.id,
    });

    const updateLayerSpy = vi.fn();
    const mockRenderer = {
      updateLayer: updateLayerSpy,
    } as unknown as LayerRenderer;

    const compositeAndRender = vi.fn();
    const markLayerDirty = vi.fn();
    const onBeforeCanvasMutation = vi.fn();

    const { result } = renderHook(() =>
      useLayerOperations({
        layerRendererRef: { current: mockRenderer },
        activeLayerId: layerA.id,
        layers: [layerA],
        width: 64,
        height: 64,
        compositeAndRender,
        markLayerDirty,
        onBeforeCanvasMutation,
      })
    );

    act(() => {
      result.current.handlePreviewLayerBlendMode([layerA.id], 'multiply');
    });

    let layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(layerState?.blendMode).toBe('multiply');
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);
    expect(onBeforeCanvasMutation).not.toHaveBeenCalled();

    let restoredCount = 0;
    act(() => {
      restoredCount = result.current.handleClearLayerBlendModePreview();
    });
    layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(restoredCount).toBe(1);
    expect(layerState?.blendMode).toBe('normal');
    expect(useHistoryStore.getState().undoStack).toHaveLength(0);

    act(() => {
      result.current.handlePreviewLayerBlendMode([layerA.id], 'screen');
      result.current.handleSetLayerBlendMode([layerA.id], 'screen');
    });

    layerState = useDocumentStore.getState().layers.find((layer) => layer.id === layerA.id);
    expect(layerState?.blendMode).toBe('screen');
    const undoStack = useHistoryStore.getState().undoStack;
    const latestEntry = undoStack[undoStack.length - 1];
    expect(latestEntry?.type).toBe('layerProps');
    expect(onBeforeCanvasMutation).toHaveBeenCalledTimes(1);
    expect(updateLayerSpy).toHaveBeenCalled();
    expect(compositeAndRender).toHaveBeenCalled();
    expect(markLayerDirty).toHaveBeenCalled();
  });
});
