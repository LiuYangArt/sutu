import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { LOCKED_NOISE_SETTINGS, useToolStore } from '@/stores/tool';
import { useDocumentStore } from '@/stores/document';
import { clearPointBuffer, useTabletStore } from '@/stores/tablet';
import { useViewportStore } from '@/stores/viewport';
import type {
  StrokeCaptureController,
  StrokeCaptureData,
  StrokeReplayOptions,
} from '@/test/StrokeCapture';
import { isNativeTabletStreamingBackend } from '../inputUtils';

interface UseCanvasStrokeCaptureParams {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
}

export function useCanvasStrokeCapture({ canvasRef, containerRef }: UseCanvasStrokeCaptureParams) {
  const strokeCaptureRef = useRef<StrokeCaptureController | null>(null);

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
            const point = tablet.currentPoint;
            if (!point) return null;
            return {
              pressure: point.pressure,
              tiltX: point.tilt_x,
              tiltY: point.tilt_y,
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
      clearPointBuffer();
    };
  }, [canvasRef, containerRef]);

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

  return {
    startStrokeCapture,
    stopStrokeCapture,
    getLastStrokeCapture,
    replayStrokeCapture,
    downloadStrokeCapture,
  };
}
