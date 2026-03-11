import { describe, expect, it } from 'vitest';
import {
  RAW_INPUT_MAX_STROKE_WIDTH_PX,
  getRawInputPressureRatio,
  getRawInputStrokeWidth,
  projectClientPointToRawPad,
  resolveRawInputClientPosition,
} from '../rawTabletInputPad.shared';

describe('rawTabletInputPad helpers', () => {
  it('maps pressure to width without a synthetic minimum floor', () => {
    expect(getRawInputStrokeWidth(0)).toBe(0);
    expect(getRawInputStrokeWidth(1)).toBe(RAW_INPUT_MAX_STROKE_WIDTH_PX);
    expect(getRawInputStrokeWidth(0.001)).toBeCloseTo(RAW_INPUT_MAX_STROKE_WIDTH_PX * 0.001);
    expect(getRawInputStrokeWidth(1.5)).toBeCloseTo(RAW_INPUT_MAX_STROKE_WIDTH_PX * 1.5);
  });

  it('prefers raw pressure integers when they are available', () => {
    expect(
      getRawInputPressureRatio({
        source: 'wintab',
        raw_pressure: 64,
        raw_pressure_max: 2047,
        pressure_0_1: 0.5,
      })
    ).toBeCloseTo(64 / 2047);
  });

  it('does not fallback to pressure_0_1 when WinTab raw pressure is missing', () => {
    expect(
      getRawInputPressureRatio({
        source: 'wintab',
        raw_pressure: null,
        raw_pressure_max: null,
        pressure_0_1: 0.5,
      })
    ).toBeNull();
  });

  it('falls back to pressure_0_1 for non-WinTab sources when raw pressure is missing', () => {
    expect(
      getRawInputPressureRatio({
        source: 'macnative',
        raw_pressure: null,
        raw_pressure_max: null,
        pressure_0_1: 0.5,
      })
    ).toBe(0.5);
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
