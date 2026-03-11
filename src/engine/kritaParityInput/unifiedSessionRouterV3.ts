import type { TabletInputPoint } from '@/stores/tablet';

export type UnifiedInputSourceV3 = 'wintab' | 'macnative' | 'pointerevent';
export type UnifiedInputPhaseV3 = 'hover' | 'down' | 'move' | 'up';

export interface UnifiedIngressPointV3 {
  seq: number;
  stroke_id: number;
  pointer_id: number;
  source: UnifiedInputSourceV3;
  phase: UnifiedInputPhaseV3;
  x_px: number;
  y_px: number;
  pressure_0_1: number;
  tilt_x_deg: number;
  tilt_y_deg: number;
  rotation_deg: number;
  host_time_us: number;
  device_time_us: number;
  physical_x_px?: number;
  physical_y_px?: number;
}

export interface IngressCursorV3 {
  seq: number;
  bufferEpoch: number;
  activeStrokeId: number | null;
  activeSource: UnifiedInputSourceV3 | null;
}

export interface IngressGateStateV3 {
  spacePressed: boolean;
  isPanning: boolean;
  isZooming: boolean;
  currentTool: string;
  isCanvasInputLocked: boolean;
}

export interface UnifiedIngressDiagnosticsDeltaV3 {
  mixed_source_reject_count: number;
  native_down_without_seed_count: number;
  stroke_tail_drop_count: number;
  seq_rewind_recovery_fail_count: number;
  gesture_block_drop_count: number;
}

export interface UnifiedSessionRouterV3Input {
  points: UnifiedIngressPointV3[];
  cursor: IngressCursorV3;
  bufferEpoch: number;
  gateState: IngressGateStateV3;
}

export interface UnifiedSessionRouterV3Result {
  acceptedEvents: UnifiedIngressPointV3[];
  nextCursor: IngressCursorV3;
  diagnosticsDelta: UnifiedIngressDiagnosticsDeltaV3;
}

export interface EndActiveStrokeResultV3 {
  nextCursor: IngressCursorV3;
  endedStrokeId: number | null;
  endedSource: UnifiedInputSourceV3 | null;
}

const EMPTY_DIAGNOSTICS_DELTA: UnifiedIngressDiagnosticsDeltaV3 = {
  mixed_source_reject_count: 0,
  native_down_without_seed_count: 0,
  stroke_tail_drop_count: 0,
  seq_rewind_recovery_fail_count: 0,
  gesture_block_drop_count: 0,
};

const DEFAULT_GATE_STATE: IngressGateStateV3 = {
  spacePressed: false,
  isPanning: false,
  isZooming: false,
  currentTool: 'brush',
  isCanvasInputLocked: false,
};

function normalizeSource(source: TabletInputPoint['source']): UnifiedInputSourceV3 {
  if (source === 'wintab') return 'wintab';
  if (source === 'macnative') return 'macnative';
  return 'pointerevent';
}

function toUnifiedIngressPoint(point: TabletInputPoint): UnifiedIngressPointV3 {
  return {
    seq: point.seq,
    stroke_id: point.stroke_id,
    pointer_id: point.pointer_id,
    source: normalizeSource(point.source),
    phase: point.phase,
    x_px: point.x_px,
    y_px: point.y_px,
    pressure_0_1: point.pressure_0_1,
    tilt_x_deg: point.tilt_x_deg,
    tilt_y_deg: point.tilt_y_deg,
    rotation_deg: point.rotation_deg,
    host_time_us: point.host_time_us,
    device_time_us: point.device_time_us,
    physical_x_px: point.debug_coords?.client_x_physical_px ?? point.x_px,
    physical_y_px: point.debug_coords?.client_y_physical_px ?? point.y_px,
  };
}

function shouldBlockByGate(gateState: IngressGateStateV3): boolean {
  if (gateState.isCanvasInputLocked) return true;
  if (gateState.spacePressed || gateState.isPanning || gateState.isZooming) return true;
  return gateState.currentTool === 'move';
}

export function createIngressCursorV3(overrides: Partial<IngressCursorV3> = {}): IngressCursorV3 {
  return {
    seq: overrides.seq ?? 0,
    bufferEpoch: overrides.bufferEpoch ?? 0,
    activeStrokeId: overrides.activeStrokeId ?? null,
    activeSource: overrides.activeSource ?? null,
  };
}

export function createIngressGateStateV3(
  overrides: Partial<IngressGateStateV3> = {}
): IngressGateStateV3 {
  return {
    ...DEFAULT_GATE_STATE,
    ...overrides,
  };
}

export function normalizeTabletPointsToIngress(
  points: TabletInputPoint[]
): UnifiedIngressPointV3[] {
  return points.map(toUnifiedIngressPoint);
}

