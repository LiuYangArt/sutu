export const FAN_BRUSH_REFERENCE_DISTORTION = 0.8;
export const FAN_BRUSH_REFERENCE_CONTROL = 58;
export const FAN_BRUSH_SMEAR = 0.3;
export const FAN_BRUSH_BRISTLE_MIN_ALPHA = 0.04;

export interface FanBrushSamplingParameters {
  distortion: number;
  colorJitter: number;
  vibrancy: number;
  textureScaleX: number;
  textureScaleY: number;
}

export function computeFanBrushSamplingParameters(input: {
  distortion: number;
  colorJitter: number;
  saturation: number;
  textureScaleX: number;
  textureScaleY: number;
}): FanBrushSamplingParameters {
  const distortion = Math.min(
    1.2,
    (Math.max(0, input.distortion) / FAN_BRUSH_REFERENCE_CONTROL) * FAN_BRUSH_REFERENCE_DISTORTION
  );
  const distortionScale = 1 + 0.45 * distortion;
  return {
    distortion,
    colorJitter: Math.min(1, Math.max(0, input.colorJitter) / 100) * 0.5,
    vibrancy: Math.min(2, Math.max(0, input.saturation) * 2),
    textureScaleX: input.textureScaleX / distortionScale,
    textureScaleY: input.textureScaleY / distortionScale,
  };
}

export function fanBrushTextureUvRange(center: number, scale: number): readonly [number, number] {
  return [center - 0.5 / scale, center + 0.5 / scale];
}
