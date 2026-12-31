import { getDocumentSessionEpoch } from '@/stores/desktopWorkspaceState';
import React, { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { ToolType } from '@/stores/tool';
import { useDocumentStore } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import { clearPointBuffer } from '@/stores/tablet';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { useCursor } from './useCursor';
import { useBrushRenderer } from './useBrushRenderer';
import { useRawPointerInput } from './useRawPointerInput';
import { useAltEyedropper } from './useAltEyedropper';
import { useShiftLineMode } from './useShiftLineMode';
import {
  useLayerOperations,
  type ApplyGpuSelectionFillToActiveLayerParams,
} from './useLayerOperations';
import { useGlobalExports } from './useGlobalExports';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { usePointerHandlers } from './usePointerHandlers';
import { useStrokeProcessor } from './useStrokeProcessor';
import { useCanvasSplineSession } from './splineStroke/useCanvasSplineSession';
import { createInputBufferReset } from './inputSession/createInputBufferReset';
import { useGradientTool } from './useGradientTool';
import type { FreeTransformGpuPreviewPayload } from './useFreeTransformTool';
import { CanvasSurface } from './canvasUi/CanvasSurface';
import { useCanvasGpuHistoryBridge } from './canvasSession/useCanvasGpuHistoryBridge';
import { getSafeDevicePixelRatio } from './canvasGeometry';
import { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { LagometerMonitor } from '@/benchmark/LagometerMonitor';
import { FPSCounter } from '@/benchmark/FPSCounter';
import type { LayerRenderer } from '@/utils/layerRenderer';
import {
  GPUContext,
  GpuCanvasRenderer,
  GpuStrokeCommitCoordinator,
  GpuStrokeHistoryStore,
  evaluateGpuTilingPreviewSupport,
} from '@/gpu';
import {
  isGpuCurvesPathAvailable,
  isGpuHistoryPathAvailable,
  isGpuLayerStackPathAvailable,
} from './gpuLayerStackPolicy';
import { getNextAutoLayerName } from '@/utils/layerName';
import {
  getGpuTransformDiagEvents,
  getGpuTransformDiagSnapshot,
  isGpuTransformDiagEnabled,
  resetGpuTransformDiagEvents,
  setGpuTransformDiagEnabled,
} from './transformGpuDiag';
import {
  type CompositeClipRect,
  ENABLE_GPU_CURVES,
  ENABLE_GPU_SELECTION_MOVE_PREVIEW,
  GPU_LAYER_FORMAT,
  GPU_RESIDENCY_LOG_ENABLED,
  GPU_TILE_SIZE,
  MIN_GRADIENT_GUIDE_SCALE,
  resolveGpuHistoryBudgetBytes,
  type QueuedPoint,
} from './canvasRuntime/shared';
import { useCanvasBrushConfig } from './canvasRuntime/useCanvasBrushConfig';
import { useCanvasImportIngress } from './canvasRuntime/useCanvasImportIngress';
import { useCanvasCurvesRuntime } from './canvasRuntime/useCanvasCurvesRuntime';
import { useCanvasGpuTransformPipeline } from './canvasRuntime/useCanvasGpuTransformPipeline';
import { useCanvasGpuMovePreviewPipeline } from './canvasRuntime/useCanvasGpuMovePreviewPipeline';
import { useCanvasFreeTransformRuntime } from './canvasRuntime/useCanvasFreeTransformRuntime';
import { useCanvasMoveRuntime } from './canvasRuntime/useCanvasMoveRuntime';
import {
  useCanvasGradientRuntime,
  type ActiveGpuGradientPreview,
} from './canvasRuntime/useCanvasGradientRuntime';
import { useCanvasGpuFillAndGradientCommit } from './canvasRuntime/useCanvasGpuFillAndGradientCommit';
import { useCanvasLayerLifecycle } from './canvasRuntime/useCanvasLayerLifecycle';
import { useCanvasWheelZoom } from './canvasRuntime/useCanvasWheelZoom';
import { useCanvasGpuDisplayAndExportHelpers } from './canvasRuntime/useCanvasGpuDisplayAndExportHelpers';
import { useCanvasStrokeCapture } from './canvasRuntime/useCanvasStrokeCapture';
import { useCanvasPointerUiRuntime } from './canvasRuntime/useCanvasPointerUiRuntime';
import { useCanvasSelectionRuntime } from './canvasRuntime/useCanvasSelectionRuntime';
import { useCanvasSelectionToolRuntime } from './canvasRuntime/useCanvasSelectionToolRuntime';
import { useCanvasGpuSyncRuntime } from './canvasRuntime/useCanvasGpuSyncRuntime';
import { useLayerAlphaSelection } from './canvasRuntime/useLayerAlphaSelection';
import { resizeGpuCanvasFromCpuLayers } from './canvasRuntime/resizeGpuCanvasFromCpuLayers';
import { useCanvasGpuStrokeRuntime } from './canvasRuntime/useCanvasGpuStrokeRuntime';
import { useCanvasStoreViewportRuntime } from './canvasRuntime/useCanvasStoreViewportRuntime';
import { useCanvasStrokeLifecycleEffects } from './canvasRuntime/useCanvasStrokeLifecycleEffects';
import { toCursorBrushTexture } from './canvasRuntime/cursorBrushTexture';
import { useCanvasLocalEditHistory } from './canvasRuntime/useCanvasLocalEditHistory';
import { useLassoTextureStrokeSession } from './lassoTexture/useLassoTextureStrokeSession';
import { waitForLassoTextureGpuWork } from './lassoTexture/waitForLassoTextureGpuWork';
import { useTextureLassoHandler } from './useTextureLassoHandler';
import { TOOL_TEXTURES, type ToolTextureId } from '@/stores/toolTextures';
import { useFileStore } from '@/stores/file';
import './Canvas.css';
import './TransformOverlay.css';
import './StrokeSplineOverlay.css';
import {
  releaseFloatingSelectionTransformHandoff,
  restoreFloatingSelectionTransformHandoff,
} from './moveTool/floatingSelectionTransformHandoff';
export function Canvas() {
  const { t } = useI18n();
  const pushToast = useToastStore((s) => s.pushToast);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gpuCanvasRef = useRef<HTMLCanvasElement>(null);
  const gradientPreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const tilingPreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isDrawingRef = useRef(false);
  const brushCursorRef = useRef<HTMLDivElement>(null);
  const eyedropperCursorRef = useRef<HTMLDivElement>(null);
  const layerRendererRef = useRef<LayerRenderer | null>(null);
  const gpuRendererRef = useRef<GpuCanvasRenderer | null>(null);
  const gpuCommitCoordinatorRef = useRef<GpuStrokeCommitCoordinator | null>(null);
  const gpuStrokeHistoryStoreRef = useRef<GpuStrokeHistoryStore | null>(null);
  const pendingGpuHistoryEntryIdRef = useRef<string | null>(null);
  const lassoTextureSettingsBySessionRef = useRef(
    new Map<
      number,
      {
        textureId: ToolTextureId;
        size: number;
        jitter: number;
        colorStroke: number;
        opacity: number;
        constrainToLasso: boolean;
        color: string;
      }
    >()
  );
  const residencyBudgetLoggedRef = useRef(false);
  const layerRevisionMapRef = useRef<Map<string, number>>(new Map());
  const lagometerRef = useRef(new LagometerMonitor());
  const fpsCounterRef = useRef(new FPSCounter());
  const lastRenderedPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastInputPosRef = useRef<{ x: number; y: number } | null>(null);
  const needsRenderRef = useRef(false);
  const pendingEndRef = useRef(false);
  const panStartRef = useRef<{ x: number; y: number } | null>(null);
  const zoomStartRef = useRef<{ x: number; y: number; startScale: number } | null>(null);
  const isZoomingRef = useRef(false);
  const previousToolRef = useRef<ToolType | null>(null);
  const historyInitializedRef = useRef(false);
  const pendingGpuCpuSyncTilesRef = useRef<Map<string, Set<string>>>(new Map());
  const prevGpuDisplayActiveRef = useRef(false);
  const prevGpuDisplayLayerIdRef = useRef<string | null>(null);
  const pendingGpuCpuSyncLayerRef = useRef<string | null>(null);
  const pendingGpuCpuSyncRafRef = useRef<number | null>(null);
  const syncPendingGpuCpuPromiseRef = useRef<Promise<number> | null>(null);
  const gpuCanvasClearedForCpuRef = useRef(false);
  const pendingMovePreviewRestoreRef = useRef<{
    layerId: string;
    dirtyRect: CompositeClipRect | null;
  } | null>(null);
  const tilingPreviewLoopRafRef = useRef<number | null>(null);
  const tilingPreviewRefreshRafRef = useRef<number | null>(null);
  const tilingPreviewLastFrameMsRef = useRef<number>(0);
  const tilingPreviewOverBudgetStreakRef = useRef<number>(0);
  const tilingPreviewStrokeEndOnlyRef = useRef<boolean>(false);
  const tilingPreviewLastDrawingRef = useRef<boolean>(false);
  const requestTilingPreviewRefreshRef = useRef<(mode?: 'normal' | 'force') => void>(() => {});
  const tilingPreviewUnsupportedToastSignatureRef = useRef<string | null>(null);
  const activeGpuTransformPreviewRef = useRef<FreeTransformGpuPreviewPayload | null>(null);
  const activeGpuGradientPreviewRef = useRef<ActiveGpuGradientPreview | null>(null);
  const finalizeFloatingSelectionSessionRef = useRef<(reason?: string) => void>(() => undefined);
  const hasFloatingSelectionSessionRef = useRef<() => boolean>(() => false);
  const openFreeTransformRef = useRef<() => boolean | Promise<boolean>>(() => false);
  const localUndoRef = useRef<() => boolean>(() => false);
  const localRedoRef = useRef<() => boolean>(() => false);
  const commitSelectionFillGpuRef = useRef<
    ((params: ApplyGpuSelectionFillToActiveLayerParams) => Promise<boolean>) | null
  >(null);
  const [keepGpuCanvasVisible, setKeepGpuCanvasVisible] = useState(false);
  const [gpuSelectionPipelineV2Enabled, setGpuSelectionPipelineV2Enabled] = useState(true);
  const [gpuTransformPipelineV1Enabled, setGpuTransformPipelineV1Enabled] = useState(true);
  const [gpuTransformWarpV1Enabled, setGpuTransformWarpV1Enabled] = useState(true);
  const gpuTransformMetricsRef = useRef<{
    previewFrames: number;
    previewTotalMs: number;
    commitCount: number;
    commitTotalMs: number;
    fallbackCount: number;
    lastFallbackReason: string | null;
  }>({
    previewFrames: 0,
    previewTotalMs: 0,
    commitCount: 0,
    commitTotalMs: 0,
    fallbackCount: 0,
    lastFallbackReason: null,
  });
  const [devicePixelRatio, setDevicePixelRatio] = useState(() =>
    getSafeDevicePixelRatio(typeof window === 'undefined' ? undefined : window)
  );
  // Input processing refs
  const strokeStateRef = useRef<string>('idle');
  const pendingPointsRef = useRef<QueuedPoint[]>([]);
  const inputQueueRef = useRef<QueuedPoint[]>([]);
  const pointIndexRef = useRef(0);
  const usingRawInputRef = useRef(false);
  const rawPointerIngressHandlerRef = useRef<((events: PointerEvent[]) => void) | null>(null);
  // Profiling
  const latencyProfilerRef = useRef(new LatencyProfiler());
  // prettier-ignore
  const { currentTool, brushRoundness, brushAngle, brushTexture, brushColor, eyedropperSampleSize, backgroundColor, lineMode, brushOpacity, brushFlow, brushHardness, brushMaskType, brushSpacing, shapeDynamics, scatter, colorDynamics, transfer, wetEdge, wetEdgeEnabled, buildupEnabled, shapeDynamicsEnabled, scatterEnabled, colorDynamicsEnabled, transferEnabled, textureEnabled, textureSettings, noiseEnabled, dualBrush, dualBrushEnabled, setTool, setCurrentSize, setBrushColor, pressureCurve, pressureFlowEnabled, pressureOpacityEnabled, pressureSizeEnabled, toolSmoothingMode, tilingEnabled, tilingPreviewEnabled, eraserBackgroundMode, setTilingPreviewEnabled, setGpuTilingPreviewRuntimeSupport, brushConfigCommitRevision, currentSize, isBrushQuickPanelTool, isSelectionContextMenuTool, renderMode, forceDomCursorDebug, splineHoldToEditDurationSec, selectionAutoFillEnabled, selectionAutoFillOpacity, lassoResultMode, textureLassoTextureId, textureLassoSize, textureLassoJitter, textureLassoColorStroke, textureLassoOpacity, textureLassoConstrainToLasso, maxBrushSpeedPxPerMs, brushSpeedSmoothingSamples, pressureInputGuaranteesDab, globalPressureLut, width, height, metadata, activeLayerId, selectedLayerIds, setActiveLayer, layers, initDocument, backgroundFillColor, consumePendingHistoryLayerAdd, pushAddLayer, openPanel, togglePanel, isPanning, scale, setScale, setIsPanning, pan, zoomIn, zoomOut, zoomSkysphereFov, offsetX, offsetY, displayScale } = useCanvasStoreViewportRuntime({ devicePixelRatio, containerRef });
  const effectiveSelectionAutoFillEnabled =
    currentTool === 'lasso' ? lassoResultMode === 'solid' : selectionAutoFillEnabled;
  // prettier-ignore
  const { startStrokeCapture, stopStrokeCapture, getLastStrokeCapture, replayStrokeCapture, downloadStrokeCapture } = useCanvasStrokeCapture({ canvasRef, containerRef });
  const {
    pendingSelectionAutoFillPreview,
    onBeforeCanvasMutation,
    onBeforeSelectionMutation,
    clearPendingSelectionAutoFillPreview,
    latchPendingSelectionAutoFillPreview,
    selectAll,
    deselectAll,
    cancelSelection,
    hasSelection,
    isCreatingSelection,
    isSelectionMoving,
    selectionMaskPending,
  } = useCanvasSelectionRuntime({
    hasFloatingSelectionSessionRef,
    finalizeFloatingSelectionSessionRef,
    selectionAutoFillEnabled: effectiveSelectionAutoFillEnabled,
    brushColor,
  });
  // Initialize brush renderer for Flow/Opacity three-level pipeline
  const {
    beginStroke: beginBrushStroke,
    renderFanBrush,
    prewarmFanBrushTexture,
    renderLassoTexture,
    prewarmLassoTexture,
    processPoint: processBrushPoint,
    endStroke: endBrushStroke,
    finishPreviewStroke: finishPreviewBrushStroke,
    abortStroke: abortBrushStroke,
    getPreviewCanvas,
    getPreviewOpacity,
    getPreviewCompositeMode,
    isStrokeActive,
    hasPreviewStroke,
    getLastDabPosition,
    getLastDabSample,
    getDebugRects,
    flushPending,
    backend: brushBackend,
    gpuAvailable,
    setGpuPreviewReadbackEnabled,
    getScratchHandle,
    prepareStrokeEndGpu,
    clearScratchGpu,

    getGpuDirtyRect,
    getGpuRenderScale,
    getGpuDiagnosticsSnapshot,
    resetGpuDiagnostics,
    getStrokeFinalizeDebugSnapshot,
  } = useBrushRenderer({
    width,
    height,
    renderMode,
    benchmarkProfiler: latencyProfilerRef.current,
  });
  const gpuLayerStackPathAvailable = useMemo(
    () =>
      isGpuLayerStackPathAvailable({
        brushBackend,
        gpuAvailable,
        currentTool,
        layers: layers.map((layer) => ({ visible: layer.visible, blendMode: layer.blendMode })),
      }),
    [brushBackend, gpuAvailable, currentTool, layers]
  );
  const gpuCurvesPathAvailable = useMemo(
    () =>
      isGpuCurvesPathAvailable({
        gpuAvailable,
        layers: layers.map((layer) => ({ visible: layer.visible, blendMode: layer.blendMode })),
      }),
    [gpuAvailable, layers]
  );
  const gpuDisplayActive = gpuLayerStackPathAvailable;
  const documentKind = metadata.documentKind;
  const skysphereViewMode = useViewportStore((s) => s.skysphereViewMode);
  const skysphereCamera = useViewportStore((s) => s.skysphereCamera);
  const effectiveTilingEnabled = documentKind === 'skysphere' || tilingEnabled;
  const tilingPreviewLayout = documentKind === 'skysphere' ? 'panoramaX' : 'tileXY';
  const gpuMaxTextureDimension2D = GPUContext.getInstance().limits?.maxTextureDimension2D;
  const gpuTilingPreviewSupport = useMemo(
    () =>
      evaluateGpuTilingPreviewSupport({
        width,
        height,
        maxTextureDimension2D: gpuMaxTextureDimension2D,
        mode: tilingPreviewLayout,
        viewportPresentation: true,
      }),
    [gpuMaxTextureDimension2D, height, tilingPreviewLayout, width]
  );
  const gpuTilingPreviewRuntimeSupported = !gpuDisplayActive || gpuTilingPreviewSupport.supported;
  useEffect(() => {
    setGpuTilingPreviewRuntimeSupport(
      gpuTilingPreviewRuntimeSupported,
      gpuTilingPreviewSupport.maxCanvasDimension
    );
  }, [
    gpuTilingPreviewRuntimeSupported,
    gpuTilingPreviewSupport.maxCanvasDimension,
    setGpuTilingPreviewRuntimeSupport,
  ]);
  useEffect(() => {
    if (!gpuDisplayActive || gpuTilingPreviewRuntimeSupported) {
      tilingPreviewUnsupportedToastSignatureRef.current = null;
      return;
    }
    if (!effectiveTilingEnabled || !tilingPreviewEnabled) return;
    const signature = `${width}x${height}`;
    if (tilingPreviewUnsupportedToastSignatureRef.current !== signature) {
      tilingPreviewUnsupportedToastSignatureRef.current = signature;
      pushToast(
        t('toolbar.brush.tilingPreviewUnsupportedToast', {
          width,
          height,
        }),
        {
          variant: 'error',
          durationMs: 3600,
        }
      );
    }
    setTilingPreviewEnabled(false);
  }, [
    gpuDisplayActive,
    gpuTilingPreviewRuntimeSupported,
    height,
    pushToast,
    setTilingPreviewEnabled,
    t,
    effectiveTilingEnabled,
    tilingPreviewEnabled,
    width,
  ]);
  const gpuHistoryEnabled = useMemo(
    () =>
      isGpuHistoryPathAvailable({
        gpuDisplayActive,
        currentTool,
      }),
    [gpuDisplayActive, currentTool]
  );

  const clearPendingGpuHistoryEntry = useCallback((): void => {
    const entryId = pendingGpuHistoryEntryIdRef.current;
    pendingGpuHistoryEntryIdRef.current = null;
    const historyStore = gpuStrokeHistoryStoreRef.current;
    if (entryId && historyStore?.hasActiveStroke(entryId)) {
      historyStore.discardStroke(entryId);
    }
  }, []);
  const getGpuStrokeHistoryStats = useCallback(() => {
    return gpuStrokeHistoryStoreRef.current?.getStats() ?? null;
  }, []);
  useCanvasGpuHistoryBridge({
    gpuAvailable,
    width,
    height,
    tileSize: GPU_TILE_SIZE,
    layerFormat: GPU_LAYER_FORMAT,
    gpuResidencyLogEnabled: GPU_RESIDENCY_LOG_ENABLED,
    resolveGpuHistoryBudgetBytes,
    gpuCanvasRef,
    gpuRendererRef,
    gpuCommitCoordinatorRef,
    gpuStrokeHistoryStoreRef,
    residencyBudgetLoggedRef,
    layerRendererRef,
    prepareStrokeEndGpu,
    clearScratchGpu,
  });
  useEffect(() => {
    setGpuPreviewReadbackEnabled(!gpuDisplayActive);
  }, [gpuDisplayActive, setGpuPreviewReadbackEnabled]);
  useEffect(() => {
    if (effectiveSelectionAutoFillEnabled) return;
    clearPendingSelectionAutoFillPreview();
  }, [clearPendingSelectionAutoFillPreview, effectiveSelectionAutoFillEnabled]);
  useEffect(() => {
    if (currentTool === 'select' || currentTool === 'lasso') return;
    clearPendingSelectionAutoFillPreview();
  }, [clearPendingSelectionAutoFillPreview, currentTool]);
  useEffect(() => {
    if (hasSelection || isCreatingSelection) return;
    clearPendingSelectionAutoFillPreview();
  }, [
    clearPendingSelectionAutoFillPreview,
    hasSelection,
    isCreatingSelection,
    pendingSelectionAutoFillPreview,
  ]);
  useEffect(() => {
    if (!gpuHistoryEnabled && !isDrawingRef.current) {
      clearPendingGpuHistoryEntry();
    }
  }, [clearPendingGpuHistoryEntry, gpuHistoryEnabled]);
  useEffect(() => {
    const updateDevicePixelRatio = () => {
      const normalizedDpr = getSafeDevicePixelRatio(window);
      setDevicePixelRatio((prev) => {
        return Math.abs(prev - normalizedDpr) < 0.0001 ? prev : normalizedDpr;
      });
    };
    updateDevicePixelRatio();
    window.addEventListener('resize', updateDevicePixelRatio);
    window.visualViewport?.addEventListener('resize', updateDevicePixelRatio);
    return () => {
      window.removeEventListener('resize', updateDevicePixelRatio);
      window.visualViewport?.removeEventListener('resize', updateDevicePixelRatio);
    };
  }, []);
  // Tablet store: We use getState() directly in event handlers for real-time data
  // No need to subscribe to state changes here since we sync-read in handlers
  // Q1 Optimization: Use pointerrawupdate for lower-latency input (1-3ms improvement)
  useRawPointerInput({
    containerRef,
    canvasRef,
    isDrawingRef,
    usingRawInputRef,
    pointerIngressHandlerRef: rawPointerIngressHandlerRef,
    currentTool,
    strokeStateRef,
    pendingPointsRef,
    inputQueueRef,
    pointIndexRef,
    latencyProfiler: latencyProfilerRef.current,
    onPointBuffered: () => window.__strokeDiagnostics?.onPointBuffered(),
  });
  const isLineToolActive = currentTool === 'brush' || currentTool === 'eraser';
  const {
    requestRender,
    markLayerDirty,
    getLayerRevision,
    getVisibleGpuRenderableLayers,
    trackPendingGpuCpuSyncTiles,
    hasPendingGpuCpuSyncTiles,
    syncGpuLayerTilesToCpu,
    syncGpuLayerToCpu,
    syncAllPendingGpuLayersToCpu,
    schedulePendingGpuCpuSync,
    getGpuBrushNoReadbackPilot,
    setGpuCommitReadbackMode,
    setGpuBrushNoReadbackPilot,
    resolveGpuTilingPreviewEnabled,
    compositeAndRender,
    beginGpuStrokeHistory,
    applyGpuStrokeHistory,
  } = useCanvasGpuSyncRuntime({
    layers,
    activeLayerId,
    gpuDisplayActive,
    tilingEnabled: effectiveTilingEnabled,
    tilingPreviewEnabled,
    gpuTilingPreviewRuntimeSupported,
    gpuHistoryEnabled,
    needsRenderRef,
    layerRevisionMapRef,
    pendingGpuCpuSyncTilesRef,
    pendingGpuCpuSyncLayerRef,
    pendingGpuCpuSyncRafRef,
    syncPendingGpuCpuPromiseRef,
    isDrawingRef,
    tilingPreviewStrokeEndOnlyRef,
    canvasRef,
    layerRendererRef,
    gpuRendererRef,
    gpuCommitCoordinatorRef,
    gpuStrokeHistoryStoreRef,
    pendingGpuHistoryEntryIdRef,
    pendingMovePreviewRestoreRef,
    activeGpuTransformPreviewRef,
    activeGpuGradientPreviewRef,
    gpuCanvasClearedForCpuRef,
    requestTilingPreviewRefreshRef,
    getGpuRenderScale,
    clearPendingGpuHistoryEntry,
  });
  const resizeGpuCanvasAndUploadLayers = useCallback(
    (nextWidth: number, nextHeight: number, layerIds: string[]) => {
      resizeGpuCanvasFromCpuLayers({
        nextWidth,
        nextHeight,
        layerIds,
        gpuRenderer: gpuRendererRef.current,
        renderer: layerRendererRef.current,
        getVisibleGpuRenderableLayers,
      });
    },
    [getVisibleGpuRenderableLayers, gpuRendererRef, layerRendererRef]
  );
  const {
    getGuideLine: getShiftLineGuide,
    getAnchorSample: getShiftLineAnchor,
    updateCursor: updateShiftLineCursor,
    constrainPoint: constrainShiftLinePoint,
    lockLine: lockShiftLine,
    onStrokeEnd: onShiftLineStrokeEnd,
  } = useShiftLineMode({
    enabled: isLineToolActive,
    mode: lineMode,
    onInvalidate: requestRender,
    focusContainerRef: containerRef,
  });
  const {
    updateThumbnail,
    captureBeforeImage,
    getCapturedStrokeHistoryMeta,
    saveStrokeToHistory,
    discardCapturedStrokeHistory,
    downgradeCapturedStrokeHistoryToCpu,
    fillActiveLayer,
    applySelectionAutoFillToActiveLayer,
    applyGradientToActiveLayer,
    handleClearSelection,
    handleUndo,
    handleRedo,
    jumpToHistoryIndex,
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyActiveLayerImage,
    handlePasteImageAsNewLayer,
    handleImportImageFiles,
    handlePreviewLayerBlendMode,
    handleClearLayerBlendModePreview,
    handleSetLayerOpacity,
    handleSetLayerBlendMode,
    handleDuplicateActiveLayer,
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers,
    handleMergeAllLayers,
    handleResizeCanvas,
  } = useLayerOperations({
    clearRuntime: {
      finish: async () => {
        const epoch = getDocumentSessionEpoch();
        await finishCurrentStroke();
        while (strokeStateRef.current === 'starting' || strokeStateRef.current === 'finishing') {
          if (!layerRendererRef.current || getDocumentSessionEpoch() !== epoch) return;
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
      },
      busy: () => isDrawingRef.current || hasFloatingSelectionSessionRef.current(),
      upload: (id, tiles) => {
        useFileStore.getState().invalidateWebDraftLayerExportCache(id);
        const gpu = gpuRendererRef.current;
        const layer = layerRendererRef.current?.getLayer(id);
        const doc = useDocumentStore.getState();
        if (!gpuDisplayActive || !gpu || !layer || doc.activeLayerId !== id ||
            !doc.layers.some((item) => item.id === id && item.visible) ||
            activeGpuGradientPreviewRef.current || activeGpuTransformPreviewRef.current ||
            hasPendingGpuCpuSyncTiles(id) || !gpu.hasLayerBaseline(id, getLayerRevision(id))) {
          return false;
        }
        gpu.syncLayerTilesFromCanvas(id, layer.canvas, tiles);
        return true;
      },
    },
    layerRendererRef,
    activeLayerId,
    layers,
    width,
    height,
    compositeAndRender,
    markLayerDirty,
    hasPendingGpuCpuSyncTiles,
    syncGpuLayerForHistory: syncGpuLayerToCpu,
    resizeGpuCanvasAndUploadLayers,
    gpuHistoryEnabled,
    beginGpuStrokeHistory,
    applyGpuStrokeHistory,
    applyGpuSelectionFillToActiveLayer: async (params) => {
      const commit = commitSelectionFillGpuRef.current;
      if (!commit) return false;
      return commit(params);
    },
    onBeforeCanvasMutation,
  });
  const handleUndoWithTransform = useCallback(() => {
    if (localUndoRef.current()) return;
    handleUndo();
  }, [handleUndo]);
  const handleRedoWithTransform = useCallback(() => {
    if (localRedoRef.current()) return;
    handleRedo();
  }, [handleRedo]);
  const {
    handleGpuTransformFallback,
    renderGpuTransformPreview,
    clearGpuTransformPreview,
    commitGpuTransformWithReadback,
    transformGpuSelectionMask,
  } = useCanvasGpuTransformPipeline({
    gpuHistoryEnabled,
    trackPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
    hasPendingGpuCpuSyncTiles,
    width,
    height,
    layers,
    gpuDisplayActive,
    gpuTransformPipelineV1Enabled,
    canvasRef,
    layerRendererRef,
    gpuRendererRef,
    gpuStrokeHistoryStoreRef,
    activeGpuTransformPreviewRef,
    gpuCanvasClearedForCpuRef,
    gpuTransformMetricsRef,
    getVisibleGpuRenderableLayers,
    resolveGpuTilingPreviewEnabled,
    tilingPreviewLayout,
    markLayerDirty,
    compositeAndRender,
  });
  const moveGpuPreview = useCanvasGpuMovePreviewPipeline({
    width,
    height,
    gpuDisplayActive,
    canvasRef,
    gpuCanvasClearedForCpuRef,
    layerRendererRef,
    gpuRendererRef,
    gpuStrokeHistoryStoreRef,
    getVisibleGpuRenderableLayers,
    trackPendingGpuCpuSyncTiles,
    hasPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
    resolveGpuTilingPreviewEnabled,
    tilingPreviewLayout,
  });
  const freeTransform = useCanvasFreeTransformRuntime({
    currentTool,
    setTool,
    activeLayerId,
    selectedLayerIds,
    layers,
    width,
    height,
    displayScale,
    layerRendererRef,
    gpuDisplayActive,
    onBeforeCanvasMutation,
    compositeAndRender,
    markLayerDirty,
    updateThumbnail,
    gpuTransformPipelineV1Enabled,
    gpuTransformWarpV1Enabled,
    renderGpuTransformPreview,
    commitGpuTransform: commitGpuTransformWithReadback,
    clearGpuTransformPreview,
    transformGpuSelectionMask,
    onGpuTransformFallback: handleGpuTransformFallback,
    restoreFloatingSelectionSession: restoreFloatingSelectionTransformHandoff,
    releaseFloatingSelectionSession: (handoff) => {
      if (!releaseFloatingSelectionTransformHandoff(handoff)) return false;
      if (handoff.sourceId) {
        moveGpuPreview.clearMoveSelectionGpuPreview([handoff.sourceId], 'transform-apply');
      }
      return true;
    },
    renderFloatingSelectionSession: (handoff) => {
      if (!handoff.sourceId) return false;
      return moveGpuPreview.renderMoveSelectionGpuPreview({
        sessionId: handoff.sessionId,
        dx: handoff.offsetX,
        dy: handoff.offsetY,
      });
    },
    openFreeTransformRef,
    activeGpuTransformPreviewRef,
    syncGpuLayerToCpu,
    hasPendingGpuCpuSyncTiles,
    onBeforeSelectionMutation,
    gpuSelectionPipelineV2Enabled,
    setGpuSelectionPipelineV2Enabled,
    setGpuTransformPipelineV1Enabled,
    setGpuTransformWarpV1Enabled,
    gpuTransformMetricsRef,
    isGpuTransformDiagEnabled,
    setGpuTransformDiagEnabled,
    getGpuTransformDiagEvents,
    getGpuTransformDiagSnapshot,
    resetGpuTransformDiagEvents,
  });
  const { handleMovePointerDown, handleMovePointerMove, handleMovePointerUp } =
    useCanvasMoveRuntime({
      layerRendererRef,
      currentTool,
      layers,
      activeLayerId,
      width,
      height,
      displayScale,
      offsetX,
      offsetY,
      containerRef,
      setActiveLayer,
      syncAllPendingGpuLayersToCpu,
      captureBeforeImage,
      discardCapturedStrokeHistory,
      useGpuSelectionMovePreview: ENABLE_GPU_SELECTION_MOVE_PREVIEW && gpuDisplayActive,
      moveGpuPreview,
      saveStrokeToHistory,
      markLayerDirty,
      compositeAndRender,
      updateThumbnail,
      finalizeFloatingSelectionSessionRef,
      hasFloatingSelectionSessionRef,
    });
  const { renderGpuFrame, commitStrokeGpu } = useCanvasGpuStrokeRuntime({
    activeLayerId,
    gpuDisplayActive,
    tilingEnabled: effectiveTilingEnabled,
    tilingPreviewEnabled,
    tilingPreviewLayout,
    isDrawingRef,
    tilingPreviewOverBudgetStreakRef,
    tilingPreviewStrokeEndOnlyRef,
    activeGpuTransformPreviewRef,
    pendingGpuHistoryEntryIdRef,
    gpuRendererRef,
    layerRendererRef,
    gpuCommitCoordinatorRef,
    gpuStrokeHistoryStoreRef,
    getScratchHandle,
    getPreviewOpacity,
    getPreviewCompositeMode,
    getGpuRenderScale,
    getVisibleGpuRenderableLayers,
    resolveGpuTilingPreviewEnabled,
    compositeAndRender,
    clearPendingGpuHistoryEntry,
    downgradeCapturedStrokeHistoryToCpu,
    trackPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
  });
  const lassoTextureLifecycle = useLassoTextureStrokeSession({
    enabled: currentTool === 'texture-lasso',
    activeLayerId,
    prewarm: async (context) => {
      if (!gpuDisplayActive) {
        throw new Error('Lasso Texture requires the GPU display path');
      }
      lassoTextureSettingsBySessionRef.current.set(context.sessionId, {
        textureId: textureLassoTextureId,
        size: textureLassoSize,
        jitter: textureLassoJitter,
        colorStroke: textureLassoColorStroke,
        opacity: textureLassoOpacity,
        constrainToLasso: textureLassoConstrainToLasso,
        color: brushColor,
      });
      await prewarmLassoTexture(TOOL_TEXTURES[textureLassoTextureId]);
    },
    capture: async () => captureBeforeImage(true, false, 'stroke', getGpuDirtyRect() ?? undefined),
    begin: async () => beginBrushStroke(100, 0),
    render: (context) => {
      const locked = lassoTextureSettingsBySessionRef.current.get(context.sessionId);
      if (!locked) throw new Error('Missing locked Lasso Texture settings');
      renderLassoTexture(context.path, {
        color: locked.color,
        opacity: locked.opacity,
        size: locked.size,
        jitter: locked.jitter,
        colorStroke: locked.colorStroke,
        constrainToLasso: locked.constrainToLasso,
        strokeTime: context.startedAtMs,
        texture: TOOL_TEXTURES[locked.textureId],
      });
    },
    renderGpuFrame: () => renderGpuFrame(true),
    waitForRenderWork: waitForLassoTextureGpuWork,
    commit: (context) => commitStrokeGpu(context.layerId),
    abort: (context) => {
      lassoTextureSettingsBySessionRef.current.delete(context.sessionId);
      abortBrushStroke();
    },
    discard: () => discardCapturedStrokeHistory(),
    save: (context) => {
      saveStrokeToHistory();
      useFileStore.getState().invalidateWebDraftLayerExportCache(context.layerId);
      lassoTextureSettingsBySessionRef.current.delete(context.sessionId);
    },
    composite: () => compositeAndRender(),
    updateThumbnail,
    onError: (error, phase) => {
      console.error('[LassoTexture] Session failed', { phase, error });
      pushToast(t('toolbar.textureLasso.unavailable'), { variant: 'error' });
    },
  });
  const textureLassoHandler = useTextureLassoHandler({
    currentTool,
    activeLayerId,
    canDrawOnActiveLayer: Boolean(
      activeLayerId &&
      layers.some((layer) => layer.id === activeLayerId && layer.visible && !layer.locked)
    ),
    lifecycle: {
      started: lassoTextureLifecycle.start,
      updated: lassoTextureLifecycle.update,
      finished: lassoTextureLifecycle.finish,
      cancelled: lassoTextureLifecycle.cancel,
      isBusy: lassoTextureLifecycle.isBusy,
    },
  });
  // prettier-ignore
  const { commitSelectionFillGpu, commitGradientGpu } = useCanvasGpuFillAndGradientCommit({ layers, gpuRendererRef, layerRendererRef, gpuStrokeHistoryStoreRef, gpuCommitCoordinatorRef, activeGpuGradientPreviewRef, hasPendingGpuCpuSyncTiles, getVisibleGpuRenderableLayers, syncGpuLayerTilesToCpu, trackPendingGpuCpuSyncTiles, schedulePendingGpuCpuSync, onBeforeCanvasMutation, captureBeforeImage, getCapturedStrokeHistoryMeta, discardCapturedStrokeHistory, saveStrokeToHistory, updateThumbnail, compositeAndRender, clearPendingGpuHistoryEntry });
  commitSelectionFillGpuRef.current = commitSelectionFillGpu;
  const {
    getGpuBrushCommitMetricsSnapshot,
    resetGpuBrushCommitMetrics,
    getGpuLayerStackCacheStats,
    getGpuBrushCommitReadbackMode,
    setGpuBrushCommitReadbackMode,
    sampleGpuPixelColor,
    showGpuCanvas,
    tilingPreviewActive,
    viewportWidth,
    viewportHeight,
    getSkysphereGpuPanoramaTexture,
    exportGpuLayerImageData,
    exportGpuFlattenedImageData,
    // prettier-ignore
  } = useCanvasGpuDisplayAndExportHelpers({
    width,
    height,
    activeLayerId,
    gpuDisplayActive,
    tilingEnabled: effectiveTilingEnabled,
    tilingPreviewEnabled,
    gpuTilingPreviewRuntimeSupported,
    keepGpuCanvasVisible,
    setKeepGpuCanvasVisible,
    layerRendererRef,
    gpuRendererRef,
    gpuCommitCoordinatorRef,
    pendingGpuCpuSyncTilesRef,
    prevGpuDisplayActiveRef,
    prevGpuDisplayLayerIdRef,
    canvasRef,
    gpuCanvasRef,
    tilingPreviewCanvasRef,
    isDrawingRef,
    tilingPreviewLoopRafRef,
    tilingPreviewRefreshRafRef,
    tilingPreviewLastFrameMsRef,
    tilingPreviewOverBudgetStreakRef,
    tilingPreviewStrokeEndOnlyRef,
    tilingPreviewLastDrawingRef,
    requestTilingPreviewRefreshRef,
    getVisibleGpuRenderableLayers,
    resolveGpuTilingPreviewEnabled,
    setGpuCommitReadbackMode,
    syncGpuLayerToCpu,
    syncAllPendingGpuLayersToCpu,
    finalizeFloatingSelectionSession: (reason?: string) =>
      finalizeFloatingSelectionSessionRef.current(reason),
    compositeAndRender,
    tilingPreviewLayout,
    containerRef,
    gpuAvailable,
    offsetX,
    offsetY,
    displayScale,
    devicePixelRatio,
    spherePreviewEnabled: documentKind === 'skysphere' && skysphereViewMode === 'sphere',
  });
  useLayerAlphaSelection({
    width,
    height,
    gpuDisplayActive,
    layerRendererRef,
    gpuRendererRef,
    syncGpuLayerToCpu,
    pushToast,
    t,
  });
  // prettier-ignore
  useGlobalExports({ layerRendererRef, compositeAndRender, fillActiveLayer, handleClearSelection, handleUndo: handleUndoWithTransform, handleRedo: handleRedoWithTransform, jumpToHistoryIndex, handleClearLayer, handleDuplicateLayer, handleDuplicateActiveLayer, handleCopyImage: handleCopyActiveLayerImage, handlePreviewLayerBlendMode, handleClearLayerBlendModePreview, handleSetLayerOpacity, handleSetLayerBlendMode, handleRemoveLayer, handleRemoveLayers, handleMergeSelectedLayers: (ids?: string[]) => { const selectedIds = ids && ids.length > 0 ? ids : useDocumentStore.getState().selectedLayerIds; return handleMergeSelectedLayers(selectedIds); }, handleMergeAllLayers, handleResizeCanvas, getGpuDiagnosticsSnapshot, resetGpuDiagnostics, getGpuStrokeHistoryStats, getGpuLayerStackCacheStats, getGpuBrushCommitMetricsSnapshot, resetGpuBrushCommitMetrics, getGpuBrushCommitReadbackMode, setGpuBrushCommitReadbackMode, getGpuBrushNoReadbackPilot, setGpuBrushNoReadbackPilot, getStrokeFinalizeDebugSnapshot, markGpuLayerDirty: markLayerDirty, getLayerRevision, exportGpuLayerImageData, exportGpuFlattenedImageData, syncGpuLayerToCpu, syncAllGpuLayersToCpu: syncAllPendingGpuLayersToCpu, finalizeFloatingSelectionSession: (reason?: string) => finalizeFloatingSelectionSessionRef.current(reason), startStrokeCapture, stopStrokeCapture, getLastStrokeCapture, replayStrokeCapture, downloadStrokeCapture });
  // prettier-ignore
  useCanvasLayerLifecycle({ layers, width, height, activeLayerId, gpuDisplayActive, backgroundFillColor, initDocument, consumePendingHistoryLayerAdd, pushAddLayer, canvasRef, layerRendererRef, historyInitializedRef, compositeAndRender, updateThumbnail });
  useCanvasWheelZoom({
    containerRef,
    zoomIn,
    zoomOut,
    zoomSkysphereFov,
    isSkysphereSphereView: documentKind === 'skysphere' && skysphereViewMode === 'sphere',
  });
  // prettier-ignore
  const { getBrushConfig, splineLiveBrushSyncToken } = useCanvasBrushConfig({ activeLayerId, layers, currentTool, eraserBackgroundMode, brushColor, backgroundFillColor, backgroundColor, currentSize, brushFlow, brushOpacity, brushHardness, brushMaskType, brushSpacing, brushRoundness, brushAngle, pressureSizeEnabled, pressureFlowEnabled, pressureOpacityEnabled, globalPressureLut, maxBrushSpeedPxPerMs, brushSpeedSmoothingSamples, pressureInputGuaranteesDab, toolSmoothingMode, pressureCurve, brushTexture, shapeDynamicsEnabled, shapeDynamics, scatterEnabled, scatter, colorDynamicsEnabled, colorDynamics, wetEdgeEnabled, wetEdge, buildupEnabled, transferEnabled, transfer, textureEnabled, textureSettings, noiseEnabled, dualBrushEnabled, dualBrush, tilingEnabled: effectiveTilingEnabled, documentKind, skysphereViewMode, skysphereCamera, gpuDisplayActive, gpuSelectionPipelineV2Enabled, displayScale });
  const {
    finishCurrentStroke,
    initializeBrushStroke,
    abortCurrentStroke,
    renderSyntheticStrokePreview,
    applySyntheticStroke,
    // prettier-ignore
  } = useStrokeProcessor({
    canvasRef,
    layerRendererRef,
    width,
    height,
    scale: displayScale,
    activeLayerId,
    captureBeforeImage,
    currentTool,
    brushHardness,
    wetEdge,
    wetEdgeEnabled,
    brushBackend,
    useGpuDisplay: gpuDisplayActive,
    renderGpuFrame,
    commitStrokeGpu,
    getBrushConfig,
    getShiftLineGuide,
    constrainShiftLinePoint,
    onShiftLineStrokeEnd,
    isDrawingRef,
    strokeStateRef,
    pendingPointsRef,
    inputQueueRef,
    lastRenderedPosRef,
    lastInputPosRef,
    needsRenderRef,
    pendingEndRef,
    lagometerRef,
    fpsCounterRef,
    latencyProfilerRef,
    beginBrushStroke,
    renderFanBrush,
    prewarmFanBrushTexture,
    processBrushPoint,
    endBrushStroke,
    finishPreviewBrushStroke,
    abortBrushStroke,
    getPreviewCanvas,
    getPreviewOpacity,
    getPreviewCompositeMode,
    isStrokeActive,
    hasPreviewStroke,
    getLastDabPosition,
    getLastDabSample,
    getDebugRects,
    flushPending,
    compositeAndRender,
    saveStrokeToHistory,
    discardCapturedStrokeHistory,
    updateThumbnail,
    resetInputBuffers: createInputBufferReset({
      clearNativePointBuffer: clearPointBuffer,
      pendingPointsRef,
      inputQueueRef,
    }),
  });
  const previousLineToolRef = useRef<ToolType | null>(currentTool);
  useCanvasStrokeLifecycleEffects({
    currentTool,
    previousLineToolRef,
    isDrawingRef,
    pendingEndRef,
    finishCurrentStroke,
    finalizeFloatingSelectionSession: (reason?: string) =>
      finalizeFloatingSelectionSessionRef.current(reason),
  });

  // Alt eyedropper switching - must be after finishCurrentStroke to avoid TDZ
  useAltEyedropper(previousToolRef, finishCurrentStroke);
  const isTemporaryAltEyedropperActive =
    currentTool === 'eyedropper' && previousToolRef.current !== null;
  // prettier-ignore
  const { overlay: strokeSplineOverlay, canLocalRedo: canRedoLastStrokeSplineSession, hoverHandle: strokeSplineHoverHandle, startSessionFromCapture: startLastStrokeSplineSession, startSessionFromSplineSeed: startLastStrokeSplineSessionFromSeed, undoLocal: undoLastStrokeSplineSession, redoLocal: redoLastStrokeSplineSession, isEditingActive: isLastStrokeSplineEditingActive } = useCanvasSplineSession({ activeLayerId, currentTool, abortCurrentStroke, renderSyntheticStrokePreview, applySyntheticStroke, onApplyFailed: (error) => { console.warn('[SplineStroke] apply failed', error); pushToast(t('splineStroke.toast.applyFailed'), { variant: 'error' }); }, displayScale, offsetX, offsetY, commitLabel: t('splineStroke.action.commit'), cancelLabel: t('splineStroke.action.cancel'), closedLabel: t('splineStroke.action.closed'), circleLabel: t('splineStroke.action.circle'), polygonLabel: t('splineStroke.action.polygon'), suspendAutoCommitForTemporaryEyedropper: isTemporaryAltEyedropperActive, brushConfigCommitRevision, liveBrushSyncToken: splineLiveBrushSyncToken, getBrushConfig });
  // prettier-ignore
  const { handleSelectionPointerDown, handleSelectionPointerMove, handleSelectionPointerUp, handleSelectionDoubleClick: _handleSelectionDoubleClick, isSelectionToolActive: isBaseSelectionToolActive, lassoSplineOverlay, canUndoLassoSplineSession, canRedoLassoSplineSession, lassoSplineHoverHandle, undoLassoSplineSession, redoLassoSplineSession, isLassoSplineEditingActive } = useCanvasSelectionToolRuntime({ activeLayerId, currentTool, documentKind, skysphereViewMode, skysphereCamera, width, height, scale, displayScale, offsetX, offsetY, splineHoldDurationMs: Math.round(splineHoldToEditDurationSec * 1000), lassoCommitLabel: t('splineStroke.action.commit'), lassoCancelLabel: t('splineStroke.action.cancel'), lassoCircleLabel: t('splineStroke.action.circle'), lassoPolygonLabel: t('splineStroke.action.polygon'), lassoToStrokeLabel: t('splineStroke.action.toStrokeSpline'), suspendAutoCommitForTemporaryEyedropper: isTemporaryAltEyedropperActive, selectionAutoFillEnabled: effectiveSelectionAutoFillEnabled, selectionAutoFillOpacity, brushColor, getBrushConfig, switchToBrushTool: () => setTool('brush'), startStrokeSplineSessionFromSeed: startLastStrokeSplineSessionFromSeed, applySelectionAutoFillToActiveLayer, onBeforeSelectionMutation, cancelSelectionCreation: cancelSelection, clearPendingSelectionAutoFillPreview, latchPendingSelectionAutoFillPreview });
  const isSelectionToolActive =
    isBaseSelectionToolActive || textureLassoHandler.isTextureLassoToolActive;
  const handleCanvasSelectionPointerDown = textureLassoHandler.isTextureLassoToolActive
    ? textureLassoHandler.handleTextureLassoPointerDown
    : handleSelectionPointerDown;
  const handleCanvasSelectionPointerMove = textureLassoHandler.isTextureLassoToolActive
    ? textureLassoHandler.handleTextureLassoPointerMove
    : handleSelectionPointerMove;
  const handleCanvasSelectionPointerUp = textureLassoHandler.isTextureLassoToolActive
    ? textureLassoHandler.handleTextureLassoPointerUp
    : handleSelectionPointerUp;
  useCanvasLocalEditHistory({
    localUndoRef,
    localRedoRef,
    isLassoSplineEditingActive,
    canUndoLassoSplineSession,
    canRedoLassoSplineSession,
    undoLassoSplineSession,
    redoLassoSplineSession,
    isLastStrokeSplineEditingActive,
    canRedoLastStrokeSplineSession,
    undoLastStrokeSplineSession,
    redoLastStrokeSplineSession,
    freeTransform,
  });
  const handleCreateLayerFromShortcut = useCallback(() => {
    const documentState = useDocumentStore.getState();
    documentState.addLayer({
      name: getNextAutoLayerName(documentState.layers, t('layerPanel.defaultLayerName')),
      type: 'raster',
    });
  }, [t]);
  const handleMergeSelectedLayersFromShortcut = useCallback(() => {
    handleMergeSelectedLayers(useDocumentStore.getState().selectedLayerIds);
  }, [handleMergeSelectedLayers]);
  // prettier-ignore
  const { spacePressed, spacePressedRef } = useKeyboardShortcuts({ currentTool, currentSize, setTool, setCurrentSize, handleUndo: handleUndoWithTransform, handleRedo: handleRedoWithTransform, selectAll, deselectAll, cancelSelection, width, height, setIsPanning, panStartRef, onBeforeSelectionMutation, handleDuplicateActiveLayer, handleCopyImage: handleCopyActiveLayerImage, handleCreateLayer: handleCreateLayerFromShortcut, handleMergeSelectedLayers: handleMergeSelectedLayersFromShortcut, handleMergeAllLayers, handleOpenCurvesPanel: () => openPanel('curves-panel'), handleToggleHistoryPanel: () => togglePanel('history-panel'), handleOpenFreeTransform: () => { void openFreeTransformRef.current(); }, abortCurrentStroke, isDrawingRef });
  // prettier-ignore
  useCanvasImportIngress({ canvasRef, width, height, handleImportImageFiles, handlePasteImageAsNewLayer });
  const cursorBrushTexture = useMemo(() => toCursorBrushTexture(brushTexture), [brushTexture]);
  const activeSplineOverlay = lassoSplineOverlay ?? strokeSplineOverlay;
  const splineEditActive = isLassoSplineEditingActive() || isLastStrokeSplineEditingActive();
  const splineHoverHandle = isLassoSplineEditingActive()
    ? lassoSplineHoverHandle
    : strokeSplineHoverHandle;
  const { cursorStyle, showDomCursor, showEyedropperDomCursor, resolvedDomCursorPath } = useCursor({
    currentTool,
    currentSize,
    scale: displayScale,
    spacePressed,
    isPanning,
    containerRef,
    brushCursorRef,
    eyedropperCursorRef,
    brushRoundness,
    brushAngle,
    brushTexture: cursorBrushTexture,
    forceDomCursor: forceDomCursorDebug,
    forceDomCursorForSkysphere: documentKind === 'skysphere' && skysphereViewMode === 'sphere',
    canvasRef,
    transformHoverHandle: freeTransform.hoverHandle,
    transformModeLock: freeTransform.session?.modeLock ?? null,
    splineEditActive,
    splineHoverHandle,
  });
  // prettier-ignore
  const { clearGradientPreview, renderGradientPreview, renderGpuGradientPreview, clearGpuGradientPreview } = useCanvasGradientRuntime({ width, height, displayScale, gpuDisplayActive, gradientPreviewCanvasRef, layerRendererRef, gpuRendererRef, activeGpuGradientPreviewRef, hasPendingGpuCpuSyncTiles, getVisibleGpuRenderableLayers, resolveGpuTilingPreviewEnabled, tilingPreviewLayout, compositeAndRender });
  // prettier-ignore
  useCanvasCurvesRuntime({ activeLayerId, layers, width, height, layerRendererRef, gradientPreviewCanvasRef, gpuRendererRef, gpuCommitCoordinatorRef, gpuDisplayActive, gpuCurvesPathAvailable, enableGpuCurves: ENABLE_GPU_CURVES, onBeforeCanvasMutation, clearGradientPreview, compositeAndRender, markLayerDirty, updateThumbnail, getVisibleGpuRenderableLayers, resolveGpuTilingPreviewEnabled, tilingPreviewLayout, trackPendingGpuCpuSyncTiles, schedulePendingGpuCpuSync, discardCapturedStrokeHistory, clearPendingGpuHistoryEntry });
  // prettier-ignore
  const { handleGradientPointerDown, handleGradientPointerMove, handleGradientPointerUp, cancelGradientSession } = useGradientTool({ currentTool, activeLayerId, layers, width, height, layerRendererRef, applyGradientToActiveLayer, applyGpuGradientToActiveLayer: commitGradientGpu, useGpuGradientPath: gpuDisplayActive, renderGpuPreview: renderGpuGradientPreview, clearGpuPreview: clearGpuGradientPreview, renderPreview: renderGradientPreview, clearPreview: clearGradientPreview });
  const {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleRawPointerIngressEvents,
    // prettier-ignore
  } = usePointerHandlers({
    containerRef,
    canvasRef,
    layerRendererRef,
    useGpuDisplay: gpuDisplayActive,
    sampleGpuPixelColor,
    exportGpuFlattenedImageData,
    currentTool,
    eyedropperSampleSize,
    scale,
    spacePressedRef,
    isPanning,
    setIsPanning,
    panStartRef,
    pan,
    isZoomingRef,
    zoomStartRef,
    setScale,
    setBrushColor,
    width,
    height,
    layers,
    activeLayerId,
    captureBeforeImage,
    initializeBrushStroke,
    finishCurrentStroke,
    abortCurrentStroke,
    getLastStrokeSplineBrushSnapshot: getBrushConfig,
    startLastStrokeSplineSession,
    isLastStrokeSplineEditingActive,
    isSelectionToolActive,
    handleSelectionPointerDown: handleCanvasSelectionPointerDown,
    handleSelectionPointerMove: handleCanvasSelectionPointerMove,
    handleSelectionPointerUp: handleCanvasSelectionPointerUp,
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
    handleGradientPointerDown,
    handleGradientPointerMove,
    handleGradientPointerUp,
    handleTransformPointerDown: (_canvasX, _canvasY, e) =>
      freeTransform.handlePointerDown(
        { x: _canvasX, y: _canvasY },
        {
          pointerId: e.pointerId,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          detail: e.detail,
        }
      ),
    handleTransformPointerMove: (canvasX, canvasY) =>
      freeTransform.handlePointerMove({ x: canvasX, y: canvasY }),
    handleTransformPointerUp: (_canvasX, _canvasY, e) => freeTransform.handlePointerUp(e.pointerId),
    updateShiftLineCursor,
    lockShiftLine,
    constrainShiftLinePoint,
    getShiftLineAnchor,
    lineMode,
    usingRawInput: usingRawInputRef,
    isDrawingRef,
    strokeStateRef,
    pendingPointsRef,
    inputQueueRef,
    pointIndexRef,
    pendingEndRef,
    lastInputPosRef,
    latencyProfilerRef,
    onBeforeCanvasMutation,
    splineHoldDurationMs: Math.round(splineHoldToEditDurationSec * 1000),
  });
  const {
    brushQuickPanelOpen,
    brushQuickPanelAnchor,
    brushQuickPanelHovering,
    setBrushQuickPanelHovering,
    colorQuickPanelOpen,
    colorQuickPanelAnchor,
    colorQuickPanelHovering,
    setColorQuickPanelHovering,
    transformContextMenu,
    selectionContextMenu,
    transformContextMenuRef,
    closeBrushQuickPanel,
    closeColorQuickPanel,
    closeTransformContextMenu,
    closeSelectionContextMenu,
    runTransformContextAction,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    handleCanvasPointerUp,
    handleCanvasPointerCancel,
    handleCanvasLostPointerCapture,
    handleCanvasContextMenu,
    handleCanvasDoubleClick,
    // prettier-ignore
  } = useCanvasPointerUiRuntime({
    containerRef,
    pan,
    setScale,
    rawPointerIngressHandlerRef,
    handleRawPointerIngressEvents,
    cancelGradientSession,
    freeTransform,
    isBrushQuickPanelTool,
    isSelectionContextMenuTool,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  });
  const viewportStyle: React.CSSProperties = {
    transform: `translate(${offsetX}px, ${offsetY}px) scale(${displayScale})`,
    transformOrigin: '0 0',
  };
  const centerFrameStrokeWidth = 1 / Math.max(displayScale, MIN_GRADIENT_GUIDE_SCALE);
  const tilingCenterFrameStyle: React.CSSProperties = {
    width,
    height,
    border: `${centerFrameStrokeWidth}px solid rgba(0, 0, 0, 0.5)`,
    boxShadow: `0 0 0 ${centerFrameStrokeWidth}px rgba(255, 255, 255, 0.5)`,
  };
  const [x, y, w, h] = [offsetX, offsetY, width * displayScale, height * displayScale];
  const clipPathKey = `polygon(${x}px ${y}px, ${x + w}px ${y}px, ${x + w}px ${y + h}px, ${x}px ${y + h}px)`;
  // prettier-ignore
  const canvasSurfaceProps = { containerRef, canvasRef, gpuCanvasRef, tilingPreviewCanvasRef, gradientPreviewCanvasRef, brushCursorRef, eyedropperCursorRef, transformContextMenuRef, width, height, offsetX, offsetY, displayScale, devicePixelRatio, viewportWidth, viewportHeight, clipPathKey, cursorStyle, viewportStyle, tilingCenterFrameStyle, tilingPreviewActive, gpuDisplayActive, showGpuCanvas, tilingPreviewLayout, documentKind, skysphereViewMode, getSkysphereGpuPanoramaTexture, onRequestSkyspherePreviewFrame: () => { gpuRendererRef.current?.setSkyspherePanoramaEnabled(true); compositeAndRender({ skipTilingPreviewRefresh: true }); }, isDrawingRef, showDomCursor, showEyedropperDomCursor, resolvedDomCursorPath, currentSize, brushRoundness, brushAngle, brushQuickPanelOpen, brushQuickPanelAnchor, brushQuickPanelHovering, colorQuickPanelOpen, colorQuickPanelAnchor, colorQuickPanelHovering, transformContextMenu, selectionContextMenu, freeTransform, pendingSelectionAutoFillPreview, selectionFillPreviewEnabled: effectiveSelectionAutoFillEnabled, hasSelection, isSelectionMoving, isCreatingSelection, selectionMaskPending, isSelectionContextMenuTool, strokeSplineOverlay: activeSplineOverlay, onCanvasPointerDown: handleCanvasPointerDown, onCanvasPointerMove: handleCanvasPointerMove, onCanvasPointerUp: handleCanvasPointerUp, onCanvasPointerCancel: handleCanvasPointerCancel, onCanvasLostPointerCapture: handleCanvasLostPointerCapture, onCanvasContextMenu: handleCanvasContextMenu, onCanvasDoubleClick: handleCanvasDoubleClick, onCloseBrushQuickPanel: closeBrushQuickPanel, onBrushQuickPanelHoveringChange: setBrushQuickPanelHovering, onCloseColorQuickPanel: closeColorQuickPanel, onColorQuickPanelHoveringChange: setColorQuickPanelHovering, onCloseTransformContextMenu: closeTransformContextMenu, onCloseSelectionContextMenu: closeSelectionContextMenu, onRunTransformContextAction: runTransformContextAction, onSetTransformModeLock: freeTransform.setModeLock, t } satisfies React.ComponentProps<typeof CanvasSurface>;
  return <CanvasSurface {...canvasSurfaceProps} />;
}
