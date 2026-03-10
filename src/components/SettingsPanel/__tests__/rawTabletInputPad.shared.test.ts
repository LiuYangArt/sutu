import { describe, expect, it } from 'vitest';
import {
  RAW_INPUT_MAX_STROKE_WIDTH_PX,
  RAW_INPUT_MIN_STROKE_WIDTH_PX,
  getRawInputStrokeWidth,
  projectClientPointToRawPad,
  resolveRawInputClientPosition,
} from '../rawTabletInputPad.shared';

describe('rawTabletInputPad helpers', () => {
  it('keeps the minimum stroke width at 1 px and still reacts to tiny pressure', () => {
    expect(getRawInputStrokeWidth(0)).toBe(RAW_INPUT_MIN_STROKE_WIDTH_PX);
    expect(getRawInputStrokeWidth(1)).toBe(RAW_INPUT_MAX_STROKE_WIDTH_PX);
    expect(getRawInputStrokeWidth(0.001)).toBeGreaterThan(RAW_INPUT_MIN_STROKE_WIDTH_PX);
  });

  it('prefers native debug css coordinates when available', () => {
    expect(
      resolveRawInputClientPosition({
        x_px: 320,
        y_px: 240,
        debug_coords: {
          raw_x: 0,
          raw_y: 0,
          screen_x_px: 0,
          screen_y_px: 0,
          client_x_physical_px: 0,
          client_y_physical_px: 0,
          client_x_css_px: 144,
          client_y_css_px: 96,
          client_width_physical_px: 0,
          client_height_physical_px: 0,
          dpi: 96,
          sys_org_x: 0,
          sys_org_y: 0,
          sys_ext_x: 0,
          sys_ext_y: 0,
        },
      })
    ).toEqual({
      clientX: 144,
      clientY: 96,
    });
  });

  it('projects client coordinates into the test pad and reports whether they are inside', () => {
    expect(
      projectClientPointToRawPad(120, 90, {
        left: 100,
        top: 50,
        width: 200,
        height: 100,
      })
    ).toEqual({
      x: 20,
      y: 40,
      isInside: true,
    });

    expect(
      projectClientPointToRawPad(40, 20, {
        left: 100,
        top: 50,
        width: 200,
        height: 100,
      })
    ).toEqual({
      x: 0,
      y: 0,
      isInside: false,
    });
  });
});
