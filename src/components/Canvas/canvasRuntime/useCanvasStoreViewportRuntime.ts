import { useEffect, useMemo, type RefObject } from 'react';
import { useToolStore } from '@/stores/tool';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { usePanelStore } from '@/stores/panel';
import { shouldZoomToFit, useViewportStore } from '@/stores/viewport';
import { useSettingsStore } from '@/stores/settings';
import { buildPressureCurveLut } from '@/utils/pressureCurve';
import { getDisplayScale } from '../canvasGeometry';

interface UseCanvasStoreViewportRuntimeParams {
  devicePixelRatio: number;
  containerRef: RefObject<HTMLDivElement | null>;
}

export function useCanvasStoreViewportRuntime({
  devicePixelRatio,
  containerRef,
}: UseCanvasStoreViewportRuntimeParams) {
  const {
    currentTool,
    brushRoundness,
    brushAngle,
    brushTexture,
    brushColor,
    eyedropperSampleSize,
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
    setTilingPreviewEnabled,
    setGpuTilingPreviewRuntimeSupport,
    brushConfigCommitRevision,
    eraserSize,
    brushSize,
  } = useToolStore();
  const currentSize = currentTool === 'eraser' ? eraserSize : brushSize;
  const isBrushQuickPanelTool = currentTool === 'brush' || currentTool === 'eraser';
  const isSelectionContextMenuTool = currentTool === 'select' || currentTool === 'lasso';
  const {
    brush: { renderMode, forceDomCursorDebug, splineHoldToEditDurationSec },
    general: {
      selectionAutoFillEnabled,
      selectionAutoFillOpacity,
      lassoResultMode,
      textureLassoTextureId,
      textureLassoSize,
      textureLassoJitter,
      textureLassoColorStroke,
      textureLassoOpacity,
      textureLassoConstrainToLasso,
    },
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
    metadata,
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
    metadata: s.metadata,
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
    zoomSkysphereFov,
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
    actualPixelsDisplayScale,
    clearPendingCenterOnNextLayout,
    containerRef,
    pendingCenteringCanvasHeight,
    pendingCenteringCanvasWidth,
    pendingCenteringMode,
    pendingCenteringRequestId,
    resetZoomToCenter,
    zoomToFit,
  ]);

  return {
    currentTool,
    brushRoundness,
    brushAngle,
    brushTexture,
    brushColor,
    eyedropperSampleSize,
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
    setTilingPreviewEnabled,
    setGpuTilingPreviewRuntimeSupport,
    brushConfigCommitRevision,
    currentSize,
    isBrushQuickPanelTool,
    isSelectionContextMenuTool,
    renderMode,
    forceDomCursorDebug,
    splineHoldToEditDurationSec,
    selectionAutoFillEnabled,
    selectionAutoFillOpacity,
    lassoResultMode,
    textureLassoTextureId,
    textureLassoSize,
    textureLassoJitter,
    textureLassoColorStroke,
    textureLassoOpacity,
    textureLassoConstrainToLasso,
    pressureCurvePoints,
    maxBrushSpeedPxPerMs,
    brushSpeedSmoothingSamples,
    pressureInputGuaranteesDab,
    globalPressureLut,
    width,
    height,
    metadata,
    activeLayerId,
    selectedLayerIds,
    setActiveLayer,
    layers,
    initDocument,
    backgroundFillColor,
    consumePendingHistoryLayerAdd,
    pushAddLayer,
    openPanel,
    togglePanel,
    isPanning,
    scale,
    setScale,
    setIsPanning,
    pan,
    zoomIn,
    zoomOut,
    zoomSkysphereFov,
    offsetX,
    offsetY,
    displayScale,
  };
}
