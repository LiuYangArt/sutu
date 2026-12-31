import { it, expect, vi, afterEach } from 'vitest';
import { decodeBatch, requireBackend } from './desktopInput';
import { desktopInput, getRuntimeCapabilities, getRuntimeKind } from './runtime';
import { useTabletStore, readPointBufferSince } from '@/stores/tablet';

afterEach(async () => {
  await useTabletStore.getState().cleanup();
  vi.unstubAllGlobals();
});
it('keeps file and session operations out of the isolated desktop input host', () => {
  expect(getRuntimeCapabilities('electron')).toMatchObject({
    tablet: true,
    sessionHeartbeat: false,
    nativeFileSystem: false,
    windowMovement: true,
  });
  expect(getRuntimeCapabilities('tauri').sessionHeartbeat).toBe(true);
  expect(getRuntimeCapabilities('web').tablet).toBe(false);
});
const down = [1, 7, 3, 1, 50, 60, 0.25, 12, -4, 33, 11, 10, 9];
it('rejects malformed packets without partially publishing', () => {
  for (const row of [
    [],
    down.slice(1),
    [...down, ...down.slice(0, -1), NaN],
    Array(33).fill(down).flat(),
  ]) {
    expect(() => decodeBatch(Float64Array.from(row), 'macnative')).toThrow();
  }
});
it.each([
  ['MacIntel', 'macnative'],
  ['Win32', 'wintab'],
] as const)('uses the same V3 buffer and cancels contact on %s', async (platform, backend) => {
  vi.stubGlobal('navigator', { platform });
  let push: (data: Float64Array | null) => void = () => {
    throw Error('Missing subscriber');
  };
  vi.stubGlobal('sutuDesktop', {
    backend,
    subscribe: (fn: typeof push) => {
      push = fn;
      return () => {};
    },
    ready: vi.fn(),
  });
  expect(getRuntimeKind()).toBe('electron');
  const input = desktopInput();
  if (!input) throw Error('Missing desktop input');
  expect(() => requireBackend(input, 'pointerevent')).toThrow(/mismatch/);
  await useTabletStore.getState().init({ backend });
  await useTabletStore.getState().start();
  expect(useTabletStore.getState().isStreaming).toBe(true);
  push(Float64Array.from(down));
  expect(readPointBufferSince(0).points[0]).toMatchObject({
    source: backend,
    seq: 1,
    stroke_id: 7,
    pointer_id: 3,
    phase: 'down',
    pressure_0_1: 0.25,
    tilt_x_deg: 12,
    device_time_us: 10,
  });
  const tick = useTabletStore.getState().nativeIngressTick;
  push(null);
  expect(useTabletStore.getState()).toMatchObject({
    inProximity: false,
    currentPoint: null,
    nativeIngressTick: tick + 1,
  });
  expect(readPointBufferSince(0).points).toHaveLength(0);
});
