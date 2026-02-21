import type { TransformPoint } from '@/types/transform';
import { isPointInPolygon, type TransformHandleKind } from './transformMath';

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
  warpControlPoints: readonly TransformPoint[];
  enableWarpPoints: boolean;
  scale: number;
}): TransformHitResult {
  const safeScale = Number.isFinite(args.scale) && args.scale > 0 ? args.scale : 1;
  const baseRadius = 8 / safeScale;
  const baseRadiusSq = baseRadius * baseRadius;

  if (distanceSquared(args.point, args.pivot) <= baseRadiusSq) {
    return { kind: 'pivot', point: args.pivot };
  }

  if (args.enableWarpPoints) {
    const warpRadius = 6 / safeScale;
    const warpRadiusSq = warpRadius * warpRadius;
    for (let i = 0; i < args.warpControlPoints.length; i += 1) {
      const warpPoint = args.warpControlPoints[i];
      if (!warpPoint) continue;
      if (distanceSquared(args.point, warpPoint) <= warpRadiusSq) {
        return { kind: `warp-${i}`, point: warpPoint, warpIndex: i };
      }
    }
  }

  const handlePoints = getCornerAndEdgeHandles(args.quad);
  for (const handle of handlePoints) {
    if (distanceSquared(args.point, handle.point) <= baseRadiusSq) {
      return handle;
    }
  }

  if (isPointInPolygon(args.point, args.quad)) {
    return { kind: 'body' };
  }

  return { kind: 'none' };
}
