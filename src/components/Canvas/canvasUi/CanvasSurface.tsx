import React, { useCallback, useEffect, useRef } from 'react';
import type { DocumentKind } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import { SelectionOverlay } from '../SelectionOverlay';
import { SelectionContextMenu } from '../SelectionContextMenu';
import { BrushQuickPanel } from '../BrushQuickPanel';
import { TransformOverlay } from '../TransformOverlay';
import {
  TRANSFORM_CONTEXT_MENU_ACTIONS,
  TRANSFORM_CONTEXT_MENU_MODES,
  type TransformContextMenuActionId,
} from './contextMenuConfig';
import { getTilingPreviewDisplaySize, type TilingPreviewLayout } from '../tilingPreview';
import {
  clampSkyspherePitch,
  renderSkyspherePreview,
  type SkyspherePreviewAngles,
} from './skyspherePreview';

interface MenuState {
  open: boolean;
  x: number;
  y: number;
}

interface FreeTransformSurfaceState {
  isActive: boolean;
  session: React.ComponentProps<typeof TransformOverlay>['session'];
  previewSelectionPaths: React.ComponentProps<typeof TransformOverlay>['previewSelectionPaths'];
}

interface CanvasSurfaceProps {
  containerRef: React.RefObject<HTMLDivElement>;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  gpuCanvasRef: React.RefObject<HTMLCanvasElement>;
  tilingPreviewCanvasRef: React.RefObject<HTMLCanvasElement>;
  gradientPreviewCanvasRef: React.RefObject<HTMLCanvasElement>;
  brushCursorRef: React.RefObject<HTMLDivElement>;
  eyedropperCursorRef: React.RefObject<HTMLDivElement>;
  transformContextMenuRef: React.RefObject<HTMLDivElement>;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  displayScale: number;
  clipPathKey: string;
  cursorStyle: React.CSSProperties['cursor'];
  viewportStyle: React.CSSProperties;
  tilingCenterFrameStyle: React.CSSProperties;
  tilingPreviewActive: boolean;
  gpuDisplayActive: boolean;
  gpuCanvasDisplayWidth: number;
  gpuCanvasDisplayHeight: number;
  showGpuCanvas: boolean;
  gpuTilingPreviewDisplayActive: boolean;
  tilingPreviewLayout: TilingPreviewLayout;
  documentKind: DocumentKind;
  onRequestSkyspherePreviewFrame: () => void;
  showDomCursor: boolean;
  showEyedropperDomCursor: boolean;
  resolvedDomCursorPath: string | null;
  currentSize: number;
  brushRoundness: number;
  brushAngle: number;
  brushQuickPanelOpen: boolean;
  brushQuickPanelAnchor: { x: number; y: number };
  brushQuickPanelHovering: boolean;
  transformContextMenu: MenuState;
  selectionContextMenu: MenuState;
  freeTransform: FreeTransformSurfaceState;
  pendingSelectionAutoFillPreview: React.ComponentProps<
    typeof SelectionOverlay
  >['latchedFillPreview'];
  hasSelection: boolean;
  isSelectionMoving: boolean;
  isCreatingSelection: boolean;
  selectionMaskPending: boolean;
  isSelectionContextMenuTool: boolean;
  strokeSplineOverlay?: React.ReactNode;
  onCanvasPointerDown: React.PointerEventHandler<HTMLDivElement>;
  onCanvasPointerMove: React.PointerEventHandler<HTMLDivElement>;
  onCanvasPointerUp: React.PointerEventHandler<HTMLDivElement>;
  onCanvasPointerCancel: React.PointerEventHandler<HTMLDivElement>;
  onCanvasLostPointerCapture: React.PointerEventHandler<HTMLDivElement>;
  onCanvasContextMenu: React.MouseEventHandler<HTMLDivElement>;
  onCanvasDoubleClick: React.MouseEventHandler<HTMLDivElement>;
  onCloseBrushQuickPanel: () => void;
  onBrushQuickPanelHoveringChange: (hovering: boolean) => void;
  onCloseTransformContextMenu: () => void;
  onCloseSelectionContextMenu: () => void;
  onRunTransformContextAction: (actionId: TransformContextMenuActionId) => void;
  onSetTransformModeLock: (mode: (typeof TRANSFORM_CONTEXT_MENU_MODES)[number]) => void;
  t: (key: string) => string;
}

