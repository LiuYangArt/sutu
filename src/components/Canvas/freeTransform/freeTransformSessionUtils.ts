import type { SelectionPoint, SelectionSnapshot } from '@/stores/selection';
import { isMaskThresholdFilledRect } from '@/utils/selectionAlgorithms';
import { getMarchingAntsLod } from '@/utils/marchingAntsLod';
import type {
  TransformBounds,
  TransformPoint,
  TransformSelectionProfile,
  TransformSessionState,
  WarpCornerId,
} from '@/types/transform';
import { getCornerAndEdgeHandles } from '../transformHitTest';
import {
  clonePoint,
  computeQuadCenter,
  createQuadFromBounds,
  isWarpDefaultForQuad,
  projectPointByHomography,
  solveHomography,
  type TransformHandleKind,
} from '../transformMath';
import { normalizeMaskToBinary } from './freeTransformImageUtils';

const PIVOT_SNAP_RADIUS_SCREEN_PX = 14;

export type PreviewSelectionPaths = Array<Array<{ x: number; y: number }>>;

export type TransformSelectionState = Pick<
  SelectionSnapshot,
  'hasSelection' | 'selectionMask' | 'selectionPath'
>;

function isAxisAlignedRectContour(contour: SelectionPoint[]): boolean {
  if (!contour || contour.length < 4) return false;
  const EPSILON = 1e-4;
  const points = [...contour];
  const first = points[0];
  const last = points[points.length - 1];
  if (
    first &&
    last &&
    Math.abs(first.x - last.x) <= EPSILON &&
    Math.abs(first.y - last.y) <= EPSILON
  ) {
    points.pop();
  }
  if (points.length !== 4) return false;

  const minX = Math.min(...points.map((p) => p.x));
  const maxX = Math.max(...points.map((p) => p.x));
  const minY = Math.min(...points.map((p) => p.y));
  const maxY = Math.max(...points.map((p) => p.y));
  if (maxX - minX <= EPSILON || maxY - minY <= EPSILON) return false;

  const hasCorner = {
    tl: false,
    tr: false,
    br: false,
    bl: false,
  };

  for (const point of points) {
    const onLeft = Math.abs(point.x - minX) <= EPSILON;
    const onRight = Math.abs(point.x - maxX) <= EPSILON;
    const onTop = Math.abs(point.y - minY) <= EPSILON;
    const onBottom = Math.abs(point.y - maxY) <= EPSILON;
    if (!(onLeft || onRight) || !(onTop || onBottom)) return false;
    if (onLeft && onTop) hasCorner.tl = true;
    if (onRight && onTop) hasCorner.tr = true;
    if (onRight && onBottom) hasCorner.br = true;
    if (onLeft && onBottom) hasCorner.bl = true;
  }

  return hasCorner.tl && hasCorner.tr && hasCorner.br && hasCorner.bl;
}

function shouldUseHardMaskForTransform(selectionPath: SelectionPoint[][]): boolean {
  return selectionPath.length === 1 && isAxisAlignedRectContour(selectionPath[0] ?? []);
}

export function resolveTransformSelectionProfile(
  selectionPath: SelectionPoint[][]
): TransformSelectionProfile {
  return shouldUseHardMaskForTransform(selectionPath) ? 'hard-rect' : 'soft-irregular';
}

/**
 * Resolve the transform profile from the selection truth, not from display
 * data. Vector-origin selections keep the historical path-based check;
 * mask-origin selections (empty semantic path) derive the same profile from
 * the exact mask: the alpha > 128 region filling one axis-aligned rect.
 */
export function resolveSelectionTransformProfile(selectionState: {
  selectionPath: SelectionPoint[][];
  selectionMask: ImageData | null;
}): TransformSelectionProfile {
  if (selectionState.selectionPath.length > 0) {
    return resolveTransformSelectionProfile(selectionState.selectionPath);
  }
  if (selectionState.selectionMask && isMaskThresholdFilledRect(selectionState.selectionMask)) {
    return 'hard-rect';
  }
  return 'soft-irregular';
}

function shouldUseHardMaskForTransformState(selectionState: TransformSelectionState): boolean {
  if (selectionState.selectionPath.length > 0) {
    return shouldUseHardMaskForTransform(selectionState.selectionPath);
  }
  return (
    selectionState.selectionMask !== null && isMaskThresholdFilledRect(selectionState.selectionMask)
  );
}

