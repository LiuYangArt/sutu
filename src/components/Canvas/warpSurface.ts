import type {
  TransformPoint,
  WarpCornerId,
  WarpCornerState,
  WarpSoftDeformation,
  WarpSoftFalloff,
  WarpSoftFieldState,
  WarpState,
} from '@/types/transform';

export const WARP_GRID_SIZE = 4;
export const WARP_SOFT_DEFAULT_RADIUS_UV = 0.28;
export const WARP_SOFT_DEFAULT_FALLOFF: WarpSoftFalloff = 'gaussian';
export const WARP_SOFT_DEFAULT_STRENGTH = 1;
export const WARP_SOFT_DEFAULT_MAX_DEFORMATIONS = 24;

const EPSILON = 1e-6;
const WARP_SOFT_MIN_RADIUS = 1e-3;
const WARP_SOFT_MIN_STRENGTH = 1e-3;
const WARP_SOFT_MAX_DEFORMATIONS_LIMIT = 128;

interface CornerMapEntry {
  id: WarpCornerId;
  index: number;
}

const CORNER_INDEX_MAP: CornerMapEntry[] = [
  { id: 'tl', index: 0 },
  { id: 'tr', index: 3 },
  { id: 'br', index: 15 },
  { id: 'bl', index: 12 },
];

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizeFalloff(value: WarpSoftFalloff | undefined): WarpSoftFalloff {
  return value === 'smooth' ? 'smooth' : 'gaussian';
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpPoint(a: TransformPoint, b: TransformPoint, t: number): TransformPoint {
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
  };
}

function addPoint(a: TransformPoint, b: TransformPoint): TransformPoint {
  return { x: a.x + b.x, y: a.y + b.y };
}

function subPoint(a: TransformPoint, b: TransformPoint): TransformPoint {
  return { x: a.x - b.x, y: a.y - b.y };
}

function scalePoint(point: TransformPoint, scale: number): TransformPoint {
  return {
    x: point.x * scale,
    y: point.y * scale,
  };
}

function almostEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= EPSILON;
}

function pointAlmostEqual(a: TransformPoint, b: TransformPoint): boolean {
  return almostEqual(a.x, b.x) && almostEqual(a.y, b.y);
}

function clonePoint(point: TransformPoint): TransformPoint {
  return { x: point.x, y: point.y };
}

function cloneWarpSoftDeformation(deformation: WarpSoftDeformation): WarpSoftDeformation {
  return {
    centerUv: clonePoint(deformation.centerUv),
    deltaCanvas: clonePoint(deformation.deltaCanvas),
    radiusUv: deformation.radiusUv,
    falloff: deformation.falloff,
    strength: deformation.strength,
  };
}

function normalizeWarpSoftDeformation(args: {
  deformation: Partial<WarpSoftDeformation> | undefined;
  defaults: Pick<WarpSoftFieldState, 'defaultRadiusUv' | 'defaultFalloff' | 'defaultStrength'>;
}): WarpSoftDeformation {
  const { deformation, defaults } = args;
  return {
    centerUv: {
      x: clamp01(deformation?.centerUv?.x ?? 0.5),
      y: clamp01(deformation?.centerUv?.y ?? 0.5),
    },
    deltaCanvas: {
      x: deformation?.deltaCanvas?.x ?? 0,
      y: deformation?.deltaCanvas?.y ?? 0,
    },
    radiusUv: clampNumber(
      deformation?.radiusUv ?? defaults.defaultRadiusUv,
      WARP_SOFT_MIN_RADIUS,
      2
    ),
    falloff: normalizeFalloff(deformation?.falloff ?? defaults.defaultFalloff),
    strength: clampNumber(
      deformation?.strength ?? defaults.defaultStrength,
      WARP_SOFT_MIN_STRENGTH,
      8
    ),
  };
}

export function createDefaultWarpSoftFieldState(): WarpSoftFieldState {
  return {
    deformations: [],
    defaultRadiusUv: WARP_SOFT_DEFAULT_RADIUS_UV,
    defaultFalloff: WARP_SOFT_DEFAULT_FALLOFF,
    defaultStrength: WARP_SOFT_DEFAULT_STRENGTH,
    maxDeformations: WARP_SOFT_DEFAULT_MAX_DEFORMATIONS,
  };
}

