import type { TransformPoint, WarpCornerId, WarpCornerState, WarpState } from '@/types/transform';

export const WARP_GRID_SIZE = 4;

const EPSILON = 1e-6;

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
  };
}

export function cloneWarpState(warp: WarpState): WarpState {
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

function getCoonsBasePoint(warp: WarpState, u: number, v: number): TransformPoint {
  const uu = clamp01(u);
  const vv = clamp01(v);

  const top = getTopBoundary(warp, uu);
  const right = getRightBoundary(warp, vv);
  const bottom = getBottomBoundary(warp, uu);
  const left = getLeftBoundary(warp, vv);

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

export function evaluateWarpSurface(warp: WarpState, u: number, v: number): TransformPoint {
  // Current alignment target: Photoshop-like corner-handle warp without editable 3x3 interior grid.
  // Keep surface driven by corner anchors + corner handles only.
  return getCoonsBasePoint(warp, u, v);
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
