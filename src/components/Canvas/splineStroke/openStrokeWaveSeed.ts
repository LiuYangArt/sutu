import {
  findOpenStrokePointIndexByArcTarget,
  type OpenStrokeArcLengthInfo,
  type OpenStrokePoint,
} from './openStrokeResample';
import type { SplineAnchorRole } from './types';

interface TurnGroup {
  startIndex: number;
  endIndex: number;
  peakIndex: number;
  peakScore: number;
  totalScore: number;
  sign: -1 | 1;
}

interface WaveSeedMetrics {
  maxFitErrorPx: number;
  meanFitErrorPx: number;
}

const SIMPLE_WAVE_TURN_WINDOW_PX = 42;
const SIMPLE_WAVE_TURN_MIN_RAD = 0.08;
const SIMPLE_WAVE_PRIMARY_GROUP_RATIO_MIN = 0.3;
const DOMINANT_WAVE_SUBSET_SEARCH_LIMIT = 4;
const DOMINANT_WAVE_COMPLEXITY_PENALTY_RATIO = 3.6;

function ensureUniqueSortedAnchorIndices(anchorIndices: readonly number[]): number[] {
  return [...new Set(anchorIndices)].sort((left, right) => left - right);
}

function computeSignedTurn(
  previous: OpenStrokePoint,
  point: OpenStrokePoint,
  next: OpenStrokePoint
): number {
  const inDx = point.x - previous.x;
  const inDy = point.y - previous.y;
  const outDx = next.x - point.x;
  const outDy = next.y - point.y;
  const inLength = Math.hypot(inDx, inDy);
  const outLength = Math.hypot(outDx, outDy);
  if (inLength <= 1e-6 || outLength <= 1e-6) {
    return 0;
  }
  return Math.atan2(inDx * outDy - inDy * outDx, inDx * outDx + inDy * outDy);
}

function computeWindowedSignedTurn(
  points: readonly OpenStrokePoint[],
  arcInfo: OpenStrokeArcLengthInfo,
  index: number
): number {
  if (index <= 0 || index >= points.length - 1) {
    return 0;
  }
  const centerArc = arcInfo.cumulative[index] ?? 0;
  const leftIndex = findOpenStrokePointIndexByArcTarget(
    arcInfo,
    Math.max(0, centerArc - SIMPLE_WAVE_TURN_WINDOW_PX)
  );
  const rightIndex = findOpenStrokePointIndexByArcTarget(
    arcInfo,
    Math.min(arcInfo.total, centerArc + SIMPLE_WAVE_TURN_WINDOW_PX)
  );
  if (leftIndex >= index || rightIndex <= index || leftIndex === rightIndex) {
    return 0;
  }
  return computeSignedTurn(points[leftIndex]!, points[index]!, points[rightIndex]!);
}

function isMonotonicAlongChord(points: readonly OpenStrokePoint[]): boolean {
  if (points.length <= 2) {
    return true;
  }
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const chordDx = end.x - start.x;
  const chordDy = end.y - start.y;
  const chordLengthSquared = chordDx * chordDx + chordDy * chordDy;
  if (chordLengthSquared <= 1e-6) {
    return false;
  }

  let previousProjection = 0;
  for (let index = 1; index < points.length; index += 1) {
    const point = points[index]!;
    const projection =
      ((point.x - start.x) * chordDx + (point.y - start.y) * chordDy) / chordLengthSquared;
    if (projection + 0.015 < previousProjection) {
      return false;
    }
    previousProjection = projection;
  }
  return true;
}

function buildTurnGroups(
  points: readonly OpenStrokePoint[],
  arcInfo: OpenStrokeArcLengthInfo,
  minAnchorSpacingPx: number
): TurnGroup[] {
  const groups: TurnGroup[] = [];
  let activeGroup: TurnGroup | null = null;

  const flushActiveGroup = () => {
    if (!activeGroup) {
      return;
    }
    const peakArc = arcInfo.cumulative[activeGroup.peakIndex] ?? 0;
    const startGap = peakArc;
    const endGap = arcInfo.total - peakArc;
    const spanPx =
      (arcInfo.cumulative[activeGroup.endIndex] ?? 0) -
      (arcInfo.cumulative[activeGroup.startIndex] ?? 0);
    if (
      activeGroup.totalScore >= SIMPLE_WAVE_TURN_MIN_RAD * 1.8 &&
      spanPx >= Math.max(10, minAnchorSpacingPx * 0.45) &&
      startGap >= Math.max(8, minAnchorSpacingPx * 0.75) &&
      endGap >= Math.max(8, minAnchorSpacingPx * 0.75)
    ) {
      groups.push(activeGroup);
    }
    activeGroup = null;
  };

  for (let index = 1; index < points.length - 1; index += 1) {
    const signedTurn = computeWindowedSignedTurn(points, arcInfo, index);
    const absTurn = Math.abs(signedTurn);
    if (absTurn < SIMPLE_WAVE_TURN_MIN_RAD) {
      flushActiveGroup();
      continue;
    }

    const sign = Math.sign(signedTurn) as -1 | 1;
    if (!activeGroup || activeGroup.sign !== sign || index > activeGroup.endIndex + 2) {
      flushActiveGroup();
      activeGroup = {
        startIndex: index,
        endIndex: index,
        peakIndex: index,
        peakScore: absTurn,
        totalScore: absTurn,
        sign,
      };
      continue;
    }

    activeGroup.endIndex = index;
    activeGroup.totalScore += absTurn;
    if (absTurn > activeGroup.peakScore) {
      activeGroup.peakScore = absTurn;
      activeGroup.peakIndex = index;
    }
  }
  flushActiveGroup();
  return groups;
}

