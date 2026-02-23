import type { TransformPoint, WarpState } from '@/types/transform';
import {
  evaluateWarpBoundary,
  isPointInPolygon,
  type TransformHandleKind,
  WARP_GRID_SIZE,
  isWarpCornerAnchorIndex,
} from './transformMath';

export interface TransformHitResult {
  kind: TransformHandleKind;
  point?: TransformPoint;
  warpIndex?: number;
}

function distanceSquared(a: TransformPoint, b: TransformPoint): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

function midpoint(a: TransformPoint, b: TransformPoint): TransformPoint {
  return {
    x: (a.x + b.x) * 0.5,
    y: (a.y + b.y) * 0.5,
  };
}

function pointToSegmentDistanceSquared(
  point: TransformPoint,
  start: TransformPoint,
  end: TransformPoint
): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) {
    return distanceSquared(point, start);
  }

  const t = ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy);
  const clampedT = Math.max(0, Math.min(1, t));
  const projected = {
    x: start.x + dx * clampedT,
    y: start.y + dy * clampedT,
  };
  return distanceSquared(point, projected);
}

function buildWarpBoundaryPolygon(warp: WarpState, samplesPerEdge = 24): TransformPoint[] {
  const sampleCount = Math.max(4, Math.floor(samplesPerEdge));
  const top: TransformPoint[] = [];
  const right: TransformPoint[] = [];
  const bottom: TransformPoint[] = [];
  const left: TransformPoint[] = [];

  for (let i = 0; i <= sampleCount; i += 1) {
    const t = i / sampleCount;
    top.push(evaluateWarpBoundary(warp, 'top', t));
    right.push(evaluateWarpBoundary(warp, 'right', t));
    bottom.push(evaluateWarpBoundary(warp, 'bottom', t));
    left.push(evaluateWarpBoundary(warp, 'left', t));
  }

  return [
    ...top,
    ...right.slice(1),
    ...bottom.slice(0, -1).reverse(),
    ...left.slice(1, -1).reverse(),
  ];
}

export function getCornerAndEdgeHandles(
  quad: readonly TransformPoint[]
): Array<{ kind: TransformHandleKind; point: TransformPoint }> {
  const tl = quad[0] ?? { x: 0, y: 0 };
  const tr = quad[1] ?? { x: 0, y: 0 };
  const br = quad[2] ?? { x: 0, y: 0 };
  const bl = quad[3] ?? { x: 0, y: 0 };
  return [
    { kind: 'corner-tl', point: tl },
    { kind: 'corner-tr', point: tr },
    { kind: 'corner-br', point: br },
    { kind: 'corner-bl', point: bl },
    { kind: 'edge-top', point: midpoint(tl, tr) },
    { kind: 'edge-right', point: midpoint(tr, br) },
    { kind: 'edge-bottom', point: midpoint(br, bl) },
    { kind: 'edge-left', point: midpoint(bl, tl) },
  ];
}

export function hitTestTransformOverlay(args: {
  point: TransformPoint;
  quad: readonly TransformPoint[];
  pivot: TransformPoint;
  warp: WarpState | null;
  enableWarpPoints: boolean;
  scale: number;
}): TransformHitResult {
  const safeScale = Number.isFinite(args.scale) && args.scale > 0 ? args.scale : 1;
  const nonWarpHandleHitRadius = 9 / safeScale;
  const nonWarpHandleHitRadiusSq = nonWarpHandleHitRadius * nonWarpHandleHitRadius;

  if (args.enableWarpPoints && args.warp) {
    const cornerIds: Array<'tl' | 'tr' | 'br' | 'bl'> = ['tl', 'tr', 'br', 'bl'];
    const handleRadius = 6 / safeScale;
    const handleRadiusSq = handleRadius * handleRadius;
    for (const cornerId of cornerIds) {
      const corner = args.warp.corners[cornerId];
      if (!corner) continue;
      if (distanceSquared(args.point, corner.handleIn) <= handleRadiusSq) {
        return { kind: `warp-handle-${cornerId}-in`, point: corner.handleIn };
      }
      if (distanceSquared(args.point, corner.handleOut) <= handleRadiusSq) {
        return { kind: `warp-handle-${cornerId}-out`, point: corner.handleOut };
      }
    }

    const warpRadius = 6 / safeScale;
    const warpRadiusSq = warpRadius * warpRadius;
    const anchors = args.warp.anchors;
    for (let i = 0; i < anchors.length; i += 1) {
      if (!isWarpCornerAnchorIndex(i, args.warp.gridSize)) {
        continue;
      }
      const warpPoint = anchors[i];
      if (!warpPoint) continue;
      if (distanceSquared(args.point, warpPoint) <= warpRadiusSq) {
        return { kind: `warp-anchor-${i}`, point: warpPoint, warpIndex: i };
      }
    }

    const warpBoundary = buildWarpBoundaryPolygon(args.warp);
    if (isPointInPolygon(args.point, warpBoundary)) {
      return { kind: 'warp-soft-body' };
    }
    return { kind: 'none' };
  }

  if (distanceSquared(args.point, args.pivot) <= nonWarpHandleHitRadiusSq) {
    return { kind: 'pivot', point: args.pivot };
  }

  if (!args.enableWarpPoints) {
    const handlePoints = getCornerAndEdgeHandles(args.quad);
    for (const handle of handlePoints) {
      if (distanceSquared(args.point, handle.point) <= nonWarpHandleHitRadiusSq) {
        return handle;
      }
    }

    const tl = args.quad[0];
    const tr = args.quad[1];
    const br = args.quad[2];
    const bl = args.quad[3];
    if (tl && tr && br && bl) {
      const edgeBandRadius = 6 / safeScale;
      const edgeBandRadiusSq = edgeBandRadius * edgeBandRadius;
      if (pointToSegmentDistanceSquared(args.point, tl, tr) <= edgeBandRadiusSq) {
        return { kind: 'edge-top', point: midpoint(tl, tr) };
      }
      if (pointToSegmentDistanceSquared(args.point, tr, br) <= edgeBandRadiusSq) {
        return { kind: 'edge-right', point: midpoint(tr, br) };
      }
      if (pointToSegmentDistanceSquared(args.point, br, bl) <= edgeBandRadiusSq) {
        return { kind: 'edge-bottom', point: midpoint(br, bl) };
      }
      if (pointToSegmentDistanceSquared(args.point, bl, tl) <= edgeBandRadiusSq) {
        return { kind: 'edge-left', point: midpoint(bl, tl) };
      }
    }
  }

  if (isPointInPolygon(args.point, args.quad)) {
    return { kind: 'body' };
  }

  if (!args.enableWarpPoints) {
    return { kind: 'outside-rotate' };
  }

  return { kind: 'none' };
}

export function resolveWarpCornerHitIndex(kind: TransformHandleKind): number | null {
  if (!kind.startsWith('warp-anchor-')) return null;
  const raw = Number.parseInt(kind.slice('warp-anchor-'.length), 10);
  if (!Number.isInteger(raw)) return null;
  if (raw < 0 || raw >= WARP_GRID_SIZE * WARP_GRID_SIZE) return null;
  return raw;
}

export function isWarpCornerAnchor(index: number): boolean {
  return isWarpCornerAnchorIndex(index);
}
