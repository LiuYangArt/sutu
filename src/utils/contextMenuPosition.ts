export interface ContextMenuPositionInput {
  x: number;
  y: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  gutter?: number;
}

export interface ContextMenuPosition {
  left: number;
  top: number;
}

const DEFAULT_GUTTER = 8;

export function resolveClampedContextMenuPosition({
  x,
  y,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  gutter = DEFAULT_GUTTER,
}: ContextMenuPositionInput): ContextMenuPosition {
  const safeWidth = Math.max(0, menuWidth);
  const safeHeight = Math.max(0, menuHeight);
  const maxLeft = Math.max(gutter, viewportWidth - safeWidth - gutter);
  const maxTop = Math.max(gutter, viewportHeight - safeHeight - gutter);

  let left = x;
  if (left + safeWidth + gutter > viewportWidth && x - safeWidth >= gutter) {
    left = x - safeWidth;
  }

  let top = y;
  if (top + safeHeight + gutter > viewportHeight && y - safeHeight >= gutter) {
    top = y - safeHeight;
  }

  return {
    left: Math.min(Math.max(left, gutter), maxLeft),
    top: Math.min(Math.max(top, gutter), maxTop),
  };
}