export function normalizeWarpSoftFieldState(
  softField?: Partial<WarpSoftFieldState> | null
): WarpSoftFieldState {
  const defaults = createDefaultWarpSoftFieldState();
  const defaultRadiusUv = clampNumber(
    softField?.defaultRadiusUv ?? defaults.defaultRadiusUv,
    WARP_SOFT_MIN_RADIUS,
    2
  );
  const defaultStrength = clampNumber(
    softField?.defaultStrength ?? defaults.defaultStrength,
    WARP_SOFT_MIN_STRENGTH,
    8
  );
  const defaultFalloff = normalizeFalloff(softField?.defaultFalloff ?? defaults.defaultFalloff);
  const maxDeformations = clampInteger(
    softField?.maxDeformations ?? defaults.maxDeformations,
    1,
    WARP_SOFT_MAX_DEFORMATIONS_LIMIT
  );
  const normalizedDefaults = { defaultRadiusUv, defaultFalloff, defaultStrength };
  const rawDeformations = Array.isArray(softField?.deformations) ? softField.deformations : [];
  const normalizedDeformations = rawDeformations.map((deformation) =>
    normalizeWarpSoftDeformation({
      deformation,
      defaults: normalizedDefaults,
    })
  );
  return {
    deformations: normalizedDeformations.slice(-maxDeformations),
    defaultRadiusUv,
    defaultFalloff,
    defaultStrength,
    maxDeformations,
  };
}

export function ensureWarpSoftFieldState(warp: WarpState): WarpSoftFieldState {
  if (!warp.softField) {
    warp.softField = createDefaultWarpSoftFieldState();
    return warp.softField;
  }
  warp.softField = normalizeWarpSoftFieldState(warp.softField);
  return warp.softField;
}

function findClosestDeformationPair(
  deformations: readonly WarpSoftDeformation[]
): [number, number] | null {
  if (deformations.length < 2) return null;
  let bestPair: [number, number] | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (let i = 0; i < deformations.length; i += 1) {
    const a = deformations[i];
    if (!a) continue;
    for (let j = i + 1; j < deformations.length; j += 1) {
      const b = deformations[j];
      if (!b) continue;
      const dx = a.centerUv.x - b.centerUv.x;
      const dy = a.centerUv.y - b.centerUv.y;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestPair = [i, j];
      }
    }
  }
  return bestPair;
}

function mergeSoftDeformations(
  a: WarpSoftDeformation,
  b: WarpSoftDeformation
): WarpSoftDeformation {
  const weightA = Math.max(WARP_SOFT_MIN_STRENGTH, a.strength);
  const weightB = Math.max(WARP_SOFT_MIN_STRENGTH, b.strength);
  const weightSum = weightA + weightB;
  const carryStrength = Math.max(weightA, weightB);
  const vectorA = {
    x: a.deltaCanvas.x * a.strength,
    y: a.deltaCanvas.y * a.strength,
  };
  const vectorB = {
    x: b.deltaCanvas.x * b.strength,
    y: b.deltaCanvas.y * b.strength,
  };
  const mergedVector = {
    x: vectorA.x + vectorB.x,
    y: vectorA.y + vectorB.y,
  };
  return {
    centerUv: {
      x: clamp01((a.centerUv.x * weightA + b.centerUv.x * weightB) / weightSum),
      y: clamp01((a.centerUv.y * weightA + b.centerUv.y * weightB) / weightSum),
    },
    deltaCanvas: {
      x: mergedVector.x / carryStrength,
      y: mergedVector.y / carryStrength,
    },
    radiusUv: Math.max(a.radiusUv, b.radiusUv),
    falloff: weightA >= weightB ? a.falloff : b.falloff,
    strength: clampNumber(carryStrength, WARP_SOFT_MIN_STRENGTH, 8),
  };
}

function mergeNearestDeformationInPlace(deformations: WarpSoftDeformation[]): void {
  const pair = findClosestDeformationPair(deformations);
  if (!pair) return;
  const [leftIndex, rightIndex] = pair;
  const left = deformations[leftIndex];
  const right = deformations[rightIndex];
  if (!left || !right) return;
  deformations[leftIndex] = mergeSoftDeformations(left, right);
  deformations.splice(rightIndex, 1);
}

