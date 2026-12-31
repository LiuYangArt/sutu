import type { NativeTabletEventV3, TabletEventV3 } from '@/stores/tablet';
import { detectPlatformKind } from '@/utils/platform';
import type { DesktopInput } from './runtime';

const phases = ['hover', 'down', 'move', 'up'] as const;
export function decodeBatch(
  batch: Float64Array,
  source: DesktopInput['backend']
): NativeTabletEventV3[] {
  if (
    !(batch instanceof Float64Array) ||
    !batch.length ||
    batch.length > 32 * 13 ||
    batch.length % 13 ||
    !batch.every(Number.isFinite)
  )
    throw new Error('Invalid tablet batch');
  const points: NativeTabletEventV3[] = [];
  for (let i = 0; i < batch.length; i += 13) {
    const {
      0: seq,
      1: stroke_id,
      2: pointer_id,
      3: kind,
      4: x_px,
      5: y_px,
      6: pressure_0_1,
      7: tilt_x_deg,
      8: tilt_y_deg,
      9: rotation_deg,
      10: host_time_us,
      11: device_time_us,
      12: driver,
    } = batch.subarray(i, i + 13) as Float64Array &
      Record<0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12, number>;
    const phase = phases[kind];
    if (
      !phase ||
      ![seq, stroke_id, pointer_id, host_time_us, device_time_us, driver].every(
        (n) => Number.isSafeInteger(n) && n >= 0
      ) ||
      pressure_0_1 < 0 ||
      pressure_0_1 > 1
    )
      throw new Error('Invalid tablet sample');
    points.push({
      source,
      phase,
      device_id: source,
      seq,
      stroke_id,
      pointer_id,
      x_px,
      y_px,
      pressure_0_1,
      tilt_x_deg,
      tilt_y_deg,
      rotation_deg,
      host_time_us,
      device_time_us,
      driver_time_us: driver || null,
    });
  }
  return points;
}

export function requireBackend(input: DesktopInput, requested: string | undefined) {
  const platform = detectPlatformKind();
  const expected = platform === 'macos' ? 'macnative' : platform === 'windows' ? 'wintab' : null;
  if (input.backend !== expected || requested !== expected)
    throw new Error('Native tablet backend mismatch');
  return input.backend;
}

export function subscribeDesktop(
  input: DesktopInput,
  receive: (event: { payload: TabletEventV3 }) => void,
  reset: () => void
) {
  return input.subscribe((batch) => {
    if (batch === null) {
      receive({ payload: 'ProximityLeave' });
      reset();
      return;
    }
    for (const point of decodeBatch(batch, input.backend)) {
      if (point.phase === 'down') receive({ payload: 'ProximityEnter' });
      receive({ payload: { Input: point } });
    }
  });
}
