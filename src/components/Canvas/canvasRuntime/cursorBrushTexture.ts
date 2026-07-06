import type { BrushCursorTexture } from '../useCursor';
import type { BrushTexture } from '@/stores/tool';

export function toCursorBrushTexture(brushTexture: BrushTexture | null): BrushCursorTexture | null {
  if (!brushTexture) return null;
  return {
    cursorId: brushTexture.id,
    cursorPath: brushTexture.cursorPath,
    cursorBounds: brushTexture.cursorBounds,
    cursorPathLod0: brushTexture.cursorPathLod0,
    cursorPathLod1: brushTexture.cursorPathLod1,
    cursorPathLod2: brushTexture.cursorPathLod2,
    cursorComplexityLod0: brushTexture.cursorComplexityLod0,
    cursorComplexityLod1: brushTexture.cursorComplexityLod1,
    cursorComplexityLod2: brushTexture.cursorComplexityLod2,
  };
}
