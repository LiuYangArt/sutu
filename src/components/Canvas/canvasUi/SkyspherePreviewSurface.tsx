import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  clampSkyspherePitch,
  renderSkyspherePreview,
  type SkyspherePreviewAngles,
} from './skyspherePreview';
import { SkysphereMeshPreviewRenderer } from './skysphereMeshPreview';

const SKYSPHERE_DRAG_SENSITIVITY = 0.006;

type SkyspherePreviewBackend = 'gpu' | 'fallback';

interface SkyspherePreviewSurfaceProps {
  canvasRef: React.RefObject<HTMLCanvasElement>;
  gpuCanvasRef: React.RefObject<HTMLCanvasElement>;
  width: number;
  height: number;
  showGpuCanvas: boolean;
  onRequestFrame: () => void;
}

export function SkyspherePreviewSurface({
  canvasRef,
  gpuCanvasRef,
  width,
  height,
  showGpuCanvas,
  onRequestFrame,
}: SkyspherePreviewSurfaceProps) {
  const gpuPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<SkysphereMeshPreviewRenderer | null>(null);
  const anglesRef = useRef<SkyspherePreviewAngles>({ yaw: 0, pitch: 0 });
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const gpuFailedRef = useRef(false);
  const drawSequenceRef = useRef(0);
  const [backend, setBackend] = useState<SkyspherePreviewBackend>('gpu');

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
    const source = showGpuCanvas ? gpuCanvasRef.current : canvasRef.current;
    if (!source) return;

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
          source,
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

    drawFallbackPreview(source);
  }, [canvasRef, drawFallbackPreview, gpuCanvasRef, height, showGpuCanvas, width]);

  const requestAndDrawPreview = useCallback(() => {
    onRequestFrame();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void drawPreview();
      });
    });
  }, [drawPreview, onRequestFrame]);

  useEffect(() => {
    requestAndDrawPreview();
  }, [requestAndDrawPreview]);

  useEffect(
    () => () => {
      rendererRef.current?.destroy();
      rendererRef.current = null;
    },
    []
  );

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 2) return;
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const deltaX = event.clientX - drag.x;
      const deltaY = event.clientY - drag.y;
      dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      anglesRef.current = {
        yaw: anglesRef.current.yaw + deltaX * SKYSPHERE_DRAG_SENSITIVITY,
        pitch: clampSkyspherePitch(anglesRef.current.pitch + deltaY * SKYSPHERE_DRAG_SENSITIVITY),
      };
      void drawPreview();
    },
    [drawPreview]
  );

  const endDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  return (
    <div
      className="skysphere-preview-surface"
      data-testid="skysphere-preview-surface"
      style={{ width, height }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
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
