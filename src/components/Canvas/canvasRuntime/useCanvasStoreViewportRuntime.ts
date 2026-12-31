import { isToneTool } from '@/utils/toneStroke';
import { useEffect, useMemo, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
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
  } = useToolStore(
    useShallow((s) => ({
      currentTool: s.currentTool,
      brushRoundness: s.brushRoundness,
      brushAngle: s.brushAngle,
      brushTexture: s.brushTexture,
      brushColor: s.brushColor,
      eyedropperSampleSize: s.eyedropperSampleSize,
      backgroundColor: s.backgroundColor,
      lineMode: s.lineMode,
      brushOpacity: s.brushOpacity,
      brushFlow: s.brushFlow,
      brushHardness: s.brushHardness,
      brushMaskType: s.brushMaskType,
      brushSpacing: s.brushSpacing,
      shapeDynamics: s.shapeDynamics,
      scatter: s.scatter,
      colorDynamics: s.colorDynamics,
      transfer: s.transfer,
      wetEdge: s.wetEdge,
      wetEdgeEnabled: s.wetEdgeEnabled,
      buildupEnabled: s.buildupEnabled,
      shapeDynamicsEnabled: s.shapeDynamicsEnabled,
      scatterEnabled: s.scatterEnabled,
      colorDynamicsEnabled: s.colorDynamicsEnabled,
      transferEnabled: s.transferEnabled,
      textureEnabled: s.textureEnabled,
      textureSettings: s.textureSettings,
      noiseEnabled: s.noiseEnabled,
      dualBrush: s.dualBrush,
      dualBrushEnabled: s.dualBrushEnabled,
      setTool: s.setTool,
      setCurrentSize: s.setCurrentSize,
      setBrushColor: s.setBrushColor,
      pressureCurve: s.pressureCurve,
      pressureFlowEnabled: s.pressureFlowEnabled,
      pressureOpacityEnabled: s.pressureOpacityEnabled,
      pressureSizeEnabled: s.pressureSizeEnabled,
      toolSmoothingMode: s.toolSmoothingMode,
      tilingEnabled: s.tilingEnabled,
      tilingPreviewEnabled: s.tilingPreviewEnabled,
      eraserBackgroundMode: s.eraserBackgroundMode,
      setTilingPreviewEnabled: s.setTilingPreviewEnabled,
      setGpuTilingPreviewRuntimeSupport: s.setGpuTilingPreviewRuntimeSupport,
      brushConfigCommitRevision: s.brushConfigCommitRevision,
      eraserSize: s.eraserSize,
      brushSize: s.brushSize,
    }))
  );
  const currentSize = currentTool === 'eraser' ? eraserSize : brushSize;
  const isBrushQuickPanelTool =
    currentTool === 'brush' || currentTool === 'eraser' || isToneTool(currentTool);
  const isSelectionContextMenuTool = currentTool === 'select' || currentTool === 'lasso';
  const {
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
  } = useSettingsStore(
    useShallow((s) => ({
      renderMode: s.brush.renderMode,
      forceDomCursorDebug: s.brush.forceDomCursorDebug,
      splineHoldToEditDurationSec: s.brush.splineHoldToEditDurationSec,
      selectionAutoFillEnabled: s.general.selectionAutoFillEnabled,
      selectionAutoFillOpacity: s.general.selectionAutoFillOpacity,
      lassoResultMode: s.general.lassoResultMode,
      textureLassoTextureId: s.general.textureLassoTextureId,
      textureLassoSize: s.general.textureLassoSize,
      textureLassoJitter: s.general.textureLassoJitter,
      textureLassoColorStroke: s.general.textureLassoColorStroke,
      textureLassoOpacity: s.general.textureLassoOpacity,
      textureLassoConstrainToLasso: s.general.textureLassoConstrainToLasso,
      pressureCurvePoints: s.tablet.pressureCurvePoints,
      maxBrushSpeedPxPerMs: s.tablet.maxBrushSpeedPxPerMs,
      brushSpeedSmoothingSamples: s.tablet.brushSpeedSmoothingSamples,
      pressureInputGuaranteesDab: s.tablet.pressureInputGuaranteesDab,
    }))
  );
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
  } = useDocumentStore(
    useShallow((s) => ({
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
    }))
  );
  const pushAddLayer = useHistoryStore((s) => s.pushAddLayer);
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
  } = useViewportStore(
    useShallow((s) => ({
      isPanning: s.isPanning,
      scale: s.scale,
      setScale: s.setScale,
      setIsPanning: s.setIsPanning,
      pan: s.pan,
      zoomIn: s.zoomIn,
      zoomOut: s.zoomOut,
      zoomSkysphereFov: s.zoomSkysphereFov,
      zoomToFit: s.zoomToFit,
      offsetX: s.offsetX,
      offsetY: s.offsetY,
      pendingCenteringRequestId: s.pendingCenteringRequestId,
      pendingCenteringCanvasWidth: s.pendingCenteringCanvasWidth,
      pendingCenteringCanvasHeight: s.pendingCenteringCanvasHeight,
      pendingCenteringMode: s.pendingCenteringMode,
      resetZoomToCenter: s.resetZoomToCenter,
      clearPendingCenterOnNextLayout: s.clearPendingCenterOnNextLayout,
    }))
  );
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
