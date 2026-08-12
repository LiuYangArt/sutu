import { describe, expect, it } from 'vitest';
import {
  EYEDROPPER_CURSOR_HOTSPOT,
  EYEDROPPER_CURSOR_PATH_OFFSET,
  EYEDROPPER_CURSOR_TIP,
} from '../canvasUi/eyedropperCursor';

describe('eyedropper cursor hotspot', () => {
  it('aligns the pipette tip with the pointer-centered hotspot', () => {
    expect({
      x: EYEDROPPER_CURSOR_TIP.x + EYEDROPPER_CURSOR_PATH_OFFSET.x,
      y: EYEDROPPER_CURSOR_TIP.y + EYEDROPPER_CURSOR_PATH_OFFSET.y,
    }).toEqual(EYEDROPPER_CURSOR_HOTSPOT);
  });
});
