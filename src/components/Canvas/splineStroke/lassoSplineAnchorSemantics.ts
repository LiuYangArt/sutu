import type { SelectionPoint } from '@/stores/selection';
import { fitStrokeToCubicSpline } from './fitStrokeToCubicSpline';
import { buildSplineAnchorsFromSourcePoints } from './fitStrokeToCubicSplineAnchors';
import type { SplineAnchor, SplineAnchorKind, SplinePathModel } from './types';

const DUPLICATE_EPSILON_PX = 0.35;

function isSamePoint(
  left: Pick<SelectionPoint, 'x' | 'y'>,
  right: Pick<SelectionPoint, 'x' | 'y'>
): boolean {
  return Math.hypot(left.x - right.x, left.y - right.y) <= DUPLICATE_EPSILON_PX;
}

function mergePointSemantics(base: SelectionPoint, incoming: SelectionPoint): SelectionPoint {
  if (base.type === 'polygonal' || incoming.type !== 'polygonal') {
    return base;
  }
  return {
    ...base,
    type: 'polygonal',
  };
}

function cloneAnchor(anchor: SplineAnchor): SplineAnchor {
  return {
    ...anchor,
    handleIn: { ...anchor.handleIn },
    handleOut: { ...anchor.handleOut },
  };
}

function normalizeClosedSelectionPath(path: SelectionPoint[]): SelectionPoint[] {
  const sanitized = path
    .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
    .map((point) => ({ ...point }));
  if (sanitized.length <= 1) {
    return sanitized;
  }

  const deduped: SelectionPoint[] = [sanitized[0]!];
  for (let index = 1; index < sanitized.length; index += 1) {
    const current = sanitized[index]!;
    if (isSamePoint(current, deduped[deduped.length - 1]!)) {
      deduped[deduped.length - 1] = mergePointSemantics(deduped[deduped.length - 1]!, current);
      continue;
    }
    deduped.push(current);
  }

  if (deduped.length >= 2 && isSamePoint(deduped[0]!, deduped[deduped.length - 1]!)) {
    deduped[0] = mergePointSemantics(deduped[0]!, deduped[deduped.length - 1]!);
    deduped.pop();
  }
  return deduped;
}

function toStrokePoints(path: SelectionPoint[]) {
  return path.map((point, index) => ({
    x: point.x,
    y: point.y,
    pressure: 1,
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
    timestampMs: index * 12,
    source: 'pointerevent' as const,
    phase:
      index === 0
        ? ('down' as const)
        : index === path.length - 1
          ? ('up' as const)
          : ('move' as const),
  }));
}

function createCornerAnchor(point: SelectionPoint, id: string): SplineAnchor {
  return {
    id,
    x: point.x,
    y: point.y,
    handleIn: { x: point.x, y: point.y },
    handleOut: { x: point.x, y: point.y },
    kind: 'corner',
    role: 'turn',
  };
}

function buildFreehandRunAnchors(points: SelectionPoint[], idPrefix: string): SplineAnchor[] {
  if (points.length < 2) {
    return [];
  }
  const fit = fitStrokeToCubicSpline(toStrokePoints(points), {
    closed: false,
    preferNearLoopEllipse: false,
  });
  if (fit.path.anchors.length <= 2) {
    return [];
  }
  return fit.path.anchors.slice(1, -1).map((anchor, index) => ({
    ...cloneAnchor(anchor),
    id: `${idPrefix}-${index}`,
    kind: 'smooth',
  }));
}

function buildMixedSemanticSpline(
  path: SelectionPoint[],
  polygonalIndices: number[]
): SplinePathModel {
  const anchors: SplineAnchor[] = [];
  const total = path.length;
  const firstPolygonalIndex = polygonalIndices[0]!;
  let nextAnchorIndex = 0;

  anchors.push(createCornerAnchor(path[firstPolygonalIndex]!, `anchor-${nextAnchorIndex}`));
  nextAnchorIndex += 1;

  for (let segmentIndex = 0; segmentIndex < polygonalIndices.length; segmentIndex += 1) {
    const startIndex = polygonalIndices[segmentIndex]!;
    const endIndex = polygonalIndices[(segmentIndex + 1) % polygonalIndices.length]!;
    const segmentPoints: SelectionPoint[] = [];
    let cursor = startIndex;
    for (;;) {
      segmentPoints.push(path[cursor]!);
      if (cursor === endIndex) {
        break;
      }
      cursor = (cursor + 1) % total;
    }

    const freehandInterior = segmentPoints.slice(1, -1);
    if (freehandInterior.length > 0) {
      anchors.push(
        ...buildFreehandRunAnchors(segmentPoints, `anchor-${nextAnchorIndex}`).map((anchor) => ({
          ...anchor,
          id: `anchor-${nextAnchorIndex++}`,
        }))
      );
    }

    if (segmentIndex < polygonalIndices.length - 1) {
      anchors.push(createCornerAnchor(path[endIndex]!, `anchor-${nextAnchorIndex}`));
      nextAnchorIndex += 1;
    }
  }

  return {
    anchors,
    closed: true,
  };
}

