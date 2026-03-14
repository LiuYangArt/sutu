import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SplinePathModel } from './splineStroke/types';

interface StrokeSplineOverlayProps {
  spline: SplinePathModel | null;
  status: 'editing' | 'applying';
  scale: number;
  offsetX: number;
  offsetY: number;
  commitLabel: string;
  cancelLabel: string;
  closedLabel: string;
  onCommit: () => void;
  onCancel: () => void;
  onClosedChange: (closed: boolean) => void;
  onMoveAnchor: (anchorId: string, x: number, y: number) => void;
  onMoveHandle: (anchorId: string, side: 'in' | 'out', x: number, y: number) => void;
  onEditComplete?: () => void;
}

type DragTarget =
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

type DragTargetPayload =
  | {
      type: 'anchor';
      anchorId: string;
    }
  | {
      type: 'handle';
      anchorId: string;
      side: 'in' | 'out';
    };

const HANDLE_HIT_RADIUS = 6;
const ANCHOR_HIT_SIZE = 14;
const ANCHOR_HIT_HALF = ANCHOR_HIT_SIZE / 2;

function stopPointerPropagation(event: React.PointerEvent<HTMLElement>): void {
  event.stopPropagation();
}

function isTextInputTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function isPlainEnter(event: KeyboardEvent): boolean {
  return (
    event.code === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  );
}

function toScreenX(canvasX: number, scale: number, offsetX: number): number {
  return offsetX + canvasX * scale;
}

function toScreenY(canvasY: number, scale: number, offsetY: number): number {
  return offsetY + canvasY * scale;
}

function toCanvasX(localX: number, scale: number, offsetX: number): number {
  return (localX - offsetX) / scale;
}

function toCanvasY(localY: number, scale: number, offsetY: number): number {
  return (localY - offsetY) / scale;
}

function buildSplinePathD(
  path: SplinePathModel,
  scale: number,
  offsetX: number,
  offsetY: number
): string {
  const anchors = path.anchors;
  if (anchors.length < 2) {
    return '';
  }

  const start = anchors[0]!;
  const segments = path.closed ? anchors.length : anchors.length - 1;
  let d = `M ${toScreenX(start.x, scale, offsetX)} ${toScreenY(start.y, scale, offsetY)}`;
  for (let index = 0; index < segments; index += 1) {
    const current = anchors[index]!;
    const next = anchors[(index + 1) % anchors.length]!;
    d += ` C ${toScreenX(current.handleOut.x, scale, offsetX)} ${toScreenY(current.handleOut.y, scale, offsetY)}`;
    d += ` ${toScreenX(next.handleIn.x, scale, offsetX)} ${toScreenY(next.handleIn.y, scale, offsetY)}`;
    d += ` ${toScreenX(next.x, scale, offsetX)} ${toScreenY(next.y, scale, offsetY)}`;
  }
  if (path.closed) {
    d += ' Z';
  }
  return d;
}

