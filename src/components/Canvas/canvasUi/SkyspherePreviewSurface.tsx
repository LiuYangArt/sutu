import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useViewportStore } from '@/stores/viewport';
import { renderSkyspherePreview, type SkyspherePreviewAngles } from './skyspherePreview';
import { SkysphereMeshPreviewRenderer } from './skysphereMeshPreview';

type SkyspherePreviewBackend = 'gpu' | 'fallback';

interface SkyspherePreviewSurfaceProps {
  canvasRef: React.RefObject<HTMLCanvasElement>;
  gpuCanvasRef: React.RefObject<HTMLCanvasElement>;
  getGpuPanoramaTexture?: () => GPUTexture | null;
  width: number;
  height: number;
  showGpuCanvas: boolean;
  onRequestFrame: () => void;
  isDrawingRef: React.MutableRefObject<boolean>;
}

export function SkyspherePreviewSurface({
  canvasRef,
  gpuCanvasRef,
  getGpuPanoramaTexture,
  width,
  height,
  showGpuCanvas,
  onRequestFrame,
  isDrawingRef,
}: SkyspherePreviewSurfaceProps) {
  const gpuPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<SkysphereMeshPreviewRenderer | null>(null);
  const skysphereCamera = useViewportStore((s) => s.skysphereCamera);
  const anglesRef = useRef<SkyspherePreviewAngles>(skysphereCamera);
  const gpuFailedRef = useRef(false);
  const drawSequenceRef = useRef(0);
  const previewRefreshPendingRef = useRef(false);
  const [backend, setBackend] = useState<SkyspherePreviewBackend>('gpu');

  useEffect(() => {
    anglesRef.current = skysphereCamera;
  }, [skysphereCamera]);

  const drawFallbackPreview = useCallback(
    (source: HTMLCanvasElement) => {
      const target = fallbackCanvasRef.current;
      if (!target) return;
      renderSkyspherePreview({
        source,
        target,
        documentWidth: width,
        documentHeight: height,
        angles: anglesRef.current,
      });
      setBackend('fallback');
    },
    [height, width]
  );

  const drawPreview = useCallback(async () => {
    const panoramaTexture = showGpuCanvas ? (getGpuPanoramaTexture?.() ?? null) : null;
    // Never sample the 2D viewport-sized gpu-canvas as an equirectangular panorama;
    // in GPU mode prefer the dedicated offscreen panorama texture and fall back to main-canvas.
    const fallbackSource =
      showGpuCanvas && !getGpuPanoramaTexture ? gpuCanvasRef.current : canvasRef.current;
    const source = fallbackSource;
    if (!panoramaTexture && !source) return;

    if (!gpuFailedRef.current) {
      const target = gpuPreviewCanvasRef.current;
      if (!target) return;
      const drawSequence = (drawSequenceRef.current += 1);
      try {
        let renderer = rendererRef.current;
        if (!renderer) {
          renderer = await SkysphereMeshPreviewRenderer.create(target);
          if (drawSequence !== drawSequenceRef.current) {
            renderer.destroy();
            return;
          }
          rendererRef.current = renderer;
        }
        renderer.render({
          source: panoramaTexture ? null : source,
          sourceTexture: panoramaTexture,
          documentWidth: width,
          documentHeight: height,
          angles: anglesRef.current,
        });
        setBackend('gpu');
        return;
      } catch (error) {
        gpuFailedRef.current = true;
        rendererRef.current?.destroy();
        rendererRef.current = null;
        console.warn(
          '[SkyspherePreviewSurface] GPU mesh preview failed; using CPU fallback.',
          error
        );
      }
    }

    if (source) {
      drawFallbackPreview(source);
    }
  }, [
    canvasRef,
    drawFallbackPreview,
    getGpuPanoramaTexture,
    gpuCanvasRef,
    height,
    showGpuCanvas,
    width,
  ]);

  const requestAndDrawPreview = useCallback(() => {
    if (previewRefreshPendingRef.current) return;
    previewRefreshPendingRef.current = true;
    onRequestFrame();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        previewRefreshPendingRef.current = false;
        void drawPreview();
      });
    });
  }, [drawPreview, onRequestFrame]);

  useEffect(() => {
    requestAndDrawPreview();
  }, [requestAndDrawPreview, skysphereCamera]);

  useEffect(() => {
    let rafId: number | null = null;
    const tick = () => {
      if (isDrawingRef.current) {
        requestAndDrawPreview();
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
    };
  }, [isDrawingRef, requestAndDrawPreview]);

  useEffect(
    () => () => {
      rendererRef.current?.destroy();
      rendererRef.current = null;
    },
    []
  );

  return (
    <div
      className="skysphere-preview-surface"
      data-testid="skysphere-preview-surface"
      style={{ width, height }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <canvas
        ref={gpuPreviewCanvasRef}
        width={width}
        height={height}
        className={`skysphere-preview-canvas ${
          backend === 'gpu' ? '' : 'skysphere-preview-canvas--hidden'
        }`}
        data-testid="skysphere-preview-canvas"
      />
      <canvas
        ref={fallbackCanvasRef}
        width={width}
        height={height}
        className={`skysphere-preview-canvas ${
          backend === 'fallback' ? '' : 'skysphere-preview-canvas--hidden'
        }`}
        data-testid="skysphere-preview-fallback-canvas"
      />
    </div>
  );
}
