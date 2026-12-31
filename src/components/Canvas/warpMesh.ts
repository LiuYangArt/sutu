import type { TransformBounds, TransformPoint, WarpState } from '@/types/transform';
import { createWarpGridEvaluator, evaluateWarpSurface } from './warpSurface';

export interface WarpMeshVertex {
  u: number;
  v: number;
  source: TransformPoint;
  destination: TransformPoint;
}

export interface WarpMeshTriangle {
  source: [TransformPoint, TransformPoint, TransformPoint];
  destination: [TransformPoint, TransformPoint, TransformPoint];
  bounds: TransformBounds;
}

export interface WarpMesh {
  columns: number;
  rows: number;
  vertices: WarpMeshVertex[];
  triangles: WarpMeshTriangle[];
  bounds: TransformBounds;
}

function clonePoint(point: TransformPoint): TransformPoint {
  return { x: point.x, y: point.y };
}

function computeTriangleBounds(points: readonly TransformPoint[]): TransformBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY)
  ) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function clampSubdivisions(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

export function buildWarpMesh(args: {
  warp: WarpState;
  sourceBounds: TransformBounds;
  subdivisionsX: number;
  subdivisionsY: number;
  verticesOnly?: boolean;
  cacheBoundaries?: boolean;
}): WarpMesh {
  const columns = clampSubdivisions(args.subdivisionsX);
  const rows = clampSubdivisions(args.subdivisionsY);

  const evaluate =
    args.cacheBoundaries === false ? null : createWarpGridEvaluator(args.warp, columns, rows);
  const vertices: WarpMeshVertex[] = [];
  const grid: WarpMeshVertex[][] = [];

  const srcLeft = args.sourceBounds.x;
  const srcTop = args.sourceBounds.y;
  const srcWidth = Math.max(1e-6, args.sourceBounds.width);
  const srcHeight = Math.max(1e-6, args.sourceBounds.height);

  for (let row = 0; row <= rows; row += 1) {
    const v = row / rows;
    const rowVertices: WarpMeshVertex[] = [];
    for (let col = 0; col <= columns; col += 1) {
      const u = col / columns;
      const source = {
        x: srcLeft + srcWidth * u,
        y: srcTop + srcHeight * v,
      };
      const destination = evaluate ? evaluate(col, row) : evaluateWarpSurface(args.warp, u, v);
      const vertex: WarpMeshVertex = {
        u,
        v,
        source,
        destination,
      };
      rowVertices.push(vertex);
      vertices.push(vertex);
    }
    grid.push(rowVertices);
  }

  const triangles: WarpMeshTriangle[] = [];
  if (!args.verticesOnly)
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < columns; col += 1) {
        const tl = grid[row]?.[col];
        const tr = grid[row]?.[col + 1];
        const bl = grid[row + 1]?.[col];
        const br = grid[row + 1]?.[col + 1];
        if (!tl || !tr || !bl || !br) continue;

        const triA: WarpMeshTriangle = {
          source: [clonePoint(tl.source), clonePoint(tr.source), clonePoint(bl.source)],
          destination: [
            clonePoint(tl.destination),
            clonePoint(tr.destination),
            clonePoint(bl.destination),
          ],
          bounds: computeTriangleBounds([tl.destination, tr.destination, bl.destination]),
        };
        const triB: WarpMeshTriangle = {
          source: [clonePoint(tr.source), clonePoint(br.source), clonePoint(bl.source)],
          destination: [
            clonePoint(tr.destination),
            clonePoint(br.destination),
            clonePoint(bl.destination),
          ],
          bounds: computeTriangleBounds([tr.destination, br.destination, bl.destination]),
        };
        triangles.push(triA, triB);
      }
    }

  const bounds = computeTriangleBounds(vertices.map((vertex) => vertex.destination));
  return {
    columns,
    rows,
    vertices,
    triangles,
    bounds,
  };
}
