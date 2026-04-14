import type { ArtboardItemV1, ArtboardViewportState } from '@/artboard/types';
import {
  clampBoardScale,
  getDefaultGridSize,
  getDisplayedHeight,
  getDisplayedWidth,
} from '@/artboard/utils';

export interface GuideLine {
  axis: 'x' | 'y';
  value: number;
}

export interface MoveSnapTargetCache {
  xTargets: number[];
  yTargets: number[];
}

export interface ScaleSnapTargetCache {
  widthTargets: number[];
  heightTargets: number[];
}

function snapValue(value: number, gridSize: number): number {
  return Math.round(value / gridSize) * gridSize;
}

export function createMoveSnapTargetCache(
  items: ArtboardItemV1[],
  activeItemId: string
): MoveSnapTargetCache {
  const xTargets: number[] = [];
  const yTargets: number[] = [];

  for (const item of items) {
    if (item.id === activeItemId) {
      continue;
    }
    const width = getDisplayedWidth(item);
    const height = getDisplayedHeight(item);
    xTargets.push(item.transform.x, item.transform.x + width * 0.5, item.transform.x + width);
    yTargets.push(item.transform.y, item.transform.y + height * 0.5, item.transform.y + height);
  }

  return { xTargets, yTargets };
}

export function collectMoveSnap(args: {
  item: Pick<ArtboardItemV1, 'documentSize' | 'transform'>;
  snapTargets: MoveSnapTargetCache;
  proposedX: number;
  proposedY: number;
  gridEnabled: boolean;
  snapEnabled: boolean;
}): { x: number; y: number; guides: GuideLine[] } {
  if (!args.snapEnabled) {
    return { x: args.proposedX, y: args.proposedY, guides: [] };
  }

  const guides: GuideLine[] = [];
  let nextX = args.proposedX;
  let nextY = args.proposedY;
  const threshold = 12;

  if (args.gridEnabled) {
    const gridSize = getDefaultGridSize();
    const snappedX = snapValue(nextX, gridSize);
    const snappedY = snapValue(nextY, gridSize);
    if (Math.abs(snappedX - nextX) <= threshold) {
      nextX = snappedX;
      guides.push({ axis: 'x', value: snappedX });
    }
    if (Math.abs(snappedY - nextY) <= threshold) {
      nextY = snappedY;
      guides.push({ axis: 'y', value: snappedY });
    }
  }

  const itemWidth = getDisplayedWidth(args.item);
  const itemHeight = getDisplayedHeight(args.item);
  const candidateXs = [nextX, nextX + itemWidth * 0.5, nextX + itemWidth];
  const candidateYs = [nextY, nextY + itemHeight * 0.5, nextY + itemHeight];

  for (const candidate of candidateXs) {
    const match = args.snapTargets.xTargets.find(
      (target) => Math.abs(target - candidate) <= threshold
    );
    if (match !== undefined) {
      nextX += match - candidate;
      guides.push({ axis: 'x', value: match });
      break;
    }
  }

  for (const candidate of candidateYs) {
    const match = args.snapTargets.yTargets.find(
      (target) => Math.abs(target - candidate) <= threshold
    );
    if (match !== undefined) {
      nextY += match - candidate;
      guides.push({ axis: 'y', value: match });
      break;
    }
  }

  return { x: nextX, y: nextY, guides };
}

export function createScaleSnapTargetCache(
  items: ArtboardItemV1[],
  activeItemId: string
): ScaleSnapTargetCache {
  const widthTargets: number[] = [];
  const heightTargets: number[] = [];

  for (const item of items) {
    if (item.id === activeItemId) {
      continue;
    }
    widthTargets.push(getDisplayedWidth(item));
    heightTargets.push(getDisplayedHeight(item));
  }

  return { widthTargets, heightTargets };
}

export function collectScaleSnap(args: {
  item: Pick<ArtboardItemV1, 'documentSize'>;
  snapTargets: ScaleSnapTargetCache;
  nextScale: number;
  snapEnabled: boolean;
}): number {
  if (!args.snapEnabled) {
    return args.nextScale;
  }

  const threshold = 12;
  let bestScale = args.nextScale;
  const nextWidth = args.item.documentSize.width * args.nextScale;
  const nextHeight = args.item.documentSize.height * args.nextScale;

  for (const width of args.snapTargets.widthTargets) {
    if (Math.abs(width - nextWidth) <= threshold) {
      bestScale = width / args.item.documentSize.width;
    }
  }

  for (const height of args.snapTargets.heightTargets) {
    if (Math.abs(height - nextHeight) <= threshold) {
      bestScale = height / args.item.documentSize.height;
    }
  }

  return bestScale;
}

export function computeZoomedViewport(args: {
  viewport: ArtboardViewportState;
  scale: number;
  centerX: number;
  centerY: number;
}): ArtboardViewportState {
  const previousScale = args.viewport.scale;
  const nextScale = clampBoardScale(args.scale);
  if (nextScale === previousScale) {
    return args.viewport;
  }
  const scaleRatio = nextScale / previousScale;
  return {
    scale: nextScale,
    offsetX: args.centerX - (args.centerX - args.viewport.offsetX) * scaleRatio,
    offsetY: args.centerY - (args.centerY - args.viewport.offsetY) * scaleRatio,
  };
}
