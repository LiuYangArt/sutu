import { type CurveCombineMode } from '../core/curveOptionCombiner';
import { type DynamicSensorConfig } from '../core/dynamicSensor';
import { clamp01 } from '../core/types';

export interface GateThresholds {
  stage: {
    pressure_curve_mae_max: number;
    pressure_curve_p95_max: number;
    speed_mae_max: number;
    speed_p95_max: number;
    dab_count_delta_max: number;
    carry_distance_error_px_max: number;
    carry_time_error_ms_max: number;
    pressure_mix_mae_max: number;
    speed_mix_mae_max: number;
    time_mix_mae_us_max: number;
    sensor_value_mae_max: number;
    sensor_value_p95_max: number;
    combiner_output_mae_max: number;
    combiner_output_p95_max: number;
  };
  final: {
    width_profile_delta_max: number;
    tail_decay_delta_max: number;
    pixel_roi_delta_max: number;
  };
  fast: {
    fast_window_min_required: number;
    fast_speed_p95_max: number;
    fast_speed_mae_max: number;
  };
  preset: {
    sensor_map_mae_max: number;
    sensor_map_p95_max: number;
    combiner_output_mae_max: number;
    combiner_output_p95_max: number;
  };
}

export interface GatePresetDefinition {
  id: string;
  name: string;
  mode: CurveCombineMode;
  sensors: DynamicSensorConfig[];
}

export const DEFAULT_ENV = {
  krita_version: '5.2',
  tablet: 'Wacom',
  os: 'Windows 11',
} as const;

export const DEFAULT_SOURCE_OF_TRUTH = [
  'docs/research/2026-02-18-krita-wacom-pressure-full-chain.md',
  'docs/testing/krita-pressure-full-gate-spec.md',
  'docs/testing/krita-pressure-full-test-cases.md',
] as const;

export const DEFAULT_THRESHOLDS: GateThresholds = {
  stage: {
    pressure_curve_mae_max: 0.02,
    pressure_curve_p95_max: 0.04,
    speed_mae_max: 0.03,
    speed_p95_max: 0.06,
    dab_count_delta_max: 2,
    carry_distance_error_px_max: 1.5,
    carry_time_error_ms_max: 2,
    pressure_mix_mae_max: 0.02,
    speed_mix_mae_max: 0.03,
    time_mix_mae_us_max: 1500,
    sensor_value_mae_max: 0.02,
    sensor_value_p95_max: 0.04,
    combiner_output_mae_max: 0.03,
    combiner_output_p95_max: 0.06,
  },
  final: {
    width_profile_delta_max: 0.05,
    tail_decay_delta_max: 0.07,
    pixel_roi_delta_max: 0.12,
  },
  fast: {
    fast_window_min_required: 1,
    fast_speed_p95_max: 1,
    fast_speed_mae_max: 0.04,
  },
  preset: {
    sensor_map_mae_max: 0.02,
    sensor_map_p95_max: 0.04,
    combiner_output_mae_max: 0.03,
    combiner_output_p95_max: 0.06,
  },
};

export const CASES = [
  { id: 'A', name: 'slow_lift' },
  { id: 'B', name: 'fast_flick' },
  { id: 'C', name: 'abrupt_stop' },
  { id: 'D', name: 'low_pressure_drag' },
  { id: 'E', name: 'first_point_boundary' },
  { id: 'F', name: 'final_point_boundary' },
  { id: 'G', name: 'near_zero_pressure_jitter' },
  { id: 'H', name: 'timestamp_jump' },
] as const;

export function createSensorLut(size: number = 256): Float32Array {
  const n = Math.max(2, Math.floor(size));
  const lut = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / (n - 1);
    lut[i] = clamp01(0.92 * Math.pow(t, 0.85) + 0.08 * t);
  }
  return lut;
}

export const PRESETS: GatePresetDefinition[] = [
  {
    id: 'P0_pressure_size_multiply',
    name: 'pressure -> size (multiply)',
    mode: 'multiply',
    sensors: [
      { enabled: true, input: 'pressure', domain: 'scaling', curve_lut: createSensorLut() },
    ],
  },
  {
    id: 'P1_pressure_flow_opacity',
    name: 'pressure -> flow+opacity',
    mode: 'multiply',
    sensors: [
      { enabled: true, input: 'pressure', domain: 'scaling', curve_lut: createSensorLut() },
      { enabled: true, input: 'pressure', domain: 'additive', curve_lut: createSensorLut() },
    ],
  },
  {
    id: 'P2_speed_sensor',
    name: 'speed sensor',
    mode: 'multiply',
    sensors: [{ enabled: true, input: 'speed', domain: 'scaling', curve_lut: createSensorLut() }],
  },
  {
    id: 'P3_combiner_modes',
    name: 'combiner difference',
    mode: 'difference',
    sensors: [
      { enabled: true, input: 'pressure', domain: 'scaling', curve_lut: createSensorLut() },
      { enabled: true, input: 'speed', domain: 'scaling', curve_lut: createSensorLut() },
    ],
  },
  {
    id: 'P4_low_pressure_micro',
    name: 'low pressure near zero',
    mode: 'min',
    sensors: [
      { enabled: true, input: 'pressure', domain: 'scaling', curve_lut: createSensorLut() },
      { enabled: true, input: 'time', domain: 'scaling', curve_lut: createSensorLut() },
    ],
  },
];