export function appendWarpSoftDeformation(
  warp: WarpState,
  deformation: Partial<WarpSoftDeformation>
): number {
  const softField = ensureWarpSoftFieldState(warp);
  const nextDeformations = softField.deformations.map((item) => cloneWarpSoftDeformation(item));
  while (nextDeformations.length >= softField.maxDeformations) {
    if (nextDeformations.length <= 1) {
      nextDeformations.shift();
      break;
    }
    mergeNearestDeformationInPlace(nextDeformations);
  }
  const nextDeformation = normalizeWarpSoftDeformation({
    deformation,
    defaults: softField,
  });
  nextDeformations.push(nextDeformation);
  softField.deformations = nextDeformations;
  return nextDeformations.length - 1;
}

export function updateWarpSoftDeformationDelta(
  warp: WarpState,
  index: number,
  deltaCanvas: TransformPoint
): void {
  const softField = ensureWarpSoftFieldState(warp);
  const target = softField.deformations[index];
  if (!target) return;
  target.deltaCanvas = {
    x: deltaCanvas.x,
    y: deltaCanvas.y,
  };
}

export function removeWarpSoftDeformation(warp: WarpState, index: number): void {
  const softField = ensureWarpSoftFieldState(warp);
  if (index < 0 || index >= softField.deformations.length) return;
  softField.deformations.splice(index, 1);
}

function cubicBezier(
  p0: TransformPoint,
  p1: TransformPoint,
  p2: TransformPoint,
  p3: TransformPoint,
  t: number
): TransformPoint {
  const omt = 1 - t;
  const omt2 = omt * omt;
  const omt3 = omt2 * omt;
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x: omt3 * p0.x + 3 * omt2 * t * p1.x + 3 * omt * t2 * p2.x + t3 * p3.x,
    y: omt3 * p0.y + 3 * omt2 * t * p1.y + 3 * omt * t2 * p2.y + t3 * p3.y,
  };
}

export function getWarpAnchorIndex(row: number, col: number, gridSize = WARP_GRID_SIZE): number {
  return row * gridSize + col;
}

export function getWarpAnchorRowCol(
  index: number,
  gridSize = WARP_GRID_SIZE
): {
  row: number;
  col: number;
} {
  const safeIndex = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  return {
    row: Math.floor(safeIndex / gridSize),
    col: safeIndex % gridSize,
  };
}

export function getWarpCornerIdFromAnchorIndex(index: number): WarpCornerId | null {
  const entry = CORNER_INDEX_MAP.find((item) => item.index === index);
  return entry?.id ?? null;
}

export function isWarpBoundaryAnchorIndex(index: number, gridSize = WARP_GRID_SIZE): boolean {
  const { row, col } = getWarpAnchorRowCol(index, gridSize);
  const last = gridSize - 1;
  return row === 0 || col === 0 || row === last || col === last;
}

export function isWarpCornerAnchorIndex(index: number, gridSize = WARP_GRID_SIZE): boolean {
  const { row, col } = getWarpAnchorRowCol(index, gridSize);
  const last = gridSize - 1;
  return (
    (row === 0 && col === 0) ||
    (row === 0 && col === last) ||
    (row === last && col === last) ||
    (row === last && col === 0)
  );
}

export function getWarpCornerAnchorIndex(cornerId: WarpCornerId): number {
  const entry = CORNER_INDEX_MAP.find((item) => item.id === cornerId);
  return entry?.index ?? 0;
}

