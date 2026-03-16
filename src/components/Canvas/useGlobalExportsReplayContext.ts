import { useDocumentStore, type ResizeCanvasOptions } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import { useToolStore, type BrushMaskType, type PressureCurve, type ToolType } from '@/stores/tool';
import type { StrokeCaptureData } from '@/test/StrokeCapture';
import {
  parseDualBrushSettings,
  parseScatterSettings,
  parseTextureSettings,
} from './replayContextParsers';

const TOOL_TYPES = new Set<ToolType>([
  'brush',
  'eraser',
  'eyedropper',
  'gradient',
  'transform',
  'move',
  'select',
  'lasso',
  'zoom',
]);

const PRESSURE_CURVES = new Set<PressureCurve>(['linear', 'soft', 'hard', 'sCurve']);
const BRUSH_MASK_TYPES = new Set<BrushMaskType>(['gaussian']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asBrushMaskType(value: unknown): BrushMaskType | null {
  if (typeof value !== 'string') return null;
  if (!BRUSH_MASK_TYPES.has(value as BrushMaskType)) return null;
  return value as BrushMaskType;
}

function isCssColor(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  const rgb = /^rgba?\([^)]+\)$/i;
  return hex.test(s) || rgb.test(s);
}

async function waitOneFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

export async function applyStrokeCaptureReplayContext(args: {
  capture: StrokeCaptureData;
  handleResizeCanvas: (options: ResizeCanvasOptions) => void;
}): Promise<void> {
  const { capture, handleResizeCanvas } = args;
  const applied: string[] = [];
  const warnings: string[] = [];
  const metadata = capture.metadata;

  const targetWidth = asFiniteNumber(metadata.canvasWidth);
  const targetHeight = asFiniteNumber(metadata.canvasHeight);
  if (targetWidth !== null && targetHeight !== null && targetWidth > 0 && targetHeight > 0) {
    const doc = useDocumentStore.getState();
    const roundedWidth = Math.round(targetWidth);
    const roundedHeight = Math.round(targetHeight);
    if (doc.width !== targetWidth || doc.height !== targetHeight) {
      handleResizeCanvas({
        width: roundedWidth,
        height: roundedHeight,
        anchor: 'top-left',
        scaleContent: false,
        extensionColor: 'transparent',
        resampleMode: 'nearest',
      });
      await waitOneFrame();
    }
    applied.push(`canvas ${roundedWidth}x${roundedHeight}`);
  } else {
    warnings.push('capture metadata missing valid canvas size');
  }

  if (typeof metadata.activeLayerId === 'string' && metadata.activeLayerId.length > 0) {
    const doc = useDocumentStore.getState();
    const exists = doc.layers.some((layer) => layer.id === metadata.activeLayerId);
    if (exists) {
      doc.setActiveLayer(metadata.activeLayerId);
      applied.push(`activeLayer ${metadata.activeLayerId}`);
    } else {
      warnings.push(`capture activeLayerId not found: ${metadata.activeLayerId}`);
    }
  }

  {
    const doc = useDocumentStore.getState();
    if (!doc.activeLayerId) {
      const fallbackLayer = doc.layers.find((layer) => layer.visible) ?? doc.layers[0];
      if (fallbackLayer) {
        doc.setActiveLayer(fallbackLayer.id);
        applied.push(`activeLayer ${fallbackLayer.id}`);
      } else {
        warnings.push('document has no available layer for replay');
      }
    }
  }

  const viewport = useViewportStore.getState();
  const targetScale = asFiniteNumber(metadata.viewportScale);
  if (targetScale !== null && targetScale > 0) {
    viewport.setScale(targetScale);
    applied.push(`zoom ${targetScale.toFixed(3)}`);
  } else {
    warnings.push('capture metadata missing valid viewportScale');
  }

  const targetOffsetX = asFiniteNumber(metadata.viewportOffsetX);
  const targetOffsetY = asFiniteNumber(metadata.viewportOffsetY);
  if (targetOffsetX !== null && targetOffsetY !== null) {
    viewport.setOffset(targetOffsetX, targetOffsetY);
    applied.push(`offset (${targetOffsetX.toFixed(1)}, ${targetOffsetY.toFixed(1)})`);
  }

  const toolStore = useToolStore.getState();
  const toolMeta = isRecord(metadata.tool) ? metadata.tool : {};

  const capturedTool = toolMeta.currentTool;
  if (typeof capturedTool === 'string' && TOOL_TYPES.has(capturedTool as ToolType)) {
    toolStore.setTool(capturedTool as ToolType);
    applied.push(`tool ${capturedTool}`);
  } else {
    warnings.push('capture metadata missing valid tool.currentTool');
  }

  const brushColor = toolMeta.brushColor;
  if (isCssColor(brushColor)) {
    toolStore.setBrushColor(brushColor);
  }

  const brushSize = asFiniteNumber(toolMeta.brushSize);
  if (brushSize !== null && brushSize > 0) {
    toolStore.setCurrentSize(brushSize);
  }
  const brushFlow = asFiniteNumber(toolMeta.brushFlow);
  if (brushFlow !== null) {
    toolStore.setBrushFlow(brushFlow);
  }
  const brushOpacity = asFiniteNumber(toolMeta.brushOpacity);
  if (brushOpacity !== null) {
    toolStore.setBrushOpacity(brushOpacity);
  }
  const brushHardness = asFiniteNumber(toolMeta.brushHardness);
  if (brushHardness !== null) {
    toolStore.setBrushHardness(brushHardness);
  }
  const brushSpacing = asFiniteNumber(toolMeta.brushSpacing);
  if (brushSpacing !== null) {
    toolStore.setBrushSpacing(brushSpacing);
  }
  const brushRoundness = asFiniteNumber(toolMeta.brushRoundness);
  if (brushRoundness !== null) {
    toolStore.setBrushRoundness(brushRoundness);
  }
  const brushAngle = asFiniteNumber(toolMeta.brushAngle);
  if (brushAngle !== null) {
    toolStore.setBrushAngle(brushAngle);
  }
  const capturedMaskType =
    asBrushMaskType(toolMeta.brushMaskType) ?? asBrushMaskType(toolMeta.maskType);
  if (capturedMaskType) {
    toolStore.setBrushMaskType(capturedMaskType);
  }

  const pressureCurve = toolMeta.pressureCurve;
  if (typeof pressureCurve === 'string' && PRESSURE_CURVES.has(pressureCurve as PressureCurve)) {
    toolStore.setPressureCurve(pressureCurve as PressureCurve);
  }

  const pressureSizeEnabled = asBoolean(toolMeta.pressureSizeEnabled);
  const pressureFlowEnabled = asBoolean(toolMeta.pressureFlowEnabled);
  const pressureOpacityEnabled = asBoolean(toolMeta.pressureOpacityEnabled);
  useToolStore.setState((state) => ({
    pressureSizeEnabled:
      pressureSizeEnabled === null ? state.pressureSizeEnabled : pressureSizeEnabled,
    pressureFlowEnabled:
      pressureFlowEnabled === null ? state.pressureFlowEnabled : pressureFlowEnabled,
    pressureOpacityEnabled:
      pressureOpacityEnabled === null ? state.pressureOpacityEnabled : pressureOpacityEnabled,
  }));

  const scatterEnabled = asBoolean(toolMeta.scatterEnabled);
  if (scatterEnabled !== null) {
    toolStore.setScatterEnabled(scatterEnabled);
  }
  const scatterPatch = parseScatterSettings(toolMeta.scatter);
  if (scatterPatch) {
    toolStore.setScatter(scatterPatch as Parameters<typeof toolStore.setScatter>[0]);
  }

  const textureEnabled = asBoolean(toolMeta.textureEnabled);
  if (textureEnabled !== null) {
    toolStore.setTextureEnabled(textureEnabled);
  }
  const texturePatch = parseTextureSettings(toolMeta.textureSettings);
  if (texturePatch) {
    toolStore.setTextureSettings(
      texturePatch as Parameters<typeof toolStore.setTextureSettings>[0]
    );
  }

  const dualBrushEnabled = asBoolean(toolMeta.dualBrushEnabled);
  if (dualBrushEnabled !== null) {
    toolStore.setDualBrushEnabled(dualBrushEnabled);
  }
  const dualBrushPatch = parseDualBrushSettings(toolMeta.dualBrush);
  if (dualBrushPatch) {
    toolStore.setDualBrush(dualBrushPatch as Parameters<typeof toolStore.setDualBrush>[0]);
  }

  const wetEdgeEnabled = asBoolean(toolMeta.wetEdgeEnabled);
  if (wetEdgeEnabled !== null) {
    toolStore.setWetEdgeEnabled(wetEdgeEnabled);
  }
  const wetEdge = asFiniteNumber(toolMeta.wetEdge);
  if (wetEdge !== null) {
    toolStore.setWetEdge(wetEdge);
  }

  const noiseEnabled = asBoolean(toolMeta.noiseEnabled);
  if (noiseEnabled !== null) {
    toolStore.setNoiseEnabled(noiseEnabled);
  }
  if (isRecord(toolMeta.noiseSettings)) {
    const noiseSize = asFiniteNumber(toolMeta.noiseSettings.size);
    const noiseSizeJitter = asFiniteNumber(toolMeta.noiseSettings.sizeJitter);
    const noiseDensityJitter = asFiniteNumber(toolMeta.noiseSettings.densityJitter);
    toolStore.setNoiseSettings({
      ...(noiseSize !== null ? { size: noiseSize } : {}),
      ...(noiseSizeJitter !== null ? { sizeJitter: noiseSizeJitter } : {}),
      ...(noiseDensityJitter !== null ? { densityJitter: noiseDensityJitter } : {}),
    });
  }
  const buildupEnabled = asBoolean(toolMeta.buildupEnabled);
  if (buildupEnabled !== null) {
    toolStore.setBuildupEnabled(buildupEnabled);
  }

  if (applied.length > 0) {
    console.info('[StrokeCapture] replay context applied', applied);
  }
  if (warnings.length > 0) {
    console.warn('[StrokeCapture] replay context warnings', warnings);
  }
}
