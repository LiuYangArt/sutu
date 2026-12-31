import { useCallback, useMemo } from 'react';
import type { DocumentKind, Layer } from '@/stores/document';
import type { SkysphereCamera } from '@/stores/viewport';
import type { ToolType } from '@/stores/tool';
import { createToneStroke, isToneTool, oppositeToneTool } from '@/utils/toneStroke';
import { LOCKED_NOISE_SETTINGS, useToolStore } from '@/stores/tool';
import { useSelectionStore } from '@/stores/selection';
import type { BrushRenderConfig } from '../useBrushRenderer';

interface UseCanvasBrushConfigParams {
  activeLayerId: string | null;
  layers: Layer[];
  currentTool: ToolType;
  eraserBackgroundMode: 'background-color' | 'transparent';
  brushColor: string;
  backgroundFillColor: string;
  backgroundColor: string;
  currentSize: number;
  brushFlow: number;
  brushOpacity: number;
  brushHardness: number;
  brushMaskType: BrushRenderConfig['maskType'];
  brushSpacing: number;
  brushRoundness: number;
  brushAngle: number;
  pressureSizeEnabled: boolean;
  pressureFlowEnabled: boolean;
  pressureOpacityEnabled: boolean;
  globalPressureLut: Float32Array;
  maxBrushSpeedPxPerMs: number;
  brushSpeedSmoothingSamples: number;
  pressureInputGuaranteesDab: boolean;
  toolSmoothingMode: BrushRenderConfig['toolSmoothingMode'];
  pressureCurve: BrushRenderConfig['pressureCurve'];
  brushTexture: BrushRenderConfig['texture'];
  shapeDynamicsEnabled: boolean;
  shapeDynamics: BrushRenderConfig['shapeDynamics'];
  scatterEnabled: boolean;
  scatter: BrushRenderConfig['scatter'];
  colorDynamicsEnabled: boolean;
  colorDynamics: BrushRenderConfig['colorDynamics'];
  wetEdgeEnabled: boolean;
  wetEdge: number;
  buildupEnabled: boolean;
  transferEnabled: boolean;
  transfer: BrushRenderConfig['transfer'];
  textureEnabled: boolean;
  textureSettings: BrushRenderConfig['textureSettings'];
  noiseEnabled: boolean;
  dualBrushEnabled: boolean;
  dualBrush: BrushRenderConfig['dualBrush'];
  tilingEnabled: boolean;
  documentKind: DocumentKind;
  skysphereViewMode: 'plane' | 'sphere';
  skysphereCamera: SkysphereCamera;
  gpuDisplayActive: boolean;
  gpuSelectionPipelineV2Enabled: boolean;
  displayScale: number;
}

interface UseCanvasBrushConfigResult {
  getBrushConfig: () => BrushRenderConfig;
  splineLiveBrushSyncToken: string;
}

