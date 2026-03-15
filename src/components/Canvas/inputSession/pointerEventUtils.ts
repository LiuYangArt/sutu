import { clientToCanvasPoint } from '../canvasGeometry';
import type { ToolType } from '@/stores/tool';

export function pointerEventToCanvasPoint(
  canvas: HTMLCanvasElement,
  event: Pick<PointerEvent, 'clientX' | 'clientY'>,
  rect?: DOMRect
): { x: number; y: number } {
  return clientToCanvasPoint(canvas, event.clientX, event.clientY, rect);
}

function getDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

export function normalizedPointerDownPhysicalX(event: Pick<PointerEvent, 'clientX'>): number {
  const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
  return clientX * getDevicePixelRatio();
}

export function normalizedPointerDownPhysicalY(event: Pick<PointerEvent, 'clientY'>): number {
  const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
  return clientY * getDevicePixelRatio();
}

export function isStrokeTool(tool: ToolType): boolean {
  return tool === 'brush' || tool === 'eraser';
}

export function resolvePointerEventHostTimeUsForSeed(evt: Pick<PointerEvent, 'timeStamp'>): number {
  if (typeof evt.timeStamp === 'number' && Number.isFinite(evt.timeStamp) && evt.timeStamp >= 0) {
    const perf = typeof performance !== 'undefined' ? performance : null;
    const timeOrigin =
      perf && typeof perf.timeOrigin === 'number' && Number.isFinite(perf.timeOrigin)
        ? perf.timeOrigin
        : null;
    if (typeof timeOrigin === 'number' && timeOrigin > 0) {
      return Math.max(0, Math.round((timeOrigin + evt.timeStamp) * 1000));
    }
    return Math.max(0, Math.round(evt.timeStamp * 1000));
  }
  return Math.max(0, Math.round(Date.now() * 1000));
}