export function resolveTransformSelectionMask(
  selectionState: TransformSelectionState
): ImageData | null {
  if (!selectionState.hasSelection || !selectionState.selectionMask) {
    return null;
  }
  if (!shouldUseHardMaskForTransformState(selectionState)) {
    return selectionState.selectionMask;
  }
  return normalizeMaskToBinary(selectionState.selectionMask);
}

export function isIdentityQuadForBounds(
  quad: readonly TransformPoint[],
  bounds: TransformBounds
): boolean {
  const sourceQuad = createQuadFromBounds(bounds);
  return (
    quad.length === sourceQuad.length &&
    quad.every((point, index) => {
      const src = sourceQuad[index];
      if (!src) return false;
      return Math.abs(point.x - src.x) <= 1e-6 && Math.abs(point.y - src.y) <= 1e-6;
    })
  );
}

export function isNoOpTransformSession(session: TransformSessionState): boolean {
  return (
    isIdentityQuadForBounds(session.quad, session.sourceBounds) &&
    isWarpDefaultForQuad(session.warp, session.quad)
  );
}

export function shouldUseWarpRender(session: TransformSessionState): boolean {
  return session.modeLock === 'warp' || !isWarpDefaultForQuad(session.warp, session.quad);
}

export function isCornerHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'corner-tl' ||
    handle === 'corner-tr' ||
    handle === 'corner-br' ||
    handle === 'corner-bl'
  );
}

export function isEdgeHandle(handle: TransformHandleKind): boolean {
  return (
    handle === 'edge-top' ||
    handle === 'edge-right' ||
    handle === 'edge-bottom' ||
    handle === 'edge-left'
  );
}

export function isLeftHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-tl' || handle === 'corner-bl' || handle === 'edge-left';
}

export function isRightHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-tr' || handle === 'corner-br' || handle === 'edge-right';
}

export function isTopHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-tl' || handle === 'corner-tr' || handle === 'edge-top';
}

export function isBottomHandle(handle: TransformHandleKind): boolean {
  return handle === 'corner-bl' || handle === 'corner-br' || handle === 'edge-bottom';
}

export function isHorizontalEdgeHandle(handle: TransformHandleKind): boolean {
  return handle === 'edge-left' || handle === 'edge-right';
}

export function isVerticalEdgeHandle(handle: TransformHandleKind): boolean {
  return handle === 'edge-top' || handle === 'edge-bottom';
}

export function remapPivotFromBounds(params: {
  pivot: TransformPoint;
  fromBounds: TransformBounds;
  toBounds: TransformBounds;
}): TransformPoint {
  const fromCenterX = params.fromBounds.x + params.fromBounds.width * 0.5;
  const fromCenterY = params.fromBounds.y + params.fromBounds.height * 0.5;
  const toCenterX = params.toBounds.x + params.toBounds.width * 0.5;
  const toCenterY = params.toBounds.y + params.toBounds.height * 0.5;
  const fromWidth = Math.max(1e-6, params.fromBounds.width);
  const fromHeight = Math.max(1e-6, params.fromBounds.height);
  const offsetXRatio = (params.pivot.x - fromCenterX) / fromWidth;
  const offsetYRatio = (params.pivot.y - fromCenterY) / fromHeight;
  return {
    x: toCenterX + offsetXRatio * params.toBounds.width,
    y: toCenterY + offsetYRatio * params.toBounds.height,
  };
}

export function resolvePivotSnapTarget(params: {
  point: TransformPoint;
  quad: readonly TransformPoint[];
  scale: number;
}): TransformPoint {
  const safeScale = Number.isFinite(params.scale) && params.scale > 0 ? params.scale : 1;
  const snapRadius = PIVOT_SNAP_RADIUS_SCREEN_PX / safeScale;
  const snapRadiusSq = snapRadius * snapRadius;
  const center = computeQuadCenter(params.quad);
  const candidates = [center, ...getCornerAndEdgeHandles(params.quad).map((item) => item.point)];
  let bestPoint: TransformPoint | null = null;
  let bestDistanceSq = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const dx = params.point.x - candidate.x;
    const dy = params.point.y - candidate.y;
    const distanceSq = dx * dx + dy * dy;
    if (distanceSq > snapRadiusSq || distanceSq >= bestDistanceSq) {
      continue;
    }
    bestPoint = candidate;
    bestDistanceSq = distanceSq;
  }
  return bestPoint ? clonePoint(bestPoint) : clonePoint(params.point);
}

