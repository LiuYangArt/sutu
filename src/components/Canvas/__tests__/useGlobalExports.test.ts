import { dispatchLayerAction } from '@/document/actions';
import { dispatchDocumentAction } from '@/document/actions';
import { runCanvasHistory, jumpCanvasHistory } from '@/commands/canvasHistory';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useGlobalExports } from '../useGlobalExports';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import { LOCKED_NOISE_SETTINGS, useToolStore } from '@/stores/tool';
import { patternManager } from '@/utils/patternManager';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import {
  createPlatformConvertFileSrcMock,
  getTauriInternalsSnapshot,
  restoreTauriInternals,
  setTauriConvertFileSrcMock,
} from '@/test/tauriInternalsMock';

function cleanupGlobals(): void {
  const win = window as any;
  delete win.__canvasFillLayer;
  delete win.__canvasClearSelection;
  delete win.__getLayerImageData;
  delete win.__getLayerImageBytes;
  delete win.__getLayerImageDataRaw;
  delete win.__getLayerBitmapRevision;
  delete win.__getFlattenedImageDisplayCanvas;
  delete win.__getFlattenedImage;
  delete win.__getFlattenedImageBytes;
  delete win.__getFlattenedImageDataRaw;
  delete win.__getThumbnail;
  delete win.__getThumbnailBytes;
  delete win.__loadLayerImages;
  delete win.__canvasHistoryJumpTo;
  delete win.__canvasClearLayer;
  delete win.__canvasDuplicateLayer;
  delete win.__canvasDuplicateActiveLayer;
  delete win.__canvasPreviewLayerBlendMode;
  delete win.__canvasClearLayerBlendModePreview;
  delete win.__canvasSetLayerOpacity;
  delete win.__canvasSetLayerBlendMode;
  delete win.__canvasRemoveLayer;
  delete win.__canvasRemoveLayers;
  delete win.__canvasBeforeSelectionMutation;
  delete win.__canvasMergeSelectedLayers;
  delete win.__canvasMergeAllLayers;
  delete win.__canvasResize;
  delete win.__gpuM0Baseline;
  delete win.__gpuFormatCompare;
  delete win.__gpuTileSizeCompare;
  delete win.__gpuBrushDiagnostics;
  delete win.__gpuBrushDiagnosticsReset;
  delete win.__gpuLayerStackCacheStats;
  delete win.__gpuBrushCommitMetrics;
  delete win.__gpuBrushCommitMetricsReset;
  delete win.__gpuBrushCommitReadbackMode;
  delete win.__gpuBrushCommitReadbackModeSet;
  delete win.__gpuBrushNoReadbackPilot;
  delete win.__gpuBrushNoReadbackPilotSet;
  delete win.__strokeCaptureStart;
  delete win.__strokeCaptureStop;
  delete win.__strokeCaptureLast;
  delete win.__strokeCaptureReplay;
  delete win.__strokeCaptureDownload;
  delete win.__strokeCaptureSaveFixed;
  delete win.__strokeCaptureLoadFixed;
  delete win.__splineLabSaveCase;
  delete win.__splineLabLoadLatest;
  delete win.__gpuM4ParityGate;
  delete win.__canvasBeforeSelectionMutation;
}

