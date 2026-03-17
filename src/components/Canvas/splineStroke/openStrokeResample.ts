export interface OpenStrokePoint {
  x: number;
  y: number;
}

export interface OpenStrokeArcLengthInfo {
  cumulative: number[];
  total: number;
}

const MIN_RESAMPLE_PATH_LENGTH_PX = 6;

export function distanceBetweenOpenStrokePoints(
  left: OpenStrokePoint,
  right: OpenStrokePoint
): number {
  return Math.hypot(left.x - right.x, left.y - right.y);
}

export function buildOpenStrokeArcLengthInfo(
  points: readonly OpenStrokePoint[]
): OpenStrokeArcLengthInfo {
  const cumulative = new Array<number>(points.length).fill(0);
  if (points.length <= 1) {
    return { cumulative, total: 0 };
  }

  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    total += distanceBetweenOpenStrokePoints(points[index - 1]!, points[index]!);
    cumulative[index] = total;
  }
  return { cumulative, total };
}

export function findOpenStrokePointIndexByArcTarget(
  arcInfo: OpenStrokeArcLengthInfo,
  targetArcLength: number
): number {
  if (arcInfo.cumulative.length <= 0) {
    return 0;
  }

  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < arcInfo.cumulative.length; index += 1) {
    const distance = Math.abs((arcInfo.cumulative[index] ?? 0) - targetArcLength);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestIndex;
}

export function resampleStrokeByArcLength<T extends OpenStrokePoint>(
  points: readonly T[],
  stepPx = 3
): T[] {
  if (points.length <= 2) {
    return points.map((point) => ({ ...point }));
  }

  const safeStepPx = Math.max(0.5, stepPx);
  const arcInfo = buildOpenStrokeArcLengthInfo(points);
  if (arcInfo.total < MIN_RESAMPLE_PATH_LENGTH_PX || arcInfo.total <= safeStepPx * 2) {
    return points.map((point) => ({ ...point }));
  }

  const result: T[] = [{ ...points[0]! }];
  let segmentIndex = 1;

  for (
    let targetArcLength = safeStepPx;
    targetArcLength < arcInfo.total - 1e-6;
    targetArcLength += safeStepPx
  ) {
    while (
      segmentIndex < points.length - 1 &&
      (arcInfo.cumulative[segmentIndex] ?? 0) < targetArcLength
    ) {
      segmentIndex += 1;
    }

    const previousIndex = Math.max(0, segmentIndex - 1);
    const previousPoint = points[previousIndex]!;
    const nextPoint = points[Math.min(points.length - 1, segmentIndex)]!;
    const previousArcLength = arcInfo.cumulative[previousIndex] ?? 0;
    const nextArcLength = arcInfo.cumulative[Math.min(points.length - 1, segmentIndex)] ?? 0;
    const segmentLength = Math.max(1e-6, nextArcLength - previousArcLength);
    const t = Math.max(0, Math.min(1, (targetArcLength - previousArcLength) / segmentLength));

    result.push({
      ...previousPoint,
      x: previousPoint.x + (nextPoint.x - previousPoint.x) * t,
      y: previousPoint.y + (nextPoint.y - previousPoint.y) * t,
    });
  }

  result.push({ ...points[points.length - 1]! });
  return result;
}
