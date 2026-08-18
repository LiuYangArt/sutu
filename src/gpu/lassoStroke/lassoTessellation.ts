import libtess from 'libtess/libtess.cat.js';

export interface LassoStrokePoint {
  x: number;
  y: number;
  pressure?: number;
  index?: number;
}

export interface LassoTextureVertex {
  x: number;
  y: number;
  u: number;
  v: number;
  pressure: number;
  pointIndex: number;
}

export interface LassoMeshBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface LassoTessellationOptions {
  size: number;
  subd?: number;
}

export interface LassoTessellationResult {
  points: LassoStrokePoint[];
  vertices: LassoTextureVertex[];
  bounds: LassoMeshBounds | null;
  direction: readonly [number, number];
}

type TessVertex = [x: number, y: number, z: number, pressure: number, pointIndex: number];

const TESS_STRIDE = 4;
const DIRECTION_WINDOW = 5;
const EPSILON = 1e-6;

export function cleanLassoStrokePoints(points: readonly LassoStrokePoint[]): LassoStrokePoint[] {
  const cleaned: LassoStrokePoint[] = [];
  for (let sourceIndex = 0; sourceIndex < points.length; sourceIndex += 1) {
    const point = points[sourceIndex]!;
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const previous = cleaned[cleaned.length - 1];
    if (previous && previous.x === point.x && previous.y === point.y) continue;
    cleaned.push({
      x: point.x,
      y: point.y,
      pressure: Number.isFinite(point.pressure) ? point.pressure : 1,
      index: Number.isFinite(point.index) ? point.index : sourceIndex,
    });
  }
  return cleaned;
}

export function computeLassoTextureDirection(
  points: readonly Pick<LassoStrokePoint, 'x' | 'y'>[]
): readonly [number, number] {
  const window = Math.min(points.length, DIRECTION_WINDOW);
  if (window < 2) return [1, 0];
  let x = 0;
  let y = 0;
  let count = 0;
  const start = points.length - window;
  for (let index = start + 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    const dx = current.x - previous.x;
    const dy = current.y - previous.y;
    const length = Math.hypot(dx, dy);
    if (length <= EPSILON) continue;
    x += dx / length;
    y += dy / length;
    count += 1;
  }
  if (count === 0) return [1, 0];
  const length = Math.hypot(x, y);
  return length > EPSILON ? [x / length, y / length] : [1, 0];
}

/** Matches HeavyPaint's lasso accumulate seed, including JavaScript truthy fallbacks. */
export function computeLassoRandomOffset(
  time: number,
  firstX: number,
  firstY: number,
  coordinateLength: number
): readonly [number, number] {
  const seed1 = (time || firstX || 0) + coordinateLength * 12.9898;
  const seed2 = (time ? time + 4000 : firstY || 1000) + coordinateLength * 78.233;
  return [heavyPaintRandom(seed1), heavyPaintRandom(seed2)];
}

function heavyPaintRandom(value: number): number {
  const pseudoRandom = Math.sin(value * 10000) * 10000;
  return pseudoRandom - Math.floor(pseudoRandom);
}

export function tessellateLassoStroke(
  sourcePoints: readonly LassoStrokePoint[],
  options: LassoTessellationOptions
): LassoTessellationResult {
  const points = cleanLassoStrokePoints(sourcePoints);
  const direction = computeLassoTextureDirection(points);
  if (points.length < 3) return { points, vertices: [], bounds: null, direction };

  const flat = refineDelaunay(triangulateNonzero(points), TESS_STRIDE);
  const endpoint = points[points.length - 1]!;
  const normalX = -direction[1];
  const normalY = direction[0];
  const originU = endpoint.x * direction[0] + endpoint.y * direction[1];
  const originV = endpoint.x * normalX + endpoint.y * normalY;
  const uvScale = Math.max(Math.abs(options.size) * 10 || 1, EPSILON);
  const density = 2 ** (Number.isFinite(options.subd) ? (options.subd ?? 0) : 0);
  const vertices: LassoTextureVertex[] = [];
  for (let offset = 0; offset < flat.length; offset += TESS_STRIDE) {
    const x = flat[offset]!;
    const y = flat[offset + 1]!;
    const localU = x * direction[0] + y * direction[1] - originU;
    const localV = x * normalX + y * normalY - originV;
    vertices.push({
      x,
      y,
      u: 0.5 + (localU / uvScale) * density,
      v: 0.5 + (localV / uvScale) * density,
      pressure: flat[offset + 2]!,
      pointIndex: flat[offset + 3]!,
    });
  }
  return { points, vertices, bounds: computeBounds(vertices), direction };
}

