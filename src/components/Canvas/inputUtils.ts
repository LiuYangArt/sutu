import type { TabletInputPoint } from '@/stores/tablet';
import type { UnifiedPointerEventV3 } from '@/engine/kritaParityInput/macnativeSessionRouterV3';

type StrictInputSource = 'wintab' | 'macnative' | 'pointerevent';

export interface PointerInputSample {
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: 'pointerevent';
  hostTimeUs: number;
  deviceTimeUs: number;
  phase: 'hover' | 'down' | 'move' | 'up';
  physicalXPx: number;
  physicalYPx: number;
}

export interface NativeInputSample {
  xPx: number;
  yPx: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: StrictInputSource;
  hostTimeUs: number;
  deviceTimeUs: number;
  phase: 'hover' | 'down' | 'move' | 'up';
  physicalXPx?: number;
  physicalYPx?: number;
}

export interface NativeCoordinateDiagnostics {
  total_count: number;
  out_of_view_count: number;
  macnative_out_of_view_count: number;
}

export interface IngressGateDiagnostics {
  total_drop_count: number;
  space_pan_drop_count: number;
  canvas_lock_drop_count: number;
  move_tool_drop_count: number;
}

export interface TabletStreamingBackendStateLike {
  backend: string | null | undefined;
  activeBackend: string | null | undefined;
  isStreaming: boolean;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function clampSignedUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

function normalizeTiltComponent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clampSignedUnit(value / 90);
}

