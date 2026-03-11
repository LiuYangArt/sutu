import type { TransformMode } from '@/types/transform';

export const TRANSFORM_CONTEXT_MENU_MODES: TransformMode[] = ['auto', 'warp'];

export const TRANSFORM_CONTEXT_MENU_ACTIONS = [
  { id: 'rotate180', labelKey: 'transform.context.rotate180' },
  { id: 'rotate90Clockwise', labelKey: 'transform.context.rotate90Clockwise' },
  { id: 'rotateNegative90Clockwise', labelKey: 'transform.context.rotateNegative90Clockwise' },
  { id: 'flipHorizontal', labelKey: 'transform.context.flipHorizontal' },
  { id: 'flipVertical', labelKey: 'transform.context.flipVertical' },
] as const;

export type TransformContextMenuActionId = (typeof TRANSFORM_CONTEXT_MENU_ACTIONS)[number]['id'];

export const TRANSFORM_CONTEXT_MENU_PADDING = 8;
export const TRANSFORM_CONTEXT_MENU_WIDTH = 236;
export const TRANSFORM_CONTEXT_MENU_ITEM_HEIGHT = 30;
export const TRANSFORM_CONTEXT_MENU_DIVIDER_HEIGHT = 9;
export const TRANSFORM_CONTEXT_MENU_TOTAL_HEIGHT =
  (TRANSFORM_CONTEXT_MENU_MODES.length + TRANSFORM_CONTEXT_MENU_ACTIONS.length) *
    TRANSFORM_CONTEXT_MENU_ITEM_HEIGHT +
  TRANSFORM_CONTEXT_MENU_PADDING * 2 +
  TRANSFORM_CONTEXT_MENU_DIVIDER_HEIGHT;

export const SELECTION_CONTEXT_MENU_PADDING = 8;
export const SELECTION_CONTEXT_MENU_WIDTH = 240;
export const SELECTION_CONTEXT_MENU_ITEM_HEIGHT = 32;
export const SELECTION_CONTEXT_MENU_TOTAL_HEIGHT =
  SELECTION_CONTEXT_MENU_ITEM_HEIGHT * 4 + SELECTION_CONTEXT_MENU_PADDING * 2;
