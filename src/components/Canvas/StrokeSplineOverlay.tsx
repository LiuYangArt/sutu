import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Circle, Hexagon, Spline } from 'lucide-react';
import { LassoSplineAnchorContextMenu } from './LassoSplineAnchorContextMenu';
import {
  buildFrameQuad,
  buildSplinePathD,
  isPlainEnter,
  isSecondaryPointerEvent,
  isTextInputTarget,
  normalizeSplineTransformHover,
  resolveTransformCorner,
  stopPointerPropagation,
  toCanvasPoint,
  toScreenX,
  toScreenY,
} from './strokeSplineOverlayUtils';
import { hitTestTransformOverlay } from './transformHitTest';
import type { TransformHandleKind } from './transformMath';
import { canDeleteSplineAnchor } from './splineStroke/splineAnchorEditing';
import type {
  SplineAnchorKind,
  SplineFrameBounds,
  SplinePathModel,
  SplineTransformCorner,
} from './splineStroke/types';

interface StrokeSplineOverlayProps {
  spline: SplinePathModel | null;
  frameBounds: SplineFrameBounds | null;
  status: 'editing' | 'applying';
  scale: number;
  offsetX: number;
  offsetY: number;
  commitLabel: string;
  cancelLabel: string;
  closedLabel: string;
  circleLabel: string;
  isCircleMode: boolean;
  isPolygonMode?: boolean;
  canConvertToCircle: boolean;
  lockClosedToggle?: boolean;
  showClosedToggle?: boolean;
  onCommit: () => void;
  onCancel: () => void;
  onClosedChange: (closed: boolean) => void;
  onCircleModeChange: (isCircleMode: boolean) => void;
  onCircleAction?: (perfectCircle: boolean) => void;
  polygonLabel?: string;
  onPolygonAction?: (regular: boolean) => void;
  onBeginPolygonDrag?: () => void;
  onUpdatePolygonDrag?: (deltaX: number, regular: boolean) => void;
  onFinishPolygonDrag?: () => void;
  toStrokeLabel?: string;
  onToStroke?: () => void;
  onBeginTransformDrag:
    | ((
        params:
          | {
              type: 'corner-scale';
              pointerId: number;
              corner: SplineTransformCorner;
              preserveAspect: boolean;
            }
          | {
              type: 'rotate';
              pointerId: number;
              startPoint: { x: number; y: number };
            }
          | {
              type: 'move';
              pointerId: number;
              startPoint: { x: number; y: number };
            }
      ) => boolean)
    | undefined;
  onUpdateTransformDrag:
    | ((params: {
        pointerId: number;
        point: { x: number; y: number };
        preserveAspect?: boolean;
      }) => boolean)
    | undefined;
  onFinishTransformDrag: ((pointerId: number) => boolean) | undefined;
  onMoveAnchor: (anchorId: string, x: number, y: number) => void;
  onMoveHandle: (anchorId: string, side: 'in' | 'out', x: number, y: number) => void;
  onSetAnchorKind?: (anchorId: string, kind: SplineAnchorKind) => boolean;
  onDeleteAnchor?: (anchorId: string) => boolean;
  onEditComplete?: () => void;
  onHoverHandleChange?: (handle: TransformHandleKind) => void;
}

type AnchorDragTarget =
  | {
      type: 'anchor';
      anchorId: string;
      pointerId: number;
    }
  | {
      type: 'handle';
      anchorId: string;
      side: 'in' | 'out';
      pointerId: number;
    };

type AnchorDragTargetPayload =
  | {
      type: 'anchor';
      anchorId: string;
    }
  | {
      type: 'handle';
      anchorId: string;
      side: 'in' | 'out';
    };

type ToolbarPosition = {
  left: number;
  top: number;
  visible: boolean;
};

type AnchorContextMenuState = {
  open: boolean;
  x: number;
  y: number;
  anchorId: string | null;
  anchorKind: SplineAnchorKind;
  canDelete: boolean;
};