function createDefaultCornerState(args: {
  cornerId: WarpCornerId;
  anchors: readonly TransformPoint[];
}): WarpCornerState {
  const { cornerId, anchors } = args;
  const tl = anchors[0] ?? { x: 0, y: 0 };
  const tr = anchors[3] ?? { x: 0, y: 0 };
  const br = anchors[15] ?? { x: 0, y: 0 };
  const bl = anchors[12] ?? { x: 0, y: 0 };

  switch (cornerId) {
    case 'tl':
      return {
        anchor: clonePoint(tl),
        handleIn: lerpPoint(tl, bl, 1 / 3),
        handleOut: lerpPoint(tl, tr, 1 / 3),
        smooth: false,
      };
    case 'tr':
      return {
        anchor: clonePoint(tr),
        handleIn: lerpPoint(tr, tl, 1 / 3),
        handleOut: lerpPoint(tr, br, 1 / 3),
        smooth: false,
      };
    case 'br':
      return {
        anchor: clonePoint(br),
        handleIn: lerpPoint(br, tr, 1 / 3),
        handleOut: lerpPoint(br, bl, 1 / 3),
        smooth: false,
      };
    case 'bl':
      return {
        anchor: clonePoint(bl),
        handleIn: lerpPoint(bl, br, 1 / 3),
        handleOut: lerpPoint(bl, tl, 1 / 3),
        smooth: false,
      };
  }
}

export function createDefaultWarpStateFromQuad(
  quad: readonly TransformPoint[],
  gridSize = WARP_GRID_SIZE
): WarpState {
  const tl = quad[0] ?? { x: 0, y: 0 };
  const tr = quad[1] ?? { x: 0, y: 0 };
  const br = quad[2] ?? { x: 0, y: 0 };
  const bl = quad[3] ?? { x: 0, y: 0 };

  const anchors: TransformPoint[] = [];
  for (let row = 0; row < gridSize; row += 1) {
    const v = row / (gridSize - 1);
    for (let col = 0; col < gridSize; col += 1) {
      const u = col / (gridSize - 1);
      const top = lerpPoint(tl, tr, u);
      const bottom = lerpPoint(bl, br, u);
      anchors.push(lerpPoint(top, bottom, v));
    }
  }

  return {
    gridSize,
    anchors,
    corners: {
      tl: createDefaultCornerState({ cornerId: 'tl', anchors }),
      tr: createDefaultCornerState({ cornerId: 'tr', anchors }),
      br: createDefaultCornerState({ cornerId: 'br', anchors }),
      bl: createDefaultCornerState({ cornerId: 'bl', anchors }),
    },
    softField: createDefaultWarpSoftFieldState(),
  };
}

export function cloneWarpState(warp: WarpState): WarpState {
  const normalizedSoftField = normalizeWarpSoftFieldState(warp.softField);
  return {
    gridSize: warp.gridSize,
    anchors: warp.anchors.map((point) => clonePoint(point)),
    corners: {
      tl: {
        anchor: clonePoint(warp.corners.tl.anchor),
        handleIn: clonePoint(warp.corners.tl.handleIn),
        handleOut: clonePoint(warp.corners.tl.handleOut),
        smooth: warp.corners.tl.smooth,
      },
      tr: {
        anchor: clonePoint(warp.corners.tr.anchor),
        handleIn: clonePoint(warp.corners.tr.handleIn),
        handleOut: clonePoint(warp.corners.tr.handleOut),
        smooth: warp.corners.tr.smooth,
      },
      br: {
        anchor: clonePoint(warp.corners.br.anchor),
        handleIn: clonePoint(warp.corners.br.handleIn),
        handleOut: clonePoint(warp.corners.br.handleOut),
        smooth: warp.corners.br.smooth,
      },
      bl: {
        anchor: clonePoint(warp.corners.bl.anchor),
        handleIn: clonePoint(warp.corners.bl.handleIn),
        handleOut: clonePoint(warp.corners.bl.handleOut),
        smooth: warp.corners.bl.smooth,
      },
    },
    softField: {
      ...normalizedSoftField,
      deformations: normalizedSoftField.deformations.map((item) => cloneWarpSoftDeformation(item)),
    },
  };
}

function getTopBoundary(warp: WarpState, u: number): TransformPoint {
  return cubicBezier(
    warp.corners.tl.anchor,
    warp.corners.tl.handleOut,
    warp.corners.tr.handleIn,
    warp.corners.tr.anchor,
    u
  );
}

function getRightBoundary(warp: WarpState, v: number): TransformPoint {
  return cubicBezier(
    warp.corners.tr.anchor,
    warp.corners.tr.handleOut,
    warp.corners.br.handleIn,
    warp.corners.br.anchor,
    v
  );
}

