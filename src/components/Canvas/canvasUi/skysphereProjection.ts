import { getSkysphereTanHalfFovY, SKYSPHERE_DEFAULT_FOV_DEGREES } from '@/utils/skysphereCamera';

export interface SkyspherePreviewAngles {
  yaw: number;
  pitch: number;
  fovDegrees?: number;
}

export interface SkysphereProjectionResult {
  x: number;
  y: number;
  u: number;
  v: number;
}

export interface SkysphereImagePlaneProjectionResult {
  x: number;
  y: number;
  ndcX: number;
  ndcY: number;
  viewZ: number;
  visible: boolean;
}

export interface SkysphereImageCircleDocBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  wrapsSeam: boolean;
  coversPole: boolean;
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

export const SKYSPHERE_PREVIEW_FOV_DEGREES = SKYSPHERE_DEFAULT_FOV_DEGREES;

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

  const tanHalfFovY = getSkysphereTanHalfFovY(angles.fovDegrees);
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

export function projectSkysphereDocToImagePlane(params: {
  x: number;
  y: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
  surfaceWidth?: number;
  surfaceHeight?: number;
}): SkysphereImagePlaneProjectionResult {
  const { x, y, angles, documentWidth, documentHeight } = params;
  assertFinitePositive(documentWidth, 'documentWidth');
  assertFinitePositive(documentHeight, 'documentHeight');
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('[skysphereProjection] doc x and y must be finite');
  }
  const surfaceWidth = params.surfaceWidth ?? documentWidth;
  const surfaceHeight = params.surfaceHeight ?? documentHeight;
  assertFinitePositive(surfaceWidth, 'surfaceWidth');
  assertFinitePositive(surfaceHeight, 'surfaceHeight');

  const direction = projectSkysphereUvToDirection(x / documentWidth, y / documentHeight);
  const pitch = clampSkyspherePitch(angles.pitch);
  const cosYaw = Math.cos(angles.yaw);
  const sinYaw = Math.sin(angles.yaw);
  const cosPitch = Math.cos(pitch);
  const sinPitch = Math.sin(pitch);

  const yawX = direction.x * cosYaw - direction.z * sinYaw;
  const yawZ = direction.x * sinYaw + direction.z * cosYaw;
  const viewY = direction.y * cosPitch + yawZ * sinPitch;
  const viewZ = -direction.y * sinPitch + yawZ * cosPitch;

  const tanHalfFovY = getSkysphereTanHalfFovY(angles.fovDegrees);
  const aspect = documentWidth / documentHeight;
  const ndcX = yawX / (tanHalfFovY * aspect * viewZ);
  const ndcY = viewY / (tanHalfFovY * viewZ);
  const imageX = (ndcX + 1) * 0.5 * surfaceWidth;
  const imageY = (1 - ndcY) * 0.5 * surfaceHeight;
  const visible = viewZ > 0 && ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1;

  return {
    x: imageX,
    y: imageY,
    ndcX,
    ndcY,
    viewZ,
    visible,
  };
}

function computeCircularSampleCount(radius: number): number {
  const circumference = Math.max(32, 2 * Math.PI * Math.max(1, radius));
  return Math.max(32, Math.min(256, Math.ceil(circumference / 8)));
}

export function computeSkysphereImageCircleDocBounds(params: {
  centerX: number;
  centerY: number;
  radius: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
  surfaceWidth?: number;
  surfaceHeight?: number;
  margin?: number;
}): SkysphereImageCircleDocBounds {
  const { centerX, centerY, radius, angles, documentWidth, documentHeight, margin = 2 } = params;
  assertFinitePositive(documentWidth, 'documentWidth');
  assertFinitePositive(documentHeight, 'documentHeight');
  const surfaceWidth = params.surfaceWidth ?? documentWidth;
  const surfaceHeight = params.surfaceHeight ?? documentHeight;
  assertFinitePositive(surfaceWidth, 'surfaceWidth');
  assertFinitePositive(surfaceHeight, 'surfaceHeight');
  if (!Number.isFinite(centerX) || !Number.isFinite(centerY) || !Number.isFinite(radius)) {
    throw new Error('[skysphereProjection] circle center and radius must be finite');
  }

  const sampleCount = computeCircularSampleCount(radius + margin);
  const samples: SkysphereProjectionResult[] = [];
  const sampleScreenPoint = (x: number, y: number): void => {
    const ndcX = (x / surfaceWidth) * 2 - 1;
    const ndcY = 1 - (y / surfaceHeight) * 2;
    samples.push(
      projectScreenToSkysphereDoc({
        ndcX,
        ndcY,
        angles,
        documentWidth,
        documentHeight,
      })
    );
  };

  sampleScreenPoint(centerX, centerY);
  const sampleRadius = Math.max(0, radius + margin);
  for (let i = 0; i < sampleCount; i += 1) {
    const angle = (i / sampleCount) * FULL_TURN;
    sampleScreenPoint(
      centerX + Math.cos(angle) * sampleRadius,
      centerY + Math.sin(angle) * sampleRadius
    );
  }

  let minY = Infinity;
  let maxY = -Infinity;
  const uSamples = samples.map((sample) => {
    minY = Math.min(minY, sample.y);
    maxY = Math.max(maxY, sample.y);
    return positiveModulo(sample.u, 1);
  });

  uSamples.sort((a, b) => a - b);
  let largestGap = -Infinity;
  let gapStartIndex = 0;
  for (let i = 0; i < uSamples.length; i += 1) {
    const current = uSamples[i]!;
    const next = uSamples[(i + 1) % uSamples.length]! + (i === uSamples.length - 1 ? 1 : 0);
    const gap = next - current;
    if (gap > largestGap) {
      largestGap = gap;
      gapStartIndex = i;
    }
  }

  const coveredSpan = Math.max(0, 1 - largestGap);
  const wrapsSeam = gapStartIndex !== uSamples.length - 1;
  const poleMargin = Math.max(margin, documentHeight * 0.02);
  const coversPole = minY <= poleMargin || maxY >= documentHeight - poleMargin;
  const xMargin = Math.max(margin, documentWidth * 0.0025);
  let minX: number;
  let maxX: number;
  if (coversPole || coveredSpan >= 0.5 || wrapsSeam) {
    minX = 0;
    maxX = documentWidth;
  } else {
    const startU = positiveModulo(uSamples[(gapStartIndex + 1) % uSamples.length]!, 1);
    minX = startU * documentWidth - xMargin;
    maxX = (startU + coveredSpan) * documentWidth + xMargin;
  }

  const y = Math.max(0, Math.floor(minY - margin));
  const bottom = Math.min(documentHeight, Math.ceil(maxY + margin));

  return {
    x: Math.floor(minX),
    y,
    width: Math.max(0, Math.ceil(maxX) - Math.floor(minX)),
    height: Math.max(0, bottom - y),
    wrapsSeam,
    coversPole,
  };
}

export function projectClientPointToSkysphereImagePlane(params: {
  rect: DOMRectReadOnly;
  clientX: number;
  clientY: number;
  surfaceWidth: number;
  surfaceHeight: number;
}): { x: number; y: number } | null {
  const { rect, clientX, clientY, surfaceWidth, surfaceHeight } = params;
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
  assertFinitePositive(surfaceWidth, 'surfaceWidth');
  assertFinitePositive(surfaceHeight, 'surfaceHeight');

  return {
    x: ((clientX - rect.left) / rect.width) * surfaceWidth,
    y: ((clientY - rect.top) / rect.height) * surfaceHeight,
  };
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