export function resolveInitialProportionalScaleAxis(args: {
  handle: TransformHandleKind;
  baseBounds: TransformBounds;
  nextBounds: TransformBounds;
}): 'x' | 'y' {
  if (args.handle === 'edge-left' || args.handle === 'edge-right') {
    return 'x';
  }
  if (args.handle === 'edge-top' || args.handle === 'edge-bottom') {
    return 'y';
  }
  const baseWidth = Math.max(1e-6, args.baseBounds.width);
  const baseHeight = Math.max(1e-6, args.baseBounds.height);
  const widthScaleDelta = Math.abs(args.nextBounds.width / baseWidth - 1);
  const heightScaleDelta = Math.abs(args.nextBounds.height / baseHeight - 1);
  return widthScaleDelta >= heightScaleDelta ? 'x' : 'y';
}

export function isWarpHandle(handle: TransformHandleKind): boolean {
  return handle.startsWith('warp-anchor-') || handle.startsWith('warp-handle-');
}

export function parseWarpAnchorIndex(handle: TransformHandleKind): number | null {
  if (!handle.startsWith('warp-anchor-')) return null;
  const rawIndex = Number.parseInt(handle.slice('warp-anchor-'.length), 10);
  if (!Number.isInteger(rawIndex)) return null;
  return rawIndex;
}

export function parseWarpBezierHandle(
  handle: TransformHandleKind
): { cornerId: WarpCornerId; side: 'in' | 'out' } | null {
  if (!handle.startsWith('warp-handle-')) return null;
  const parts = handle.split('-');
  if (parts.length !== 4) return null;
  const cornerId = parts[2];
  const side = parts[3];
  if (
    (cornerId === 'tl' || cornerId === 'tr' || cornerId === 'br' || cornerId === 'bl') &&
    (side === 'in' || side === 'out')
  ) {
    return { cornerId, side };
  }
  return null;
}

function cloneSelectionPreviewPaths(
  paths: readonly (readonly { x: number; y: number }[])[]
): PreviewSelectionPaths {
  return paths.map((path) => path.map((point) => ({ x: point.x, y: point.y })));
}

/**
 * Display contours available for preview rendering: the semantic path for
 * vector-origin selections, otherwise the fine display LOD cached on the
 * snapshot. Never used for pixel operations.
 */
function resolveDisplayPreviewContours(
  selectionBefore: SelectionSnapshot
): Array<{ x: number; y: number }[]> {
  if (selectionBefore.selectionPath.length > 0) {
    return selectionBefore.selectionPath;
  }
  const fineLod = selectionBefore.marchingAntsOutline
    ? getMarchingAntsLod(selectionBefore.marchingAntsOutline, 'fine')
    : null;
  return fineLod?.contours ?? [];
}

function projectSelectionPreviewPaths(
  session: TransformSessionState,
  sourcePaths: Array<{ x: number; y: number }[]>
): PreviewSelectionPaths | null {
  if (!session.selectionBefore?.hasSelection || sourcePaths.length <= 0) {
    return null;
  }
  const sourceQuad = createQuadFromBounds(session.sourceBounds);
  const homography = solveHomography(sourceQuad, session.quad);
  if (!homography) {
    return cloneSelectionPreviewPaths(sourcePaths);
  }
  return sourcePaths.map((path) =>
    path
      .map(
        (point) =>
          projectPointByHomography(homography, { x: point.x, y: point.y }) ?? {
            x: point.x,
            y: point.y,
          }
      )
      .map((point) => ({ x: point.x, y: point.y }))
  );
}

export function resolveSelectionPreviewPaths(
  session: TransformSessionState
): PreviewSelectionPaths | null {
  if (!session.selectionBefore?.hasSelection) {
    return null;
  }
  const displayContours = resolveDisplayPreviewContours(session.selectionBefore);
  const selectionMask = session.selectionBefore.selectionMask;
  if (!selectionMask) {
    return displayContours.length > 0
      ? projectSelectionPreviewPaths(session, displayContours)
      : null;
  }
  if (isNoOpTransformSession(session)) {
    return displayContours.length > 0 ? cloneSelectionPreviewPaths(displayContours) : null;
  }

  return displayContours.length > 0 ? projectSelectionPreviewPaths(session, displayContours) : null;
}

export function resolveCornerIndex(handle: TransformHandleKind): number | null {
  switch (handle) {
    case 'corner-tl':
      return 0;
    case 'corner-tr':
      return 1;
    case 'corner-br':
      return 2;
    case 'corner-bl':
      return 3;
    default:
      return null;
  }
}