function normalizeRotationDegrees(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

function resolvePointerTimestampMs(evt: PointerEvent): number {
  if (Number.isFinite(evt.timeStamp) && evt.timeStamp >= 0) {
    return evt.timeStamp;
  }
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function resolveDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const dpr = window.devicePixelRatio;
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

function resolveNativeSource(source: string): StrictInputSource {
  if (source === 'wintab' || source === 'win_tab') return 'wintab';
  if (source === 'macnative' || source === 'mac_native') return 'macnative';
  if (source === 'pointerevent' || source === 'pointer_event') return 'pointerevent';
  return 'pointerevent';
}

function resolveHostTimeUs(value: number, fallbackTimestampMs?: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  if (typeof fallbackTimestampMs === 'number' && Number.isFinite(fallbackTimestampMs)) {
    return Math.max(0, Math.round(fallbackTimestampMs * 1000));
  }
  return Math.max(0, Math.round(Date.now() * 1000));
}

function resolveDeviceTimeUs(value: number | null | undefined, hostTimeUs: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  return hostTimeUs;
}

export type NativeTabletPointLike = Pick<
  TabletInputPoint,
  | 'source'
  | 'phase'
  | 'x_px'
  | 'y_px'
  | 'pressure_0_1'
  | 'tilt_x_deg'
  | 'tilt_y_deg'
  | 'rotation_deg'
  | 'host_time_us'
  | 'device_time_us'
> &
  Partial<Pick<TabletInputPoint, 'timestamp_ms' | 'debug_coords'>> &
  Partial<Pick<UnifiedPointerEventV3, 'physical_x_px' | 'physical_y_px'>>;

export type NativeStrokePointLike = Pick<
  TabletInputPoint,
  'seq' | 'stroke_id' | 'pointer_id' | 'phase'
> &
  NativeTabletPointLike;

export interface NativeSeedBindingAnchor {
  hostTimeUs: number;
  xPx: number;
  yPx: number;
}

export interface NativeSeedBindingOptions {
  maxTimeDeltaUs?: number;
  maxDistancePx?: number;
}

export interface NativeSeedBindingResult {
  acceptedPoints: NativeStrokePointLike[];
  rejectedReason: 'missing_down' | 'time_mismatch' | 'distance_mismatch' | null;
  downHostTimeUs: number | null;
  timeDeltaUs: number | null;
  distancePx: number | null;
  skippedTimeCheck: boolean;
}

let nativeCoordinateDiagnostics: NativeCoordinateDiagnostics = {
  total_count: 0,
  out_of_view_count: 0,
  macnative_out_of_view_count: 0,
};

let ingressGateDiagnostics: IngressGateDiagnostics = {
  total_drop_count: 0,
  space_pan_drop_count: 0,
  canvas_lock_drop_count: 0,
  move_tool_drop_count: 0,
};

const EPOCH_TIME_CHECK_MIN_US = 1_000_000_000_000;
const DEFAULT_NATIVE_SEED_MAX_TIME_DELTA_US = 300_000;
const DEFAULT_NATIVE_SEED_MAX_DISTANCE_PX = 180;

function recordNativeCoordinateSample(source: StrictInputSource, outOfView: boolean): void {
  nativeCoordinateDiagnostics.total_count += 1;
  if (!outOfView) return;
  nativeCoordinateDiagnostics.out_of_view_count += 1;
  if (source === 'macnative') {
    nativeCoordinateDiagnostics.macnative_out_of_view_count += 1;
  }
}

export function getNativeCoordinateDiagnosticsSnapshot(): NativeCoordinateDiagnostics {
  return { ...nativeCoordinateDiagnostics };
}

export function recordIngressGateDrop(
  gate: {
    spacePressed?: boolean;
    isPanning?: boolean;
    isZooming?: boolean;
    currentTool?: string;
    isCanvasInputLocked?: boolean;
  },
  count: number = 1
): void {
  const normalizedCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (normalizedCount <= 0) return;
  ingressGateDiagnostics.total_drop_count += normalizedCount;
  if (gate.isCanvasInputLocked) {
    ingressGateDiagnostics.canvas_lock_drop_count += normalizedCount;
  }
  if (gate.currentTool === 'move') {
    ingressGateDiagnostics.move_tool_drop_count += normalizedCount;
  }
  if (gate.spacePressed || gate.isPanning || gate.isZooming) {
    ingressGateDiagnostics.space_pan_drop_count += normalizedCount;
  }
}

export function getIngressGateDiagnosticsSnapshot(): IngressGateDiagnostics {
  return { ...ingressGateDiagnostics };
}

export function resetNativeCoordinateDiagnosticsForTest(): void {
  nativeCoordinateDiagnostics = {
    total_count: 0,
    out_of_view_count: 0,
    macnative_out_of_view_count: 0,
  };
  ingressGateDiagnostics = {
    total_drop_count: 0,
    space_pan_drop_count: 0,
    canvas_lock_drop_count: 0,
    move_tool_drop_count: 0,
  };
}

type PointerEventWithAngles = PointerEvent & {
  altitudeAngle?: number;
  azimuthAngle?: number;
  twist?: number;
};

function getNormalizedTiltFromPointerEvent(evt: PointerEvent): { tiltX: number; tiltY: number } {
  const tiltX = normalizeTiltComponent(evt.tiltX);
  const tiltY = normalizeTiltComponent(evt.tiltY);
  if (Math.abs(tiltX) > 1e-5 || Math.abs(tiltY) > 1e-5) {
    return { tiltX, tiltY };
  }

  const evtWithAngles = evt as PointerEventWithAngles;
  const altitude = evtWithAngles.altitudeAngle;
  const azimuth = evtWithAngles.azimuthAngle;
  if (!Number.isFinite(altitude) || !Number.isFinite(azimuth)) {
    return { tiltX, tiltY };
  }

  const clampedAltitude = Math.max(0, Math.min(Math.PI / 2, altitude!));
  const magnitude = 1 - clampedAltitude / (Math.PI / 2);
  return {
    tiltX: clampSignedUnit(Math.cos(azimuth!) * magnitude),
    tiltY: clampSignedUnit(Math.sin(azimuth!) * magnitude),
  };
}

function getRotationFromPointerEvent(evt: PointerEvent): number {
  const evtWithAngles = evt as PointerEventWithAngles;
  const twist = evtWithAngles.twist;
  if (!Number.isFinite(twist)) return 0;
  return normalizeRotationDegrees(twist!);
}

function toPointerPhase(evtType: string): PointerInputSample['phase'] {
  if (evtType === 'pointerdown') return 'down';
  if (evtType === 'pointerup' || evtType === 'pointercancel') return 'up';
  return 'move';
}

export function isNativeTabletStreamingBackend(activeBackend: string | null | undefined): boolean {
  if (typeof activeBackend !== 'string') return false;
  const normalized = activeBackend.toLowerCase();
  return normalized === 'wintab' || normalized === 'macnative';
}

export function resolveStreamingBackendName(
  activeBackend: string | null | undefined,
  backend: string | null | undefined
): string | null {
  if (typeof activeBackend === 'string' && activeBackend.length > 0) {
    return activeBackend;
  }
  if (typeof backend === 'string' && backend.length > 0) {
    return backend;
  }
  return null;
}

export function isNativeTabletStreamingState(state: TabletStreamingBackendStateLike): boolean {
  if (!state.isStreaming) return false;
  const backendName = resolveStreamingBackendName(state.activeBackend, state.backend);
  return isNativeTabletStreamingBackend(backendName);
}

export function parsePointerEventSample(evt: PointerEvent): PointerInputSample {
  const timestampMs = resolvePointerTimestampMs(evt);
  const { tiltX, tiltY } = getNormalizedTiltFromPointerEvent(evt);
  const phase = toPointerPhase(evt.type);
  const dpr = resolveDevicePixelRatio();
  const clientX = Number.isFinite(evt.clientX) ? evt.clientX : 0;
  const clientY = Number.isFinite(evt.clientY) ? evt.clientY : 0;
  return {
    pressure: phase === 'up' ? 0 : clampUnit(evt.pressure),
    tiltX,
    tiltY,
    rotation: getRotationFromPointerEvent(evt),
    timestampMs,
    source: 'pointerevent',
    hostTimeUs: Math.max(0, Math.round(timestampMs * 1000)),
    deviceTimeUs: 0,
    phase,
    physicalXPx: clientX * dpr,
    physicalYPx: clientY * dpr,
  };
}

export function parseNativeTabletSample(point: NativeTabletPointLike): NativeInputSample {
  const hostTimeUs = resolveHostTimeUs(point.host_time_us, point.timestamp_ms);
  const deviceTimeUs = resolveDeviceTimeUs(point.device_time_us, hostTimeUs);
  const phase =
    point.phase === 'hover' || point.phase === 'down' || point.phase === 'up'
      ? point.phase
      : 'move';
  return {
    xPx: Number.isFinite(point.x_px) ? point.x_px : 0,
    yPx: Number.isFinite(point.y_px) ? point.y_px : 0,
    pressure: phase === 'up' ? 0 : clampUnit(point.pressure_0_1),
    tiltX: normalizeTiltComponent(point.tilt_x_deg),
    tiltY: normalizeTiltComponent(point.tilt_y_deg),
    rotation: normalizeRotationDegrees(point.rotation_deg),
    timestampMs: hostTimeUs / 1000,
    source: resolveNativeSource(point.source),
    hostTimeUs,
    deviceTimeUs,
    phase,
    physicalXPx:
      point.debug_coords?.client_x_physical_px ??
      (Number.isFinite(point.physical_x_px) ? point.physical_x_px : point.x_px),
    physicalYPx:
      point.debug_coords?.client_y_physical_px ??
      (Number.isFinite(point.physical_y_px) ? point.physical_y_px : point.y_px),
  };
}

export function mapNativeWindowPxToCanvasPoint(
  canvas: HTMLCanvasElement,
  rect: { left: number; top: number; width: number; height: number },
  xPx: number,
  yPx: number,
  source: StrictInputSource = 'pointerevent'
): { x: number; y: number } {
  const rectWidth =
    Number.isFinite(rect.width) && rect.width > 0 ? rect.width : Math.max(1, canvas.width);
  const rectHeight =
    Number.isFinite(rect.height) && rect.height > 0 ? rect.height : Math.max(1, canvas.height);
  const right = rect.left + rectWidth;
  const bottom = rect.top + rectHeight;
  const outOfView = xPx < rect.left || xPx > right || yPx < rect.top || yPx > bottom;
  recordNativeCoordinateSample(source, outOfView);
  const scaleX = canvas.width / rectWidth;
  const scaleY = canvas.height / rectHeight;
  return {
    x: (xPx - rect.left) * scaleX,
    y: (yPx - rect.top) * scaleY,
  };
}

export function mapNativeClientPxToCanvasPoint(
  canvas: HTMLCanvasElement,
  rect: { left: number; top: number; width: number; height: number },
  xPx: number,
  yPx: number,
  source: StrictInputSource = 'pointerevent'
): { x: number; y: number } {
  return mapNativeWindowPxToCanvasPoint(canvas, rect, xPx, yPx, source);
}

export function resolveNativeStrokePoints(
  bufferedPoints: NativeStrokePointLike[],
  currentPoint: NativeStrokePointLike | null
): NativeStrokePointLike[] {
  const sourcePoints =
    bufferedPoints.length > 0 ? bufferedPoints : currentPoint ? [currentPoint] : [];
  if (sourcePoints.length === 0) return [];

  const nonHoverPoints = sourcePoints.filter((point) => point.phase !== 'hover');
  if (nonHoverPoints.length === 0) return [];

  let latestStrokeId = -Infinity;
  for (const point of nonHoverPoints) {
    const strokeId = Number.isFinite(point.stroke_id) ? point.stroke_id : -Infinity;
    if (strokeId > latestStrokeId) {
      latestStrokeId = strokeId;
    }
  }
  const latestStrokePoints = nonHoverPoints.filter((point) => point.stroke_id === latestStrokeId);
  if (latestStrokePoints.length === 0) return [];

  // PointerDown seed must start from the current stroke's explicit Down point.
  // If Down has not arrived yet, return empty and wait for follow-up native samples.
  const firstDownIndex = latestStrokePoints.findIndex((point) => point.phase === 'down');
  if (firstDownIndex < 0) {
    return [];
  }

  const currentStrokeSeed = latestStrokePoints
    .slice(firstDownIndex)
    .filter((point) => point.phase === 'down' || point.phase === 'move');
  return currentStrokeSeed;
}

function isEpochHostTimeUs(value: number): boolean {
  return Number.isFinite(value) && value >= EPOCH_TIME_CHECK_MIN_US;
}

export function bindNativeSeedToDomPointerDown(
  seedPoints: NativeStrokePointLike[],
  anchor: NativeSeedBindingAnchor,
  options: NativeSeedBindingOptions = {}
): NativeSeedBindingResult {
  if (seedPoints.length <= 0) {
    return {
      acceptedPoints: [],
      rejectedReason: null,
      downHostTimeUs: null,
      timeDeltaUs: null,
      distancePx: null,
      skippedTimeCheck: true,
    };
  }

  const maxTimeDeltaUs = Number.isFinite(options.maxTimeDeltaUs)
    ? Math.max(0, Math.round(options.maxTimeDeltaUs!))
    : DEFAULT_NATIVE_SEED_MAX_TIME_DELTA_US;
  const maxDistancePx = Number.isFinite(options.maxDistancePx)
    ? Math.max(0, options.maxDistancePx!)
    : DEFAULT_NATIVE_SEED_MAX_DISTANCE_PX;
  const downPoint = seedPoints.find((point) => point.phase === 'down');
  if (!downPoint) {
    return {
      acceptedPoints: [],
      rejectedReason: 'missing_down',
      downHostTimeUs: null,
      timeDeltaUs: null,
      distancePx: null,
      skippedTimeCheck: true,
    };
  }

  const downHostTimeUs = resolveHostTimeUs(downPoint.host_time_us, downPoint.timestamp_ms);
  const shouldCheckTime = isEpochHostTimeUs(anchor.hostTimeUs) && isEpochHostTimeUs(downHostTimeUs);
  const timeDeltaUs = shouldCheckTime ? Math.abs(downHostTimeUs - anchor.hostTimeUs) : null;
  if (timeDeltaUs !== null && timeDeltaUs > maxTimeDeltaUs) {
    return {
      acceptedPoints: [],
      rejectedReason: 'time_mismatch',
      downHostTimeUs,
      timeDeltaUs,
      distancePx: null,
      skippedTimeCheck: false,
    };
  }

  const dx = downPoint.x_px - anchor.xPx;
  const dy = downPoint.y_px - anchor.yPx;
  const distancePx = Math.hypot(dx, dy);
  if (!Number.isFinite(distancePx) || distancePx > maxDistancePx) {
    return {
      acceptedPoints: [],
      rejectedReason: 'distance_mismatch',
      downHostTimeUs,
      timeDeltaUs,
      distancePx: Number.isFinite(distancePx) ? distancePx : null,
      skippedTimeCheck: !shouldCheckTime,
    };
  }

  return {
    acceptedPoints: seedPoints,
    rejectedReason: null,
    downHostTimeUs,
    timeDeltaUs,
    distancePx,
    skippedTimeCheck: !shouldCheckTime,
  };
}
