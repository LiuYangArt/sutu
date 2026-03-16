import React, { useEffect, useRef, useCallback, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { LOCKED_NOISE_SETTINGS, useToolStore, ToolType } from '@/stores/tool';
import { useSelectionStore, type SelectionMode, type SelectionSnapshot } from '@/stores/selection';
import { useDocumentStore } from '@/stores/document';
import { shouldZoomToFit, useViewportStore } from '@/stores/viewport';
import { createHistoryEntryId, useHistoryStore } from '@/stores/history';
import { useSettingsStore } from '@/stores/settings';
import { clearPointBuffer, useTabletStore } from '@/stores/tablet';
import { usePanelStore } from '@/stores/panel';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { useSelectionHandler } from './useSelectionHandler';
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
import { useCanvasTouchGestures, type TouchGesturePoint } from './useCanvasTouchGestures';
import { useStrokeProcessor } from './useStrokeProcessor';
import { useCanvasSplineSession } from './splineStroke/useCanvasSplineSession';
import { createInputBufferReset } from './inputSession/createInputBufferReset';
import { useGradientTool } from './useGradientTool';
import type { FreeTransformGpuPreviewPayload } from './useFreeTransformTool';
import { CanvasSurface } from './canvasUi/CanvasSurface';
import { useCanvasUiInteractions } from './canvasUi/useCanvasUiInteractions';
import { useCanvasGpuHistoryBridge } from './canvasSession/useCanvasGpuHistoryBridge';
import { getDisplayScale, getSafeDevicePixelRatio } from './canvasGeometry';
import { isNativeTabletStreamingBackend } from './inputUtils';
import { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import { LagometerMonitor } from '@/benchmark/LagometerMonitor';
import { FPSCounter } from '@/benchmark/FPSCounter';
import { LayerRenderer, type LayerMovePreview } from '@/utils/layerRenderer';
import type {
  StrokeCaptureController,
  StrokeCaptureData,
  StrokeReplayOptions,
} from '@/test/StrokeCapture';
import {
  GPUContext,
  GpuCanvasRenderer,
  GpuStrokeCommitCoordinator,
  GpuStrokeHistoryStore,
  evaluateGpuTilingPreviewSupport,
  type GpuRenderableLayer,
  type GpuBrushCommitReadbackMode,
  type GpuBrushCommitMetricsSnapshot,
  type GpuStrokeCommitResult,
} from '@/gpu';
import {
  bumpLayerRevisions,
  isGpuCurvesPathAvailable,
  isGpuHistoryPathAvailable,
  isGpuLayerStackPathAvailable,
  reconcileLayerRevisionMap,
} from './gpuLayerStackPolicy';
import { runGpuMovePreviewFrame } from './movePreviewGpuSync';
import { buildPressureCurveLut } from '@/utils/pressureCurve';
import { getNextAutoLayerName } from '@/utils/layerName';
import {
  getGpuTransformDiagEvents,
  getGpuTransformDiagSnapshot,
  isGpuTransformDiagEnabled,
  logGpuTransformDiag,
  resetGpuTransformDiagEvents,
  setGpuTransformDiagEnabled,
} from './transformGpuDiag';
import {
  type CompositeClipRect,
  type CompositeRenderOptions,
  ENABLE_GPU_CURVES,
  GPU_LAYER_FORMAT,
  GPU_RESIDENCY_LOG_ENABLED,
  GPU_TILE_SIZE,
  isLineTool,
  MIN_GRADIENT_GUIDE_SCALE,
  parseTrackedTileCoordKeys,
  type PendingSelectionAutoFillPreview,
  resolveGpuHistoryBudgetBytes,
  resolveTileCoordsForRectWithFallback,
  TILING_PREVIEW_FRAME_BUDGET_MS,
  TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT,
  tileCoordKey,
  type QueuedPoint,
} from './canvasRuntime/shared';
import { useCanvasBrushConfig } from './canvasRuntime/useCanvasBrushConfig';
import { useCanvasImportIngress } from './canvasRuntime/useCanvasImportIngress';
import { useCanvasCurvesRuntime } from './canvasRuntime/useCanvasCurvesRuntime';
import { useCanvasGpuTransformPipeline } from './canvasRuntime/useCanvasGpuTransformPipeline';
import { useCanvasFreeTransformRuntime } from './canvasRuntime/useCanvasFreeTransformRuntime';
import { useCanvasMoveRuntime } from './canvasRuntime/useCanvasMoveRuntime';
import { useCanvasTilingPreviewRuntime } from './canvasRuntime/useCanvasTilingPreviewRuntime';
import { useCanvasGradientRuntime } from './canvasRuntime/useCanvasGradientRuntime';
import { useCanvasGpuFillAndGradientCommit } from './canvasRuntime/useCanvasGpuFillAndGradientCommit';
import './Canvas.css';
import './TransformOverlay.css';
import './StrokeSplineOverlay.css';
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
  const strokeCaptureRef = useRef<StrokeCaptureController | null>(null);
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
  const finalizeFloatingSelectionSessionRef = useRef<(reason?: string) => void>(() => undefined);
  const hasFloatingSelectionSessionRef = useRef<() => boolean>(() => false);
  const openFreeTransformRef = useRef<() => void>(() => undefined);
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
  const [pendingSelectionAutoFillPreview, setPendingSelectionAutoFillPreview] =
    useState<PendingSelectionAutoFillPreview | null>(null);
  // Input processing refs
  const strokeStateRef = useRef<string>('idle');
  const pendingPointsRef = useRef<QueuedPoint[]>([]);
  const inputQueueRef = useRef<QueuedPoint[]>([]);
  const pointIndexRef = useRef(0);
  const usingRawInputRef = useRef(false);
  const rawPointerIngressHandlerRef = useRef<((events: PointerEvent[]) => void) | null>(null);
  // Profiling
  const latencyProfilerRef = useRef(new LatencyProfiler());
  // Store access
  const {
    currentTool,
    brushRoundness,
    brushAngle,
    brushTexture,
    brushColor,
    backgroundColor,
    lineMode,
    brushOpacity,
    brushFlow,
    brushHardness,
    brushMaskType,
    brushSpacing,
    shapeDynamics,
    scatter,
    colorDynamics,
    transfer,
    wetEdge,
    wetEdgeEnabled,
    buildupEnabled,
    shapeDynamicsEnabled,
    scatterEnabled,
    colorDynamicsEnabled,
    transferEnabled,
    textureEnabled,
    textureSettings,
    noiseEnabled,
    dualBrush,
    dualBrushEnabled,
    showCrosshair,
    setTool,
    setCurrentSize,
    setBrushColor,
    pressureCurve,
    pressureFlowEnabled,
    pressureOpacityEnabled,
    pressureSizeEnabled,
    toolSmoothingMode,
    tilingEnabled,
    tilingPreviewEnabled,
    eraserBackgroundMode,
  } = useToolStore();
  const setTilingPreviewEnabled = useToolStore((s) => s.setTilingPreviewEnabled);
  const setGpuTilingPreviewRuntimeSupport = useToolStore(
    (s) => s.setGpuTilingPreviewRuntimeSupport
  );
  const brushConfigCommitRevision = useToolStore((s) => s.brushConfigCommitRevision);
  const { eraserSize } = useToolStore();
  const brushSize = useToolStore((s) => s.brushSize);
  const currentSize = currentTool === 'eraser' ? eraserSize : brushSize;
  const isBrushQuickPanelTool = currentTool === 'brush' || currentTool === 'eraser';
  const isSelectionContextMenuTool = currentTool === 'select' || currentTool === 'lasso';
  const {
    brush: { renderMode, forceDomCursorDebug, splineHoldToEditDurationSec },
    general: { selectionAutoFillEnabled, selectionAutoFillOpacity },
    tablet: {
      pressureCurvePoints,
      maxBrushSpeedPxPerMs,
      brushSpeedSmoothingSamples,
      pressureInputGuaranteesDab,
    },
  } = useSettingsStore();
  const globalPressureLut = useMemo(
    () => buildPressureCurveLut(pressureCurvePoints),
    [pressureCurvePoints]
  );
  const {
    width,
    height,
    activeLayerId,
    selectedLayerIds,
    setActiveLayer,
    layers,
    initDocument,
    backgroundFillColor,
    consumePendingHistoryLayerAdd,
  } = useDocumentStore((s) => ({
    width: s.width,
    height: s.height,
    activeLayerId: s.activeLayerId,
    selectedLayerIds: s.selectedLayerIds,
    setActiveLayer: s.setActiveLayer,
    layers: s.layers,
    initDocument: s.initDocument,
    backgroundFillColor: s.backgroundFillColor,
    consumePendingHistoryLayerAdd: s.consumePendingHistoryLayerAdd,
  }));
  const { pushAddLayer } = useHistoryStore();
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const {
    isPanning,
    scale,
    setScale,
    setIsPanning,
    pan,
    zoomIn,
    zoomOut,
    zoomToFit,
    offsetX,
    offsetY,
    pendingCenteringRequestId,
    pendingCenteringCanvasWidth,
    pendingCenteringCanvasHeight,
    pendingCenteringMode,
    resetZoomToCenter,
    clearPendingCenterOnNextLayout,
  } = useViewportStore();
  const displayScale = useMemo(
    () => getDisplayScale(scale, devicePixelRatio),
    [scale, devicePixelRatio]
  );
  const actualPixelsDisplayScale = useMemo(
    () => getDisplayScale(1, devicePixelRatio),
    [devicePixelRatio]
  );
  useEffect(() => {
    if (pendingCenteringCanvasWidth === null || pendingCenteringCanvasHeight === null) {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }
    if (
      pendingCenteringMode === 'fit-if-needed' &&
      shouldZoomToFit(
        pendingCenteringCanvasWidth,
        pendingCenteringCanvasHeight,
        rect.width,
        rect.height,
        actualPixelsDisplayScale
      )
    ) {
      zoomToFit(
        pendingCenteringCanvasWidth,
        pendingCenteringCanvasHeight,
        rect.width,
        rect.height,
        actualPixelsDisplayScale
      );
    } else {
      resetZoomToCenter(
        pendingCenteringCanvasWidth,
        pendingCenteringCanvasHeight,
        rect.width,
        rect.height,
        actualPixelsDisplayScale
      );
    }
    clearPendingCenterOnNextLayout();
  }, [
    pendingCenteringRequestId,
    pendingCenteringCanvasWidth,
    pendingCenteringCanvasHeight,
    pendingCenteringMode,
    actualPixelsDisplayScale,
    zoomToFit,
    resetZoomToCenter,
    clearPendingCenterOnNextLayout,
  ]);
  useEffect(() => {
    let disposed = false;
    const setupStrokeCapture = async () => {
      if (strokeCaptureRef.current) return;
      try {
        const { StrokeCaptureController } = await import('@/test/StrokeCapture');
        if (disposed || strokeCaptureRef.current) return;
        strokeCaptureRef.current = new StrokeCaptureController({
          getCanvas: () => canvasRef.current,
          getCaptureRoot: () => containerRef.current,
          getScale: () => useViewportStore.getState().scale,
          getLiveInputOverride: (event) => {
            // Native tablet backend can report richer pressure/tilt than raw PointerEvent.
            // For recording/replay fidelity, capture pressure/tilt from tablet stream when available.
            if (!event.isTrusted) return null;
            if (event.type !== 'pointerdown' && event.type !== 'pointermove') return null;
            const tablet = useTabletStore.getState();
            const activeBackend =
              typeof tablet.activeBackend === 'string' && tablet.activeBackend.length > 0
                ? tablet.activeBackend
                : tablet.backend;
            const isNativeBackendActive =
              tablet.isStreaming && isNativeTabletStreamingBackend(activeBackend);
            if (!isNativeBackendActive) return null;
            const pt = tablet.currentPoint;
            if (!pt) return null;
            return {
              pressure: pt.pressure,
              tiltX: pt.tilt_x,
              tiltY: pt.tilt_y,
              pointerType: 'pen',
            };
          },
          getMetadata: () => {
            const docState = useDocumentStore.getState();
            const toolState = useToolStore.getState();
            const viewportState = useViewportStore.getState();
            const { texture: _ignoredDualTexture, ...dualBrushWithoutTexture } =
              toolState.dualBrush;
            return {
              canvasWidth: docState.width,
              canvasHeight: docState.height,
              viewportScale: viewportState.scale,
              viewportOffsetX: viewportState.offsetX,
              viewportOffsetY: viewportState.offsetY,
              activeLayerId: docState.activeLayerId,
              tool: {
                currentTool: toolState.currentTool,
                brushColor: toolState.brushColor,
                brushSize: toolState.brushSize,
                brushFlow: toolState.brushFlow,
                brushOpacity: toolState.brushOpacity,
                brushHardness: toolState.brushHardness,
                brushSpacing: toolState.brushSpacing,
                brushMaskType: toolState.brushMaskType,
                brushRoundness: toolState.brushRoundness,
                brushAngle: toolState.brushAngle,
                pressureCurve: toolState.pressureCurve,
                pressureSizeEnabled: toolState.pressureSizeEnabled,
                toolSmoothingMode: toolState.toolSmoothingMode,
                pressureFlowEnabled: toolState.pressureFlowEnabled,
                pressureOpacityEnabled: toolState.pressureOpacityEnabled,
                scatterEnabled: toolState.scatterEnabled,
                scatter: { ...toolState.scatter },
                textureEnabled: toolState.textureEnabled,
                textureSettings: {
                  patternId: toolState.textureSettings.patternId,
                  scale: toolState.textureSettings.scale,
                  brightness: toolState.textureSettings.brightness,
                  contrast: toolState.textureSettings.contrast,
                  mode: toolState.textureSettings.mode,
                  depth: toolState.textureSettings.depth,
                  invert: toolState.textureSettings.invert,
                },
                dualBrushEnabled: toolState.dualBrushEnabled,
                dualBrush: dualBrushWithoutTexture,
                wetEdgeEnabled: toolState.wetEdgeEnabled,
                wetEdge: toolState.wetEdge,
                noiseEnabled: toolState.noiseEnabled,
                noiseSettings: {
                  size: LOCKED_NOISE_SETTINGS.size,
                  sizeJitter: LOCKED_NOISE_SETTINGS.sizeJitter,
                  densityJitter: LOCKED_NOISE_SETTINGS.densityJitter,
                },
                buildupEnabled: toolState.buildupEnabled,
              },
            };
          },
        });
      } catch (error) {
        console.warn('[StrokeCapture] Failed to initialize controller', error);
      }
    };
    void setupStrokeCapture();
    return () => {
      disposed = true;
      strokeCaptureRef.current?.cancel();
    };
  }, []);
  const startStrokeCapture = useCallback(() => {
    return strokeCaptureRef.current?.start() ?? false;
  }, []);
  const stopStrokeCapture = useCallback(() => {
    return strokeCaptureRef.current?.stop() ?? null;
  }, []);
  const getLastStrokeCapture = useCallback(() => {
    return strokeCaptureRef.current?.getLastCapture() ?? null;
  }, []);
  const replayStrokeCapture = useCallback(
    async (capture?: StrokeCaptureData | string, options?: StrokeReplayOptions) => {
      if (!strokeCaptureRef.current) return null;
      return strokeCaptureRef.current.replay(capture, options);
    },
    []
  );
  const downloadStrokeCapture = useCallback(
    (fileName?: string, capture?: StrokeCaptureData | string) => {
      if (!strokeCaptureRef.current) return false;
      return strokeCaptureRef.current.download(fileName, capture);
    },
    []
  );
  const finalizeFloatingSessionIfNeeded = useCallback((reason: string): void => {
    if (!hasFloatingSelectionSessionRef.current()) return;
    finalizeFloatingSelectionSessionRef.current(reason);
  }, []);
  const onBeforeCanvasMutation = useCallback(() => {
    finalizeFloatingSessionIfNeeded('canvas-mutation');
  }, [finalizeFloatingSessionIfNeeded]);
  const onBeforeSelectionMutation = useCallback(() => {
    finalizeFloatingSessionIfNeeded('selection-mutation');
  }, [finalizeFloatingSessionIfNeeded]);
  const clearPendingSelectionAutoFillPreview = useCallback(() => {
    setPendingSelectionAutoFillPreview(null);
  }, []);
  const latchPendingSelectionAutoFillPreview = useCallback(
    (path: SelectionPoint[]): void => {
      if (!selectionAutoFillEnabled) return;
      setPendingSelectionAutoFillPreview({
        path: path.map((point) => ({ ...point })),
        color: brushColor,
        startedAt: performance.now(),
      });
    },
    [brushColor, selectionAutoFillEnabled]
  );
  // Get selection store actions for keyboard shortcuts
  const { selectAll, deselectAll, cancelSelection } = useSelectionStore();
  const hasSelection = useSelectionStore((s) => s.hasSelection);
  const isCreatingSelection = useSelectionStore((s) => s.isCreating);
  const isSelectionMoving = useSelectionStore((s) => s.isMoving);
  const selectionMask = useSelectionStore((s) => s.selectionMask);
  const selectionMaskPending = useSelectionStore((s) => s.selectionMaskPending);
  // Initialize brush renderer for Flow/Opacity three-level pipeline
  const {
    beginStroke: beginBrushStroke,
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
  const gpuMaxTextureDimension2D = GPUContext.getInstance().limits?.maxTextureDimension2D;
  const gpuTilingPreviewSupport = useMemo(
    () =>
      evaluateGpuTilingPreviewSupport({
        width,
        height,
        maxTextureDimension2D: gpuMaxTextureDimension2D,
      }),
    [gpuMaxTextureDimension2D, height, width]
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
    if (!tilingEnabled || !tilingPreviewEnabled) return;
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
    tilingEnabled,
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
    pendingGpuHistoryEntryIdRef.current = null;
  }, []);
  useCanvasGpuHistoryBridge({
    gpuAvailable,
    gpuDisplayActive,
    gpuTilingPreviewRuntimeSupported,
    tilingEnabled,
    tilingPreviewEnabled,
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
    if (selectionAutoFillEnabled) return;
    clearPendingSelectionAutoFillPreview();
  }, [clearPendingSelectionAutoFillPreview, selectionAutoFillEnabled]);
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
  const requestRender = useCallback(() => {
    needsRenderRef.current = true;
  }, []);
  useEffect(() => {
    layerRevisionMapRef.current = reconcileLayerRevisionMap(
      layerRevisionMapRef.current,
      layers.map((layer) => layer.id)
    );
  }, [layers]);
  const markLayerDirty = useCallback(
    (dirtyLayerIds?: string | string[]) => {
      const allLayerIds = layers.map((layer) => layer.id);
      const normalizedDirtyLayerIds =
        typeof dirtyLayerIds === 'string'
          ? [dirtyLayerIds]
          : Array.isArray(dirtyLayerIds)
            ? dirtyLayerIds
            : undefined;
      layerRevisionMapRef.current = bumpLayerRevisions({
        current: layerRevisionMapRef.current,
        allLayerIds,
        dirtyLayerIds: normalizedDirtyLayerIds,
      });
    },
    [layers]
  );
  const getLayerRevision = useCallback((layerId: string): number => {
    return layerRevisionMapRef.current.get(layerId) ?? 0;
  }, []);
  const getVisibleGpuRenderableLayers = useCallback((): GpuRenderableLayer[] => {
    return layers
      .filter((layer) => layer.visible)
      .map((layer) => ({
        id: layer.id,
        visible: layer.visible,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        revision: getLayerRevision(layer.id),
      }));
  }, [getLayerRevision, layers]);
  const trackPendingGpuCpuSyncTiles = useCallback(
    (layerId: string, tiles: Array<{ x: number; y: number }>) => {
      if (tiles.length === 0) return;
      let layerTiles = pendingGpuCpuSyncTilesRef.current.get(layerId);
      if (!layerTiles) {
        layerTiles = new Set<string>();
        pendingGpuCpuSyncTilesRef.current.set(layerId, layerTiles);
      }
      for (const tile of tiles) {
        layerTiles.add(tileCoordKey(tile.x, tile.y));
      }
    },
    []
  );
  const syncGpuLayerTilesToCpu = useCallback(
    async (layerId: string, tiles: Array<{ x: number; y: number }>): Promise<boolean> => {
      if (tiles.length === 0) return false;
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return false;
      const layer = renderer.getLayer(layerId);
      if (!layer) return false;
      try {
        await gpuRenderer.readbackTilesToLayer({
          layerId,
          tiles,
          targetCtx: layer.ctx,
        });
        const trackedTileKeys = pendingGpuCpuSyncTilesRef.current.get(layerId);
        if (trackedTileKeys) {
          for (const tile of tiles) {
            trackedTileKeys.delete(tileCoordKey(tile.x, tile.y));
          }
          if (trackedTileKeys.size === 0) {
            pendingGpuCpuSyncTilesRef.current.delete(layerId);
          }
        }
        return true;
      } catch (error) {
        console.warn('[NoReadback] Failed to sync GPU tiles to CPU layer', { layerId, error });
        return false;
      }
    },
    []
  );
  const syncGpuLayerToCpu = useCallback(
    async (layerId: string): Promise<boolean> => {
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return false;
      const layer = renderer.getLayer(layerId);
      if (!layer) return false;
      const trackedTileKeys = pendingGpuCpuSyncTilesRef.current.get(layerId);
      if (!trackedTileKeys || trackedTileKeys.size === 0) return false;
      const tiles = parseTrackedTileCoordKeys(trackedTileKeys);
      if (tiles.length === 0) {
        pendingGpuCpuSyncTilesRef.current.delete(layerId);
        return false;
      }
      return syncGpuLayerTilesToCpu(layerId, tiles);
    },
    [syncGpuLayerTilesToCpu]
  );
  const syncAllPendingGpuLayersToCpu = useCallback(async (): Promise<number> => {
    if (syncPendingGpuCpuPromiseRef.current) {
      return syncPendingGpuCpuPromiseRef.current;
    }
    const pending = (async (): Promise<number> => {
      const layerIds = Array.from(pendingGpuCpuSyncTilesRef.current.keys());
      if (layerIds.length === 0) return 0;
      let synced = 0;
      for (const layerId of layerIds) {
        if (await syncGpuLayerToCpu(layerId)) {
          synced += 1;
        }
      }
      return synced;
    })().finally(() => {
      if (syncPendingGpuCpuPromiseRef.current === pending) {
        syncPendingGpuCpuPromiseRef.current = null;
      }
    });
    syncPendingGpuCpuPromiseRef.current = pending;
    return pending;
  }, [syncGpuLayerToCpu]);
  const schedulePendingGpuCpuSync = useCallback(
    (layerId: string) => {
      pendingGpuCpuSyncLayerRef.current = layerId;
      if (pendingGpuCpuSyncRafRef.current !== null) return;
      const run = async () => {
        pendingGpuCpuSyncRafRef.current = null;
        const targetLayerId = pendingGpuCpuSyncLayerRef.current;
        if (!targetLayerId) return;
        if (isDrawingRef.current) {
          pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
            void run();
          });
          return;
        }
        await syncGpuLayerToCpu(targetLayerId);
        const stillPending = pendingGpuCpuSyncTilesRef.current.get(targetLayerId);
        if (stillPending && stillPending.size > 0) {
          pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
            void run();
          });
        }
      };
      pendingGpuCpuSyncRafRef.current = requestAnimationFrame(() => {
        void run();
      });
    },
    [syncGpuLayerToCpu]
  );
  useEffect(() => {
    return () => {
      if (pendingGpuCpuSyncRafRef.current !== null) {
        cancelAnimationFrame(pendingGpuCpuSyncRafRef.current);
        pendingGpuCpuSyncRafRef.current = null;
      }
    };
  }, []);
  const getGpuBrushNoReadbackPilot = useCallback((): boolean => {
    return gpuCommitCoordinatorRef.current?.getReadbackMode() === 'disabled';
  }, []);
  const setGpuCommitReadbackMode = useCallback(
    (mode: GpuBrushCommitReadbackMode): boolean => {
      const coordinator = gpuCommitCoordinatorRef.current;
      if (!coordinator) {
        return false;
      }
      coordinator.setReadbackMode(mode);
      if (mode === 'enabled') {
        void syncAllPendingGpuLayersToCpu();
      }
      return true;
    },
    [syncAllPendingGpuLayersToCpu]
  );
  const setGpuBrushNoReadbackPilot = useCallback(
    (enabled: boolean): boolean => {
      return setGpuCommitReadbackMode(enabled ? 'disabled' : 'enabled');
    },
    [setGpuCommitReadbackMode]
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
  const resolveGpuTilingPreviewEnabled = useCallback(
    (mode?: 'normal' | 'force'): boolean => {
      if (!gpuDisplayActive || !tilingEnabled || !tilingPreviewEnabled) return false;
      if (!gpuTilingPreviewRuntimeSupported) return false;
      if (mode === 'force') return true;
      const drawing = isDrawingRef.current;
      if (!drawing) return true;
      const effectiveMode = mode ?? 'normal';
      if (effectiveMode !== 'normal') return false;
      return !tilingPreviewStrokeEndOnlyRef.current;
    },
    [gpuDisplayActive, gpuTilingPreviewRuntimeSupported, tilingEnabled, tilingPreviewEnabled]
  );
  // Composite all layers and render to display canvas
  const compositeAndRender = useCallback(
    (options?: CompositeRenderOptions) => {
      const canvas = canvasRef.current;
      const renderer = layerRendererRef.current;
      if (!canvas || !renderer) return;
      try {
        // Ensure display canvas buffer matches document size (needed for immediate resize/undo/redo)
        const { width: docWidth, height: docHeight } = useDocumentStore.getState();
        if (canvas.width !== docWidth) canvas.width = docWidth;
        if (canvas.height !== docHeight) canvas.height = docHeight;
        const gpuTilingPreviewDisplayActive =
          gpuDisplayActive &&
          tilingEnabled &&
          tilingPreviewEnabled &&
          gpuTilingPreviewRuntimeSupported;
        const gpuCanvasTargetWidth = gpuTilingPreviewDisplayActive
          ? Math.max(1, docWidth * 3)
          : docWidth;
        const gpuCanvasTargetHeight = gpuTilingPreviewDisplayActive
          ? Math.max(1, docHeight * 3)
          : docHeight;
        const gpuCanvas = gpuCanvasRef.current;
        if (gpuCanvas) {
          if (gpuCanvas.width !== gpuCanvasTargetWidth) gpuCanvas.width = gpuCanvasTargetWidth;
          if (gpuCanvas.height !== gpuCanvasTargetHeight) gpuCanvas.height = gpuCanvasTargetHeight;
        }
        gpuRendererRef.current?.setPresentationSize(gpuCanvasTargetWidth, gpuCanvasTargetHeight);
        const clipRect = options?.clipRect ?? null;
        const movePreview = options?.movePreview ?? null;
        const normalizedRegion = clipRect
          ? (() => {
              const x = Math.max(0, Math.floor(clipRect.left));
              const y = Math.max(0, Math.floor(clipRect.top));
              const right = Math.min(docWidth, Math.ceil(clipRect.right));
              const bottom = Math.min(docHeight, Math.ceil(clipRect.bottom));
              const width = right - x;
              const height = bottom - y;
              if (width <= 0 || height <= 0) return null;
              return { x, y, width, height };
            })()
          : null;
        const normalizedMovePreviewRect = movePreview?.dirtyRect
          ? (() => {
              const x = Math.max(0, Math.floor(movePreview.dirtyRect.left));
              const y = Math.max(0, Math.floor(movePreview.dirtyRect.top));
              const right = Math.min(docWidth, Math.ceil(movePreview.dirtyRect.right));
              const bottom = Math.min(docHeight, Math.ceil(movePreview.dirtyRect.bottom));
              if (right <= x || bottom <= y) return null;
              return { left: x, top: y, right, bottom };
            })()
          : null;
        const useGpuPath =
          gpuDisplayActive &&
          !!gpuRendererRef.current &&
          !options?.forceCpu &&
          (normalizedRegion === null || !!movePreview);
        if (isGpuTransformDiagEnabled()) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:decision', {
            useGpuPath,
            gpuDisplayActive,
            hasGpuRenderer: !!gpuRendererRef.current,
            forceCpu: options?.forceCpu === true,
            hasNormalizedRegion: normalizedRegion !== null,
            hasMovePreview: !!movePreview,
            hasTransformPreview: !!activeGpuTransformPreviewRef.current,
          });
        }
        const gpuTilingPreviewEnabled = resolveGpuTilingPreviewEnabled(options?.tilingPreviewMode);
        if (useGpuPath) {
          const gpuRenderer = gpuRendererRef.current;
          if (!gpuRenderer) return;
          const visibleGpuLayers = getVisibleGpuRenderableLayers();
          const activeTransformPreview = movePreview ? null : activeGpuTransformPreviewRef.current;
          const transformPreviewCandidate = activeTransformPreview?.transforms[0] ?? null;
          const canRenderTransformPreview =
            !!activeTransformPreview &&
            activeTransformPreview.transforms.length === 1 &&
            !!activeTransformPreview.activeLayerId &&
            !!transformPreviewCandidate &&
            transformPreviewCandidate.layerId === activeTransformPreview.activeLayerId &&
            !!transformPreviewCandidate.baseLayerCanvas;
          if (activeTransformPreview && !canRenderTransformPreview) {
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-skip', {
              activeLayerId: activeTransformPreview.activeLayerId,
              transformCount: activeTransformPreview.transforms.length,
              hasTransform: !!transformPreviewCandidate,
              transformLayerId: transformPreviewCandidate?.layerId ?? null,
              hasBaseLayerCanvas: !!transformPreviewCandidate?.baseLayerCanvas,
            });
          }
          if (canRenderTransformPreview && transformPreviewCandidate) {
            const transform = transformPreviewCandidate;
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-hit', {
              layerId: transform.layerId,
              quality: transform.quality,
              dirtyRect: transform.dirtyRect,
            });
            for (const visibleLayer of visibleGpuLayers) {
              if (visibleLayer.id === transform.layerId) {
                gpuRenderer.syncLayerTilesFromCanvas(
                  visibleLayer.id,
                  transform.baseLayerCanvas!,
                  resolveTileCoordsForRectWithFallback(
                    transform.dirtyRect,
                    docWidth,
                    docHeight,
                    GPU_TILE_SIZE
                  )
                );
                continue;
              }
              const sourceLayer = renderer.getLayer(visibleLayer.id);
              if (!sourceLayer) continue;
              gpuRenderer.syncLayerFromCanvas(
                visibleLayer.id,
                sourceLayer.canvas,
                visibleLayer.revision
              );
            }
            pendingMovePreviewRestoreRef.current = null;
            gpuRenderer.renderLayerStackFrameWithTransformPreview({
              layers: visibleGpuLayers,
              activeLayerId: transform.layerId,
              transforms: activeTransformPreview.transforms,
              tilingPreviewEnabled: gpuTilingPreviewEnabled,
            });
            const ctx = canvas.getContext('2d');
            if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
            gpuCanvasClearedForCpuRef.current = false;
            logGpuTransformDiag('Canvas', 'compositeAndRender:transform-preview-rendered', {
              layerId: transform.layerId,
            });
            return;
          }
          logGpuTransformDiag('Canvas', 'compositeAndRender:move-preview-path', {
            hasMovePreview: !!movePreview,
            pendingRestoreLayerId: pendingMovePreviewRestoreRef.current?.layerId ?? null,
          });
          pendingMovePreviewRestoreRef.current = runGpuMovePreviewFrame({
            gpuRenderer,
            visibleLayers: visibleGpuLayers,
            movePreview: movePreview
              ? {
                  layerId: movePreview.layerId,
                  canvas: movePreview.canvas,
                  dirtyRect: normalizedMovePreviewRect,
                }
              : null,
            pendingRestore: pendingMovePreviewRestoreRef.current,
            getLayerCanvas: (layerId: string) => renderer.getLayer(layerId)?.canvas ?? null,
            width: docWidth,
            height: docHeight,
            tileSize: GPU_TILE_SIZE,
            onRender: (layers) => {
              gpuRenderer.renderLayerStackFrame({
                layers,
                activeLayerId,
                scratchTexture: null,
                strokeOpacity: 1,
                compositeMode: 'paint',
                renderScale: getGpuRenderScale(),
                tilingPreview: gpuTilingPreviewEnabled ? { enabled: true } : null,
              });
            },
          });
          const ctx = canvas.getContext('2d');
          if (ctx) ctx.clearRect(0, 0, docWidth, docHeight);
          gpuCanvasClearedForCpuRef.current = false;
          logGpuTransformDiag('Canvas', 'compositeAndRender:move-preview-rendered', {
            restoreLayerId: pendingMovePreviewRestoreRef.current?.layerId ?? null,
          });
          return;
        }
        if (activeGpuTransformPreviewRef.current) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-path-with-transform-preview', {
            gpuDisplayActive,
            forceCpu: options?.forceCpu === true,
            hasNormalizedRegion: normalizedRegion !== null,
            hasMovePreview: !!movePreview,
          });
        }
        if (gpuDisplayActive && gpuRendererRef.current && !gpuCanvasClearedForCpuRef.current) {
          gpuRendererRef.current.renderLayerStackFrame({
            layers: [],
            activeLayerId: null,
            scratchTexture: null,
            strokeOpacity: 1,
            compositeMode: 'paint',
            renderScale: 1,
            tilingPreview: null,
          });
          gpuCanvasClearedForCpuRef.current = true;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const movePreviewSource: LayerMovePreview | undefined = movePreview
          ? {
              activeLayerId: movePreview.layerId,
              canvas: movePreview.canvas,
            }
          : undefined;
        const compositeCanvas = renderer.composite(
          undefined,
          normalizedRegion ?? undefined,
          movePreviewSource
        );
        if (normalizedRegion) {
          logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-region', normalizedRegion);
          ctx.clearRect(
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height
          );
          ctx.drawImage(
            compositeCanvas,
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height,
            normalizedRegion.x,
            normalizedRegion.y,
            normalizedRegion.width,
            normalizedRegion.height
          );
          return;
        }
        logGpuTransformDiag('Canvas', 'compositeAndRender:cpu-full');
        ctx.clearRect(0, 0, docWidth, docHeight);
        ctx.drawImage(compositeCanvas, 0, 0);
      } finally {
        if (!gpuDisplayActive && options?.skipTilingPreviewRefresh !== true) {
          requestTilingPreviewRefreshRef.current('normal');
        }
      }
    },
    [
      activeLayerId,
      getGpuRenderScale,
      getVisibleGpuRenderableLayers,
      gpuDisplayActive,
      gpuTilingPreviewRuntimeSupported,
      resolveGpuTilingPreviewEnabled,
      tilingEnabled,
      tilingPreviewEnabled,
    ]
  );
  const beginGpuStrokeHistory = useCallback(
    (layerId: string): { entryId: string; snapshotMode: 'cpu' | 'gpu' } | null => {
      if (!gpuHistoryEnabled) {
        clearPendingGpuHistoryEntry();
        return null;
      }
      const historyStore = gpuStrokeHistoryStoreRef.current;
      if (!historyStore) {
        clearPendingGpuHistoryEntry();
        return null;
      }
      const entryId = createHistoryEntryId();
      const snapshotMode = historyStore.beginStroke(entryId, layerId);
      pendingGpuHistoryEntryIdRef.current = snapshotMode === 'gpu' ? entryId : null;
      return { entryId, snapshotMode };
    },
    [clearPendingGpuHistoryEntry, gpuHistoryEnabled]
  );
  const applyGpuStrokeHistory = useCallback(
    async (entryId: string, direction: 'undo' | 'redo', layerId: string): Promise<boolean> => {
      const historyStore = gpuStrokeHistoryStoreRef.current;
      const gpuRenderer = gpuRendererRef.current;
      if (!historyStore || !gpuRenderer) return false;
      const applyPayload = historyStore.apply(entryId, direction);
      if (!applyPayload || applyPayload.layerId !== layerId) {
        return false;
      }
      try {
        const appliedTiles = gpuRenderer.applyHistoryTiles({
          layerId: applyPayload.layerId,
          tiles: applyPayload.tiles,
        });
        if (appliedTiles.length === 0) return false;
        await syncGpuLayerTilesToCpu(applyPayload.layerId, appliedTiles);
        return true;
      } catch (error) {
        console.warn('[GpuStrokeHistory] Failed to apply history snapshot', {
          entryId,
          direction,
          layerId,
          error,
        });
        return false;
      }
    },
    [syncGpuLayerTilesToCpu]
  );
  const {
    updateThumbnail,
    captureBeforeImage,
    getCapturedStrokeHistoryMeta,
    saveStrokeToHistory,
    discardCapturedStrokeHistory,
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
    layerRendererRef,
    activeLayerId,
    layers,
    width,
    height,
    compositeAndRender,
    markLayerDirty,
    syncGpuLayerForHistory: syncGpuLayerToCpu,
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
    width,
    height,
    layers,
    gpuDisplayActive,
    gpuTransformPipelineV1Enabled,
    canvasRef,
    layerRendererRef,
    gpuRendererRef,
    activeGpuTransformPreviewRef,
    gpuCanvasClearedForCpuRef,
    gpuTransformMetricsRef,
    getVisibleGpuRenderableLayers,
    resolveGpuTilingPreviewEnabled,
    markLayerDirty,
    compositeAndRender,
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
    openFreeTransformRef,
    activeGpuTransformPreviewRef,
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
      saveStrokeToHistory,
      markLayerDirty,
      compositeAndRender,
      updateThumbnail,
      finalizeFloatingSelectionSessionRef,
      hasFloatingSelectionSessionRef,
    });
  const handleSelectionCommitted = useCallback(
    async ({
      before,
      after,
      mode: _mode,
    }: {
      before: SelectionSnapshot;
      after: SelectionSnapshot;
      mode: SelectionMode;
    }): Promise<boolean> => {
      if (!selectionAutoFillEnabled) return false;
      try {
        const applied = await applySelectionAutoFillToActiveLayer({
          color: brushColor,
          opacity: selectionAutoFillOpacity,
          selectionBefore: before,
          selectionAfter: after,
          beforeComposite: () => {
            flushSync(() => {
              clearPendingSelectionAutoFillPreview();
            });
          },
        });
        if (!applied) {
          console.error('[GPU_SELECTION_FILL_FAILED]', {
            layerId: activeLayerId,
            reason: 'auto-fill returned false',
          });
        }
        return applied;
      } finally {
        clearPendingSelectionAutoFillPreview();
      }
    },
    [
      activeLayerId,
      applySelectionAutoFillToActiveLayer,
      brushColor,
      clearPendingSelectionAutoFillPreview,
      selectionAutoFillEnabled,
      selectionAutoFillOpacity,
    ]
  );
  // Selection handler for rect select and lasso tools
  const {
    handleSelectionPointerDown,
    handleSelectionPointerMove,
    handleSelectionPointerUp,
    handleSelectionDoubleClick: _handleSelectionDoubleClick,
    isSelectionToolActive,
  } = useSelectionHandler({
    currentTool,
    scale,
    onBeforeSelectionMutation,
    onSelectionCommitStart: selectionAutoFillEnabled
      ? ({ path }) => {
          latchPendingSelectionAutoFillPreview(path);
        }
      : undefined,
    onSelectionCommitted: selectionAutoFillEnabled ? handleSelectionCommitted : undefined,
  });
  const renderGpuFrame = useCallback(
    (showScratch: boolean) => {
      if (activeGpuTransformPreviewRef.current) {
        logGpuTransformDiag('Canvas', 'renderGpuFrame:while-transform-preview-active', {
          showScratch,
          transformLayerId: activeGpuTransformPreviewRef.current.activeLayerId,
          transformCount: activeGpuTransformPreviewRef.current.transforms.length,
        });
        if (!showScratch) {
          logGpuTransformDiag('Canvas', 'renderGpuFrame:redirect-composite-transform-preview', {
            transformLayerId: activeGpuTransformPreviewRef.current.activeLayerId,
          });
          compositeAndRender();
          return;
        }
      }
      const gpuRenderer = gpuRendererRef.current;
      const renderer = layerRendererRef.current;
      if (!gpuRenderer || !renderer) return;
      const visibleGpuLayers = getVisibleGpuRenderableLayers();
      for (const visibleLayer of visibleGpuLayers) {
        const layer = renderer.getLayer(visibleLayer.id);
        if (!layer) continue;
        gpuRenderer.syncLayerFromCanvas(visibleLayer.id, layer.canvas, visibleLayer.revision);
      }
      const scratchHandle = showScratch ? getScratchHandle() : null;
      const strokeOpacity = showScratch ? getPreviewOpacity() : 1;
      const strokeCompositeMode = showScratch ? getPreviewCompositeMode() : 'paint';
      const gpuTilingPreviewEnabled = resolveGpuTilingPreviewEnabled('normal');
      const frameStartMs =
        gpuDisplayActive && tilingEnabled && tilingPreviewEnabled ? performance.now() : 0;
      gpuRenderer.renderLayerStackFrame({
        layers: visibleGpuLayers,
        activeLayerId,
        scratchTexture: showScratch ? (scratchHandle?.texture ?? null) : null,
        strokeOpacity: showScratch ? strokeOpacity : 1,
        compositeMode: showScratch ? strokeCompositeMode : 'paint',
        renderScale: showScratch ? (scratchHandle?.renderScale ?? getGpuRenderScale()) : 1,
        tilingPreview: gpuTilingPreviewEnabled ? { enabled: true } : null,
      });
      if (frameStartMs > 0 && isDrawingRef.current && showScratch) {
        const frameMs = performance.now() - frameStartMs;
        if (gpuTilingPreviewEnabled && frameMs > TILING_PREVIEW_FRAME_BUDGET_MS) {
          tilingPreviewOverBudgetStreakRef.current += 1;
        } else if (gpuTilingPreviewEnabled) {
          tilingPreviewOverBudgetStreakRef.current = 0;
        }
        if (tilingPreviewOverBudgetStreakRef.current >= TILING_PREVIEW_OVER_BUDGET_STREAK_LIMIT) {
          tilingPreviewStrokeEndOnlyRef.current = true;
        }
      }
    },
    [
      activeLayerId,
      getScratchHandle,
      getPreviewOpacity,
      getPreviewCompositeMode,
      getGpuRenderScale,
      getVisibleGpuRenderableLayers,
      compositeAndRender,
      gpuDisplayActive,
      resolveGpuTilingPreviewEnabled,
      tilingEnabled,
      tilingPreviewEnabled,
    ]
  );
  const commitStrokeGpu = useCallback(async (): Promise<GpuStrokeCommitResult> => {
    const coordinator = gpuCommitCoordinatorRef.current;
    if (!coordinator) {
      clearPendingGpuHistoryEntry();
      return {
        committed: false,
        dirtyRect: null,
        dirtyTiles: [],
        timings: { prepareMs: 0, commitMs: 0, readbackMs: 0 },
      };
    }
    const historyStore = gpuStrokeHistoryStoreRef.current;
    const historyEntryId = pendingGpuHistoryEntryIdRef.current;
    const commitOptions =
      historyStore && historyEntryId
        ? {
            historyEntryId,
            historyStore,
          }
        : undefined;
    let result: GpuStrokeCommitResult;
    try {
      result = await coordinator.commit(activeLayerId, commitOptions);
    } finally {
      clearPendingGpuHistoryEntry();
    }
    if (
      activeLayerId &&
      result.dirtyTiles.length > 0 &&
      coordinator.getReadbackMode() === 'disabled'
    ) {
      trackPendingGpuCpuSyncTiles(activeLayerId, result.dirtyTiles);
      schedulePendingGpuCpuSync(activeLayerId);
    }
    return result;
  }, [
    activeLayerId,
    clearPendingGpuHistoryEntry,
    trackPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
  ]);
  const { commitSelectionFillGpu, commitGradientGpu } = useCanvasGpuFillAndGradientCommit({
    layers,
    gpuRendererRef,
    layerRendererRef,
    gpuStrokeHistoryStoreRef,
    gpuCommitCoordinatorRef,
    getVisibleGpuRenderableLayers,
    syncGpuLayerTilesToCpu,
    trackPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
    onBeforeCanvasMutation,
    captureBeforeImage,
    getCapturedStrokeHistoryMeta,
    discardCapturedStrokeHistory,
    saveStrokeToHistory,
    updateThumbnail,
    compositeAndRender,
    clearPendingGpuHistoryEntry,
  });
  commitSelectionFillGpuRef.current = commitSelectionFillGpu;
  const getGpuBrushCommitMetricsSnapshot = useCallback((): GpuBrushCommitMetricsSnapshot | null => {
    return gpuCommitCoordinatorRef.current?.getCommitMetricsSnapshot() ?? null;
  }, []);
  const resetGpuBrushCommitMetrics = useCallback((): boolean => {
    const coordinator = gpuCommitCoordinatorRef.current;
    if (!coordinator) {
      return false;
    }
    coordinator.resetCommitMetrics();
    return true;
  }, []);
  const getGpuLayerStackCacheStats = useCallback(() => {
    return gpuRendererRef.current?.getLayerStackCacheStats() ?? null;
  }, []);
  const getGpuBrushCommitReadbackMode = useCallback((): GpuBrushCommitReadbackMode => {
    return gpuCommitCoordinatorRef.current?.getReadbackMode() ?? 'enabled';
  }, []);
  const setGpuBrushCommitReadbackMode = useCallback(
    (mode: GpuBrushCommitReadbackMode): boolean => {
      return setGpuCommitReadbackMode(mode);
    },
    [setGpuCommitReadbackMode]
  );
  const sampleGpuPixelColor = useCallback(
    async (canvasX: number, canvasY: number): Promise<string | null> => {
      const renderer = layerRendererRef.current;
      if (!renderer) return null;
      // Eyedropper must sample what is currently visible; sync pending no-readback tiles first.
      if (pendingGpuCpuSyncTilesRef.current.size > 0) {
        await syncAllPendingGpuLayersToCpu();
      }
      const x = Math.floor(canvasX);
      const y = Math.floor(canvasY);
      if (x < 0 || x >= width || y < 0 || y >= height) return null;
      const compositeCanvas = renderer.composite();
      const ctx = compositeCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      const pixel = ctx.getImageData(x, y, 1, 1).data;
      const alpha = pixel[3] ?? 0;
      if (alpha <= 0) return null;
      const r = pixel[0] ?? 0;
      const g = pixel[1] ?? 0;
      const b = pixel[2] ?? 0;
      return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b
        .toString(16)
        .padStart(2, '0')}`;
    },
    [height, syncAllPendingGpuLayersToCpu, width]
  );
  useEffect(() => {
    const prevActive = prevGpuDisplayActiveRef.current;
    const prevLayerId = prevGpuDisplayLayerIdRef.current;
    if (prevActive && prevLayerId && (!gpuDisplayActive || prevLayerId !== activeLayerId)) {
      if (!gpuDisplayActive) {
        setKeepGpuCanvasVisible(true);
      }
      void (async () => {
        try {
          const synced = await syncGpuLayerToCpu(prevLayerId);
          if (synced && !gpuDisplayActive) {
            compositeAndRender();
          }
        } finally {
          if (!gpuDisplayActive) {
            setKeepGpuCanvasVisible(false);
          }
        }
      })();
    }
    if (gpuDisplayActive) {
      setKeepGpuCanvasVisible(false);
    }
    prevGpuDisplayActiveRef.current = gpuDisplayActive;
    prevGpuDisplayLayerIdRef.current = activeLayerId;
  }, [gpuDisplayActive, activeLayerId, syncGpuLayerToCpu, compositeAndRender]);
  const showGpuCanvas = gpuDisplayActive || keepGpuCanvasVisible;
  const tilingPreviewActive = tilingEnabled && tilingPreviewEnabled;
  const gpuTilingPreviewDisplayActive =
    gpuDisplayActive && tilingPreviewActive && gpuTilingPreviewRuntimeSupported;
  const gpuCanvasDisplayWidth = gpuTilingPreviewDisplayActive ? Math.max(1, width * 3) : width;
  const gpuCanvasDisplayHeight = gpuTilingPreviewDisplayActive ? Math.max(1, height * 3) : height;
  useCanvasTilingPreviewRuntime({
    tilingPreviewActive,
    gpuDisplayActive,
    width,
    height,
    canvasRef,
    tilingPreviewCanvasRef,
    isDrawingRef,
    tilingPreviewLoopRafRef,
    tilingPreviewRefreshRafRef,
    tilingPreviewLastFrameMsRef,
    tilingPreviewOverBudgetStreakRef,
    tilingPreviewStrokeEndOnlyRef,
    tilingPreviewLastDrawingRef,
    requestTilingPreviewRefreshRef,
    resolveGpuTilingPreviewEnabled,
    compositeAndRender,
  });
  const exportGpuLayerImageData = useCallback(
    async (layerId: string): Promise<ImageData | null> => {
      const gpuRenderer = gpuRendererRef.current;
      if (!gpuRenderer || !gpuDisplayActive) return null;
      return gpuRenderer.readbackLayerExport({
        layerId,
        chunkSize: 2048,
      });
    },
    [gpuDisplayActive]
  );
  const exportGpuFlattenedImageData = useCallback(async (): Promise<ImageData | null> => {
    const gpuRenderer = gpuRendererRef.current;
    if (!gpuRenderer || !gpuDisplayActive) return null;
    return gpuRenderer.readbackFlattenedExport({
      layers: getVisibleGpuRenderableLayers(),
      chunkSize: 2048,
    });
  }, [getVisibleGpuRenderableLayers, gpuDisplayActive]);
  useGlobalExports({
    layerRendererRef,
    compositeAndRender,
    fillActiveLayer,
    handleClearSelection,
    handleUndo: handleUndoWithTransform,
    handleRedo: handleRedoWithTransform,
    jumpToHistoryIndex,
    handleClearLayer,
    handleDuplicateLayer,
    handleCopyImage: handleCopyActiveLayerImage,
    handlePreviewLayerBlendMode,
    handleClearLayerBlendModePreview,
    handleSetLayerOpacity,
    handleSetLayerBlendMode,
    handleRemoveLayer,
    handleRemoveLayers,
    handleMergeSelectedLayers: (ids?: string[]) => {
      const selectedIds =
        ids && ids.length > 0 ? ids : useDocumentStore.getState().selectedLayerIds;
      return handleMergeSelectedLayers(selectedIds);
    },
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
    getStrokeFinalizeDebugSnapshot,
    markGpuLayerDirty: markLayerDirty,
    getLayerRevision,
    exportGpuLayerImageData,
    exportGpuFlattenedImageData,
    syncGpuLayerToCpu,
    syncAllGpuLayersToCpu: syncAllPendingGpuLayersToCpu,
    startStrokeCapture,
    stopStrokeCapture,
    getLastStrokeCapture,
    replayStrokeCapture,
    downloadStrokeCapture,
  });
  // Initialize document and layer renderer
  useEffect(() => {
    // Initialize document if no layers exist
    if (layers.length === 0) {
      initDocument({ width, height, dpi: 72 });
    }
  }, [layers.length, initDocument, width, height]);
  // Initialize layer renderer and sync with document layers
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Create or update layer renderer
    if (!layerRendererRef.current) {
      layerRendererRef.current = new LayerRenderer(width, height);
    } else {
      const renderer = layerRendererRef.current;
      const compositeCanvas = renderer.getCompositeCanvas();
      if (compositeCanvas.width !== width || compositeCanvas.height !== height) {
        renderer.resize(width, height);
      }
    }
    const renderer = layerRendererRef.current;
    // Sync layers from document store
    const existingIds = new Set(renderer.getLayerIds());
    const documentIds = new Set(layers.map((l) => l.id));
    // Remove layers that no longer exist
    for (const id of existingIds) {
      if (!documentIds.has(id)) {
        renderer.removeLayer(id);
      }
    }
    // Add or update layers
    for (const layer of layers) {
      if (!existingIds.has(layer.id)) {
        // Create new layer
        renderer.createLayer(layer.id, {
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          fillColor: layer.isBackground ? backgroundFillColor : undefined,
          isBackground: layer.isBackground,
        });
        // Generate initial thumbnail for new layers
        updateThumbnail(layer.id);
        // Save initial state to history for new layers
        // Use pushAddLayer to record layer creation for undo
        if (consumePendingHistoryLayerAdd(layer.id)) {
          const layerIndex = layers.findIndex((l) => l.id === layer.id);
          pushAddLayer(layer.id, layer, layerIndex);
        }
      } else {
        // Update existing layer properties
        renderer.updateLayer(layer.id, {
          visible: layer.visible,
          opacity: layer.opacity,
          blendMode: layer.blendMode,
          isBackground: layer.isBackground,
        });
      }
    }
    // Update layer order
    renderer.setLayerOrder(layers.map((l) => l.id));
    // Initial composite render
    compositeAndRender();
    // Mark history as initialized after first layer is added
    if (activeLayerId && !historyInitializedRef.current) {
      historyInitializedRef.current = true;
    }
  }, [
    layers,
    width,
    height,
    activeLayerId,
    compositeAndRender,
    pushAddLayer,
    updateThumbnail,
    backgroundFillColor,
    consumePendingHistoryLayerAdd,
  ]);
  // Re-composite when layer visibility/opacity changes
  useEffect(() => {
    compositeAndRender();
  }, [layers, compositeAndRender]);
  // Re-render when GPU display mode toggles
  useEffect(() => {
    compositeAndRender();
  }, [gpuDisplayActive, compositeAndRender]);
  // 鼠标滚轮缩放
  const handleWheel = useCallback(
    (e: WheelEvent) => {
      e.preventDefault();
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const centerX = e.clientX - rect.left;
      const centerY = e.clientY - rect.top;
      if (e.deltaY < 0) {
        zoomIn(centerX, centerY);
      } else {
        zoomOut(centerX, centerY);
      }
    },
    [zoomIn, zoomOut]
  );
  // 使用 passive: false 注册 wheel 事件，以便 preventDefault() 正常工作
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [handleWheel]);
  const { getBrushConfig, splineLiveBrushSyncToken } = useCanvasBrushConfig({
    activeLayerId,
    layers,
    currentTool,
    eraserBackgroundMode,
    brushColor,
    backgroundFillColor,
    backgroundColor,
    currentSize,
    brushFlow,
    brushOpacity,
    brushHardness,
    brushMaskType,
    brushSpacing,
    brushRoundness,
    brushAngle,
    pressureSizeEnabled,
    pressureFlowEnabled,
    pressureOpacityEnabled,
    globalPressureLut,
    maxBrushSpeedPxPerMs,
    brushSpeedSmoothingSamples,
    pressureInputGuaranteesDab,
    toolSmoothingMode,
    pressureCurve,
    brushTexture,
    shapeDynamicsEnabled,
    shapeDynamics,
    scatterEnabled,
    scatter,
    colorDynamicsEnabled,
    colorDynamics,
    wetEdgeEnabled,
    wetEdge,
    buildupEnabled,
    transferEnabled,
    transfer,
    textureEnabled,
    textureSettings,
    noiseEnabled,
    dualBrushEnabled,
    dualBrush,
    tilingEnabled,
    gpuDisplayActive,
    gpuSelectionPipelineV2Enabled,
    hasSelection,
    selectionMask,
    selectionMaskPending,
  });
  const {
    finishCurrentStroke,
    initializeBrushStroke,
    abortCurrentStroke,
    renderSyntheticStrokePreview,
    applySyntheticStroke,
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
  useEffect(() => {
    const prevTool = previousLineToolRef.current;
    if (isLineTool(prevTool) && !isLineTool(currentTool) && isDrawingRef.current) {
      void finishCurrentStroke();
    }
    previousLineToolRef.current = currentTool;
  }, [currentTool, finishCurrentStroke]);
  // Alt eyedropper switching - must be after finishCurrentStroke to avoid TDZ
  useAltEyedropper(previousToolRef, finishCurrentStroke);
  const isTemporaryAltEyedropperActive =
    currentTool === 'eyedropper' && previousToolRef.current !== null;
  const {
    overlay: strokeSplineOverlay,
    canLocalUndo: canUndoLastStrokeSplineSession,
    canLocalRedo: canRedoLastStrokeSplineSession,
    hoverHandle: strokeSplineHoverHandle,
    startSessionFromCapture: startLastStrokeSplineSession,
    undoLocal: undoLastStrokeSplineSession,
    redoLocal: redoLastStrokeSplineSession,
    isEditingActive: isLastStrokeSplineEditingActive,
  } = useCanvasSplineSession({
    activeLayerId,
    currentTool,
    abortCurrentStroke,
    renderSyntheticStrokePreview,
    applySyntheticStroke,
    onApplyFailed: (error) => {
      console.warn('[SplineStroke] apply failed', error);
      pushToast(t('splineStroke.toast.applyFailed'), {
        variant: 'error',
      });
    },
    displayScale,
    offsetX,
    offsetY,
    commitLabel: t('splineStroke.action.commit'),
    cancelLabel: t('splineStroke.action.cancel'),
    closedLabel: t('splineStroke.action.closed'),
    circleLabel: t('splineStroke.action.circle'),
    suspendAutoCommitForTemporaryEyedropper: isTemporaryAltEyedropperActive,
    brushConfigCommitRevision,
    liveBrushSyncToken: splineLiveBrushSyncToken,
    getBrushConfig,
  });
  useEffect(() => {
    localUndoRef.current = () => {
      if (isLastStrokeSplineEditingActive() && canUndoLastStrokeSplineSession) {
        return undoLastStrokeSplineSession();
      }
      if (!freeTransform.isActive) return false;
      return freeTransform.handleLocalUndo();
    };
    localRedoRef.current = () => {
      if (isLastStrokeSplineEditingActive() && canRedoLastStrokeSplineSession) {
        return redoLastStrokeSplineSession();
      }
      if (!freeTransform.isActive) return false;
      return freeTransform.handleLocalRedo();
    };
  }, [
    canRedoLastStrokeSplineSession,
    canUndoLastStrokeSplineSession,
    freeTransform,
    isLastStrokeSplineEditingActive,
    redoLastStrokeSplineSession,
    undoLastStrokeSplineSession,
  ]);
  const { spacePressed } = useKeyboardShortcuts({
    currentTool,
    currentSize,
    setTool,
    setCurrentSize,
    handleUndo: handleUndoWithTransform,
    handleRedo: handleRedoWithTransform,
    selectAll,
    deselectAll,
    cancelSelection,
    width,
    height,
    setIsPanning,
    panStartRef,
    onBeforeSelectionMutation,
    handleDuplicateActiveLayer,
    handleCopyImage: handleCopyActiveLayerImage,
    handleCreateLayer: () => {
      const doc = useDocumentStore.getState();
      doc.addLayer({
        name: getNextAutoLayerName(doc.layers, t('layerPanel.defaultLayerName')),
        type: 'raster',
      });
    },
    handleMergeSelectedLayers: () => {
      const selectedIds = useDocumentStore.getState().selectedLayerIds;
      handleMergeSelectedLayers(selectedIds);
    },
    handleMergeAllLayers,
    handleOpenCurvesPanel: () => {
      openPanel('curves-panel');
    },
    handleToggleHistoryPanel: () => {
      togglePanel('history-panel');
    },
    handleOpenFreeTransform: () => {
      openFreeTransformRef.current();
    },
  });
  useCanvasImportIngress({
    canvasRef,
    width,
    height,
    handleImportImageFiles,
    handlePasteImageAsNewLayer,
  });
  const cursorBrushTexture = useMemo(
    () =>
      brushTexture
        ? {
            cursorId: brushTexture.id,
            cursorPath: brushTexture.cursorPath,
            cursorBounds: brushTexture.cursorBounds,
            cursorPathLod0: brushTexture.cursorPathLod0,
            cursorPathLod1: brushTexture.cursorPathLod1,
            cursorPathLod2: brushTexture.cursorPathLod2,
            cursorComplexityLod0: brushTexture.cursorComplexityLod0,
            cursorComplexityLod1: brushTexture.cursorComplexityLod1,
            cursorComplexityLod2: brushTexture.cursorComplexityLod2,
          }
        : null,
    [brushTexture]
  );
  const { cursorStyle, showDomCursor, showEyedropperDomCursor, resolvedDomCursorPath } = useCursor({
    currentTool,
    currentSize,
    scale: displayScale,
    showCrosshair,
    spacePressed,
    isPanning,
    containerRef,
    brushCursorRef,
    eyedropperCursorRef,
    brushRoundness,
    brushAngle,
    brushTexture: cursorBrushTexture,
    forceDomCursor: forceDomCursorDebug,
    canvasRef,
    transformHoverHandle: freeTransform.hoverHandle,
    transformModeLock: freeTransform.session?.modeLock ?? null,
    splineEditActive: isLastStrokeSplineEditingActive(),
    splineHoverHandle: strokeSplineHoverHandle,
  });
  const {
    clearGradientPreview,
    renderGradientPreview,
    renderGpuGradientPreview,
    clearGpuGradientPreview,
  } = useCanvasGradientRuntime({
    width,
    height,
    displayScale,
    gpuDisplayActive,
    gradientPreviewCanvasRef,
    layerRendererRef,
    gpuRendererRef,
    getVisibleGpuRenderableLayers,
    resolveGpuTilingPreviewEnabled,
    compositeAndRender,
  });
  useCanvasCurvesRuntime({
    activeLayerId,
    layers,
    width,
    height,
    selectionMask,
    layerRendererRef,
    gradientPreviewCanvasRef,
    gpuRendererRef,
    gpuCommitCoordinatorRef,
    gpuDisplayActive,
    gpuCurvesPathAvailable,
    enableGpuCurves: ENABLE_GPU_CURVES,
    onBeforeCanvasMutation,
    clearGradientPreview,
    compositeAndRender,
    markLayerDirty,
    updateThumbnail,
    getVisibleGpuRenderableLayers,
    resolveGpuTilingPreviewEnabled,
    trackPendingGpuCpuSyncTiles,
    schedulePendingGpuCpuSync,
    discardCapturedStrokeHistory,
    clearPendingGpuHistoryEntry,
  });
  const {
    handleGradientPointerDown,
    handleGradientPointerMove,
    handleGradientPointerUp,
    cancelGradientSession,
  } = useGradientTool({
    currentTool,
    activeLayerId,
    layers,
    width,
    height,
    layerRendererRef,
    applyGradientToActiveLayer,
    applyGpuGradientToActiveLayer: commitGradientGpu,
    useGpuGradientPath: gpuDisplayActive,
    renderGpuPreview: renderGpuGradientPreview,
    clearGpuPreview: clearGpuGradientPreview,
    renderPreview: renderGradientPreview,
    clearPreview: clearGradientPreview,
  });
  const {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleRawPointerIngressEvents,
  } = usePointerHandlers({
    containerRef,
    canvasRef,
    layerRendererRef,
    useGpuDisplay: gpuDisplayActive,
    sampleGpuPixelColor,
    currentTool,
    scale,
    spacePressed,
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
    handleSelectionPointerDown,
    handleSelectionPointerMove,
    handleSelectionPointerUp,
    handleMovePointerDown,
    handleMovePointerMove,
    handleMovePointerUp,
    handleGradientPointerDown,
    handleGradientPointerMove,
    handleGradientPointerUp,
    handleTransformPointerDown: (_canvasX, _canvasY, e) => {
      return freeTransform.handlePointerDown(
        { x: _canvasX, y: _canvasY },
        {
          pointerId: e.pointerId,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          detail: e.detail,
        }
      );
    },
    handleTransformPointerMove: (canvasX, canvasY) => {
      freeTransform.handlePointerMove({ x: canvasX, y: canvasY });
    },
    handleTransformPointerUp: (_canvasX, _canvasY, e) => {
      freeTransform.handlePointerUp(e.pointerId);
    },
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
  const cancelMainTouchPointerSession = useCallback(
    (touch: TouchGesturePoint) => {
      handlePointerCancel({
        nativeEvent: {
          pointerId: touch.pointerId,
          pointerType: 'touch',
          clientX: touch.clientX,
          clientY: touch.clientY,
          screenX: touch.clientX,
          screenY: touch.clientY,
          pressure: 0,
          tiltX: 0,
          tiltY: 0,
          twist: 0,
          button: 0,
          buttons: 0,
          isPrimary: false,
          isTrusted: true,
          type: 'pointercancel',
          getCoalescedEvents: () => [],
        } as unknown as PointerEvent,
      } as React.PointerEvent<HTMLDivElement>);
    },
    [handlePointerCancel]
  );
  const {
    handlePointerDown: handleTouchGesturePointerDown,
    handlePointerMove: handleTouchGesturePointerMove,
    handlePointerUp: handleTouchGesturePointerUp,
    handlePointerCancel: handleTouchGesturePointerCancel,
    handleLostPointerCapture: handleTouchGestureLostPointerCapture,
  } = useCanvasTouchGestures({
    containerRef,
    pan,
    setScale,
    cancelMainPointerSession: cancelMainTouchPointerSession,
  });
  useEffect(() => {
    rawPointerIngressHandlerRef.current = handleRawPointerIngressEvents;
    return () => {
      rawPointerIngressHandlerRef.current = null;
    };
  }, [handleRawPointerIngressEvents]);
  useEffect(() => {
    return () => {
      cancelGradientSession();
    };
  }, [cancelGradientSession]);
  const {
    brushQuickPanelOpen,
    brushQuickPanelAnchor,
    brushQuickPanelHovering,
    setBrushQuickPanelHovering,
    transformContextMenu,
    selectionContextMenu,
    transformContextMenuRef,
    closeBrushQuickPanel,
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
  } = useCanvasUiInteractions({
    freeTransform,
    isBrushQuickPanelTool,
    isSelectionContextMenuTool,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleTouchGesturePointerDown,
    handleTouchGesturePointerMove,
    handleTouchGesturePointerUp,
    handleTouchGesturePointerCancel,
    handleTouchGestureLostPointerCapture,
  });
  // 计算 viewport 变换样式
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
  // Calculate clip-path for checkerboard
  const x = offsetX;
  const y = offsetY;
  const w = width * displayScale;
  const h = height * displayScale;
  const clipPathKey = `polygon(${x}px ${y}px, ${x + w}px ${y}px, ${x + w}px ${y + h}px, ${x}px ${y + h}px)`;
  return (
    <CanvasSurface
      containerRef={containerRef}
      canvasRef={canvasRef}
      gpuCanvasRef={gpuCanvasRef}
      tilingPreviewCanvasRef={tilingPreviewCanvasRef}
      gradientPreviewCanvasRef={gradientPreviewCanvasRef}
      brushCursorRef={brushCursorRef}
      eyedropperCursorRef={eyedropperCursorRef}
      transformContextMenuRef={transformContextMenuRef}
      width={width}
      height={height}
      offsetX={offsetX}
      offsetY={offsetY}
      displayScale={displayScale}
      clipPathKey={clipPathKey}
      cursorStyle={cursorStyle}
      viewportStyle={viewportStyle}
      tilingCenterFrameStyle={tilingCenterFrameStyle}
      tilingPreviewActive={tilingPreviewActive}
      gpuDisplayActive={gpuDisplayActive}
      gpuCanvasDisplayWidth={gpuCanvasDisplayWidth}
      gpuCanvasDisplayHeight={gpuCanvasDisplayHeight}
      showGpuCanvas={showGpuCanvas}
      gpuTilingPreviewDisplayActive={gpuTilingPreviewDisplayActive}
      showDomCursor={showDomCursor}
      showEyedropperDomCursor={showEyedropperDomCursor}
      resolvedDomCursorPath={resolvedDomCursorPath}
      currentSize={currentSize}
      brushRoundness={brushRoundness}
      brushAngle={brushAngle}
      brushQuickPanelOpen={brushQuickPanelOpen}
      brushQuickPanelAnchor={brushQuickPanelAnchor}
      brushQuickPanelHovering={brushQuickPanelHovering}
      transformContextMenu={transformContextMenu}
      selectionContextMenu={selectionContextMenu}
      freeTransform={freeTransform}
      pendingSelectionAutoFillPreview={pendingSelectionAutoFillPreview}
      hasSelection={hasSelection}
      isSelectionMoving={isSelectionMoving}
      isCreatingSelection={isCreatingSelection}
      selectionMaskPending={selectionMaskPending}
      isSelectionContextMenuTool={isSelectionContextMenuTool}
      strokeSplineOverlay={strokeSplineOverlay}
      onCanvasPointerDown={handleCanvasPointerDown}
      onCanvasPointerMove={handleCanvasPointerMove}
      onCanvasPointerUp={handleCanvasPointerUp}
      onCanvasPointerCancel={handleCanvasPointerCancel}
      onCanvasLostPointerCapture={handleCanvasLostPointerCapture}
      onCanvasContextMenu={handleCanvasContextMenu}
      onCanvasDoubleClick={handleCanvasDoubleClick}
      onCloseBrushQuickPanel={closeBrushQuickPanel}
      onBrushQuickPanelHoveringChange={setBrushQuickPanelHovering}
      onCloseTransformContextMenu={closeTransformContextMenu}
      onCloseSelectionContextMenu={closeSelectionContextMenu}
      onRunTransformContextAction={runTransformContextAction}
      onSetTransformModeLock={freeTransform.setModeLock}
      t={t}
    />
  );
}