function buildSingleForcedCornerSpline(
  path: SelectionPoint[],
  polygonalIndex: number
): SplinePathModel | null {
  const fit = fitStrokeToCubicSpline(toStrokePoints(path), {
    closed: true,
    preferNearLoopEllipse: false,
  }).path;
  if (fit.anchors.length < 2) {
    return null;
  }
  const pivot = path[polygonalIndex]!;
  let closestIndex = 0;
  let closestDistance = Number.POSITIVE_INFINITY;
  fit.anchors.forEach((anchor, index) => {
    const distance = Math.hypot(anchor.x - pivot.x, anchor.y - pivot.y);
    if (distance < closestDistance) {
      closestDistance = distance;
      closestIndex = index;
    }
  });
  const anchors = fit.anchors.map((anchor, index) =>
    index === closestIndex ? collapseAnchorToCorner(anchor) : cloneAnchor(anchor)
  );
  return {
    anchors,
    closed: true,
  };
}

export function collapseAnchorToCorner(anchor: SplineAnchor): SplineAnchor {
  return {
    ...cloneAnchor(anchor),
    kind: 'corner',
    handleIn: { x: anchor.x, y: anchor.y },
    handleOut: { x: anchor.x, y: anchor.y },
  };
}

export function expandAnchorToSmooth(path: SplinePathModel, anchorIndex: number): SplineAnchor {
  const count = path.anchors.length;
  const anchor = path.anchors[anchorIndex]!;
  if (count < 2) {
    return {
      ...cloneAnchor(anchor),
      kind: 'smooth',
    };
  }
  const previous = path.anchors[(anchorIndex - 1 + count) % count]!;
  const next = path.anchors[(anchorIndex + 1) % count]!;
  const rebuilt = buildSplineAnchorsFromSourcePoints(
    [
      { x: previous.x, y: previous.y },
      { x: anchor.x, y: anchor.y },
      { x: next.x, y: next.y },
    ],
    ['turn', 'turn', 'turn'],
    false
  )[1];
  if (!rebuilt) {
    return {
      ...cloneAnchor(anchor),
      kind: 'smooth',
    };
  }
  return {
    ...cloneAnchor(anchor),
    kind: 'smooth',
    handleIn: { ...rebuilt.handleIn },
    handleOut: { ...rebuilt.handleOut },
  };
}

export function updateSplineAnchorKind(
  path: SplinePathModel,
  anchorId: string,
  kind: SplineAnchorKind
): SplinePathModel {
  const index = path.anchors.findIndex((anchor) => anchor.id === anchorId);
  if (index < 0) {
    return path;
  }
  const anchors = path.anchors.map((anchor) => cloneAnchor(anchor));
  anchors[index] =
    kind === 'corner' ? collapseAnchorToCorner(anchors[index]!) : expandAnchorToSmooth(path, index);
  return {
    ...path,
    anchors,
  };
}

export function fitClosedSelectionPathToSemanticSpline(
  path: SelectionPoint[]
): SplinePathModel | null {
  const normalized = normalizeClosedSelectionPath(path);
  if (normalized.length < 3) {
    return null;
  }

  const polygonalIndices = normalized.reduce<number[]>((result, point, index) => {
    if (point.type === 'polygonal') {
      result.push(index);
    }
    return result;
  }, []);

  if (polygonalIndices.length === 0) {
    const fit = fitStrokeToCubicSpline(toStrokePoints(normalized), {
      closed: true,
      preferNearLoopEllipse: false,
    }).path;
    return fit.anchors.length >= 2 ? fit : null;
  }

  if (polygonalIndices.length === normalized.length) {
    return {
      anchors: normalized.map((point, index) => createCornerAnchor(point, `anchor-${index}`)),
      closed: true,
    };
  }

  if (polygonalIndices.length === 1) {
    return buildSingleForcedCornerSpline(normalized, polygonalIndices[0]!);
  }

  return buildMixedSemanticSpline(normalized, polygonalIndices);
}