export function useCanvasBrushConfig({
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
  documentKind,
  skysphereViewMode,
  skysphereCamera,
  gpuDisplayActive,
  gpuSelectionPipelineV2Enabled,
  displayScale,
}: UseCanvasBrushConfigParams): UseCanvasBrushConfigResult {
  const getBrushConfig = useCallback((): BrushRenderConfig => {
    const activeLayer = activeLayerId ? layers.find((layer) => layer.id === activeLayerId) : null;
    const isBackgroundLayer = activeLayer?.isBackground === true;
    const isEraser = currentTool === 'eraser';
    const shouldPaintBackgroundColor =
      isEraser && isBackgroundLayer && eraserBackgroundMode === 'background-color';
    let strokeCompositeMode: BrushRenderConfig['strokeCompositeMode'] = 'paint';
    const tone = isToneTool(currentTool);
    if (tone) {
      const { toneSettings, toneInverted } = useToolStore.getState();
      strokeCompositeMode = createToneStroke(
        toneInverted ? oppositeToneTool(currentTool) : currentTool,
        toneSettings
      );
    }
    let strokeColor = brushColor;
    if (isEraser) {
      strokeCompositeMode = shouldPaintBackgroundColor ? 'paint' : 'erase';
      strokeColor = shouldPaintBackgroundColor ? backgroundFillColor : brushColor;
    }
    const skysphereProjection =
      documentKind === 'skysphere' && skysphereViewMode === 'sphere'
        ? {
            angles: { ...skysphereCamera },
            documentWidth: 0,
            documentHeight: 0,
            surfaceWidth: 0,
            surfaceHeight: 0,
          }
        : undefined;

    const liveSelection = useSelectionStore.getState();

    return {
      size: currentSize,
      flow: tone ? (buildupEnabled ? 0.12 : 1) : brushFlow,
      opacity: tone ? 1 : brushOpacity,
      hardness: brushHardness,
      maskType: brushMaskType,
      spacing: brushSpacing,
      roundness: brushRoundness,
      angle: brushAngle,
      color: strokeColor,
      backgroundColor,
      pressureSizeEnabled,
      pressureFlowEnabled: !tone && pressureFlowEnabled,
      pressureOpacityEnabled,
      globalPressureLut,
      maxBrushSpeedPxPerMs,
      brushSpeedSmoothingSamples,
      pressureInputGuaranteesDab,
      toolSmoothingMode,
      toolSmoothingCanvasUnitsPerScreenPx: 1 / Math.max(1e-6, displayScale),
      pressureCurve,
      texture: brushTexture,
      shapeDynamicsEnabled,
      shapeDynamics,
      scatterEnabled,
      scatter,
      colorDynamicsEnabled: !tone && colorDynamicsEnabled,
      colorDynamics,
      wetEdgeEnabled,
      wetEdge,
      buildupEnabled,
      transferEnabled,
      transfer,
      textureEnabled,
      textureSettings,
      noiseEnabled,
      noiseSize: LOCKED_NOISE_SETTINGS.size,
      noiseSizeJitter: LOCKED_NOISE_SETTINGS.sizeJitter,
      noiseDensityJitter: LOCKED_NOISE_SETTINGS.densityJitter,
      dualBrushEnabled,
      dualBrush,
      tilingEnabled,
      canvasWrapMode: documentKind === 'skysphere' ? 'panoramaX' : 'tileXY',
      surfaceMode:
        documentKind === 'skysphere' && skysphereViewMode === 'sphere' ? 'skysphere3d' : 'plane',
      skysphereProjection,
      strokeCompositeMode,
      selectionHandledByGpu:
        gpuDisplayActive &&
        gpuSelectionPipelineV2Enabled &&
        !liveSelection.selectionMaskPending &&
        (!liveSelection.hasSelection || !!liveSelection.selectionMask),
    };
  }, [
    currentSize,
    brushFlow,
    brushOpacity,
    brushHardness,
    brushMaskType,
    brushSpacing,
    brushRoundness,
    brushAngle,
    brushColor,
    backgroundFillColor,
    backgroundColor,
    currentTool,
    eraserBackgroundMode,
    activeLayerId,
    layers,
    pressureSizeEnabled,
    pressureFlowEnabled,
    pressureOpacityEnabled,
    globalPressureLut,
    maxBrushSpeedPxPerMs,
    brushSpeedSmoothingSamples,
    pressureInputGuaranteesDab,
    toolSmoothingMode,
    displayScale,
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
    documentKind,
    skysphereViewMode,
    skysphereCamera,
    gpuDisplayActive,
    gpuSelectionPipelineV2Enabled,
  ]);

  const splineLiveBrushSyncToken = useMemo(
    () =>
      JSON.stringify({
        size: currentSize,
        flow: brushFlow,
        opacity: brushOpacity,
        color: brushColor,
        tool: currentTool,
        eraserMode: eraserBackgroundMode,
        bgFill: backgroundFillColor,
      }),
    [
      currentSize,
      brushFlow,
      brushOpacity,
      brushColor,
      currentTool,
      eraserBackgroundMode,
      backgroundFillColor,
    ]
  );

  return { getBrushConfig, splineLiveBrushSyncToken };
}
