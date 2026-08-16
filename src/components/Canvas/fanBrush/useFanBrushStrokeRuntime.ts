import { useCallback, useRef } from 'react';
import { FAN_BRUSH_STYLES, useFanBrushStore } from '@/stores/fanBrush';
import { FAN_BRUSH_TEXTURES } from '@/stores/fanBrushTextures';
import { useToolStore } from '@/stores/tool';
import {
  compactFanBrushPoints,
  MAX_FAN_BRUSH_POINTS,
  shouldAppendFanBrushPoint,
  type FanBrushPoint,
  type FanBrushRenderSettings,
} from '@/gpu/fanBrush/fanBrushGeometry';

export function useFanBrushStrokeRuntime(renderFanBrush?: (points: readonly FanBrushPoint[], settings: FanBrushRenderSettings) => void) {
  const pointsRef = useRef<FanBrushPoint[]>([]);
  const settingsRef = useRef<FanBrushRenderSettings | null>(null);
  const begin = useCallback(() => {
    const state = useFanBrushStore.getState();
    const style = FAN_BRUSH_STYLES[state.styleId];
    settingsRef.current = {
      styleId: state.styleId, opacity: state.opacity, bristleDensity: state.bristleDensity,
      textureId: state.textureId, distortion: state.distortion, colorJitter: state.colorJitter,
      color: useToolStore.getState().brushColor, texture: FAN_BRUSH_TEXTURES[state.textureId],
      strokeSeed: Math.random() * 10000,
      bristleWidth: style.bristleWidth, edgeFade: style.edgeFade, noiseFrequency: style.noiseFrequency,
      saturation: style.saturation, seedOffset: style.seedOffset,
    };
    pointsRef.current = [];
  }, []);
  const process = useCallback((x: number, y: number, pressure: number, pointIndex?: number) => {
    const previous = pointsRef.current[pointsRef.current.length - 1];
    const next: FanBrushPoint = {
      x,
      y,
      pressure: Math.max(0.01, Math.min(1, pressure)),
      index: pointIndex ?? (previous?.index ?? -1) + 1,
    };
    if (!shouldAppendFanBrushPoint(pointsRef.current, next)) return;
    const points = pointsRef.current.length >= MAX_FAN_BRUSH_POINTS
      ? compactFanBrushPoints(pointsRef.current)
      : pointsRef.current;
    pointsRef.current = [...points, next];
    const settings = settingsRef.current;
    if (!settings) return;
    if (!renderFanBrush) throw new Error('Fan brush renderer is unavailable');
    renderFanBrush(pointsRef.current, settings);
  }, [renderFanBrush]);
  const reset = useCallback(() => { pointsRef.current = []; settingsRef.current = null; }, []);
  return { begin, process, reset };
}
