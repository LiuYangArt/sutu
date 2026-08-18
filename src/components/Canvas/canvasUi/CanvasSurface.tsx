import React, { useCallback, useEffect, useState } from 'react';
import type { DocumentKind } from '@/stores/document';
import { useViewportStore } from '@/stores/viewport';
import { SelectionOverlay } from '../SelectionOverlay';
import { SelectionContextMenu } from '../SelectionContextMenu';
import { SelectionFeatherDialog } from '../SelectionFeatherDialog';
import { BrushQuickPanel } from '../BrushQuickPanel';
import { ColorQuickPanel } from '../ColorQuickPanel';
import { TransformOverlay } from '../TransformOverlay';
import {
  TRANSFORM_CONTEXT_MENU_ACTIONS,
  TRANSFORM_CONTEXT_MENU_MODES,
  type TransformContextMenuActionId,
} from './contextMenuConfig';
import { getTilingPreviewDisplaySize, type TilingPreviewLayout } from '../tilingPreview';
import { SkyspherePreviewSurface } from './SkyspherePreviewSurface';
import { BRUSH_CURSOR_STROKE } from '../useCursor';
import { useSelectionStore } from '@/stores/selection';
import { useSettingsStore } from '@/stores/settings';
import { useHistoryStore } from '@/stores/history';
import { didSelectionChange } from '@/stores/selection';
import { useToastStore } from '@/stores/toast';
import { EYEDROPPER_CURSOR_PATH_OFFSET } from './eyedropperCursor';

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
  skysphereViewMode: 'plane' | 'sphere';
  onRequestSkyspherePreviewFrame: () => void;
  isDrawingRef: React.MutableRefObject<boolean>;
  showDomCursor: boolean;
  showEyedropperDomCursor: boolean;
  resolvedDomCursorPath: string | null;
  currentSize: number;
  brushRoundness: number;
  brushAngle: number;
  brushQuickPanelOpen: boolean;
  brushQuickPanelAnchor: { x: number; y: number };
  brushQuickPanelHovering: boolean;
  colorQuickPanelOpen: boolean;
  colorQuickPanelAnchor: { x: number; y: number };
  colorQuickPanelHovering: boolean;
  transformContextMenu: MenuState;
  selectionContextMenu: MenuState;
  freeTransform: FreeTransformSurfaceState;
  pendingSelectionAutoFillPreview: React.ComponentProps<
    typeof SelectionOverlay
  >['latchedFillPreview'];
  selectionFillPreviewEnabled: boolean;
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
  onCloseColorQuickPanel: () => void;
  onColorQuickPanelHoveringChange: (hovering: boolean) => void;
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
  skysphereViewMode,
  onRequestSkyspherePreviewFrame,
  isDrawingRef,
  showDomCursor,
  showEyedropperDomCursor,
  resolvedDomCursorPath,
  currentSize,
  brushRoundness,
  brushAngle,
  brushQuickPanelOpen,
  brushQuickPanelAnchor,
  brushQuickPanelHovering,
  colorQuickPanelOpen,
  colorQuickPanelAnchor,
  colorQuickPanelHovering,
  transformContextMenu,
  selectionContextMenu,
  freeTransform,
  pendingSelectionAutoFillPreview,
  selectionFillPreviewEnabled,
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
  onCloseColorQuickPanel,
  onColorQuickPanelHoveringChange,
  onCloseTransformContextMenu,
  onCloseSelectionContextMenu,
  onRunTransformContextAction,
  onSetTransformModeLock,
  t,
}: CanvasSurfaceProps) {
  const setSkysphereViewMode = useViewportStore((s) => s.setSkysphereViewMode);
  const [selectionFeatherDialogOpen, setSelectionFeatherDialogOpen] = useState(false);
  const featherInitialValue = useSettingsStore((s) => s.general.selectionFeatherRadiusPx);
  const pushToast = useToastStore((s) => s.pushToast);
  const closeSelectionFeatherDialog = useCallback(() => {
    setSelectionFeatherDialogOpen(false);
  }, []);
  const confirmSelectionFeather = useCallback(
    (radiusPx: number) => {
      window.requestAnimationFrame(() => {
        const selectionStore = useSelectionStore.getState();
        if (selectionStore.selectionMaskPending) return;
        const before = selectionStore.createSnapshot();
        void selectionStore
          .featherCurrentSelection(radiusPx)
          .then((applied) => {
            if (!applied) return;
            const after = useSelectionStore.getState().createSnapshot();
            if (didSelectionChange(before, after)) {
              useHistoryStore.getState().pushSelection(before);
            }
          })
          .catch((error) => {
            console.error('[Selection] Feather current selection failed', error);
            pushToast(t('selection.feather.error'), { variant: 'error' });
          });
      });
    },
    [pushToast, t]
  );
  const skysphereCamera = useViewportStore((s) => s.skysphereCamera);
  const spherePreviewEnabled = documentKind === 'skysphere' && skysphereViewMode === 'sphere';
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

  useEffect(() => {
    window.__canvasOpenSelectionFeatherDialog = () => {
      if (documentKind === 'skysphere') return;
      const selection = useSelectionStore.getState();
      if (!selection.hasSelection || selection.selectionMaskPending) return;
      setSelectionFeatherDialogOpen(true);
    };
    return () => {
      delete window.__canvasOpenSelectionFeatherDialog;
    };
  }, [documentKind]);

  useEffect(() => {
    if (documentKind !== 'skysphere') {
      setSkysphereViewMode('plane');
    }
  }, [documentKind, setSkysphereViewMode]);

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
          fillPreviewEnabled={selectionFillPreviewEnabled}
          latchedFillPreview={pendingSelectionAutoFillPreview}
          hideExistingPaths={spherePreviewEnabled}
          skysphereProjection={
            spherePreviewEnabled
              ? {
                  angles: skysphereCamera,
                  documentWidth: width,
                  documentHeight: height,
                }
              : null
          }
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
          <SkyspherePreviewSurface
            canvasRef={canvasRef}
            gpuCanvasRef={gpuCanvasRef}
            width={width}
            height={height}
            showGpuCanvas={showGpuCanvas}
            onRequestFrame={onRequestSkyspherePreviewFrame}
            isDrawingRef={isDrawingRef}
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
      {showDomCursor && !brushQuickPanelHovering && !colorQuickPanelHovering && (
        <div
          ref={brushCursorRef}
          className="brush-cursor"
          style={{
            width: currentSize * displayScale,
            height: currentSize * displayScale * (spherePreviewEnabled ? 1 : brushRoundness / 100),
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
                transform: `rotate(${spherePreviewEnabled ? 0 : brushAngle}deg)`,
              }}
            >
              <path
                d={resolvedDomCursorPath}
                fill="none"
                stroke={BRUSH_CURSOR_STROKE.outer.color}
                strokeWidth={BRUSH_CURSOR_STROKE.outer.width}
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={resolvedDomCursorPath}
                fill="none"
                stroke={BRUSH_CURSOR_STROKE.inner.color}
                strokeWidth={BRUSH_CURSOR_STROKE.inner.width}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          ) : (
            <svg
              width="100%"
              height="100%"
              viewBox="-0.5 -0.5 1 1"
              preserveAspectRatio="none"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                overflow: 'visible',
                transform: `rotate(${spherePreviewEnabled ? 0 : brushAngle}deg)`,
              }}
            >
              <ellipse
                cx="0"
                cy="0"
                rx="0.5"
                ry="0.5"
                fill="none"
                stroke={BRUSH_CURSOR_STROKE.outer.color}
                strokeWidth={BRUSH_CURSOR_STROKE.outer.width}
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="0"
                cy="0"
                rx="0.5"
                ry="0.5"
                fill="none"
                stroke={BRUSH_CURSOR_STROKE.inner.color}
                strokeWidth={BRUSH_CURSOR_STROKE.inner.width}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}
        </div>
      )}
      {showEyedropperDomCursor && !brushQuickPanelHovering && !colorQuickPanelHovering && (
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
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" overflow="visible">
            <g
              transform={`translate(${EYEDROPPER_CURSOR_PATH_OFFSET.x} ${EYEDROPPER_CURSOR_PATH_OFFSET.y})`}
            >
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
            </g>
          </svg>
        </div>
      )}
      {transformContextMenu.open && freeTransform.isActive && (
        <div
          ref={transformContextMenuRef}
          className="layer-context-menu"
          data-canvas-input-boundary="true"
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
      <SelectionFeatherDialog
        isOpen={selectionFeatherDialogOpen}
        initialValue={featherInitialValue}
        onClose={closeSelectionFeatherDialog}
        onConfirm={confirmSelectionFeather}
      />
      <SelectionContextMenu
        open={selectionContextMenu.open && isSelectionContextMenuTool && !freeTransform.isActive}
        x={selectionContextMenu.x}
        y={selectionContextMenu.y}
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
      <ColorQuickPanel
        isOpen={colorQuickPanelOpen}
        anchorX={colorQuickPanelAnchor.x}
        anchorY={colorQuickPanelAnchor.y}
        onRequestClose={onCloseColorQuickPanel}
        onHoveringChange={onColorQuickPanelHoveringChange}
      />
    </div>
  );
}
