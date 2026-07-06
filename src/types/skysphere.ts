export type StrokeSurfaceMode = 'plane' | 'skysphere3d';

export interface SkysphereAngles {
  yaw: number;
  pitch: number;
  fovDegrees?: number;
}

export interface SkysphereStrokeProjectionContext {
  angles: SkysphereAngles;
  documentWidth: number;
  documentHeight: number;
  surfaceWidth: number;
  surfaceHeight: number;
}

export function areSkysphereProjectionContextsEqual(
  a: SkysphereStrokeProjectionContext | null | undefined,
  b: SkysphereStrokeProjectionContext | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.angles.yaw === b.angles.yaw &&
    a.angles.pitch === b.angles.pitch &&
    a.angles.fovDegrees === b.angles.fovDegrees &&
    a.documentWidth === b.documentWidth &&
    a.documentHeight === b.documentHeight &&
    a.surfaceWidth === b.surfaceWidth &&
    a.surfaceHeight === b.surfaceHeight
  );
}
