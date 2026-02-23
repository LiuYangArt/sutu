import { useMemo } from 'react';
import type { WarpCornerId } from '@/types/transform';
import type { TransformSessionState } from '@/types/transform';
import {
  evaluateWarpBoundary,
  evaluateWarpSurface,
  getWarpCornerAnchorIndex,
  isWarpCornerAnchorIndex,
} from './transformMath';
import { getCornerAndEdgeHandles } from './transformHitTest';

interface TransformOverlayProps {
  session: TransformSessionState | null;
  scale: number;
  offsetX: number;
  offsetY: number;
  previewSelectionPaths?: Array<Array<{ x: number; y: number }>> | null;
}

interface ScreenPoint {
  x: number;
  y: number;
}

const TRANSFORM_GUIDE_STROKE_COLOR = '#558EF0';
const TRANSFORM_OUTLINE_STROKE_WIDTH = 2;
const TRANSFORM_GUIDE_STROKE_WIDTH = 1;
const WARP_GUIDE_T_VALUES: readonly number[] = [1 / 3, 2 / 3];
const WARP_GUIDE_SAMPLE_COUNT = 24;
const WARP_BOUNDARY_SAMPLE_COUNT = 40;

function isWarpSoftDebugEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    (
      window as Window & {
        __transformWarpSoftDebug?: boolean;
      }
    ).__transformWarpSoftDebug
  );
}