function triangulateNonzero(points: readonly LassoStrokePoint[]): number[] {
  const output: number[] = [];
  let error: number | null = null;
  const tessellator = new libtess.GluTesselator();
  tessellator.gluTessCallback(libtess.gluEnum.GLU_TESS_BEGIN, (type) => {
    if (type !== libtess.primitiveType.GL_TRIANGLES) {
      throw new Error(`Unexpected lasso tessellation primitive: ${type}`);
    }
  });
  tessellator.gluTessCallback(
    libtess.gluEnum.GLU_TESS_VERTEX_DATA,
    (data: TessVertex, polygon: number[]) => polygon.push(data[0], data[1], data[3], data[4])
  );
  tessellator.gluTessCallback(libtess.gluEnum.GLU_TESS_ERROR, (code) => {
    error = code;
  });
  tessellator.gluTessCallback(
    libtess.gluEnum.GLU_TESS_COMBINE,
    (coordinates, data: Array<TessVertex | undefined>, weights): TessVertex => {
      let pressure = 0;
      let pointIndex = 0;
      for (let index = 0; index < 4; index += 1) {
        const vertex = data[index];
        if (!vertex) continue;
        const weight = weights[index] ?? 0;
        pressure += weight * vertex[3];
        pointIndex += weight * vertex[4];
      }
      return [coordinates[0]!, coordinates[1]!, coordinates[2]!, pressure, pointIndex];
    }
  );
  tessellator.gluTessCallback(libtess.gluEnum.GLU_TESS_EDGE_FLAG, () => undefined);
  tessellator.gluTessProperty(
    libtess.gluEnum.GLU_TESS_WINDING_RULE,
    libtess.windingRule.GLU_TESS_WINDING_NONZERO
  );
  tessellator.gluTessNormal(0, 0, 1);
  tessellator.gluTessBeginPolygon(output);
  tessellator.gluTessBeginContour();
  for (const point of points) {
    const vertex: TessVertex = [point.x, point.y, 0, point.pressure ?? 1, point.index ?? 0];
    tessellator.gluTessVertex(vertex, vertex);
  }
  tessellator.gluTessEndContour();
  tessellator.gluTessEndPolygon();
  if (error !== null) throw new Error(`Lasso tessellation failed with GLU error ${error}`);
  return output;
}

function computeBounds(vertices: readonly LassoTextureVertex[]): LassoMeshBounds | null {
  if (vertices.length === 0) return null;
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const vertex of vertices) {
    left = Math.min(left, vertex.x);
    top = Math.min(top, vertex.y);
    right = Math.max(right, vertex.x);
    bottom = Math.max(bottom, vertex.y);
  }
  return { left, top, right, bottom };
}

