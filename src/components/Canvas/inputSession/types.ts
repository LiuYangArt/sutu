export type InputSessionOwnerLabel = 'dom_seeded' | 'native_fallback';

export type InputSessionIngressPathLabel = 'pointerdown_seed' | 'native_tick' | 'native_pump_debug';

export type InputSessionSeedStateLabel = 'seed_bound' | 'seed_empty' | 'seed_rejected';

export interface QueuedPoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'down' | 'move' | 'up' | 'hover';
  hostTimeUs: number;
  deviceTimeUs: number;
  physicalXPx?: number;
  physicalYPx?: number;
  pointIndex: number;
  sessionOwner?: InputSessionOwnerLabel;
  ingressPath?: InputSessionIngressPathLabel;
  seedState?: InputSessionSeedStateLabel;
}

export type InputSessionDropReasonLabel =
  | 'gesture_block'
  | 'mixed_source'
  | 'stale_tail'
  | 'seed_empty'
  | 'seed_rejected'
  | 'native_empty';

export interface InputSessionLaneMeta {
  sessionOwner: InputSessionOwnerLabel;
  ingressPath: InputSessionIngressPathLabel;
  seedState: InputSessionSeedStateLabel;
}

export const LOW_PRESSURE_MAX_PRESSURE_01 = 0.08;

export function isLowPressureNormalizedPressure(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= LOW_PRESSURE_MAX_PRESSURE_01;
}

export function createDefaultSessionLaneMeta(): InputSessionLaneMeta {
  return {
    sessionOwner: 'dom_seeded',
    ingressPath: 'pointerdown_seed',
    seedState: 'seed_bound',
  };
}
