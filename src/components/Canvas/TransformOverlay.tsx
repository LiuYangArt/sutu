import { useMemo } from 'react';
import type { WarpCornerId } from '@/types/transform';
import type { TransformSessionState } from '@/types/transform';
import { getWarpCornerAnchorIndex, isWarpCornerAnchorIndex } from './transformMath';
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

    return {
      quadPoints,
      handles,
      pivot,
      warpModeVisible,
      warpAnchors,
      cornerHandles,
      cornerAnchorIndexes,
      selectionPolylines,
    };
  }, [offsetX, offsetY, previewSelectionPaths, scale, session]);

  if (!session) {
    return null;
  }

  return (
    <svg className="transform-overlay-svg" aria-hidden="true">
      {overlayGeometry ? (
        <>
          <polygon
            points={overlayGeometry.quadPoints}
            fill="none"
            stroke="rgba(123, 179, 255, 0.95)"
            strokeWidth={1.5}
          />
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