/** HeavyPaint's Delaunay edge refinement, ported without changing its flip criteria. */
export function refineDelaunay(flat: readonly number[], stride = 2): number[] {
  if (flat.length < stride * 3) return [...flat];
  const attributeCount = Math.max(0, stride - 2);
  const x: number[] = [];
  const y: number[] = [];
  const attributes: number[][] = [];
  const vertexMap = new Map<string, number>();
  const getVertex = (px: number, py: number, attrs: number[]): number => {
    const key = `${px},${py}`;
    const existing = vertexMap.get(key);
    if (existing !== undefined) return existing;
    const index = x.length;
    x.push(px);
    y.push(py);
    attributes.push(attrs);
    vertexMap.set(key, index);
    return index;
  };
  const triangleA: number[] = [];
  const triangleB: number[] = [];
  const triangleC: number[] = [];
  for (let offset = 0; offset + stride * 3 <= flat.length; offset += stride * 3) {
    const attrs = [0, 1, 2].map((vertex) =>
      Array.from(
        { length: attributeCount },
        (_, attr) => flat[offset + vertex * stride + 2 + attr]!
      )
    );
    const a = getVertex(flat[offset]!, flat[offset + 1]!, attrs[0]!);
    const b = getVertex(flat[offset + stride]!, flat[offset + stride + 1]!, attrs[1]!);
    const c = getVertex(flat[offset + stride * 2]!, flat[offset + stride * 2 + 1]!, attrs[2]!);
    if (a === b || b === c || c === a) continue;
    triangleA.push(a);
    triangleB.push(b);
    triangleC.push(c);
  }
  const triangleCount = triangleA.length;
  if (triangleCount < 2) return [...flat];
  const vertexCount = x.length;
  const neighborA = new Int32Array(triangleCount).fill(-1);
  const neighborB = new Int32Array(triangleCount).fill(-1);
  const neighborC = new Int32Array(triangleCount).fill(-1);
  const setNeighbor = (triangle: number, side: number, neighbor: number): void => {
    (side === 0 ? neighborA : side === 1 ? neighborB : neighborC)[triangle] = neighbor;
  };
  const getNeighbor = (triangle: number, side: number): number =>
    (side === 0 ? neighborA : side === 1 ? neighborB : neighborC)[triangle]!;
  const oppositeVertex = (triangle: number, side: number): number =>
    (side === 0 ? triangleA : side === 1 ? triangleB : triangleC)[triangle]!;
  const findSide = (triangle: number, u: number, v: number): number => {
    const a = triangleA[triangle]!;
    const b = triangleB[triangle]!;
    const c = triangleC[triangle]!;
    if ((b === u && c === v) || (b === v && c === u)) return 0;
    if ((c === u && a === v) || (c === v && a === u)) return 1;
    if ((a === u && b === v) || (a === v && b === u)) return 2;
    return -1;
  };
  const edgeKey = (u: number, v: number): number =>
    u < v ? u * vertexCount + v : v * vertexCount + u;
  const firstTriangle = new Map<number, number>();
  const firstSide = new Map<number, number>();
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    const edges = [
      [triangleB[triangle]!, triangleC[triangle]!, 0],
      [triangleC[triangle]!, triangleA[triangle]!, 1],
      [triangleA[triangle]!, triangleB[triangle]!, 2],
    ] as const;
    for (const [u, v, side] of edges) {
      const key = edgeKey(u, v);
      const previous = firstTriangle.get(key);
      if (previous === undefined) {
        firstTriangle.set(key, triangle);
        firstSide.set(key, side);
      } else {
        setNeighbor(triangle, side, previous);
        setNeighbor(previous, firstSide.get(key)!, triangle);
      }
    }
  }
  const orient = (a: number, b: number, c: number): number =>
    (x[b]! - x[a]!) * (y[c]! - y[a]!) - (y[b]! - y[a]!) * (x[c]! - x[a]!);
  const inCircumcircle = (a: number, b: number, c: number, d: number): boolean => {
    const ax = x[a]! - x[d]!;
    const ay = y[a]! - y[d]!;
    const bx = x[b]! - x[d]!;
    const by = y[b]! - y[d]!;
    const cx = x[c]! - x[d]!;
    const cy = y[c]! - y[d]!;
    let determinant =
      (ax * ax + ay * ay) * (bx * cy - cx * by) +
      (bx * bx + by * by) * (cx * ay - ax * cy) +
      (cx * cx + cy * cy) * (ax * by - bx * ay);
    if (orient(a, b, c) < 0) determinant = -determinant;
    return determinant > 1e-12;
  };
  const rewire = (triangle: number, p: number, q: number, neighbor: number): void => {
    const side = findSide(triangle, p, q);
    if (side < 0) return;
    setNeighbor(triangle, side, neighbor);
    if (neighbor >= 0) {
      const neighborSide = findSide(neighbor, p, q);
      if (neighborSide >= 0) setNeighbor(neighbor, neighborSide, triangle);
    }
  };
  let stack = new Int32Array(Math.max(triangleCount * 3, 1));
  let top = 0;
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    for (let side = 0; side < 3; side += 1) {
      if (getNeighbor(triangle, side) > triangle) stack[top++] = triangle * 3 + side;
    }
  }
  const pushEdge = (triangle: number, u: number, v: number): void => {
    const side = findSide(triangle, u, v);
    if (side < 0 || getNeighbor(triangle, side) < 0) return;
    if (top >= stack.length) {
      const grown = new Int32Array(stack.length * 2);
      grown.set(stack);
      stack = grown;
    }
    stack[top++] = triangle * 3 + side;
  };
  let flips = 0;
  while (top > 0 && flips < triangleCount * 3) {
    const code = stack[--top]!;
    const first = Math.floor(code / 3);
    const firstSideValue = code - first * 3;
    const second = getNeighbor(first, firstSideValue);
    if (second < 0) continue;
    const u = (firstSideValue === 0 ? triangleB : firstSideValue === 1 ? triangleC : triangleA)[
      first
    ]!;
    const v = (firstSideValue === 0 ? triangleC : firstSideValue === 1 ? triangleA : triangleB)[
      first
    ]!;
    const secondSideValue = findSide(second, u, v);
    if (secondSideValue < 0 || getNeighbor(second, secondSideValue) !== first) continue;
    const c = oppositeVertex(first, firstSideValue);
    const d = oppositeVertex(second, secondSideValue);
    if (c === d || !inCircumcircle(u, v, c, d)) continue;
    const orientation = orient(u, v, c);
    if (orientation * orient(u, v, d) >= 0) continue;
    if (Math.abs(orient(u, c, d)) < 1e-12 || Math.abs(orient(v, d, c)) < 1e-12) continue;
    const neighborUC = getNeighbor(first, findSide(first, u, c));
    const neighborVC = getNeighbor(first, findSide(first, v, c));
    const neighborUD = getNeighbor(second, findSide(second, u, d));
    const neighborVD = getNeighbor(second, findSide(second, v, d));
    if (orientation > 0) {
      triangleA[first] = u;
      triangleB[first] = c;
      triangleC[first] = d;
      triangleA[second] = v;
      triangleB[second] = d;
      triangleC[second] = c;
    } else {
      triangleA[first] = u;
      triangleB[first] = d;
      triangleC[first] = c;
      triangleA[second] = v;
      triangleB[second] = c;
      triangleC[second] = d;
    }
    rewire(first, c, d, second);
    rewire(first, u, c, neighborUC);
    rewire(first, u, d, neighborUD);
    rewire(second, v, c, neighborVC);
    rewire(second, v, d, neighborVD);
    pushEdge(first, u, c);
    pushEdge(first, u, d);
    pushEdge(second, v, c);
    pushEdge(second, v, d);
    flips += 1;
  }
  const output: number[] = [];
  for (let triangle = 0; triangle < triangleCount; triangle += 1) {
    for (const vertex of [triangleA[triangle]!, triangleB[triangle]!, triangleC[triangle]!]) {
      output.push(x[vertex]!, y[vertex]!, ...attributes[vertex]!);
    }
  }
  return output;
}
