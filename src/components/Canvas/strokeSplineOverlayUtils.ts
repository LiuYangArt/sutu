import type { TransformPoint } from '@/types/transform';
import type { TransformHandleKind } from './transformMath';
import type {
  SplineFrameBounds,
  SplinePathModel,
  SplineTransformCorner,
} from './splineStroke/types';

export function stopPointerPropagation(event: React.PointerEvent<HTMLElement>): void {
  event.stopPropagation();
}

export function isSecondaryPointerEvent(
  event: React.PointerEvent<HTMLElement | SVGElement>
): boolean {
  return event.button === 2 || event.buttons === 2;
}

export function isTextInputTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

export function isPlainEnter(event: KeyboardEvent): boolean {
  return (
    event.code === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
  );
}

export function toScreenX(canvasX: number, scale: number, offsetX: number): number {
  return offsetX + canvasX * scale;
}

export function toScreenY(canvasY: number, scale: number, offsetY: number): number {
  return offsetY + canvasY * scale;
}

export function toCanvasPoint(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  scale: number,
  offsetX: number,
  offsetY: number
): { x: number; y: number } {
  const localX = clientX - rect.left;
  const localY = clientY - rect.top;
  return {
    x: (localX - offsetX) / scale,
    y: (localY - offsetY) / scale,
  };
}

export function buildSplinePathD(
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

export function buildFrameQuad(frameBounds: SplineFrameBounds): TransformPoint[] {
  return [
    { x: frameBounds.x, y: frameBounds.y },
    { x: frameBounds.x + frameBounds.width, y: frameBounds.y },
    { x: frameBounds.x + frameBounds.width, y: frameBounds.y + frameBounds.height },
    { x: frameBounds.x, y: frameBounds.y + frameBounds.height },
  ];
}

export function resolveTransformCorner(kind: TransformHandleKind): SplineTransformCorner | null {
  switch (kind) {
    case 'corner-tl':
      return 'tl';
    case 'corner-tr':
      return 'tr';
    case 'corner-br':
      return 'br';
    case 'corner-bl':
      return 'bl';
    default:
      return null;
  }
}

export function normalizeSplineTransformHover(kind: TransformHandleKind): TransformHandleKind {
  if (kind === 'body' || kind === 'outside-rotate' || kind === 'pivot') {
    return kind;
  }
  return resolveTransformCorner(kind) ? kind : 'none';
}
