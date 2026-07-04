export interface SkyspherePreviewAngles {
  yaw: number;
  pitch: number;
}

export interface SkysphereProjectionResult {
  x: number;
  y: number;
  u: number;
  v: number;
}

export interface SkysphereDirection {
  x: number;
  y: number;
  z: number;
}

export interface SkysphereUnwrapState {
  lastU: number | null;
  lastUnwrappedX: number | null;
}

export const SKYSPHERE_PREVIEW_FOV_DEGREES = 55;

const HALF_PI = Math.PI / 2;
const FULL_TURN = Math.PI * 2;
const POLE_EPSILON_UV = 1e-4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function positiveModulo(value: number, modulo: number): number {
  const result = value % modulo;
  return result < 0 ? result + modulo : result;
}

function assertFinitePositive(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`[skysphereProjection] ${label} must be a positive finite number`);
  }
}

function normalizeDirection(direction: SkysphereDirection): SkysphereDirection {
  const length = Math.hypot(direction.x, direction.y, direction.z);
  if (!Number.isFinite(length) || length <= 0) {
    throw new Error('[skysphereProjection] Cannot normalize an invalid direction');
  }
  return {
    x: direction.x / length,
    y: direction.y / length,
    z: direction.z / length,
  };
}

export function clampSkyspherePitch(pitch: number): number {
  return clamp(pitch, -HALF_PI + 0.01, HALF_PI - 0.01);
}

export function projectSkysphereUvToDirection(u: number, v: number): SkysphereDirection {
  const phi = (positiveModulo(u, 1) - 0.5) * FULL_TURN;
  const theta = clamp(v, 0, 1) * Math.PI;
  const sinTheta = Math.sin(theta);
  return {
    x: sinTheta * Math.sin(phi),
    y: Math.cos(theta),
    z: sinTheta * Math.cos(phi),
  };
}

export function projectDirectionToSkysphereDoc(params: {
  direction: SkysphereDirection;
  documentWidth: number;
  documentHeight: number;
}): SkysphereProjectionResult {
  const { documentWidth, documentHeight } = params;
  assertFinitePositive(documentWidth, 'documentWidth');
  assertFinitePositive(documentHeight, 'documentHeight');

  const direction = normalizeDirection(params.direction);
  const u = positiveModulo(Math.atan2(direction.x, direction.z) / FULL_TURN + 0.5, 1);
  const v = clamp(
    Math.acos(clamp(direction.y, -1, 1)) / Math.PI,
    POLE_EPSILON_UV,
    1 - POLE_EPSILON_UV
  );
  return {
    x: u * documentWidth,
    y: v * documentHeight,
    u,
    v,
  };
}

export function projectScreenToSkysphereDoc(params: {
  ndcX: number;
  ndcY: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
}): SkysphereProjectionResult {
  const { ndcX, ndcY, angles, documentWidth, documentHeight } = params;
  assertFinitePositive(documentWidth, 'documentWidth');
  assertFinitePositive(documentHeight, 'documentHeight');
  if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) {
    throw new Error('[skysphereProjection] ndcX and ndcY must be finite');
  }

  const tanHalfFovY = Math.tan((SKYSPHERE_PREVIEW_FOV_DEGREES * Math.PI) / 360);
  const aspect = documentWidth / documentHeight;
  const localX = ndcX * tanHalfFovY * aspect;
  const localY = ndcY * tanHalfFovY;
  const local = normalizeDirection({ x: localX, y: localY, z: 1 });

  const pitch = clampSkyspherePitch(angles.pitch);
  const cosYaw = Math.cos(angles.yaw);
  const sinYaw = Math.sin(angles.yaw);
  const cosPitch = Math.cos(pitch);
  const sinPitch = Math.sin(pitch);

  const pitchedY = local.y * cosPitch - local.z * sinPitch;
  const pitchedZ = local.y * sinPitch + local.z * cosPitch;
  const worldX = local.x * cosYaw + pitchedZ * sinYaw;
  const worldZ = -local.x * sinYaw + pitchedZ * cosYaw;

  return projectDirectionToSkysphereDoc({
    direction: { x: worldX, y: pitchedY, z: worldZ },
    documentWidth,
    documentHeight,
  });
}

export function projectClientPointToSkysphereDoc(params: {
  rect: DOMRectReadOnly;
  clientX: number;
  clientY: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
}): SkysphereProjectionResult | null {
  const { rect, clientX, clientY, angles, documentWidth, documentHeight } = params;
  if (
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return null;
  }
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return null;
  }

  const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
  return projectScreenToSkysphereDoc({
    ndcX,
    ndcY,
    angles,
    documentWidth,
    documentHeight,
  });
}

export function createSkysphereUnwrapState(): SkysphereUnwrapState {
  return { lastU: null, lastUnwrappedX: null };
}

export function unwrapSkysphereProjectedX(params: {
  u: number;
  width: number;
  state: SkysphereUnwrapState;
}): number {
  const { u, width, state } = params;
  assertFinitePositive(width, 'width');
  const wrappedU = positiveModulo(u, 1);
  if (state.lastU === null || state.lastUnwrappedX === null) {
    const x = wrappedU * width;
    state.lastU = wrappedU;
    state.lastUnwrappedX = x;
    return x;
  }

  let deltaU = wrappedU - state.lastU;
  if (deltaU > 0.5) deltaU -= 1;
  if (deltaU < -0.5) deltaU += 1;
  const x = state.lastUnwrappedX + deltaU * width;
  state.lastU = wrappedU;
  state.lastUnwrappedX = x;
  return x;
}
