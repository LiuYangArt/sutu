export interface CanvasRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function roundDelta(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value);
}

export function normalizeClipRect(
  rect: CanvasRect | null,
  width: number,
  height: number
): CanvasRect | null {
  if (!rect) return null;
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(width, Math.ceil(rect.right));
  const bottom = Math.min(height, Math.ceil(rect.bottom));
  if (left >= right || top >= bottom) return null;
  return { left, top, right, bottom };
}

export function intersectRect(a: CanvasRect | null, b: CanvasRect | null): CanvasRect | null {
  if (!a || !b) return null;
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (left >= right || top >= bottom) return null;
  return { left, top, right, bottom };
}

export function unionRect(a: CanvasRect | null, b: CanvasRect | null): CanvasRect | null {
  if (!a) return b;
  if (!b) return a;
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

export function expandRect(
  rect: CanvasRect | null,
  padding: number,
  width: number,
  height: number
): CanvasRect | null {
  if (!rect) return null;
  return normalizeClipRect(
    {
      left: rect.left - padding,
      top: rect.top - padding,
      right: rect.right + padding,
      bottom: rect.bottom + padding,
    },
    width,
    height
  );
}

export function shiftRect(rect: CanvasRect, offsetX: number, offsetY: number): CanvasRect {
  return {
    left: rect.left + offsetX,
    top: rect.top + offsetY,
    right: rect.right + offsetX,
    bottom: rect.bottom + offsetY,
  };
}

export function clearCanvasWithOptionalClip(args: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  clipRect: CanvasRect | null;
}): void {
  const { ctx, width, height, clipRect } = args;
  if (!clipRect) {
    ctx.clearRect(0, 0, width, height);
    return;
  }

  const w = clipRect.right - clipRect.left;
  const h = clipRect.bottom - clipRect.top;
  if (w <= 0 || h <= 0) return;
  ctx.clearRect(clipRect.left, clipRect.top, w, h);
}

export function copyCanvasContent(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  clipRect: CanvasRect | null
): void {
  if (!clipRect) {
    ctx.clearRect(0, 0, source.width, source.height);
    ctx.drawImage(source, 0, 0);
    return;
  }

  const sw = clipRect.right - clipRect.left;
  const sh = clipRect.bottom - clipRect.top;
  if (sw <= 0 || sh <= 0) return;
  ctx.clearRect(clipRect.left, clipRect.top, sw, sh);
  ctx.drawImage(source, clipRect.left, clipRect.top, sw, sh, clipRect.left, clipRect.top, sw, sh);
}

export function drawCanvasAtOffset(
  ctx: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  offsetX: number,
  offsetY: number,
  clipRect: CanvasRect | null
): void {
  if (!clipRect) {
    ctx.drawImage(source, offsetX, offsetY);
    return;
  }

  const sourceLeft = clipRect.left - offsetX;
  const sourceTop = clipRect.top - offsetY;
  const sourceRight = clipRect.right - offsetX;
  const sourceBottom = clipRect.bottom - offsetY;

  const sx = Math.max(0, sourceLeft);
  const sy = Math.max(0, sourceTop);
  const ex = Math.min(source.width, sourceRight);
  const ey = Math.min(source.height, sourceBottom);
  const sw = ex - sx;
  const sh = ey - sy;
  if (sw <= 0 || sh <= 0) return;

  const dx = sx + offsetX;
  const dy = sy + offsetY;
  ctx.drawImage(source, sx, sy, sw, sh, dx, dy, sw, sh);
}