export function StrokeSplineOverlay({
  spline,
  status,
  scale,
  offsetX,
  offsetY,
  commitLabel,
  cancelLabel,
  closedLabel,
  onCommit,
  onCancel,
  onClosedChange,
  onMoveAnchor,
  onMoveHandle,
  onEditComplete,
}: StrokeSplineOverlayProps) {
  const dragTargetRef = useRef<DragTarget | null>(null);
  const disabled = status === 'applying';

  const pathD = useMemo(() => {
    if (!spline || spline.anchors.length < 2) {
      return '';
    }
    return buildSplinePathD(spline, scale, offsetX, offsetY);
  }, [offsetX, offsetY, scale, spline]);

  const handleDragMove = useCallback(
    (event: React.PointerEvent<SVGElement>) => {
      const target = dragTargetRef.current;
      if (!target || target.pointerId !== event.pointerId) {
        return;
      }
      const svgRoot = event.currentTarget.ownerSVGElement ?? event.currentTarget;
      const rect = svgRoot.getBoundingClientRect();
      const rectLeft = Number.isFinite(rect.left) ? rect.left : 0;
      const rectTop = Number.isFinite(rect.top) ? rect.top : 0;
      const clientX = Number.isFinite(event.clientX) ? event.clientX : rectLeft;
      const clientY = Number.isFinite(event.clientY) ? event.clientY : rectTop;
      const localX = clientX - rectLeft;
      const localY = clientY - rectTop;
      const canvasX = toCanvasX(localX, scale, offsetX);
      const canvasY = toCanvasY(localY, scale, offsetY);
      if (target.type === 'anchor') {
        onMoveAnchor(target.anchorId, canvasX, canvasY);
        return;
      }
      onMoveHandle(target.anchorId, target.side, canvasX, canvasY);
    },
    [offsetX, offsetY, onMoveAnchor, onMoveHandle, scale]
  );

  const handleDragStart = useCallback(
    (event: React.PointerEvent<SVGElement>, target: DragTargetPayload) => {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragTargetRef.current = {
        ...target,
        pointerId: event.pointerId,
      } as DragTarget;
      handleDragMove(event);
    },
    [handleDragMove]
  );

  const handleDragEnd = useCallback(
    (event: React.PointerEvent<SVGElement>) => {
      const hadDragTarget = dragTargetRef.current !== null;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      dragTargetRef.current = null;
      if (hadDragTarget) {
        onEditComplete?.();
      }
    },
    [onEditComplete]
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
    <div
      className="stroke-spline-overlay"
      onPointerDown={stopPointerPropagation}
      onPointerMove={stopPointerPropagation}
      onPointerUp={stopPointerPropagation}
      onPointerCancel={stopPointerPropagation}
    >
      <svg className="stroke-spline-overlay__svg" aria-hidden="true">
        <path className="stroke-spline-overlay__path" d={pathD} />
        {spline.anchors.map((anchor, index) => {
          const anchorX = toScreenX(anchor.x, scale, offsetX);
          const anchorY = toScreenY(anchor.y, scale, offsetY);
          const inX = toScreenX(anchor.handleIn.x, scale, offsetX);
          const inY = toScreenY(anchor.handleIn.y, scale, offsetY);
          const outX = toScreenX(anchor.handleOut.x, scale, offsetX);
          const outY = toScreenY(anchor.handleOut.y, scale, offsetY);
          const isOpenEndpoint =
            !spline.closed && (index === 0 || index === spline.anchors.length - 1);
          const showHandles = !isOpenEndpoint && anchor.role === 'turn';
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
                    cx={inX}
                    cy={inY}
                    r={HANDLE_HIT_RADIUS}
                    onPointerDown={(event) => {
                      if (disabled) return;
                      handleDragStart(event, { type: 'handle', anchorId: anchor.id, side: 'in' });
                    }}
                    onPointerMove={disabled ? undefined : handleDragMove}
                    onPointerUp={handleDragEnd}
                    onPointerCancel={handleDragEnd}
                    onLostPointerCapture={handleDragEnd}
                  />
                  <circle
                    className="stroke-spline-overlay__handle-point"
                    cx={outX}
                    cy={outY}
                    r={HANDLE_HIT_RADIUS}
                    onPointerDown={(event) => {
                      if (disabled) return;
                      handleDragStart(event, { type: 'handle', anchorId: anchor.id, side: 'out' });
                    }}
                    onPointerMove={disabled ? undefined : handleDragMove}
                    onPointerUp={handleDragEnd}
                    onPointerCancel={handleDragEnd}
                    onLostPointerCapture={handleDragEnd}
                  />
                </>
              ) : null}
              <rect
                className={anchorClassName}
                x={anchorX - ANCHOR_HIT_HALF}
                y={anchorY - ANCHOR_HIT_HALF}
                width={ANCHOR_HIT_SIZE}
                height={ANCHOR_HIT_SIZE}
                onPointerDown={(event) => {
                  if (disabled) return;
                  handleDragStart(event, { type: 'anchor', anchorId: anchor.id });
                }}
                onPointerMove={disabled ? undefined : handleDragMove}
                onPointerUp={handleDragEnd}
                onPointerCancel={handleDragEnd}
                onLostPointerCapture={handleDragEnd}
              />
            </g>
          );
        })}
      </svg>
      <div className="stroke-spline-overlay__toolbar">
        <label className="stroke-spline-overlay__closed-toggle">
          <input
            type="checkbox"
            checked={spline.closed}
            onChange={(event) => {
              onClosedChange(event.currentTarget.checked);
            }}
            disabled={disabled}
          />
          <span>{closedLabel}</span>
        </label>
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
    </div>
  );
}