const HANDLE_HIT_RADIUS = 6;
const ANCHOR_HIT_SIZE = 14;
const ANCHOR_HIT_HALF = ANCHOR_HIT_SIZE / 2;
const FRAME_HANDLE_SIZE = 8;
const FRAME_HANDLE_HALF = FRAME_HANDLE_SIZE / 2;
const TOOLBAR_GAP_PX = 14;
const TOOLBAR_PADDING_PX = 12;
const POLYGON_DRAG_THRESHOLD_PX = 8;
const IDLE_ANCHOR_CONTEXT_MENU: AnchorContextMenuState = {
  open: false,
  x: 0,
  y: 0,
  anchorId: null,
  anchorKind: 'smooth',
  canDelete: false,
};

function hasSameToolbarPosition(current: ToolbarPosition, next: ToolbarPosition): boolean {
  return current.left === next.left && current.top === next.top && current.visible === next.visible;
}

export function StrokeSplineOverlay({
  spline,
  frameBounds,
  status,
  scale,
  offsetX,
  offsetY,
  commitLabel,
  cancelLabel,
  closedLabel,
  circleLabel,
  isCircleMode,
  isPolygonMode = false,
  canConvertToCircle,
  lockClosedToggle = isCircleMode,
  showClosedToggle = true,
  onCommit,
  onCancel,
  onClosedChange,
  onCircleModeChange,
  onCircleAction,
  polygonLabel,
  onPolygonAction,
  onBeginPolygonDrag,
  onUpdatePolygonDrag,
  onFinishPolygonDrag,
  toStrokeLabel,
  onToStroke,
  onBeginTransformDrag,
  onUpdateTransformDrag,
  onFinishTransformDrag,
  onMoveAnchor,
  onMoveHandle,
  onSetAnchorKind,
  onDeleteAnchor,
  onEditComplete,
  onHoverHandleChange,
}: StrokeSplineOverlayProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const anchorDragTargetRef = useRef<AnchorDragTarget | null>(null);
  const transformPointerIdRef = useRef<number | null>(null);
  const polygonDragRef = useRef<{
    pointerId: number;
    startClientX: number;
    dragging: boolean;
  } | null>(null);
  const toolbarPositionLockRef = useRef<ToolbarPosition | null>(null);
  const hoverHandleRef = useRef<TransformHandleKind>('none');
  const [toolbarPosition, setToolbarPosition] = useState<ToolbarPosition>({
    left: TOOLBAR_PADDING_PX,
    top: TOOLBAR_PADDING_PX,
    visible: false,
  });
  const [anchorContextMenu, setAnchorContextMenu] =
    useState<AnchorContextMenuState>(IDLE_ANCHOR_CONTEXT_MENU);
  const disabled = status === 'applying';
  const frameX = frameBounds?.x ?? null;
  const frameY = frameBounds?.y ?? null;
  const frameWidth = frameBounds?.width ?? null;
  const frameHeight = frameBounds?.height ?? null;

  const pathD = useMemo(() => {
    if (!spline || spline.anchors.length < 2) {
      return '';
    }
    return buildSplinePathD(spline, scale, offsetX, offsetY);
  }, [offsetX, offsetY, scale, spline]);

  const screenFrameBounds = useMemo(() => {
    if (frameX === null || frameY === null || frameWidth === null || frameHeight === null) {
      return null;
    }
    return {
      left: toScreenX(frameX, scale, offsetX),
      top: toScreenY(frameY, scale, offsetY),
      width: frameWidth * scale,
      height: frameHeight * scale,
    };
  }, [frameHeight, frameWidth, frameX, frameY, offsetX, offsetY, scale]);

  const frameQuad = useMemo(() => {
    if (frameX === null || frameY === null || frameWidth === null || frameHeight === null) {
      return null;
    }
    return buildFrameQuad({
      x: frameX,
      y: frameY,
      width: frameWidth,
      height: frameHeight,
      inflateBy: frameBounds?.inflateBy ?? 0,
    });
  }, [frameBounds?.inflateBy, frameHeight, frameWidth, frameX, frameY]);

  const frameHandlePositions = useMemo(() => {
    if (!screenFrameBounds) {
      return null;
    }
    const { left, top, width, height } = screenFrameBounds;
    return {
      tl: { x: left, y: top },
      tr: { x: left + width, y: top },
      br: { x: left + width, y: top + height },
      bl: { x: left, y: top + height },
    } satisfies Record<SplineTransformCorner, { x: number; y: number }>;
  }, [screenFrameBounds]);

  const recomputeToolbarPosition = useCallback(
    (force = false) => {
      const root = rootRef.current;
      const toolbar = toolbarRef.current;
      if (!root || !toolbar || !screenFrameBounds) {
        setToolbarPosition((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }

      const lockedToolbarPosition = toolbarPositionLockRef.current;
      if (!force && lockedToolbarPosition) {
        setToolbarPosition((prev) =>
          hasSameToolbarPosition(prev, lockedToolbarPosition) ? prev : lockedToolbarPosition
        );
        return;
      }

      const rootWidth = root.clientWidth;
      const rootHeight = root.clientHeight;
      const toolbarWidth = toolbar.offsetWidth;
      const toolbarHeight = toolbar.offsetHeight;
      const frameCenterX = screenFrameBounds.left + screenFrameBounds.width * 0.5;

      let left = frameCenterX - toolbarWidth * 0.5;
      let top = screenFrameBounds.top + screenFrameBounds.height + TOOLBAR_GAP_PX;
      if (top + toolbarHeight > rootHeight - TOOLBAR_PADDING_PX) {
        top = screenFrameBounds.top - toolbarHeight - TOOLBAR_GAP_PX;
      }

      left = Math.min(
        Math.max(TOOLBAR_PADDING_PX, left),
        Math.max(TOOLBAR_PADDING_PX, rootWidth - toolbarWidth - TOOLBAR_PADDING_PX)
      );
      top = Math.min(
        Math.max(TOOLBAR_PADDING_PX, top),
        Math.max(TOOLBAR_PADDING_PX, rootHeight - toolbarHeight - TOOLBAR_PADDING_PX)
      );

      setToolbarPosition((prev) => {
        const next = {
          left,
          top,
          visible: true,
        };
        return hasSameToolbarPosition(prev, next) ? prev : next;
      });
    },
    [screenFrameBounds]
  );

  useEffect(() => {
    recomputeToolbarPosition();
    const handleResize = () => {
      recomputeToolbarPosition();
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
    };
  }, [recomputeToolbarPosition]);

  const updateHoverHandle = useCallback(
    (kind: TransformHandleKind) => {
      if (hoverHandleRef.current === kind) {
        return;
      }
      hoverHandleRef.current = kind;
      onHoverHandleChange?.(kind);
    },
    [onHoverHandleChange]
  );

  const handleCircleClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (onCircleAction) {
        onCircleAction(event.shiftKey);
        return;
      }
      onCircleModeChange(!isCircleMode);
    },
    [isCircleMode, onCircleAction, onCircleModeChange]
  );

  const handlePolygonPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (!onPolygonAction && !onUpdatePolygonDrag) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      polygonDragRef.current = {
        pointerId: event.pointerId,
        startClientX: event.clientX,
        dragging: false,
      };
      toolbarPositionLockRef.current =
        toolbarPosition.visible || toolbarPositionLockRef.current
          ? {
              left: toolbarPosition.left,
              top: toolbarPosition.top,
              visible: toolbarPosition.visible,
            }
          : null;
      onBeginPolygonDrag?.();
    },
    [onBeginPolygonDrag, onPolygonAction, onUpdatePolygonDrag, toolbarPosition]
  );

  const finishPolygonDrag = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const drag = polygonDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      polygonDragRef.current = null;
      toolbarPositionLockRef.current = null;
      if (drag.dragging) {
        onFinishPolygonDrag?.();
        recomputeToolbarPosition(true);
        return;
      }
      onPolygonAction?.(!!event.shiftKey);
      recomputeToolbarPosition(true);
    },
    [onFinishPolygonDrag, onPolygonAction, recomputeToolbarPosition]
  );

  const handlePolygonPointerMove = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const drag = polygonDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const deltaX = event.clientX - drag.startClientX;
      if (!drag.dragging && Math.abs(deltaX) >= POLYGON_DRAG_THRESHOLD_PX) {
        drag.dragging = true;
      }
      if (!drag.dragging) {
        return;
      }
      onUpdatePolygonDrag?.(deltaX, !!event.shiftKey);
    },
    [onUpdatePolygonDrag]
  );

  useEffect(() => {
    return () => {
      updateHoverHandle('none');
    };
  }, [updateHoverHandle]);

  const handleAnchorDragMove = useCallback(
    (event: React.PointerEvent<SVGElement>) => {
      const target = anchorDragTargetRef.current;
      if (!target || target.pointerId !== event.pointerId) {
        return;
      }
      const svgRoot = event.currentTarget.ownerSVGElement ?? event.currentTarget;
      const rect = svgRoot.getBoundingClientRect();
      const clientX = Number.isFinite(event.clientX) ? event.clientX : rect.left;
      const clientY = Number.isFinite(event.clientY) ? event.clientY : rect.top;
      const canvasPoint = toCanvasPoint(clientX, clientY, rect, scale, offsetX, offsetY);
      updateHoverHandle('pivot');
      if (target.type === 'anchor') {
        onMoveAnchor(target.anchorId, canvasPoint.x, canvasPoint.y);
        return;
      }
      onMoveHandle(target.anchorId, target.side, canvasPoint.x, canvasPoint.y);
    },
    [offsetX, offsetY, onMoveAnchor, onMoveHandle, scale, updateHoverHandle]
  );

  const handleAnchorDragStart = useCallback(
    (event: React.PointerEvent<SVGElement>, target: AnchorDragTargetPayload) => {
      if (isSecondaryPointerEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      anchorDragTargetRef.current = {
        ...target,
        pointerId: event.pointerId,
      } as AnchorDragTarget;
      updateHoverHandle('pivot');
      handleAnchorDragMove(event);
    },
    [handleAnchorDragMove, updateHoverHandle]
  );

  const closeAnchorContextMenu = useCallback(() => {
    setAnchorContextMenu((prev) => (prev.open ? IDLE_ANCHOR_CONTEXT_MENU : prev));
  }, []);

  const openAnchorContextMenu = useCallback(
    (
      event: React.MouseEvent<SVGElement>,
      payload: { anchorId: string; anchorKind: SplineAnchorKind; canDelete: boolean }
    ) => {
      event.preventDefault();
      event.stopPropagation();
      setAnchorContextMenu({
        open: true,
        x: event.clientX,
        y: event.clientY,
        anchorId: payload.anchorId,
        anchorKind: payload.anchorKind,
        canDelete: payload.canDelete,
      });
    },
    []
  );

  const runAnchorKindAction = useCallback(
    (kind: SplineAnchorKind) => {
      if (!anchorContextMenu.anchorId || !onSetAnchorKind) {
        return;
      }
      onSetAnchorKind(anchorContextMenu.anchorId, kind);
    },
    [anchorContextMenu.anchorId, onSetAnchorKind]
  );

  const runAnchorDeleteAction = useCallback(() => {
    if (!anchorContextMenu.anchorId || !onDeleteAnchor || !anchorContextMenu.canDelete) {
      return;
    }
    onDeleteAnchor(anchorContextMenu.anchorId);
  }, [anchorContextMenu.anchorId, anchorContextMenu.canDelete, onDeleteAnchor]);

  const handleAnchorDragEnd = useCallback(
    (event: React.PointerEvent<SVGElement>) => {
      const hadDragTarget = anchorDragTargetRef.current !== null;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      anchorDragTargetRef.current = null;
      updateHoverHandle('none');
      if (hadDragTarget) {
        onEditComplete?.();
      }
    },
    [onEditComplete, updateHoverHandle]
  );

  const handleControlPointerMove = useCallback(
    (event: React.PointerEvent<SVGElement>) => {
      updateHoverHandle('pivot');
      handleAnchorDragMove(event);
    },
    [handleAnchorDragMove, updateHoverHandle]
  );

  const handleSvgPointerMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (transformPointerIdRef.current === event.pointerId && onUpdateTransformDrag) {
        const rect = event.currentTarget.getBoundingClientRect();
        const canvasPoint = toCanvasPoint(
          event.clientX,
          event.clientY,
          rect,
          scale,
          offsetX,
          offsetY
        );
        onUpdateTransformDrag({
          pointerId: event.pointerId,
          point: canvasPoint,
          preserveAspect: !event.shiftKey,
        });
        return;
      }

      const rawHover = (() => {
        const target = event.target;
        if (target instanceof Element) {
          const taggedHover = target.getAttribute('data-spline-hover');
          if (taggedHover === 'control') {
            return 'pivot';
          }
          if (
            taggedHover === 'corner-tl' ||
            taggedHover === 'corner-tr' ||
            taggedHover === 'corner-br' ||
            taggedHover === 'corner-bl'
          ) {
            return taggedHover;
          }
        }
        if (!frameQuad) {
          return 'none';
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const canvasPoint = toCanvasPoint(
          event.clientX,
          event.clientY,
          rect,
          scale,
          offsetX,
          offsetY
        );
        return hitTestTransformOverlay({
          point: canvasPoint,
          quad: frameQuad,
          pivot: {
            x: frameBounds!.x + frameBounds!.width * 0.5,
            y: frameBounds!.y + frameBounds!.height * 0.5,
          },
          warp: null,
          enableWarpPoints: false,
          scale,
        }).kind;
      })();
      updateHoverHandle(normalizeSplineTransformHover(rawHover));
    },
    [frameBounds, frameQuad, offsetX, offsetY, onUpdateTransformDrag, scale, updateHoverHandle]
  );

  const finishTransformDrag = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (transformPointerIdRef.current !== event.pointerId) {
        return;
      }
      closeAnchorContextMenu();
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      transformPointerIdRef.current = null;
      updateHoverHandle('none');
      const committed = onFinishTransformDrag?.(event.pointerId) ?? false;
      if (committed) {
        onEditComplete?.();
      }
    },
    [closeAnchorContextMenu, onEditComplete, onFinishTransformDrag, updateHoverHandle]
  );

  const handleSvgPointerLeave = useCallback(() => {
    if (transformPointerIdRef.current !== null || anchorDragTargetRef.current !== null) {
      return;
    }
    updateHoverHandle('none');
  }, [updateHoverHandle]);

  const handleOverlayPointerDown = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (isSecondaryPointerEvent(event)) {
        return;
      }
      closeAnchorContextMenu();
      event.stopPropagation();
      if (disabled || !onBeginTransformDrag || !frameQuad || !frameBounds) {
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const canvasPoint = toCanvasPoint(
        event.clientX,
        event.clientY,
        rect,
        scale,
        offsetX,
        offsetY
      );
      const hit = hitTestTransformOverlay({
        point: canvasPoint,
        quad: frameQuad,
        pivot: {
          x: frameBounds.x + frameBounds.width * 0.5,
          y: frameBounds.y + frameBounds.height * 0.5,
        },
        warp: null,
        enableWarpPoints: false,
        scale,
      }).kind;
      const corner = resolveTransformCorner(hit);
      const canStartMove = hit === 'body';
      if (!corner && hit !== 'outside-rotate' && !canStartMove) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      let started = false;
      if (corner) {
        started = onBeginTransformDrag({
          type: 'corner-scale',
          pointerId: event.pointerId,
          corner,
          preserveAspect: !event.shiftKey,
        });
      } else if (canStartMove) {
        started = onBeginTransformDrag({
          type: 'move',
          pointerId: event.pointerId,
          startPoint: canvasPoint,
        });
      } else {
        started = onBeginTransformDrag({
          type: 'rotate',
          pointerId: event.pointerId,
          startPoint: canvasPoint,
        });
      }
      if (!started) {
        return;
      }
      if (corner) {
        updateHoverHandle(hit);
      } else if (canStartMove) {
        updateHoverHandle('body');
      } else {
        updateHoverHandle('outside-rotate');
      }
      transformPointerIdRef.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [
      disabled,
      frameBounds,
      frameQuad,
      offsetX,
      offsetY,
      onBeginTransformDrag,
      closeAnchorContextMenu,
      scale,
      updateHoverHandle,
    ]
  );

  useEffect(() => {
    if (disabled) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) {
        return;
      }
      if (isTextInputTarget(event.target)) {
        return;
      }
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }
      if (isPlainEnter(event)) {
        event.preventDefault();
        event.stopPropagation();
        onCommit();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [disabled, onCancel, onCommit]);

  if (!spline || spline.anchors.length < 2) {
    return null;
  }

  return (
    <div ref={rootRef} className="stroke-spline-overlay">
      <svg
        className="stroke-spline-overlay__svg"
        aria-hidden="true"
        onPointerDown={handleOverlayPointerDown}
        onPointerMove={handleSvgPointerMove}
        onPointerUp={finishTransformDrag}
        onPointerCancel={finishTransformDrag}
        onLostPointerCapture={finishTransformDrag}
        onPointerLeave={handleSvgPointerLeave}
      >
        {screenFrameBounds ? (
          <rect
            className="stroke-spline-overlay__frame"
            x={screenFrameBounds.left}
            y={screenFrameBounds.top}
            width={Math.max(1, screenFrameBounds.width)}
            height={Math.max(1, screenFrameBounds.height)}
          />
        ) : null}
        <path className="stroke-spline-overlay__path" d={pathD} />
        {frameHandlePositions
          ? (
              Object.entries(frameHandlePositions) as Array<
                [SplineTransformCorner, { x: number; y: number }]
              >
            ).map(([corner, point]) => (
              <rect
                key={corner}
                className="stroke-spline-overlay__frame-handle"
                data-spline-hover={`corner-${corner}`}
                x={point.x - FRAME_HANDLE_HALF}
                y={point.y - FRAME_HANDLE_HALF}
                width={FRAME_HANDLE_SIZE}
                height={FRAME_HANDLE_SIZE}
              />
            ))
          : null}
        {spline.anchors.map((anchor, index) => {
          const anchorX = toScreenX(anchor.x, scale, offsetX);
          const anchorY = toScreenY(anchor.y, scale, offsetY);
          const inX = toScreenX(anchor.handleIn.x, scale, offsetX);
          const inY = toScreenY(anchor.handleIn.y, scale, offsetY);
          const outX = toScreenX(anchor.handleOut.x, scale, offsetX);
          const outY = toScreenY(anchor.handleOut.y, scale, offsetY);
          const isOpenEndpoint =
            !spline.closed && (index === 0 || index === spline.anchors.length - 1);
          const showHandles = !isOpenEndpoint && anchor.role === 'turn' && anchor.kind === 'smooth';
          const anchorClassName = [
            'stroke-spline-overlay__anchor-point',
            `stroke-spline-overlay__anchor-point--${anchor.role}`,
          ].join(' ');

          return (
            <g
              key={anchor.id}
              className={[
                'stroke-spline-overlay__anchor-group',
                `stroke-spline-overlay__anchor-group--${anchor.role}`,
              ].join(' ')}
            >
              {showHandles ? (
                <>
                  <line
                    className="stroke-spline-overlay__handle-link"
                    x1={anchorX}
                    y1={anchorY}
                    x2={inX}
                    y2={inY}
                  />
                  <line
                    className="stroke-spline-overlay__handle-link"
                    x1={anchorX}
                    y1={anchorY}
                    x2={outX}
                    y2={outY}
                  />
                  <circle
                    className="stroke-spline-overlay__handle-point"
                    data-spline-hover="control"
                    cx={inX}
                    cy={inY}
                    r={HANDLE_HIT_RADIUS}
                    onPointerDown={(event) => {
                      if (disabled) return;
                      handleAnchorDragStart(event, {
                        type: 'handle',
                        anchorId: anchor.id,
                        side: 'in',
                      });
                    }}
                    onPointerMove={handleControlPointerMove}
                    onPointerUp={handleAnchorDragEnd}
                    onPointerCancel={handleAnchorDragEnd}
                    onLostPointerCapture={handleAnchorDragEnd}
                  />
                  <circle
                    className="stroke-spline-overlay__handle-point"
                    data-spline-hover="control"
                    cx={outX}
                    cy={outY}
                    r={HANDLE_HIT_RADIUS}
                    onPointerDown={(event) => {
                      if (disabled) return;
                      handleAnchorDragStart(event, {
                        type: 'handle',
                        anchorId: anchor.id,
                        side: 'out',
                      });
                    }}
                    onPointerMove={handleControlPointerMove}
                    onPointerUp={handleAnchorDragEnd}
                    onPointerCancel={handleAnchorDragEnd}
                    onLostPointerCapture={handleAnchorDragEnd}
                  />
                </>
              ) : null}
              <rect
                className={anchorClassName}
                data-spline-hover="control"
                x={anchorX - ANCHOR_HIT_HALF}
                y={anchorY - ANCHOR_HIT_HALF}
                width={ANCHOR_HIT_SIZE}
                height={ANCHOR_HIT_SIZE}
                onPointerDown={(event) => {
                  if (disabled) return;
                  handleAnchorDragStart(event, { type: 'anchor', anchorId: anchor.id });
                }}
                onContextMenu={(event) => {
                  if (disabled) return;
                  openAnchorContextMenu(event, {
                    anchorId: anchor.id,
                    anchorKind: anchor.kind,
                    canDelete: canDeleteSplineAnchor(spline),
                  });
                }}
                onPointerMove={handleControlPointerMove}
                onPointerUp={handleAnchorDragEnd}
                onPointerCancel={handleAnchorDragEnd}
                onLostPointerCapture={handleAnchorDragEnd}
              />
            </g>
          );
        })}
      </svg>
      <div
        ref={toolbarRef}
        className="stroke-spline-overlay__toolbar mica-panel"
        onPointerDown={stopPointerPropagation}
        onPointerUp={stopPointerPropagation}
        onPointerMove={stopPointerPropagation}
        onPointerCancel={stopPointerPropagation}
        style={{
          left: toolbarPosition.left,
          top: toolbarPosition.top,
          visibility: toolbarPosition.visible ? 'visible' : 'hidden',
        }}
      >
        {showClosedToggle ? (
          <label
            className={[
              'stroke-spline-overlay__closed-toggle',
              lockClosedToggle ? 'stroke-spline-overlay__closed-toggle--disabled' : '',
            ].join(' ')}
          >
            <input
              type="checkbox"
              checked={spline.closed}
              onChange={(event) => {
                onClosedChange(event.currentTarget.checked);
              }}
              disabled={disabled || lockClosedToggle}
            />
            <span>{closedLabel}</span>
          </label>
        ) : null}
        {canConvertToCircle || onCircleAction ? (
          <button
            type="button"
            className={[
              'stroke-spline-overlay__button',
              'stroke-spline-overlay__button--circle',
              isCircleMode ? 'stroke-spline-overlay__button--circle-active' : '',
            ].join(' ')}
            title={circleLabel}
            aria-label={circleLabel}
            onClick={handleCircleClick}
            disabled={disabled}
          >
            <Circle size={16} />
          </button>
        ) : null}
        {polygonLabel && (onPolygonAction || onUpdatePolygonDrag) ? (
          <button
            type="button"
            className={[
              'stroke-spline-overlay__button',
              'stroke-spline-overlay__button--icon',
              isPolygonMode ? 'stroke-spline-overlay__button--circle-active' : '',
            ].join(' ')}
            title={polygonLabel}
            aria-label={polygonLabel}
            onPointerDown={handlePolygonPointerDown}
            onPointerMove={handlePolygonPointerMove}
            onPointerUp={finishPolygonDrag}
            onPointerCancel={finishPolygonDrag}
            onLostPointerCapture={finishPolygonDrag}
            disabled={disabled}
          >
            <Hexagon size={16} />
          </button>
        ) : null}
        {toStrokeLabel && onToStroke ? (
          <button
            type="button"
            className="stroke-spline-overlay__button stroke-spline-overlay__button--icon"
            title={toStrokeLabel}
            aria-label={toStrokeLabel}
            onClick={onToStroke}
            disabled={disabled}
          >
            <Spline size={16} />
          </button>
        ) : null}
        <button
          type="button"
          className="stroke-spline-overlay__button stroke-spline-overlay__button--commit"
          onClick={onCommit}
          disabled={disabled}
        >
          {commitLabel}
        </button>
        <button
          type="button"
          className="stroke-spline-overlay__button stroke-spline-overlay__button--cancel"
          onClick={onCancel}
          disabled={disabled}
        >
          {cancelLabel}
        </button>
      </div>
      <LassoSplineAnchorContextMenu
        open={anchorContextMenu.open}
        x={anchorContextMenu.x}
        y={anchorContextMenu.y}
        anchorKind={anchorContextMenu.anchorKind}
        canDelete={anchorContextMenu.canDelete}
        onClose={closeAnchorContextMenu}
        onConvertToCorner={() => {
          runAnchorKindAction('corner');
        }}
        onConvertToSmooth={() => {
          runAnchorKindAction('smooth');
        }}
        onDelete={runAnchorDeleteAction}
      />
    </div>
  );
}