describe('useGlobalExports', () => {
  beforeEach(() => {
    cleanupGlobals();
    clearFloatingSelectionSession();

    // Reset document store to keep tests isolated, then set deterministic dimensions for thumbnails.
    useDocumentStore.getState().reset();
    useDocumentStore.setState({ width: 100, height: 80 });
    useViewportStore.getState().resetZoom();
    useToolStore.setState({
      currentTool: 'eraser',
      brushSize: 20,
      brushFlow: 1,
      brushOpacity: 1,
      brushHardness: 100,
      brushSpacing: 0.25,
      pressureCurve: 'linear',
      pressureSizeEnabled: false,
      pressureFlowEnabled: false,
      pressureOpacityEnabled: true,
      scatterEnabled: false,
      textureEnabled: false,
      dualBrushEnabled: false,
      wetEdgeEnabled: false,
      noiseEnabled: false,
      buildupEnabled: false,
    });

    // JSDOM does not implement Canvas APIs. Stub minimal surface to avoid Not Implemented errors.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      return {
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        drawImage: vi.fn(),
        putImageData: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) })),
        save: vi.fn(),
        restore: vi.fn(),
      } as any;
    });
    const proto = HTMLCanvasElement.prototype as any;
    if (typeof proto.toDataURL === 'function') {
      vi.spyOn(proto, 'toDataURL').mockImplementation(() => 'data:image/png;base64,stub');
    } else {
      // Define a stub if missing (some JSDOM builds).
      Object.defineProperty(proto, 'toDataURL', {
        value: () => 'data:image/png;base64,stub',
        configurable: true,
        writable: true,
      });
    }
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    patternManager.registerPattern({
      id: '__m4_checker__',
      width: 1,
      height: 1,
      data: new Uint8Array([255, 255, 255, 255]),
    });
  });

  afterEach(() => {
    cleanupGlobals();
    clearFloatingSelectionSession();
    window.localStorage.clear();
    patternManager.removePattern('__m4_checker__');
    vi.restoreAllMocks();
  });

  it('keeps the latest layer loader registered when an older hook instance unmounts', () => {
    const createLayerRenderer = () => ({
      getLayer: () => null,
      composite: () => document.createElement('canvas'),
    });
    const createParams = (compositeAndRender: ReturnType<typeof vi.fn>) => ({
      layerRendererRef: { current: createLayerRenderer() } as any,
      compositeAndRender,
      fillActiveLayer: vi.fn(),
      handleClearSelection: vi.fn(),
      handleUndo: vi.fn(),
      handleRedo: vi.fn(),
      handleClearLayer: vi.fn(),
      handleDuplicateLayer: vi.fn(),
      handleRemoveLayer: vi.fn(),
      handleResizeCanvas: vi.fn(),
    });

    const first = renderHook(() => useGlobalExports(createParams(vi.fn())));
    const win = window as Window & {
      __loadLayerImages?: unknown;
    };
    const firstLoader = win.__loadLayerImages;
    expect(typeof firstLoader).toBe('function');

    const second = renderHook(() => useGlobalExports(createParams(vi.fn())));
    const secondLoader = win.__loadLayerImages;
    expect(typeof secondLoader).toBe('function');
    expect(secondLoader).not.toBe(firstLoader);

    first.unmount();
    expect(win.__loadLayerImages).toBe(secondLoader);

    second.unmount();
    expect(win.__loadLayerImages).toBeUndefined();
  });

  it('registers window.__* functions and cleans them up on unmount', async () => {
    const canvasA = document.createElement('canvas');
    const canvasB = document.createElement('canvas');

    const layerRenderer = {
      getLayer: (id: string) => {
        if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
        return null;
      },
      composite: () => canvasB,
    } as any;

    const layerRendererRef = { current: layerRenderer } as any;

    const compositeAndRender = vi.fn();
    const fillActiveLayer = vi.fn();
    const handleClearSelection = vi.fn();
    const handleUndo = vi.fn();
    const handleRedo = vi.fn();
    const jumpToHistoryIndex = vi.fn(async () => true);
    const handleClearLayer = vi.fn();
    const handleDuplicateLayer = vi.fn();
    const handleDuplicateActiveLayer = vi.fn();
    const handlePreviewLayerBlendMode = vi.fn(() => 1);
    const handleClearLayerBlendModePreview = vi.fn(() => 1);
    const handleSetLayerOpacity = vi.fn(() => 1);
    const handleSetLayerBlendMode = vi.fn(() => 1);
    const handleRemoveLayer = vi.fn();
    const handleRemoveLayers = vi.fn(() => 2);
    const handleMergeSelectedLayers = vi.fn(() => 2);
    const handleMergeAllLayers = vi.fn(() => 1);
    const handleResizeCanvas = vi.fn();
    const capture = {
      version: 1 as const,
      createdAt: new Date().toISOString(),
      metadata: {
        canvasWidth: 100,
        canvasHeight: 80,
        viewportScale: 1,
        tool: {},
      },
      samples: [
        {
          type: 'pointerdown' as const,
          timeMs: 0,
          x: 10,
          y: 10,
          pressure: 0.4,
          tiltX: 0,
          tiltY: 0,
          pointerType: 'pen',
          pointerId: 1,
          buttons: 1,
        },
        {
          type: 'pointermove' as const,
          timeMs: 8,
          x: 30,
          y: 18,
          pressure: 0.6,
          tiltX: 0,
          tiltY: 0,
          pointerType: 'pen',
          pointerId: 1,
          buttons: 1,
        },
        {
          type: 'pointerup' as const,
          timeMs: 16,
          x: 52,
          y: 34,
          pressure: 0,
          tiltX: 0,
          tiltY: 0,
          pointerType: 'pen',
          pointerId: 1,
          buttons: 0,
        },
      ],
    };
    const startStrokeCapture = vi.fn(() => true);
    const stopStrokeCapture = vi.fn(() => capture);
    const getLastStrokeCapture = vi.fn(() => capture);
    const replayStrokeCapture = vi.fn(async () => ({ events: 0, durationMs: 0 }));
    const downloadStrokeCapture = vi.fn(() => true);
    const getGpuDiagnosticsSnapshot = vi.fn(() => ({ ok: true }));
    const resetGpuDiagnostics = vi.fn();
    const getGpuLayerStackCacheStats = vi.fn(() => ({ enabled: true }));
    const getGpuBrushCommitMetricsSnapshot = vi.fn(() => ({
      attemptCount: 1,
      committedCount: 1,
      avgPrepareMs: 0,
      avgCommitMs: 0,
      avgReadbackMs: 0,
      avgTotalMs: 0,
      maxTotalMs: 0,
      totalDirtyTiles: 0,
      avgDirtyTiles: 0,
      maxDirtyTiles: 0,
      lastCommitAtMs: 1,
      readbackMode: 'enabled' as const,
      readbackBypassedCount: 0,
    }));
    const resetGpuBrushCommitMetrics = vi.fn(() => true);
    const getGpuBrushCommitReadbackMode = vi.fn(() => 'enabled' as const);
    const setGpuBrushCommitReadbackMode = vi.fn(() => true);
    const getGpuBrushNoReadbackPilot = vi.fn(() => false);
    const setGpuBrushNoReadbackPilot = vi.fn(() => true);

    const { unmount } = renderHook(() =>
      useGlobalExports({
        layerRendererRef,
        compositeAndRender,
        fillActiveLayer,
        handleClearSelection,
        handleUndo,
        handleRedo,
        jumpToHistoryIndex,
        handleClearLayer,
        handleDuplicateLayer,
        handleDuplicateActiveLayer,
        handlePreviewLayerBlendMode,
        handleClearLayerBlendModePreview,
        handleSetLayerOpacity,
        handleSetLayerBlendMode,
        handleRemoveLayer,
        handleRemoveLayers,
        handleMergeSelectedLayers,
        handleMergeAllLayers,
        handleResizeCanvas,
        getGpuDiagnosticsSnapshot,
        resetGpuDiagnostics,
        getGpuLayerStackCacheStats,
        getGpuBrushCommitMetricsSnapshot,
        resetGpuBrushCommitMetrics,
        getGpuBrushCommitReadbackMode,
        setGpuBrushCommitReadbackMode,
        getGpuBrushNoReadbackPilot,
        setGpuBrushNoReadbackPilot,
        startStrokeCapture,
        stopStrokeCapture,
        getLastStrokeCapture,
        replayStrokeCapture,
        downloadStrokeCapture,
      })
    );

    const win = window as any;

    expect(typeof win.__canvasFillLayer).toBe('function');
    expect(win.__canvasClearSelection).toBeUndefined();
    expect(win.__canvasHistoryJumpTo).toBeUndefined();
    expect(typeof win.__canvasClearLayer).toBe('function');
    expect(typeof win.__canvasDuplicateLayer).toBe('function');
    expect(typeof win.__canvasDuplicateActiveLayer).toBe('function');
    expect(typeof win.__canvasPreviewLayerBlendMode).toBe('function');
    expect(typeof win.__canvasClearLayerBlendModePreview).toBe('function');
    expect(win.__canvasSetLayerOpacity).toBeUndefined();
    expect(win.__canvasSetLayerBlendMode).toBeUndefined();
    expect(typeof win.__canvasRemoveLayer).toBe('function');
    expect(typeof win.__canvasRemoveLayers).toBe('function');
    expect(typeof win.__canvasMergeSelectedLayers).toBe('function');
    expect(typeof win.__canvasMergeAllLayers).toBe('function');
    expect(typeof win.__canvasResize).toBe('function');
    expect(typeof win.__getLayerImageData).toBe('function');
    expect(typeof win.__getLayerImageBytes).toBe('function');
    expect(typeof win.__getLayerImageDataRaw).toBe('function');
    expect(typeof win.__getLayerBitmapRevision).toBe('function');
    expect(typeof win.__getFlattenedImageDisplayCanvas).toBe('function');
    expect(typeof win.__getFlattenedImage).toBe('function');
    expect(typeof win.__getFlattenedImageBytes).toBe('function');
    expect(typeof win.__getFlattenedImageDataRaw).toBe('function');
    expect(typeof win.__getThumbnail).toBe('function');
    expect(typeof win.__getThumbnailBytes).toBe('function');
    expect(typeof win.__gpuBrushDiagnostics).toBe('function');
    expect(typeof win.__gpuBrushDiagnosticsReset).toBe('function');
    expect(typeof win.__gpuLayerStackCacheStats).toBe('function');
    expect(typeof win.__gpuBrushCommitMetrics).toBe('function');
    expect(typeof win.__gpuBrushCommitMetricsReset).toBe('function');
    expect(typeof win.__gpuBrushCommitReadbackMode).toBe('function');
    expect(typeof win.__gpuBrushCommitReadbackModeSet).toBe('function');
    expect(typeof win.__gpuBrushNoReadbackPilot).toBe('function');
    expect(typeof win.__gpuBrushNoReadbackPilotSet).toBe('function');
    expect(typeof win.__strokeCaptureStart).toBe('function');
    expect(typeof win.__strokeCaptureStop).toBe('function');
    expect(typeof win.__strokeCaptureLast).toBe('function');
    expect(typeof win.__strokeCaptureReplay).toBe('function');
    expect(typeof win.__strokeCaptureDownload).toBe('function');
    expect(typeof win.__strokeCaptureSaveFixed).toBe('function');
    expect(typeof win.__strokeCaptureLoadFixed).toBe('function');
    expect(typeof win.__splineLabSaveCase).toBe('function');
    expect(typeof win.__splineLabLoadLatest).toBe('function');
    expect(typeof win.__gpuM4ParityGate).toBe('function');

    act(() => {
      void dispatchDocumentAction({ type: 'layer.fill', color: '#ffffff' });
      void dispatchDocumentAction({ type: 'selection.clear' });
      runCanvasHistory('undo');
      runCanvasHistory('redo');
      win.__canvasClearLayer();
      win.__canvasDuplicateLayer('from', 'to');
      win.__canvasDuplicateActiveLayer();
      win.__canvasPreviewLayerBlendMode(['id'], 'screen');
      win.__canvasClearLayerBlendModePreview();
      dispatchLayerAction({ type: 'layer.opacity', ids: ['id'], value: 66 });
      dispatchLayerAction({ type: 'layer.blendMode', ids: ['id'], value: 'multiply' });
      win.__canvasRemoveLayer('id');
      win.__canvasRemoveLayers(['a', 'b']);
      win.__canvasMergeSelectedLayers(['a', 'b']);
      win.__canvasMergeAllLayers();
      win.__canvasResize({
        width: 100,
        height: 80,
        anchor: 'center',
        scaleContent: false,
        extensionColor: 'transparent',
        resampleMode: 'nearest',
      });
      win.__strokeCaptureStart();
      win.__strokeCaptureStop();
      win.__strokeCaptureLast();
      win.__strokeCaptureDownload('case.json');
      win.__gpuBrushDiagnostics();
      win.__gpuBrushDiagnosticsReset();
      win.__gpuLayerStackCacheStats();
      win.__gpuBrushCommitMetrics();
      win.__gpuBrushCommitMetricsReset();
      win.__gpuBrushCommitReadbackMode();
      win.__gpuBrushCommitReadbackModeSet('disabled');
      win.__gpuBrushNoReadbackPilot();
      win.__gpuBrushNoReadbackPilotSet(true);
    });
    await jumpCanvasHistory(2);
    await win.__strokeCaptureReplay(capture);
    const fixedSave = await win.__strokeCaptureSaveFixed(capture);
    const fixedLoad = await win.__strokeCaptureLoadFixed();
    const splineSave = await win.__splineLabSaveCase(capture);
    const splineLoad = await win.__splineLabLoadLatest();

    expect(fillActiveLayer).toHaveBeenCalledWith('#ffffff');
    expect(handleClearSelection).toHaveBeenCalledTimes(1);
    expect(handleUndo).toHaveBeenCalledTimes(1);
    expect(handleRedo).toHaveBeenCalledTimes(1);
    expect(jumpToHistoryIndex).toHaveBeenCalledWith(2);
    expect(handleClearLayer).toHaveBeenCalledTimes(1);
    expect(handleDuplicateLayer).toHaveBeenCalledWith('from', 'to');
    expect(handleDuplicateActiveLayer).toHaveBeenCalledTimes(1);
    expect(handlePreviewLayerBlendMode).toHaveBeenCalledWith(['id'], 'screen');
    expect(handleClearLayerBlendModePreview).toHaveBeenCalledTimes(1);
    expect(handleSetLayerOpacity).toHaveBeenCalledWith(['id'], 66);
    expect(handleSetLayerBlendMode).toHaveBeenCalledWith(['id'], 'multiply');
    expect(handleRemoveLayer).toHaveBeenCalledWith('id');
    expect(handleRemoveLayers).toHaveBeenCalledWith(['a', 'b']);
    expect(handleMergeSelectedLayers).toHaveBeenCalledWith(['a', 'b']);
    expect(handleMergeAllLayers).toHaveBeenCalledTimes(1);
    expect(handleResizeCanvas).toHaveBeenCalledTimes(1);
    expect(startStrokeCapture).toHaveBeenCalledTimes(1);
    expect(stopStrokeCapture).toHaveBeenCalledTimes(1);
    expect(getLastStrokeCapture).toHaveBeenCalledTimes(4);
    expect(replayStrokeCapture).toHaveBeenCalledTimes(1);
    expect(downloadStrokeCapture).toHaveBeenCalledWith('case.json', undefined);
    expect(getGpuDiagnosticsSnapshot).toHaveBeenCalledTimes(1);
    expect(resetGpuDiagnostics).toHaveBeenCalledTimes(1);
    expect(getGpuLayerStackCacheStats).toHaveBeenCalledTimes(1);
    expect(getGpuBrushCommitMetricsSnapshot).toHaveBeenCalledTimes(1);
    expect(resetGpuBrushCommitMetrics).toHaveBeenCalledTimes(1);
    expect(getGpuBrushCommitReadbackMode).toHaveBeenCalledTimes(1);
    expect(setGpuBrushCommitReadbackMode).toHaveBeenCalledWith('disabled');
    expect(getGpuBrushNoReadbackPilot).toHaveBeenCalledTimes(1);
    expect(setGpuBrushNoReadbackPilot).toHaveBeenCalledWith(true);
    expect(fixedSave.ok).toBe(true);
    expect(fixedSave.name).toBe('debug-stroke-capture.json');
    expect(fixedSave.source).toBe('localstorage');
    expect(fixedLoad?.name).toBe('debug-stroke-capture.json');
    expect(fixedLoad?.source).toBe('localstorage');
    expect(fixedLoad?.capture).toEqual(capture);
    expect(splineSave.ok).toBe(true);
    expect(splineSave.name).toBe('latest.json');
    expect(splineSave.source).toBe('localstorage');
    expect(splineSave.diagnostics?.anchorCount).toBeGreaterThanOrEqual(2);
    expect(splineLoad?.name).toBe('latest.json');
    expect(splineLoad?.source).toBe('localstorage');
    expect(splineLoad?.artifact.version).toBe(1);
    expect(splineLoad?.artifact.capture).toEqual(capture);
    expect(splineLoad?.artifact.fit.path.anchors.length).toBeGreaterThanOrEqual(2);

    await expect(win.__getLayerImageData('layerA')).resolves.toMatch(/^data:/);
    await expect(win.__getFlattenedImage()).resolves.toMatch(/^data:/);
    const layerBytes = await win.__getLayerImageBytes('layerA');
    const flattenedBytes = await win.__getFlattenedImageBytes();
    const thumbnailBytes = await win.__getThumbnailBytes();
    expect(Array.isArray(layerBytes)).toBe(true);
    expect(Array.isArray(flattenedBytes)).toBe(true);
    expect(Array.isArray(thumbnailBytes)).toBe(true);
    expect(layerBytes.length).toBeGreaterThan(0);
    expect(flattenedBytes.length).toBeGreaterThan(0);
    expect(thumbnailBytes.length).toBeGreaterThan(0);
    // __getThumbnail may return undefined when canvas context is unavailable; we only assert no throw.
    const thumb = await win.__getThumbnail();
    expect(thumb === undefined || (typeof thumb === 'string' && thumb.startsWith('data:'))).toBe(
      true
    );

    unmount();

    await expect(dispatchDocumentAction({ type: 'selection.clear' })).resolves.toBe(false);
    expect(handleClearSelection).toHaveBeenCalledTimes(1);
    expect(win.__canvasFillLayer).toBeUndefined();
    expect(win.__canvasClearSelection).toBeUndefined();
    expect(win.__getLayerImageData).toBeUndefined();
    expect(win.__getLayerImageBytes).toBeUndefined();
    expect(win.__getLayerImageDataRaw).toBeUndefined();
    expect(win.__getLayerBitmapRevision).toBeUndefined();
    expect(win.__getFlattenedImageDisplayCanvas).toBeUndefined();
    expect(win.__getFlattenedImage).toBeUndefined();
    expect(win.__getFlattenedImageBytes).toBeUndefined();
    expect(win.__getFlattenedImageDataRaw).toBeUndefined();
    expect(win.__getThumbnail).toBeUndefined();
    expect(win.__getThumbnailBytes).toBeUndefined();
    expect(win.__loadLayerImages).toBeUndefined();
    expect(win.__canvasHistoryJumpTo).toBeUndefined();
    expect(win.__canvasClearLayer).toBeUndefined();
    expect(win.__canvasDuplicateLayer).toBeUndefined();
    expect(win.__canvasDuplicateActiveLayer).toBeUndefined();
    expect(win.__canvasPreviewLayerBlendMode).toBeUndefined();
    expect(win.__canvasClearLayerBlendModePreview).toBeUndefined();
    expect(dispatchLayerAction({ type: 'layer.opacity', ids: ['id'], value: 66 })).toBeUndefined();
    expect(win.__canvasSetLayerOpacity).toBeUndefined();
    expect(win.__canvasSetLayerBlendMode).toBeUndefined();
    expect(win.__canvasRemoveLayer).toBeUndefined();
    expect(win.__canvasRemoveLayers).toBeUndefined();
    expect(win.__canvasMergeSelectedLayers).toBeUndefined();
    expect(win.__canvasMergeAllLayers).toBeUndefined();
    expect(win.__canvasResize).toBeUndefined();
    expect(win.__gpuBrushDiagnostics).toBeUndefined();
    expect(win.__gpuBrushDiagnosticsReset).toBeUndefined();
    expect(win.__gpuLayerStackCacheStats).toBeUndefined();
    expect(win.__gpuBrushCommitMetrics).toBeUndefined();
    expect(win.__gpuBrushCommitMetricsReset).toBeUndefined();
    expect(win.__gpuBrushCommitReadbackMode).toBeUndefined();
    expect(win.__gpuBrushCommitReadbackModeSet).toBeUndefined();
    expect(win.__gpuBrushNoReadbackPilot).toBeUndefined();
    expect(win.__gpuBrushNoReadbackPilotSet).toBeUndefined();
    expect(win.__strokeCaptureStart).toBeUndefined();
    expect(win.__strokeCaptureStop).toBeUndefined();
    expect(win.__strokeCaptureLast).toBeUndefined();
    expect(win.__strokeCaptureReplay).toBeUndefined();
    expect(win.__strokeCaptureDownload).toBeUndefined();
    expect(win.__strokeCaptureSaveFixed).toBeUndefined();
    expect(win.__strokeCaptureLoadFixed).toBeUndefined();
    expect(win.__splineLabSaveCase).toBeUndefined();
    expect(win.__splineLabLoadLatest).toBeUndefined();
    expect(win.__gpuM4ParityGate).toBeUndefined();
  });

  it('anchors floating move before flattened readback/export helpers', async () => {
    const canvasA = document.createElement('canvas');
    const layerRenderer = {
      getLayer: () => null,
      composite: vi.fn(() => canvasA),
    } as any;
    const exportGpuFlattenedImageData = vi.fn(async () => new ImageData(1, 1));
    const finalizeFloatingSelectionSession = vi.fn();
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 1;
    floatingCanvas.height = 1;
    upsertFloatingSelectionSession({
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 0, y: 0, width: 1, height: 1 },
      mask: new ImageData(1, 1),
      floatingCanvas,
      sourceId: 'source-1',
      offsetX: 1,
      offsetY: 1,
      canvasWidth: 1,
      canvasHeight: 1,
      revision: 1,
      historyEntryId: 'entry-1',
    });
    useDocumentStore.setState({
      layers: [
        {
          id: 'layer-1',
          name: 'Layer 1',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layer-1',
    });
    const win = window as any;

    renderHook(() =>
      useGlobalExports({
        layerRendererRef: { current: layerRenderer } as any,
        compositeAndRender: vi.fn(),
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
        exportGpuFlattenedImageData,
        finalizeFloatingSelectionSession,
      })
    );

    await win.__getFlattenedImageDataRaw();
    await win.__getFlattenedImage();
    await win.__getFlattenedImageBytes();
    await win.__getFlattenedImageDisplayCanvas();

    expect(finalizeFloatingSelectionSession).toHaveBeenCalledTimes(4);
    expect(finalizeFloatingSelectionSession).toHaveBeenCalledWith('export-readback');
    expect(exportGpuFlattenedImageData).toHaveBeenCalledTimes(4);
    expect(layerRenderer.composite).not.toHaveBeenCalled();
  });

  it('anchors floating move before raw layer readback', async () => {
    const exportGpuLayerImageData = vi.fn(async () => new ImageData(1, 1));
    const finalizeFloatingSelectionSession = vi.fn(() => clearFloatingSelectionSession());
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 1;
    floatingCanvas.height = 1;
    upsertFloatingSelectionSession({
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 0, y: 0, width: 1, height: 1 },
      mask: new ImageData(1, 1),
      floatingCanvas,
      offsetX: 1,
      offsetY: 1,
      canvasWidth: 1,
      canvasHeight: 1,
      revision: 1,
      historyEntryId: 'entry-1',
    });

    renderHook(() =>
      useGlobalExports({
        layerRendererRef: { current: { getLayer: () => null, composite: vi.fn() } } as any,
        compositeAndRender: vi.fn(),
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
        exportGpuLayerImageData,
        finalizeFloatingSelectionSession,
      })
    );

    await (window as any).__getLayerImageDataRaw('layer-1');

    expect(finalizeFloatingSelectionSession).toHaveBeenCalledWith('export-readback');
    expect(exportGpuLayerImageData).toHaveBeenCalledWith('layer-1');
  });

  it('prefers GPU export callbacks and falls back to CPU path on failure', async () => {
    const canvasA = document.createElement('canvas');
    const compositeCanvas = document.createElement('canvas');
    const layerRenderer = {
      getLayer: (id: string) => {
        if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
        return null;
      },
      composite: () => compositeCanvas,
    } as any;

    const syncGpuLayerToCpu = vi.fn(async () => true);
    const syncAllGpuLayersToCpu = vi.fn(async () => 1);
    const exportGpuLayerImageData = vi.fn(async () => {
      return new ImageData(new Uint8ClampedArray([12, 34, 56, 255]), 1, 1);
    });
    const exportGpuFlattenedImageData = vi.fn(async () => {
      return new ImageData(new Uint8ClampedArray([80, 90, 100, 255]), 1, 1);
    });

    const { unmount } = renderHook(() =>
      useGlobalExports({
        layerRendererRef: { current: layerRenderer } as any,
        compositeAndRender: vi.fn(),
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
        exportGpuLayerImageData,
        exportGpuFlattenedImageData,
        syncGpuLayerToCpu,
        syncAllGpuLayersToCpu,
      })
    );

    const win = window as any;
    await expect(win.__getLayerImageData('layerA')).resolves.toMatch(/^data:/);
    await expect(win.__getFlattenedImage()).resolves.toMatch(/^data:/);
    await expect(win.__getThumbnail()).resolves.toMatch(/^data:/);
    await expect(win.__getLayerImageBytes('layerA')).resolves.toEqual(expect.any(Array));
    await expect(win.__getFlattenedImageBytes()).resolves.toEqual(expect.any(Array));
    await expect(win.__getThumbnailBytes()).resolves.toEqual(expect.any(Array));
    await expect(win.__getLayerImageDataRaw('layerA')).resolves.toBeInstanceOf(ImageData);
    await expect(win.__getFlattenedImageDataRaw()).resolves.toBeInstanceOf(ImageData);
    expect(exportGpuLayerImageData).toHaveBeenCalledTimes(3);
    expect(exportGpuFlattenedImageData).toHaveBeenCalledTimes(5);
    expect(syncGpuLayerToCpu).not.toHaveBeenCalled();
    expect(syncAllGpuLayersToCpu).not.toHaveBeenCalled();

    unmount();

    const failGpuLayerExport = vi.fn(async () => {
      throw new Error('gpu layer export failed');
    });
    const failGpuFlattenExport = vi.fn(async () => {
      throw new Error('gpu flattened export failed');
    });

    renderHook(() =>
      useGlobalExports({
        layerRendererRef: { current: layerRenderer } as any,
        compositeAndRender: vi.fn(),
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
        exportGpuLayerImageData: failGpuLayerExport,
        exportGpuFlattenedImageData: failGpuFlattenExport,
        syncGpuLayerToCpu,
        syncAllGpuLayersToCpu,
      })
    );

    await expect(win.__getLayerImagePng('layerA', 'recovery')).rejects.toThrow(
      'gpu layer export failed'
    );
    expect(syncGpuLayerToCpu).not.toHaveBeenCalled();
    await expect(win.__getLayerImageData('layerA')).resolves.toMatch(/^data:/);
    await expect(win.__getFlattenedImage()).resolves.toMatch(/^data:/);
    expect(syncGpuLayerToCpu).toHaveBeenCalled();
    expect(syncAllGpuLayersToCpu).toHaveBeenCalled();
  });

  it('updates layer thumbnail after __loadLayerImages draws pixels (raw rgba path)', async () => {
    useDocumentStore.setState({
      layers: [
        {
          id: 'layerA',
          name: 'Layer A',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layerA',
    });

    const canvasA = document.createElement('canvas');
    const layerRenderer = {
      getLayer: (id: string) => {
        if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
        return null;
      },
      composite: () => canvasA,
    } as any;

    const compositeAndRender = vi.fn();

    renderHook(() =>
      useGlobalExports({
        layerRendererRef: { current: layerRenderer } as any,
        compositeAndRender,
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
      })
    );

    const win = window as any;
    expect(typeof win.__loadLayerImages).toBe('function');

    await act(async () => {
      await win.__loadLayerImages([
        {
          id: 'layerA',
          rgbaBytes: [255, 0, 0, 255],
          rgbaWidth: 1,
          rgbaHeight: 1,
          rgbaCodec: 'raw_rgba',
          offsetX: 0,
          offsetY: 0,
        },
      ]);
    });

    const layer = useDocumentStore.getState().layers.find((candidate) => candidate.id === 'layerA');
    expect(layer?.thumbnail).toMatch(/^data:image\/png;base64,/);
    expect(compositeAndRender).toHaveBeenCalledTimes(1);
  });

  it('waits for the layer renderer before __loadLayerImages draws pixels', async () => {
    useDocumentStore.setState({
      layers: [
        {
          id: 'layerA',
          name: 'Layer A',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layerA',
    });

    const canvasA = document.createElement('canvas');
    const getLayer = vi.fn((id: string) => {
      if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
      return null;
    });
    const layerRenderer = {
      getLayer,
      composite: () => canvasA,
    } as any;
    const layerRendererRef = { current: null } as any;
    const compositeAndRender = vi.fn();

    renderHook(() =>
      useGlobalExports({
        layerRendererRef,
        compositeAndRender,
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
      })
    );

    const win = window as any;
    const loadPromise = win.__loadLayerImages([
      {
        id: 'layerA',
        rgbaBytes: [255, 0, 0, 255],
        rgbaWidth: 1,
        rgbaHeight: 1,
        rgbaCodec: 'raw_rgba',
      },
    ]);
    layerRendererRef.current = layerRenderer;

    await act(async () => {
      await loadPromise;
    });

    expect(getLayer).toHaveBeenCalledWith('layerA');
    expect(compositeAndRender).toHaveBeenCalledTimes(1);
  });

  it('uses the latest markGpuLayerDirty and compositeAndRender when layers update mid-hydration', async () => {
    useDocumentStore.setState({
      layers: [
        {
          id: 'layer_canvas2',
          name: 'Canvas 2 Layer',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layer_canvas2',
    });

    const canvas2 = document.createElement('canvas');
    let hasCanvas2Layer = false;
    const layerRenderer = {
      getLayer: (id: string) => {
        if (id === 'layer_canvas2' && hasCanvas2Layer) {
          return { canvas: canvas2, ctx: canvas2.getContext('2d') };
        }
        return undefined;
      },
      composite: () => canvas2,
    } as any;
    const layerRendererRef = { current: layerRenderer } as any;

    const markGpuLayerDirtyV1 = vi.fn();
    const compositeAndRenderV1 = vi.fn();
    const markGpuLayerDirtyV2 = vi.fn();
    const compositeAndRenderV2 = vi.fn();

    const baseHandlers = {
      fillActiveLayer: vi.fn(),
      handleClearSelection: vi.fn(),
      handleUndo: vi.fn(),
      handleRedo: vi.fn(),
      handleClearLayer: vi.fn(),
      handleDuplicateLayer: vi.fn(),
      handleRemoveLayer: vi.fn(),
      handleResizeCanvas: vi.fn(),
    };

    const { rerender } = renderHook(
      (props: {
        markGpuLayerDirty: (layerIds?: string | string[]) => void;
        compositeAndRender: () => void;
      }) =>
        useGlobalExports({
          layerRendererRef,
          markGpuLayerDirty: props.markGpuLayerDirty,
          compositeAndRender: props.compositeAndRender,
          ...baseHandlers,
        }),
      {
        initialProps: {
          markGpuLayerDirty: markGpuLayerDirtyV1,
          compositeAndRender: compositeAndRenderV1,
        },
      }
    );

    const win = window as any;
    const loadPromise = win.__loadLayerImages([
      {
        id: 'layer_canvas2',
        rgbaBytes: [0, 255, 0, 255],
        rgbaWidth: 1,
        rgbaHeight: 1,
        rgbaCodec: 'raw_rgba',
      },
    ]);

    // Simulate switching to Canvas 2 while __loadLayerImages is waiting for its renderer layer.
    hasCanvas2Layer = true;
    rerender({
      markGpuLayerDirty: markGpuLayerDirtyV2,
      compositeAndRender: compositeAndRenderV2,
    });

    await act(async () => {
      await loadPromise;
    });

    expect(markGpuLayerDirtyV1).not.toHaveBeenCalled();
    expect(compositeAndRenderV1).not.toHaveBeenCalled();
    expect(markGpuLayerDirtyV2).toHaveBeenCalledWith(['layer_canvas2']);
    expect(compositeAndRenderV2).toHaveBeenCalledTimes(1);
  });

  it('updates layer thumbnail after __loadLayerImages draws pixels (legacy base64 path)', async () => {
    // Seed document store with a layer so updateLayerThumbnail can apply.
    useDocumentStore.setState({
      layers: [
        {
          id: 'layerA',
          name: 'Layer A',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layerA',
    });

    const OriginalImage = globalThis.Image;
    class TestImage {
      crossOrigin: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    (globalThis as any).Image = TestImage as any;

    try {
      const canvasA = document.createElement('canvas');

      const layerRenderer = {
        getLayer: (id: string) => {
          if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
          return null;
        },
        composite: () => canvasA,
      } as any;

      const layerRendererRef = { current: layerRenderer } as any;

      const compositeAndRender = vi.fn();
      const fillActiveLayer = vi.fn();
      const handleClearSelection = vi.fn();
      const handleUndo = vi.fn();
      const handleRedo = vi.fn();
      const handleClearLayer = vi.fn();
      const handleDuplicateLayer = vi.fn();
      const handleRemoveLayer = vi.fn();
      const handleResizeCanvas = vi.fn();

      renderHook(() =>
        useGlobalExports({
          layerRendererRef,
          compositeAndRender,
          fillActiveLayer,
          handleClearSelection,
          handleUndo,
          handleRedo,
          handleClearLayer,
          handleDuplicateLayer,
          handleRemoveLayer,
          handleResizeCanvas,
        })
      );

      const win = window as any;
      expect(typeof win.__loadLayerImages).toBe('function');

      await act(async () => {
        await win.__loadLayerImages([
          { id: 'layerA', imageData: 'data:image/png;base64,stub', offsetX: 0, offsetY: 0 },
        ]);
      });

      const layer = useDocumentStore.getState().layers.find((l) => l.id === 'layerA');
      expect(layer?.thumbnail).toMatch(/^data:image\/png;base64,/);
      expect(compositeAndRender).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as any).Image = OriginalImage as any;
    }
  });

  it('throws when __loadLayerImages legacy base64 decode fails', async () => {
    useDocumentStore.setState({
      layers: [
        {
          id: 'layerA',
          name: 'Layer A',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layerA',
    });

    const OriginalImage = globalThis.Image;
    class ErrorImage {
      crossOrigin: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    (globalThis as any).Image = ErrorImage as any;

    try {
      const canvasA = document.createElement('canvas');
      const layerRenderer = {
        getLayer: (id: string) => {
          if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
          return null;
        },
        composite: () => canvasA,
      } as any;

      renderHook(() =>
        useGlobalExports({
          layerRendererRef: { current: layerRenderer } as any,
          compositeAndRender: vi.fn(),
          fillActiveLayer: vi.fn(),
          handleClearSelection: vi.fn(),
          handleUndo: vi.fn(),
          handleRedo: vi.fn(),
          handleClearLayer: vi.fn(),
          handleDuplicateLayer: vi.fn(),
          handleRemoveLayer: vi.fn(),
          handleResizeCanvas: vi.fn(),
        })
      );

      const win = window as any;
      await expect(
        win.__loadLayerImages([{ id: 'layerA', imageData: 'data:image/png;base64,broken' }])
      ).rejects.toThrow(/Failed to decode layer image/i);
    } finally {
      (globalThis as any).Image = OriginalImage as any;
    }
  });

  it('throws when __loadLayerImages target layer is missing in renderer', async () => {
    const layerRenderer = {
      getLayer: (_id: string) => null,
      composite: () => document.createElement('canvas'),
    } as any;

    renderHook(() =>
      useGlobalExports({
        layerRendererRef: { current: layerRenderer } as any,
        compositeAndRender: vi.fn(),
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas: vi.fn(),
      })
    );

    const win = window as any;
    await expect(
      win.__loadLayerImages([{ id: 'layer_missing', imageData: 'data:image/png;base64,stub' }])
    ).rejects.toThrow(/Layer renderer missing target layers/i);
  });

  it('loads layer image via project protocol URL on macOS mapping', async () => {
    useDocumentStore.setState({
      layers: [
        {
          id: 'layerA',
          name: 'Layer A',
          type: 'raster',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
        },
      ],
      activeLayerId: 'layerA',
    });

    const originalFetch = globalThis.fetch;
    const originalInternals = getTauriInternalsSnapshot();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({
        'Content-Type': 'image/x-rgba',
        'X-Image-Width': '1',
        'X-Image-Height': '1',
      }),
      arrayBuffer: async () => new Uint8Array([255, 255, 255, 255]).buffer as ArrayBuffer,
    });
    vi.stubGlobal('fetch', fetchMock);
    setTauriConvertFileSrcMock(createPlatformConvertFileSrcMock('macos'));

    try {
      const canvasA = document.createElement('canvas');

      const layerRenderer = {
        getLayer: (id: string) => {
          if (id === 'layerA') return { canvas: canvasA, ctx: canvasA.getContext('2d') };
          return null;
        },
        composite: () => canvasA,
      } as any;

      const compositeAndRender = vi.fn();

      renderHook(() =>
        useGlobalExports({
          layerRendererRef: { current: layerRenderer } as any,
          compositeAndRender,
          fillActiveLayer: vi.fn(),
          handleClearSelection: vi.fn(),
          handleUndo: vi.fn(),
          handleRedo: vi.fn(),
          handleClearLayer: vi.fn(),
          handleDuplicateLayer: vi.fn(),
          handleRemoveLayer: vi.fn(),
          handleResizeCanvas: vi.fn(),
        })
      );

      const win = window as any;
      expect(typeof win.__loadLayerImages).toBe('function');

      await act(async () => {
        await win.__loadLayerImages([{ id: 'layerA', offsetX: 0, offsetY: 0 }]);
      });

      expect(fetchMock).toHaveBeenCalledWith('project://localhost/layer/layerA');
      expect(compositeAndRender).toHaveBeenCalledTimes(1);
      const layer = useDocumentStore.getState().layers.find((l) => l.id === 'layerA');
      expect(layer?.thumbnail).toMatch(/^data:image\/png;base64,/);
    } finally {
      if (originalFetch) {
        vi.stubGlobal('fetch', originalFetch as typeof fetch);
      } else {
        delete (globalThis as { fetch?: unknown }).fetch;
      }

      restoreTauriInternals(originalInternals);
    }
  });

  it('applies replay metadata context automatically before replay', async () => {
    const layerRendererRef = { current: null } as any;
    const replayCapture = {
      version: 1 as const,
      createdAt: new Date().toISOString(),
      metadata: {
        canvasWidth: 640,
        canvasHeight: 480,
        viewportScale: 0.75,
        viewportOffsetX: 20,
        viewportOffsetY: 30,
        tool: {
          currentTool: 'brush',
          brushColor: '#123456',
          brushSize: 77,
          brushFlow: 0.6,
          brushOpacity: 0.7,
          brushHardness: 55,
          brushSpacing: 0.4,
          brushMaskType: 'gaussian',
          brushRoundness: 82,
          brushAngle: 17,
          pressureCurve: 'hard',
          pressureSizeEnabled: true,
          pressureFlowEnabled: true,
          pressureOpacityEnabled: false,
          scatterEnabled: true,
          scatter: {
            scatter: 140,
            scatterControl: 'off',
            bothAxes: true,
            count: 3,
            countControl: 'off',
            countJitter: 0,
          },
          textureEnabled: true,
          textureSettings: {
            patternId: '__m4_checker__',
            scale: 125,
            brightness: 10,
            contrast: -5,
            mode: 'multiply',
            depth: 75,
            invert: true,
            textureEachTip: true,
            minimumDepth: 33,
            depthJitter: 44,
            depthControl: 2,
          },
          dualBrushEnabled: true,
          dualBrush: {
            enabled: true,
            brushId: 'dual-1',
            brushIndex: 2,
            brushName: 'Dual One',
            mode: 'overlay',
            flip: true,
            size: 44,
            sizeRatio: 1.4,
            spacing: 0.6,
            roundness: 88,
            scatter: 25,
            bothAxes: true,
            count: 2,
            texture: { data: 'ignored' },
          },
          wetEdgeEnabled: true,
          wetEdge: 0.66,
          noiseEnabled: true,
          noiseSettings: {
            size: 95,
            sizeJitter: 35,
            densityJitter: 20,
          },
          buildupEnabled: true,
        },
      },
      samples: [],
    };

    const replayStrokeCapture = vi.fn(async () => ({ events: 0, durationMs: 0 }));
    const getLastStrokeCapture = vi.fn(() => replayCapture);
    const handleResizeCanvas = vi.fn();

    renderHook(() =>
      useGlobalExports({
        layerRendererRef,
        compositeAndRender: vi.fn(),
        fillActiveLayer: vi.fn(),
        handleClearSelection: vi.fn(),
        handleUndo: vi.fn(),
        handleRedo: vi.fn(),
        handleClearLayer: vi.fn(),
        handleDuplicateLayer: vi.fn(),
        handleRemoveLayer: vi.fn(),
        handleResizeCanvas,
        replayStrokeCapture,
        getLastStrokeCapture,
      })
    );

    const win = window as any;
    await win.__strokeCaptureReplay(replayCapture);

    expect(handleResizeCanvas).toHaveBeenCalledWith({
      width: 640,
      height: 480,
      anchor: 'top-left',
      scaleContent: false,
      extensionColor: 'transparent',
      resampleMode: 'nearest',
    });

    const viewport = useViewportStore.getState();
    expect(viewport.scale).toBeCloseTo(0.75);
    expect(viewport.offsetX).toBeCloseTo(20);
    expect(viewport.offsetY).toBeCloseTo(30);

    const tool = useToolStore.getState();
    expect(tool.currentTool).toBe('brush');
    expect(tool.brushColor).toBe('#123456');
    expect(tool.brushSize).toBe(77);
    expect(tool.brushFlow).toBeCloseTo(0.6);
    expect(tool.brushOpacity).toBeCloseTo(0.7);
    expect(tool.brushHardness).toBe(55);
    expect(tool.brushSpacing).toBeCloseTo(0.4);
    expect(tool.brushMaskType).toBe('gaussian');
    expect(tool.brushRoundness).toBeCloseTo(82);
    expect(tool.brushAngle).toBeCloseTo(17);
    expect(tool.pressureCurve).toBe('hard');
    expect(tool.pressureSizeEnabled).toBe(true);
    expect(tool.pressureFlowEnabled).toBe(true);
    expect(tool.pressureOpacityEnabled).toBe(false);
    expect(tool.scatterEnabled).toBe(true);
    expect(tool.scatter.scatter).toBe(140);
    expect(tool.scatter.count).toBe(3);
    expect(tool.textureEnabled).toBe(true);
    expect(tool.textureSettings.patternId).toBe('__m4_checker__');
    expect(tool.textureSettings.scale).toBe(125);
    expect(tool.textureSettings.textureEachTip).toBe(false);
    expect(tool.textureSettings.minimumDepth).toBe(0);
    expect(tool.textureSettings.depthJitter).toBe(0);
    expect(tool.textureSettings.depthControl).toBe(0);
    expect(tool.dualBrushEnabled).toBe(true);
    expect(tool.dualBrush.enabled).toBe(true);
    expect(tool.dualBrush.mode).toBe('overlay');
    expect(tool.dualBrush.sizeRatio).toBeCloseTo(1.4);
    expect(tool.dualBrush.size).toBeCloseTo(107.8);
    expect(tool.dualBrush.texture).toBeUndefined();
    expect(tool.wetEdgeEnabled).toBe(true);
    expect(tool.wetEdge).toBeCloseTo(0.66);
    expect(tool.noiseEnabled).toBe(true);
    expect(tool.noiseSettings).toEqual(LOCKED_NOISE_SETTINGS);
    expect(tool.buildupEnabled).toBe(true);

    expect(replayStrokeCapture).toHaveBeenCalledWith(replayCapture, undefined);
    expect(
      (window.requestAnimationFrame as unknown as { mock: { calls: unknown[] } }).mock.calls.length
    ).toBeGreaterThanOrEqual(3);
  });
});