function selectPrimaryTurnGroups(groups: readonly TurnGroup[]): TurnGroup[] {
  if (groups.length <= 0) {
    return [];
  }
  const dominantScore = groups.reduce((best, group) => Math.max(best, group.totalScore), 0);
  if (dominantScore <= 1e-6) {
    return [];
  }
  const minimumScore = dominantScore * SIMPLE_WAVE_PRIMARY_GROUP_RATIO_MIN;
  return groups.filter((group) => group.totalScore >= minimumScore);
}

function hasSufficientAnchorSpacing(
  anchorIndices: readonly number[],
  arcInfo: OpenStrokeArcLengthInfo,
  minAnchorSpacingPx: number
): boolean {
  if (anchorIndices.length <= 1) {
    return true;
  }
  for (let index = 1; index < anchorIndices.length; index += 1) {
    const previousIndex = anchorIndices[index - 1]!;
    const currentIndex = anchorIndices[index]!;
    const arcGap =
      (arcInfo.cumulative[currentIndex] ?? 0) - (arcInfo.cumulative[previousIndex] ?? 0);
    if (arcGap < Math.max(8, minAnchorSpacingPx * 0.8)) {
      return false;
    }
  }
  return true;
}

function buildTurnGroupPeakAnchorIndices(
  points: readonly OpenStrokePoint[],
  groups: readonly TurnGroup[]
): number[] {
  return ensureUniqueSortedAnchorIndices([
    0,
    ...groups.map((group) => group.peakIndex),
    points.length - 1,
  ]);
}

function scoreDominantWaveCandidate(
  metrics: WaveSeedMetrics,
  interiorCount: number,
  minAnchorSpacingPx: number
): number {
  const complexityPenalty =
    Math.max(0, interiorCount - 2) * minAnchorSpacingPx * DOMINANT_WAVE_COMPLEXITY_PENALTY_RATIO;
  return metrics.maxFitErrorPx + metrics.meanFitErrorPx * 0.35 + complexityPenalty;
}

export function seedDominantWaveTurnGroupAnchors(
  points: readonly OpenStrokePoint[],
  arcInfo: OpenStrokeArcLengthInfo,
  minAnchorSpacingPx: number,
  maxInteriorAnchors: number,
  measureCandidate: (anchorIndices: number[], roles: SplineAnchorRole[]) => WaveSeedMetrics
): number[] | null {
  if (points.length < 5 || !isMonotonicAlongChord(points)) {
    return null;
  }

  const primaryGroups = selectPrimaryTurnGroups(
    buildTurnGroups(points, arcInfo, minAnchorSpacingPx)
  );
  const normalizedPrimaryGroups = primaryGroups.filter(
    (group, index) => index === 0 || primaryGroups[index - 1]!.sign !== group.sign
  );
  if (normalizedPrimaryGroups.length < 2 || normalizedPrimaryGroups.length > maxInteriorAnchors) {
    return null;
  }

  if (normalizedPrimaryGroups.length > DOMINANT_WAVE_SUBSET_SEARCH_LIMIT) {
    const anchorIndices = buildTurnGroupPeakAnchorIndices(points, normalizedPrimaryGroups);
    return hasSufficientAnchorSpacing(anchorIndices, arcInfo, minAnchorSpacingPx)
      ? anchorIndices
      : null;
  }

  let bestCandidate: {
    anchorIndices: number[];
    maxFitErrorPx: number;
    meanFitErrorPx: number;
    score: number;
    interiorCount: number;
  } | null = null;

  const subsetCount = 1 << normalizedPrimaryGroups.length;
  for (let mask = 0; mask < subsetCount; mask += 1) {
    const selectedGroups: TurnGroup[] = [];
    for (let groupIndex = 0; groupIndex < normalizedPrimaryGroups.length; groupIndex += 1) {
      if ((mask & (1 << groupIndex)) === 0) {
        continue;
      }
      selectedGroups.push(normalizedPrimaryGroups[groupIndex]!);
    }
    if (selectedGroups.length < 2) {
      continue;
    }

    const anchorIndices = buildTurnGroupPeakAnchorIndices(points, selectedGroups);
    if (anchorIndices.length !== selectedGroups.length + 2) {
      continue;
    }
    if (!hasSufficientAnchorSpacing(anchorIndices, arcInfo, minAnchorSpacingPx)) {
      continue;
    }

    const roles = anchorIndices.map((_, index) =>
      index === 0 || index === anchorIndices.length - 1 ? 'endpoint' : 'turn'
    ) satisfies SplineAnchorRole[];
    const metrics = measureCandidate(anchorIndices, roles);
    const score = scoreDominantWaveCandidate(metrics, selectedGroups.length, minAnchorSpacingPx);
    if (
      !bestCandidate ||
      score < bestCandidate.score - 1e-3 ||
      (Math.abs(score - bestCandidate.score) <= 1e-3 &&
        selectedGroups.length < bestCandidate.interiorCount) ||
      (Math.abs(score - bestCandidate.score) <= 1e-3 &&
        selectedGroups.length === bestCandidate.interiorCount &&
        metrics.maxFitErrorPx < bestCandidate.maxFitErrorPx - 1e-3) ||
      (Math.abs(score - bestCandidate.score) <= 1e-3 &&
        selectedGroups.length === bestCandidate.interiorCount &&
        Math.abs(metrics.maxFitErrorPx - bestCandidate.maxFitErrorPx) <= 1e-3 &&
        metrics.meanFitErrorPx < bestCandidate.meanFitErrorPx - 1e-3)
    ) {
      bestCandidate = {
        anchorIndices,
        maxFitErrorPx: metrics.maxFitErrorPx,
        meanFitErrorPx: metrics.meanFitErrorPx,
        score,
        interiorCount: selectedGroups.length,
      };
    }
  }

  return bestCandidate?.anchorIndices ?? null;
}
