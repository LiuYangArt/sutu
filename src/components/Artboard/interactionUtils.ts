export const ARTBOARD_ITEM_DRAG_THRESHOLD_PX = 5;

export function hasExceededArtboardItemDragThreshold(args: {
  originClientX: number;
  originClientY: number;
  nextClientX: number;
  nextClientY: number;
  thresholdPx?: number;
}): boolean {
  const thresholdPx = args.thresholdPx ?? ARTBOARD_ITEM_DRAG_THRESHOLD_PX;
  return (
    Math.hypot(args.nextClientX - args.originClientX, args.nextClientY - args.originClientY) >=
    thresholdPx
  );
}
