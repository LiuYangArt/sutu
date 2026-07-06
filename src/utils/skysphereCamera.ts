export const SKYSPHERE_DEFAULT_FOV_DEGREES = 55;
export const SKYSPHERE_MIN_FOV_DEGREES = 20;
export const SKYSPHERE_MAX_FOV_DEGREES = 100;

const SKYSPHERE_FOV_WHEEL_SENSITIVITY = 0.0012;

export function clampSkysphereFovDegrees(fovDegrees: number): number {
  if (!Number.isFinite(fovDegrees)) {
    throw new Error('[skysphereCamera] FOV must be finite');
  }
  return Math.min(SKYSPHERE_MAX_FOV_DEGREES, Math.max(SKYSPHERE_MIN_FOV_DEGREES, fovDegrees));
}

export function resolveSkysphereFovDegrees(fovDegrees: number | null | undefined): number {
  return fovDegrees === null || fovDegrees === undefined
    ? SKYSPHERE_DEFAULT_FOV_DEGREES
    : clampSkysphereFovDegrees(fovDegrees);
}

export function getSkysphereTanHalfFovY(fovDegrees: number | null | undefined): number {
  return Math.tan((resolveSkysphereFovDegrees(fovDegrees) * Math.PI) / 360);
}

export function zoomSkysphereFovByWheelDelta(
  currentFovDegrees: number | null | undefined,
  wheelDeltaY: number
): number {
  if (!Number.isFinite(wheelDeltaY)) {
    throw new Error('[skysphereCamera] Wheel delta must be finite');
  }
  const currentFov = resolveSkysphereFovDegrees(currentFovDegrees);
  return clampSkysphereFovDegrees(
    currentFov * Math.exp(wheelDeltaY * SKYSPHERE_FOV_WHEEL_SENSITIVITY)
  );
}