function getBottomBoundary(warp: WarpState, u: number): TransformPoint {
  return cubicBezier(
    warp.corners.bl.anchor,
    warp.corners.bl.handleIn,
    warp.corners.br.handleOut,
    warp.corners.br.anchor,
    u
  );
}

function getLeftBoundary(warp: WarpState, v: number): TransformPoint {
  return cubicBezier(
    warp.corners.tl.anchor,
    warp.corners.tl.handleIn,
    warp.corners.bl.handleOut,
    warp.corners.bl.anchor,
    v
  );
}

type Pair = readonly [TransformPoint, TransformPoint];
export function createWarpGridEvaluator(warp: WarpState, columns: number, rows: number) {
  const horizontal = Array.from(
    { length: columns + 1 },
    (_, i): Pair => [getTopBoundary(warp, i / columns), getBottomBoundary(warp, i / columns)]
  );
  const vertical = Array.from(
    { length: rows + 1 },
    (_, i): Pair => [getLeftBoundary(warp, i / rows), getRightBoundary(warp, i / rows)]
  );
  return (col: number, row: number) => {
    const u = col / columns,
      v = row / rows;
    return addPoint(
      getCoonsBasePoint(warp, u, v, horizontal[col], vertical[row]),
      evaluateWarpResidualContinuous(warp, u, v)
    );
  };
}
function getCoonsBasePoint(
  warp: WarpState,
  u: number,
  v: number,
  horizontal?: Pair,
  vertical?: Pair
): TransformPoint {
  const uu = clamp01(u);
  const vv = clamp01(v);

  const top = horizontal?.[0] ?? getTopBoundary(warp, uu);
  const right = vertical?.[1] ?? getRightBoundary(warp, vv);
  const bottom = horizontal?.[1] ?? getBottomBoundary(warp, uu);
  const left = vertical?.[0] ?? getLeftBoundary(warp, vv);

  const p00 = warp.corners.tl.anchor;
  const p10 = warp.corners.tr.anchor;
  const p11 = warp.corners.br.anchor;
  const p01 = warp.corners.bl.anchor;

  const blendedBoundary = addPoint(
    addPoint(scalePoint(top, 1 - vv), scalePoint(bottom, vv)),
    addPoint(scalePoint(left, 1 - uu), scalePoint(right, uu))
  );

  const bilinear = addPoint(
    addPoint(scalePoint(p00, (1 - uu) * (1 - vv)), scalePoint(p10, uu * (1 - vv))),
    addPoint(scalePoint(p11, uu * vv), scalePoint(p01, (1 - uu) * vv))
  );

  return subPoint(blendedBoundary, bilinear);
}

function evaluateWarpEnvelope(u: number, v: number): number {
  const uu = clamp01(u);
  const vv = clamp01(v);
  return Math.max(0, 16 * uu * (1 - uu) * vv * (1 - vv));
}

function evaluateFalloffWeight(args: {
  centerUv: TransformPoint;
  radiusUv: number;
  falloff: WarpSoftFalloff;
  u: number;
  v: number;
}): number {
  const uu = clamp01(args.u);
  const vv = clamp01(args.v);
  const radius = Math.max(WARP_SOFT_MIN_RADIUS, args.radiusUv);
  const du = uu - args.centerUv.x;
  const dv = vv - args.centerUv.y;
  const distSq = du * du + dv * dv;
  const cutoff = radius * 3;
  if (distSq > cutoff * cutoff) return 0;

  if (args.falloff === 'smooth') {
    const dist = Math.sqrt(distSq);
    const t = clamp01(1 - dist / radius);
    return t * t * (3 - 2 * t);
  }

  const sigma = radius;
  return Math.exp(-distSq / (2 * sigma * sigma));
}