export function TransformOverlay({
  session,
  scale,
  offsetX,
  offsetY,
  previewSelectionPaths,
}: TransformOverlayProps) {
  const overlayGeometry = useMemo(() => {
    if (!session || session.quad.length < 4) {
      return null;
    }
    const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
    const toScreenPoint = (x: number, y: number): ScreenPoint => ({
      x: offsetX + x * safeScale,
      y: offsetY + y * safeScale,
    });

    const quad = session.quad.map((point) => toScreenPoint(point.x, point.y));
    const quadPoints = quad.map((point) => `${point.x},${point.y}`).join(' ');
    const warpModeVisible = session.modeLock === 'warp';
    const showWarpSoftDebug = isWarpSoftDebugEnabled();
    const handles = warpModeVisible
      ? []
      : getCornerAndEdgeHandles(session.quad).map((handle) => ({
          kind: handle.kind,
          point: toScreenPoint(handle.point.x, handle.point.y),
        }));
    const pivot = toScreenPoint(session.pivot.x, session.pivot.y);

    const warpAnchors = session.warp.anchors
      .map((point, index) => ({
        index,
        point: toScreenPoint(point.x, point.y),
      }))
      .filter((item) => isWarpCornerAnchorIndex(item.index, session.warp.gridSize));

    const cornerIds: WarpCornerId[] = ['tl', 'tr', 'br', 'bl'];
    const cornerHandles = cornerIds.flatMap((cornerId) => {
      const corner = session.warp.corners[cornerId];
      const anchor = toScreenPoint(corner.anchor.x, corner.anchor.y);
      const inPoint = toScreenPoint(corner.handleIn.x, corner.handleIn.y);
      const outPoint = toScreenPoint(corner.handleOut.x, corner.handleOut.y);
      return [
        {
          id: `warp-handle-${cornerId}-in`,
          anchor,
          handle: inPoint,
          smooth: corner.smooth,
        },
        {
          id: `warp-handle-${cornerId}-out`,
          anchor,
          handle: outPoint,
          smooth: corner.smooth,
        },
      ];
    });

    const cornerAnchorIndexes = new Set<number>([
      getWarpCornerAnchorIndex('tl'),
      getWarpCornerAnchorIndex('tr'),
      getWarpCornerAnchorIndex('br'),
      getWarpCornerAnchorIndex('bl'),
    ]);

    const selectionPolylines =
      previewSelectionPaths?.map((path) =>
        path
          .map((point) => toScreenPoint(point.x, point.y))
          .map((point) => `${point.x},${point.y}`)
          .join(' ')
      ) ?? [];

    const warpGuidePolylines: string[] = [];
    const warpBoundaryPolylines: string[] = [];
    if (warpModeVisible) {
      const boundaryEdges: Array<'top' | 'right' | 'bottom' | 'left'> = [
        'top',
        'right',
        'bottom',
        'left',
      ];
      for (const edge of boundaryEdges) {
        const points: string[] = [];
        for (let i = 0; i <= WARP_BOUNDARY_SAMPLE_COUNT; i += 1) {
          const t = i / WARP_BOUNDARY_SAMPLE_COUNT;
          const p = evaluateWarpBoundary(session.warp, edge, t);
          const screen = toScreenPoint(p.x, p.y);
          points.push(`${screen.x},${screen.y}`);
        }
        warpBoundaryPolylines.push(points.join(' '));
      }

      const buildGuidePolyline = (
        resolver: (index: number, sampleCount: number) => { u: number; v: number }
      ): string => {
        const points: string[] = [];
        for (let i = 0; i <= WARP_GUIDE_SAMPLE_COUNT; i += 1) {
          const { u, v } = resolver(i, WARP_GUIDE_SAMPLE_COUNT);
          const p = evaluateWarpSurface(session.warp, u, v);
          const screen = toScreenPoint(p.x, p.y);
          points.push(`${screen.x},${screen.y}`);
        }
        return points.join(' ');
      };

      for (const u of WARP_GUIDE_T_VALUES) {
        warpGuidePolylines.push(
          buildGuidePolyline((index, sampleCount) => ({
            u,
            v: index / sampleCount,
          }))
        );
      }
      for (const v of WARP_GUIDE_T_VALUES) {
        warpGuidePolylines.push(
          buildGuidePolyline((index, sampleCount) => ({
            u: index / sampleCount,
            v,
          }))
        );
      }
    }

    const warpSoftDebugCircles =
      warpModeVisible && showWarpSoftDebug
        ? (session.warp.softField?.deformations ?? []).map((deformation, index) => {
            const center = evaluateWarpSurface(
              session.warp,
              deformation.centerUv.x,
              deformation.centerUv.y
            );
            const centerScreen = toScreenPoint(center.x, center.y);
            const radiusCanvas =
              deformation.radiusUv *
              Math.min(session.sourceBounds.width, session.sourceBounds.height);
            return {
              id: `warp-soft-debug-${index}`,
              cx: centerScreen.x,
              cy: centerScreen.y,
              r: Math.max(2, radiusCanvas * safeScale),
              stroke:
                deformation.falloff === 'gaussian'
                  ? 'rgba(92, 184, 255, 0.92)'
                  : 'rgba(121, 211, 152, 0.92)',
            };
          })
        : [];

    return {
      quadPoints,
      handles,
      pivot,
      warpModeVisible,
      warpAnchors,
      cornerHandles,
      cornerAnchorIndexes,
      selectionPolylines,
      warpBoundaryPolylines,
      warpGuidePolylines,
      warpSoftDebugCircles,
    };
  }, [offsetX, offsetY, previewSelectionPaths, scale, session]);

  if (!session) {
    return null;
  }

  return (
    <svg className="transform-overlay-svg" aria-hidden="true">
      {overlayGeometry ? (
        <>
          {overlayGeometry.warpModeVisible ? (
            overlayGeometry.warpBoundaryPolylines.map((points, index) => (
              <polyline
                key={`warp-boundary-${index}`}
                points={points}
                fill="none"
                stroke={TRANSFORM_GUIDE_STROKE_COLOR}
                strokeWidth={TRANSFORM_OUTLINE_STROKE_WIDTH}
              />
            ))
          ) : (
            <polygon
              points={overlayGeometry.quadPoints}
              fill="none"
              stroke={TRANSFORM_GUIDE_STROKE_COLOR}
              strokeWidth={TRANSFORM_OUTLINE_STROKE_WIDTH}
            />
          )}
          {overlayGeometry.warpModeVisible
            ? overlayGeometry.warpGuidePolylines.map((points, index) => (
                <polyline
                  key={`warp-guide-${index}`}
                  points={points}
                  fill="none"
                  stroke={TRANSFORM_GUIDE_STROKE_COLOR}
                  strokeWidth={TRANSFORM_GUIDE_STROKE_WIDTH}
                />
              ))
            : null}
          {overlayGeometry.handles.map((handle) => (
            <rect
              key={handle.kind}
              x={handle.point.x - 4}
              y={handle.point.y - 4}
              width={8}
              height={8}
              fill="rgba(214,233,255,0.96)"
              stroke="rgba(90,149,231,0.95)"
              strokeWidth={1}
            />
          ))}
          {overlayGeometry.selectionPolylines.map((points, index) => (
            <polyline
              key={`selection-preview-${index}`}
              points={points}
              fill="none"
              stroke="rgba(20,20,20,0.9)"
              strokeDasharray="4 4"
              strokeWidth={1}
            />
          ))}

          {overlayGeometry.warpModeVisible
            ? overlayGeometry.cornerHandles.map((item) => (
                <g key={item.id}>
                  <line
                    x1={item.anchor.x}
                    y1={item.anchor.y}
                    x2={item.handle.x}
                    y2={item.handle.y}
                    stroke={item.smooth ? 'rgba(96,166,255,0.95)' : 'rgba(140,160,190,0.95)'}
                    strokeWidth={1}
                  />
                  <circle
                    cx={item.handle.x}
                    cy={item.handle.y}
                    r={3.5}
                    fill="rgba(225,242,255,0.98)"
                    stroke="rgba(90,149,231,0.95)"
                    strokeWidth={1}
                  />
                </g>
              ))
            : null}

          {overlayGeometry.warpModeVisible
            ? overlayGeometry.warpAnchors.map((item) => {
                const isCorner = overlayGeometry.cornerAnchorIndexes.has(item.index);
                return (
                  <circle
                    key={`warp-anchor-${item.index}`}
                    cx={item.point.x}
                    cy={item.point.y}
                    r={isCorner ? 4.2 : 3.2}
                    fill={isCorner ? 'rgba(176,223,255,0.98)' : 'rgba(200,236,255,0.95)'}
                    stroke="rgba(77,141,229,0.98)"
                    strokeWidth={1}
                  />
                );
              })
            : null}

          {overlayGeometry.warpModeVisible
            ? overlayGeometry.warpSoftDebugCircles.map((circle) => (
                <circle
                  key={circle.id}
                  cx={circle.cx}
                  cy={circle.cy}
                  r={circle.r}
                  fill="none"
                  stroke={circle.stroke}
                  strokeDasharray="6 4"
                  strokeWidth={1}
                />
              ))
            : null}

          <circle
            cx={overlayGeometry.pivot.x}
            cy={overlayGeometry.pivot.y}
            r={5}
            fill="rgba(255,200,64,0.95)"
            stroke="rgba(0,0,0,0.85)"
            strokeWidth={1}
          />
        </>
      ) : null}
    </svg>
  );
}
