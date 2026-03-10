import type { TabletInputPoint } from '@/stores/tablet';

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
  const normalizedPressure = toFiniteNumber(pressure);
  return Math.max(0, normalizedPressure) * RAW_INPUT_MAX_STROKE_WIDTH_PX;
}

export function getRawInputPressureRatio(
  point: Pick<TabletInputPoint, 'source' | 'raw_pressure' | 'raw_pressure_max' | 'pressure_0_1'>
): number | null {
  const { raw_pressure: rawPressure, raw_pressure_max: rawPressureMax } = point;
  if (
    typeof rawPressure === 'number' &&
    Number.isFinite(rawPressure) &&
    typeof rawPressureMax === 'number' &&
    Number.isFinite(rawPressureMax) &&
    rawPressureMax > 0
  ) {
    return rawPressure / rawPressureMax;
  }
  if (point.source === 'wintab') {
    return null;
  }
  return toFiniteNumber(point.pressure_0_1);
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