export function evaluateWarpResidualContinuous(
  warp: WarpState,
  u: number,
  v: number
): TransformPoint {
  const softField = warp.softField;
  if (!softField || softField.deformations.length <= 0) {
    return { x: 0, y: 0 };
  }

  const envelope = evaluateWarpEnvelope(u, v);
  if (envelope <= EPSILON) {
    return { x: 0, y: 0 };
  }

  let residualX = 0;
  let residualY = 0;
  for (const deformation of softField.deformations) {
    const weight = evaluateFalloffWeight({
      centerUv: deformation.centerUv,
      radiusUv: deformation.radiusUv,
      falloff: deformation.falloff,
      u,
      v,
    });
    if (weight <= EPSILON) continue;
    const contribution = weight * deformation.strength;
    residualX += deformation.deltaCanvas.x * contribution;
    residualY += deformation.deltaCanvas.y * contribution;
  }

  return {
    x: residualX * envelope,
    y: residualY * envelope,
  };
}

export function evaluateWarpSurface(warp: WarpState, u: number, v: number): TransformPoint {
  const base = getCoonsBasePoint(warp, u, v);
  const residual = evaluateWarpResidualContinuous(warp, u, v);
  return addPoint(base, residual);
}

export function evaluateWarpBoundary(
  warp: WarpState,
  edge: 'top' | 'right' | 'bottom' | 'left',
  t: number
): TransformPoint {
  const tt = clamp01(t);
  switch (edge) {
    case 'top':
      return getTopBoundary(warp, tt);
    case 'right':
      return getRightBoundary(warp, tt);
    case 'bottom':
      return getBottomBoundary(warp, tt);
    case 'left':
      return getLeftBoundary(warp, tt);
  }
}

export function updateWarpCornerFromAnchor(
  warp: WarpState,
  cornerId: WarpCornerId,
  nextAnchor: TransformPoint
): void {
  const corner = warp.corners[cornerId];
  const delta = subPoint(nextAnchor, corner.anchor);
  corner.anchor = clonePoint(nextAnchor);
  corner.handleIn = addPoint(corner.handleIn, delta);
  corner.handleOut = addPoint(corner.handleOut, delta);
  const cornerIndex = getWarpCornerAnchorIndex(cornerId);
  warp.anchors[cornerIndex] = clonePoint(nextAnchor);
}

export function isWarpDefaultForQuad(warp: WarpState, quad: readonly TransformPoint[]): boolean {
  const baseline = createDefaultWarpStateFromQuad(quad, warp.gridSize);
  const currentSoftField = normalizeWarpSoftFieldState(warp.softField);
  if (currentSoftField.deformations.length > 0) {
    return false;
  }
  if (warp.anchors.length !== baseline.anchors.length) return false;
  for (let i = 0; i < warp.anchors.length; i += 1) {
    const current = warp.anchors[i];
    const expected = baseline.anchors[i];
    if (!current || !expected || !pointAlmostEqual(current, expected)) {
      return false;
    }
  }

  const cornerIds: WarpCornerId[] = ['tl', 'tr', 'br', 'bl'];
  for (const cornerId of cornerIds) {
    const current = warp.corners[cornerId];
    const expected = baseline.corners[cornerId];
    if (
      !pointAlmostEqual(current.anchor, expected.anchor) ||
      !pointAlmostEqual(current.handleIn, expected.handleIn) ||
      !pointAlmostEqual(current.handleOut, expected.handleOut) ||
      current.smooth !== expected.smooth
    ) {
      return false;
    }
  }

  return true;
}

export function warpStateToQuad(warp: WarpState): TransformPoint[] {
  return [
    clonePoint(warp.corners.tl.anchor),
    clonePoint(warp.corners.tr.anchor),
    clonePoint(warp.corners.br.anchor),
    clonePoint(warp.corners.bl.anchor),
  ];
}

export function syncWarpCornersFromAnchors(warp: WarpState): WarpState {
  const next = cloneWarpState(warp);
  const cornerIds: WarpCornerId[] = ['tl', 'tr', 'br', 'bl'];
  for (const cornerId of cornerIds) {
    const index = getWarpCornerAnchorIndex(cornerId);
    const anchor = next.anchors[index] ?? next.corners[cornerId].anchor;
    const corner = next.corners[cornerId];
    const delta = subPoint(anchor, corner.anchor);
    if (!almostEqual(delta.x, 0) || !almostEqual(delta.y, 0)) {
      corner.anchor = clonePoint(anchor);
      corner.handleIn = addPoint(corner.handleIn, delta);
      corner.handleOut = addPoint(corner.handleOut, delta);
    }
  }
  return next;
}
