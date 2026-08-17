export interface StrokeDebugRect {
  rect: { left: number; top: number; right: number; bottom: number };
  label: string;
  color: string;
}

export function drawStrokeDebugRects(
  ctx: CanvasRenderingContext2D,
  rects: readonly StrokeDebugRect[]
): void {
  if (rects.length === 0) return;
  ctx.save();
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 2]);
  ctx.font = '12px monospace';
  ctx.textBaseline = 'top';
  for (const { rect, label, color } of rects) {
    const left = Math.max(0, Math.floor(rect.left));
    const top = Math.max(0, Math.floor(rect.top));
    const right = Math.min(ctx.canvas.width, Math.ceil(rect.right));
    const bottom = Math.min(ctx.canvas.height, Math.ceil(rect.bottom));
    if (right <= left || bottom <= top) continue;
    ctx.strokeStyle = color;
    ctx.strokeRect(left + 0.5, top + 0.5, right - left, bottom - top);
    ctx.fillStyle = color;
    ctx.fillText(label, left + 2, top + 2);
  }
  ctx.restore();
}
