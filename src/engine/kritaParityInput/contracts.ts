export type {
  NormalizedInputPhase,
  NormalizedInputSource,
  RawInputSample,
  PaintInfo,
  DabRequest,
  PressureAnomalyFlags,
  GateArtifact,
  GateCaseResult,
  GatePresetResult,
  GateRunMeta,
  GateStatus,
} from './core/types';

export interface NativeTabletDebugCoordsV3 {
  raw_x: number;
  raw_y: number;
  screen_x_px: number;
  screen_y_px: number;
  client_x_physical_px: number;
  client_y_physical_px: number;
  client_x_css_px: number;
  client_y_css_px: number;
  client_origin_screen_x_px?: number;
  client_origin_screen_y_px?: number;
  client_width_physical_px: number;
  client_height_physical_px: number;
  dpi: number;
  sys_org_x: number;
  sys_org_y: number;
  sys_ext_x: number;
  sys_ext_y: number;
}

export interface NativeTabletEventV3 {
  seq: number;
  stroke_id: number;
  pointer_id: number;
  device_id: string;
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'hover' | 'down' | 'move' | 'up';
  x_px: number;
  y_px: number;
  pressure_0_1: number;
  raw_pressure?: number;
  raw_pressure_max?: number;
  tilt_x_deg: number;
  tilt_y_deg: number;
  rotation_deg: number;
  host_time_us: number;
  device_time_us?: number;
  debug_coords?: NativeTabletDebugCoordsV3 | null;
}