function trimRecoverableLeadingTail(
  points: UnifiedIngressPointV3[],
  diagnosticsDelta: UnifiedIngressDiagnosticsDeltaV3,
  reportSeqRewindFailure: boolean
): UnifiedIngressPointV3[] {
  const firstNonHoverIndex = points.findIndex((point) => point.phase !== 'hover');
  if (firstNonHoverIndex < 0) {
    return points;
  }
  if (points[firstNonHoverIndex]!.phase === 'down') {
    return points;
  }

  const firstDownIndex = points.findIndex(
    (point, index) => index > firstNonHoverIndex && point.phase === 'down'
  );
  if (firstDownIndex < 0) {
    if (reportSeqRewindFailure) {
      diagnosticsDelta.seq_rewind_recovery_fail_count += 1;
    }
    return points;
  }

  let droppedNonHoverCount = 0;
  for (let i = firstNonHoverIndex; i < firstDownIndex; i += 1) {
    if (points[i]!.phase !== 'hover') {
      droppedNonHoverCount += 1;
    }
  }
  diagnosticsDelta.stroke_tail_drop_count += droppedNonHoverCount;
  return points.slice(firstDownIndex);
}

export class UnifiedSessionRouterV3 {
  private readonly strokeSource = new Map<number, UnifiedInputSourceV3>();
  private staleTailIsolationArmed = false;

  reset(): void {
    this.strokeSource.clear();
    this.staleTailIsolationArmed = false;
  }

  armStaleTailIsolation(): void {
    this.staleTailIsolationArmed = true;
  }

  endActiveStroke(cursor: IngressCursorV3): EndActiveStrokeResultV3 {
    const endedStrokeId = cursor.activeStrokeId;
    const endedSource = cursor.activeSource;

    if (endedStrokeId !== null) {
      this.strokeSource.delete(endedStrokeId);
    }

    return {
      nextCursor: createIngressCursorV3({
        seq: cursor.seq,
        bufferEpoch: cursor.bufferEpoch,
        activeStrokeId: null,
        activeSource: null,
      }),
      endedStrokeId,
      endedSource,
    };
  }

  route(input: UnifiedSessionRouterV3Input): UnifiedSessionRouterV3Result {
    const diagnosticsDelta: UnifiedIngressDiagnosticsDeltaV3 = { ...EMPTY_DIAGNOSTICS_DELTA };
    const acceptedEvents: UnifiedIngressPointV3[] = [];
    let nextCursor: IngressCursorV3 = { ...input.cursor };
    let points = input.points;
    const epochRebased = input.bufferEpoch !== input.cursor.bufferEpoch;

    if (epochRebased) {
      this.reset();
      nextCursor = createIngressCursorV3({
        seq: 0,
        bufferEpoch: input.bufferEpoch,
        activeStrokeId: null,
        activeSource: null,
      });
    }

    if (points.length === 0) {
      return { acceptedEvents, nextCursor, diagnosticsDelta };
    }

    if (nextCursor.activeStrokeId === null) {
      points = trimRecoverableLeadingTail(points, diagnosticsDelta, epochRebased);
      if (points.length === 0) {
        return { acceptedEvents, nextCursor, diagnosticsDelta };
      }
    }

    const blockedByGate = shouldBlockByGate(input.gateState);

    for (const point of points) {
      if (point.phase === 'hover') {
        if (point.seq > nextCursor.seq) {
          nextCursor.seq = point.seq;
        }
        continue;
      }

      if (point.seq <= nextCursor.seq) {
        continue;
      }
      nextCursor.seq = point.seq;

      if (blockedByGate) {
        diagnosticsDelta.gesture_block_drop_count += 1;
        if (point.phase === 'up' && nextCursor.activeStrokeId === point.stroke_id) {
          nextCursor.activeStrokeId = null;
          nextCursor.activeSource = null;
        }
        continue;
      }

      const existingSource = this.strokeSource.get(point.stroke_id);
      if (existingSource && existingSource !== point.source) {
        diagnosticsDelta.mixed_source_reject_count += 1;
        continue;
      }
      if (!existingSource && point.phase === 'down') {
        this.strokeSource.set(point.stroke_id, point.source);
      }

      if (point.phase === 'down') {
        if (this.staleTailIsolationArmed) {
          this.staleTailIsolationArmed = false;
        }
        if (nextCursor.activeStrokeId !== null && nextCursor.activeStrokeId !== point.stroke_id) {
          diagnosticsDelta.stroke_tail_drop_count += 1;
        }
        nextCursor.activeStrokeId = point.stroke_id;
        nextCursor.activeSource = point.source;
        acceptedEvents.push(point);
        continue;
      }

      if (nextCursor.activeStrokeId === null) {
        if (this.staleTailIsolationArmed && point.source !== 'pointerevent') {
          diagnosticsDelta.stroke_tail_drop_count += 1;
          continue;
        }
        diagnosticsDelta.native_down_without_seed_count += 1;
        if (point.phase === 'up') {
          this.strokeSource.delete(point.stroke_id);
        }
        continue;
      }

      if (point.stroke_id !== nextCursor.activeStrokeId) {
        diagnosticsDelta.stroke_tail_drop_count += 1;
        if (point.phase === 'up') {
          this.strokeSource.delete(point.stroke_id);
        }
        continue;
      }

      acceptedEvents.push(point);
      if (point.phase === 'up') {
        this.strokeSource.delete(point.stroke_id);
        nextCursor.activeStrokeId = null;
        nextCursor.activeSource = null;
      }
    }

    return { acceptedEvents, nextCursor, diagnosticsDelta };
  }
}
