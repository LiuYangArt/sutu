import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

type TabletModule = typeof import('../tablet');

const invokeMock = vi.fn();
const listenMock = vi.fn();
const logTabletTraceMock = vi.fn();

const STATUS_RESPONSE = {
  status: 'Connected',
  backend: 'wintab',
  requested_backend: 'wintab',
  active_backend: 'wintab',
  backpressure_mode: 'lossless',
  queue_metrics: {
    enqueued: 0,
    dequeued: 0,
    dropped: 0,
    max_depth: 0,
    current_depth: 0,
    latency_p50_us: 0,
    latency_p95_us: 0,
    latency_p99_us: 0,
    latency_last_us: 0,
  },
  v3_diagnostics: {
    phase_transition_error_count: 0,
    host_time_non_monotonic_count: 0,
    stroke_tail_drop_count: 0,
    native_down_without_seed_count: 0,
    coord_out_of_view_count: 0,
    seq_rewind_recovery_fail_count: 0,
    pressure_clamp_count: 0,
    pressure_total_count: 0,
  },
  info: null,
} as const;

describe('tablet store proximity leave handling', () => {
  let tabletModule: TabletModule;
  let tabletEventListener: ((event: { payload: unknown }) => void) | null;

  beforeEach(async () => {
    vi.resetModules();
    invokeMock.mockReset();
    listenMock.mockReset();
    logTabletTraceMock.mockReset();
    tabletEventListener = null;

    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'start_tablet' || command === 'stop_tablet') {
        return undefined;
      }
      if (command === 'get_tablet_status' || command === 'init_tablet') {
        return STATUS_RESPONSE;
      }
      return undefined;
    });

    listenMock.mockImplementation(
      async (channel: string, handler: (event: { payload: unknown }) => void) => {
        if (channel === 'tablet-event-v3') {
          tabletEventListener = handler;
        }
        return vi.fn();
      }
    );

    vi.doMock('@/platform/adapter', () => ({
      invoke: invokeMock,
      listen: listenMock,
      isTauriRuntime: () => true,
    }));
    vi.doMock('@/utils/platform', () => ({
      detectPlatformKind: () => 'windows',
    }));
    vi.doMock('@/utils/tabletTrace', () => ({
      isTabletInputTraceEnabled: () => false,
      getMostRecentTabletTrace: () => null,
      logTabletTrace: logTabletTraceMock,
    }));

    tabletModule = await import('../tablet');
    tabletModule.clearPointBuffer();
    tabletModule.useTabletStore.setState({
      ...tabletModule.useTabletStore.getState(),
      isInitialized: true,
      isStreaming: false,
      status: 'Connected',
      backend: 'wintab',
      requestedBackend: 'wintab',
      activeBackend: 'wintab',
      currentPoint: null,
      nativeIngressTick: 0,
      bufferEpoch: tabletModule.getPointBufferEpoch(),
    });
  });

  afterEach(() => {
    tabletModule?.clearPointBuffer();
    vi.restoreAllMocks();
    vi.doUnmock('@/platform/adapter');
    vi.doUnmock('@/utils/platform');
    vi.doUnmock('@/utils/tabletTrace');
  });

  it('keeps pending native samples and appends a synthetic up on ProximityLeave', async () => {
    await tabletModule.useTabletStore.getState().start();
    expect(tabletEventListener).toBeTypeOf('function');

    tabletEventListener?.({
      payload: {
        Input: {
          seq: 10,
          stroke_id: 7,
          pointer_id: 1,
          device_id: 'tablet',
          source: 'wintab',
          phase: 'down',
          x_px: 100,
          y_px: 120,
          pressure_0_1: 0.02,
          raw_pressure: 120,
          raw_pressure_max: 8191,
          tilt_x_deg: 0,
          tilt_y_deg: 0,
          rotation_deg: 0,
          host_time_us: 1000,
          device_time_us: 1000,
        },
      },
    });
    tabletEventListener?.({
      payload: {
        Input: {
          seq: 11,
          stroke_id: 7,
          pointer_id: 1,
          device_id: 'tablet',
          source: 'wintab',
          phase: 'move',
          x_px: 110,
          y_px: 130,
          pressure_0_1: 0.03,
          raw_pressure: 200,
          raw_pressure_max: 8191,
          tilt_x_deg: 0,
          tilt_y_deg: 0,
          rotation_deg: 0,
          host_time_us: 1010,
          device_time_us: 1010,
        },
      },
    });

    const epochBeforeLeave = tabletModule.getPointBufferEpoch();
    const tickBeforeLeave = tabletModule.useTabletStore.getState().nativeIngressTick;

    tabletEventListener?.({ payload: 'ProximityLeave' });

    const buffered = tabletModule.readPointBufferSince(0);
    expect(buffered.points.map((point) => point.phase)).toEqual(['down', 'move', 'up']);
    expect(buffered.points[2]).toMatchObject({
      seq: 12,
      stroke_id: 7,
      pointer_id: 1,
      source: 'wintab',
      phase: 'up',
      x_px: 110,
      y_px: 130,
      pressure_0_1: 0,
      pressure: 0,
      raw_pressure: null,
      raw_pressure_max: null,
    });
    expect(tabletModule.getPointBufferEpoch()).toBe(epochBeforeLeave);
    expect(tabletModule.useTabletStore.getState().nativeIngressTick).toBe(tickBeforeLeave + 1);
    expect(tabletModule.useTabletStore.getState().currentPoint).toBeNull();
  });

  it('unregisters frontend listeners before stopping the native tablet stream', async () => {
    const order: string[] = [];
    listenMock.mockImplementation(
      async (channel: string, handler: (event: { payload: unknown }) => void) => {
        if (channel === 'tablet-event-v3') {
          tabletEventListener = handler;
        }
        return vi.fn(() => {
          order.push(`unlisten:${channel}`);
        });
      }
    );
    invokeMock.mockImplementation(async (command: string) => {
      order.push(`invoke:${command}`);
      if (command === 'get_tablet_status' || command === 'init_tablet') {
        return STATUS_RESPONSE;
      }
      return undefined;
    });

    await tabletModule.useTabletStore.getState().start();
    expect(tabletModule.useTabletStore.getState().isStreaming).toBe(true);

    order.length = 0;
    invokeMock.mockClear();
    await tabletModule.useTabletStore.getState().stop();

    expect(order).toEqual([
      'unlisten:tablet-event-v3',
      'unlisten:tablet-emitter-metrics-v1',
      'invoke:stop_tablet',
    ]);
    expect(invokeMock).toHaveBeenLastCalledWith('stop_tablet');
    expect(tabletModule.useTabletStore.getState().unlisten).toBeNull();
    expect(tabletModule.useTabletStore.getState().isStreaming).toBe(false);
  });
});