export function CanvasSurface({
  containerRef,
  canvasRef,
  gpuCanvasRef,
  tilingPreviewCanvasRef,
  gradientPreviewCanvasRef,
  brushCursorRef,
  eyedropperCursorRef,
  transformContextMenuRef,
  width,
  height,
  offsetX,
  offsetY,
  displayScale,
  clipPathKey,
  cursorStyle,
  viewportStyle,
  tilingCenterFrameStyle,
  tilingPreviewActive,
  gpuDisplayActive,
  gpuCanvasDisplayWidth,
  gpuCanvasDisplayHeight,
  showGpuCanvas,
  gpuTilingPreviewDisplayActive,
  tilingPreviewLayout,
  documentKind,
  onRequestSkyspherePreviewFrame,
  showDomCursor,
  showEyedropperDomCursor,
  resolvedDomCursorPath,
  currentSize,
  brushRoundness,
  brushAngle,
  brushQuickPanelOpen,
  brushQuickPanelAnchor,
  brushQuickPanelHovering,
  transformContextMenu,
  selectionContextMenu,
  freeTransform,
  pendingSelectionAutoFillPreview,
  hasSelection,
  isSelectionMoving,
  isCreatingSelection,
  selectionMaskPending,
  isSelectionContextMenuTool,
  strokeSplineOverlay,
  onCanvasPointerDown,
  onCanvasPointerMove,
  onCanvasPointerUp,
  onCanvasPointerCancel,
  onCanvasLostPointerCapture,
  onCanvasContextMenu,
  onCanvasDoubleClick,
  onCloseBrushQuickPanel,
  onBrushQuickPanelHoveringChange,
  onCloseTransformContextMenu,
  onCloseSelectionContextMenu,
  onRunTransformContextAction,
  onSetTransformModeLock,
  t,
}: CanvasSurfaceProps) {
  const skysphereViewMode = useViewportStore((s) => s.skysphereViewMode);
  const setSkysphereViewMode = useViewportStore((s) => s.setSkysphereViewMode);
  const spherePreviewEnabled = documentKind === 'skysphere' && skysphereViewMode === 'sphere';
  const sphereCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sphereAnglesRef = useRef<SkyspherePreviewAngles>({ yaw: 0, pitch: 0 });
  const sphereDragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const tilingPreviewDisplaySize = getTilingPreviewDisplaySize({
    width,
    height,
    layout: tilingPreviewLayout,
  });
  const previewOffsetX =
    tilingPreviewLayout === 'panoramaX' ? -tilingPreviewDisplaySize.sidePreviewWidth : -width;
  const previewOffsetY = tilingPreviewLayout === 'panoramaX' ? 0 : -height;
  const renderableCanvasStyle: React.CSSProperties = {
    left: gpuTilingPreviewDisplayActive ? previewOffsetX : 0,
    top: gpuTilingPreviewDisplayActive ? previewOffsetY : 0,
    transform: gpuTilingPreviewDisplayActive
      ? `translate(${-previewOffsetX}px, ${-previewOffsetY}px)`
      : undefined,
  };

  const drawSpherePreview = useCallback(() => {
    if (!spherePreviewEnabled) return;
    const source = showGpuCanvas ? gpuCanvasRef.current : canvasRef.current;
    const target = sphereCanvasRef.current;
    if (!source || !target) return;
    renderSkyspherePreview({
      source,
      target,
      documentWidth: width,
      documentHeight: height,
      angles: sphereAnglesRef.current,
    });
  }, [canvasRef, gpuCanvasRef, height, showGpuCanvas, spherePreviewEnabled, width]);

  const requestAndDrawSpherePreview = useCallback(() => {
    if (!spherePreviewEnabled) return;
    onRequestSkyspherePreviewFrame();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => drawSpherePreview());
    });
  }, [drawSpherePreview, onRequestSkyspherePreviewFrame, spherePreviewEnabled]);

  useEffect(() => {
    if (documentKind !== 'skysphere') {
      setSkysphereViewMode('plane');
    }
  }, [documentKind, setSkysphereViewMode]);

  useEffect(() => {
    if (!spherePreviewEnabled) return;
    requestAndDrawSpherePreview();
  }, [requestAndDrawSpherePreview, spherePreviewEnabled]);

  const handleSpherePointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 2) return;
    sphereDragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }, []);

  const handleSpherePointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = sphereDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const deltaX = event.clientX - drag.x;
      const deltaY = event.clientY - drag.y;
      sphereDragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      sphereAnglesRef.current = {
        yaw: sphereAnglesRef.current.yaw + deltaX * 0.006,
        pitch: clampSkyspherePitch(sphereAnglesRef.current.pitch + deltaY * 0.006),
      };
      drawSpherePreview();
    },
    [drawSpherePreview]
  );

  const endSphereDrag = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = sphereDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    sphereDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  return (
    <div
      ref={containerRef}
      className="canvas-container"
      tabIndex={-1}
      onPointerDown={onCanvasPointerDown}
      onPointerMove={onCanvasPointerMove}
      onPointerUp={onCanvasPointerUp}
      onPointerCancel={onCanvasPointerCancel}
      onLostPointerCapture={onCanvasLostPointerCapture}
      onContextMenu={onCanvasContextMenu}
      onDoubleClick={onCanvasDoubleClick}
      style={{ cursor: cursorStyle }}
    >
      <div className="canvas-checkerboard" style={{ clipPath: clipPathKey }} />
      {!freeTransform.isActive ? (
        <SelectionOverlay
          scale={displayScale}
          offsetX={offsetX}
          offsetY={offsetY}
          latchedFillPreview={pendingSelectionAutoFillPreview}
        />
      ) : null}
      <TransformOverlay
        session={freeTransform.session}
        scale={displayScale}
        offsetX={offsetX}
        offsetY={offsetY}
        previewSelectionPaths={freeTransform.previewSelectionPaths}
      />
      {strokeSplineOverlay ?? null}
      <div
        className={`canvas-viewport ${spherePreviewEnabled ? 'canvas-viewport--sphere-preview' : ''}`}
        style={viewportStyle}
      >
        <canvas
          ref={tilingPreviewCanvasRef}
          width={tilingPreviewDisplaySize.width}
          height={tilingPreviewDisplaySize.height}
          className="tiling-preview-canvas"
          data-testid="tiling-preview-canvas"
          style={{
            display: tilingPreviewActive && !gpuDisplayActive ? 'block' : 'none',
            left: previewOffsetX,
            top: previewOffsetY,
          }}
        />
        <canvas
          ref={gpuCanvasRef}
          width={gpuCanvasDisplayWidth}
          height={gpuCanvasDisplayHeight}
          className="gpu-canvas"
          data-testid="gpu-canvas"
          style={{
            display: showGpuCanvas ? 'block' : 'none',
            left: gpuTilingPreviewDisplayActive ? previewOffsetX : 0,
            top: gpuTilingPreviewDisplayActive ? previewOffsetY : 0,
          }}
        />
        <canvas
          ref={canvasRef}
          width={width}
          height={height}
          className="main-canvas"
          data-testid="main-canvas"
          style={renderableCanvasStyle}
        />
        <canvas
          ref={gradientPreviewCanvasRef}
          width={width}
          height={height}
          className="gradient-preview-canvas"
          data-testid="gradient-preview-canvas"
          style={renderableCanvasStyle}
        />
        {spherePreviewEnabled ? (
          <canvas
            ref={sphereCanvasRef}
            className="skysphere-preview-canvas"
            data-testid="skysphere-preview-canvas"
            style={{ width, height }}
            onPointerDown={handleSpherePointerDown}
            onPointerMove={handleSpherePointerMove}
            onPointerUp={endSphereDrag}
            onPointerCancel={endSphereDrag}
            onLostPointerCapture={endSphereDrag}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          />
        ) : null}
        {tilingPreviewActive && !spherePreviewEnabled ? (
          <div
            className="tiling-center-frame"
            data-testid="tiling-center-frame"
            style={tilingCenterFrameStyle}
          />
        ) : null}
      </div>
      {showDomCursor && !brushQuickPanelHovering && (
        <div
          ref={brushCursorRef}
          className={`brush-cursor ${resolvedDomCursorPath ? 'brush-cursor--texture' : ''}`}
          style={{
            width: currentSize * displayScale,
            height: currentSize * displayScale * (brushRoundness / 100),
          }}
        >
          {resolvedDomCursorPath ? (
            <svg
              key={resolvedDomCursorPath.slice(0, 50)}
              width="100%"
              height="100%"
              viewBox="-0.5 -0.5 1 1"
              preserveAspectRatio="none"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                overflow: 'visible',
                transform: `rotate(${brushAngle}deg)`,
              }}
            >
              <path
                d={resolvedDomCursorPath}
                fill="none"
                stroke="rgba(255,255,255,0.9)"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={resolvedDomCursorPath}
                fill="none"
                stroke="rgba(0,0,0,0.8)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          ) : (
            <div
              className="brush-cursor__ellipse"
              style={{
                width: '100%',
                height: '100%',
                borderRadius: '50%',
                border: '1px solid var(--border-strong)',
                boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.5)',
                transform: `rotate(${brushAngle}deg)`,
              }}
            />
          )}
        </div>
      )}
      {showEyedropperDomCursor && !brushQuickPanelHovering && (
        <div
          ref={eyedropperCursorRef}
          className="eyedropper-cursor"
          style={{
            position: 'fixed',
            left: 0,
            top: 0,
            pointerEvents: 'none',
            zIndex: 'var(--z-overlay)',
            width: 24,
            height: 24,
          }}
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path
              d="m2 22 1-1h3l9-9"
              stroke="black"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m2 22 1-1h3l9-9"
              stroke="white"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M3 21v-3l9-9"
              stroke="black"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M3 21v-3l9-9"
              stroke="white"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"
              stroke="black"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z"
              fill="white"
              stroke="white"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}
      {transformContextMenu.open && freeTransform.isActive && (
        <div
          ref={transformContextMenuRef}
          className="layer-context-menu"
          style={{
            position: 'fixed',
            left: transformContextMenu.x,
            top: transformContextMenu.y,
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
          }}
        >
          {TRANSFORM_CONTEXT_MENU_MODES.map((mode) => {
            const isActive = freeTransform.session?.modeLock === mode;
            return (
              <button
                key={mode}
                type="button"
                className="context-menu-item"
                onClick={() => {
                  onSetTransformModeLock(mode);
                  onCloseTransformContextMenu();
                }}
                aria-current={isActive}
              >
                {t(`transform.mode.${mode}`)}
              </button>
            );
          })}
          <div
            aria-hidden="true"
            style={{ height: 1, margin: '4px 8px', background: 'rgba(255, 255, 255, 0.18)' }}
          />
          {TRANSFORM_CONTEXT_MENU_ACTIONS.map((action) => (
            <button
              key={action.id}
              type="button"
              className="context-menu-item"
              onClick={() => {
                onRunTransformContextAction(action.id);
              }}
            >
              {t(action.labelKey)}
            </button>
          ))}
        </div>
      )}
      <SelectionContextMenu
        open={selectionContextMenu.open && isSelectionContextMenuTool && !freeTransform.isActive}
        x={selectionContextMenu.x}
        y={selectionContextMenu.y}
        canFreeTransform={hasSelection}
        canDeselect={hasSelection}
        canCancel={hasSelection || isSelectionMoving || isCreatingSelection || selectionMaskPending}
        onClose={onCloseSelectionContextMenu}
      />
      <BrushQuickPanel
        isOpen={brushQuickPanelOpen}
        anchorX={brushQuickPanelAnchor.x}
        anchorY={brushQuickPanelAnchor.y}
        onRequestClose={onCloseBrushQuickPanel}
        onHoveringChange={onBrushQuickPanelHoveringChange}
      />
    </div>
  );
}
