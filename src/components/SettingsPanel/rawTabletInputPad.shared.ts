import type { TabletInputPoint } from '@/stores/tablet';

export const RAW_INPUT_MIN_STROKE_WIDTH_PX = 1;
export const RAW_INPUT_MAX_STROKE_WIDTH_PX = 18;

export interface RawInputPadRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface RawInputPadProjectedPoint {
  x: number;
  y: number;
  isInside: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toFiniteNumber(value: number, fallback: number = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

export function getRawInputStrokeWidth(pressure: number): number {
  const normalizedPressure = clamp(toFiniteNumber(pressure), 0, 1);
  return (
    RAW_INPUT_MIN_STROKE_WIDTH_PX +
    normalizedPressure * (RAW_INPUT_MAX_STROKE_WIDTH_PX - RAW_INPUT_MIN_STROKE_WIDTH_PX)
  );
}

export function resolveRawInputClientPosition(
  point: Pick<TabletInputPoint, 'x_px' | 'y_px' | 'debug_coords'>
): { clientX: number; clientY: number } {
  const clientX = toFiniteNumber(point.debug_coords?.client_x_css_px ?? point.x_px);
  const clientY = toFiniteNumber(point.debug_coords?.client_y_css_px ?? point.y_px);
  return { clientX, clientY };
}

export function projectClientPointToRawPad(
  clientX: number,
  clientY: number,
  rect: RawInputPadRect
): RawInputPadProjectedPoint {
  const localX = toFiniteNumber(clientX) - rect.left;
  const localY = toFiniteNumber(clientY) - rect.top;
  const isInside = localX >= 0 && localX <= rect.width && localY >= 0 && localY <= rect.height;
  return {
    x: clamp(localX, 0, rect.width),
    y: clamp(localY, 0, rect.height),
    isInside,
  };
}
