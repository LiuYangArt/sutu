import type { MutableRefObject } from 'react';
import { logTabletTrace } from '@/utils/tabletTrace';
import type { StationaryJitterDecision } from './StationaryJitterFilter';
import type { InputSessionLaneMeta, QueuedPoint } from './types';

type StrokeState = string;

interface CreateQueuedPointSinkParams {
  pendingPointsRef: MutableRefObject<QueuedPoint[]>;
  inputQueueRef: MutableRefObject<QueuedPoint[]>;
  getSessionLaneMeta: () => InputSessionLaneMeta;
  evaluateQueuedPoint: (point: QueuedPoint) => StationaryJitterDecision;
  recordQueuedPointAccepted: (point: QueuedPoint) => void;
}

interface BufferByStateOptions {
  includeFinishing?: boolean;
}

function notifyBufferedPoint(count: number): void {
  for (let i = 0; i < count; i += 1) {
    window.__strokeDiagnostics?.onPointBuffered();
  }
}

export function createQueuedPointSink({
  pendingPointsRef,
  inputQueueRef,
  getSessionLaneMeta,
  evaluateQueuedPoint,
  recordQueuedPointAccepted,
}: CreateQueuedPointSinkParams) {
  const finalizePoint = (point: QueuedPoint): QueuedPoint | null => {
    const laneMeta = getSessionLaneMeta();
    const pointWithSession: QueuedPoint = {
      ...point,
      sessionOwner: laneMeta.sessionOwner,
      ingressPath: laneMeta.ingressPath,
      seedState: laneMeta.seedState,
    };
    const decision = evaluateQueuedPoint(pointWithSession);
    if (decision.event) {
      logTabletTrace(
        decision.event.type === 'drop'
          ? 'frontend.ingress.stationary_jitter_drop'
          : 'frontend.ingress.stationary_jitter_release',
        {
          source: pointWithSession.source,
          phase: pointWithSession.phase,
          pressure_0_1: pointWithSession.pressure,
          displacement_physical_px: decision.event.displacementPhysicalPx,
          threshold: decision.event.threshold,
          session_owner: pointWithSession.sessionOwner ?? null,
          ingress_path: pointWithSession.ingressPath ?? null,
          seed_state: pointWithSession.seedState ?? null,
        }
      );
    }
    if (!decision.accepted) {
      return null;
    }
    recordQueuedPointAccepted(pointWithSession);
    return pointWithSession;
  };

  const pushPendingPoint = (point: QueuedPoint): void => {
    pendingPointsRef.current.push(point);
    notifyBufferedPoint(1);
  };

  const pushInputPoint = (point: QueuedPoint): void => {
    inputQueueRef.current.push(point);
    notifyBufferedPoint(1);
  };

  const pushPendingPoints = (points: QueuedPoint[]): void => {
    if (points.length <= 0) return;
    pendingPointsRef.current.push(...points);
    notifyBufferedPoint(points.length);
  };

  const replacePendingPoints = (points: QueuedPoint[]): void => {
    pendingPointsRef.current = points;
    notifyBufferedPoint(points.length);
  };

  const clearPendingPoints = (): void => {
    pendingPointsRef.current = [];
  };

  const pushByStrokeState = (
    point: QueuedPoint,
    strokeState: StrokeState,
    options: BufferByStateOptions = {}
  ): boolean => {
    if (strokeState === 'starting') {
      pushPendingPoint(point);
      return true;
    }
    if (strokeState === 'active' || (options.includeFinishing && strokeState === 'finishing')) {
      pushInputPoint(point);
      return true;
    }
    return false;
  };

  const pushManyByStrokeState = (
    points: QueuedPoint[],
    strokeState: StrokeState,
    options: BufferByStateOptions = {}
  ): boolean => {
    if (points.length <= 0) {
      return false;
    }
    if (strokeState === 'starting') {
      pushPendingPoints(points);
      return true;
    }
    if (strokeState === 'active' || (options.includeFinishing && strokeState === 'finishing')) {
      inputQueueRef.current.push(...points);
      notifyBufferedPoint(points.length);
      return true;
    }
    return false;
  };

  return {
    clearPendingPoints,
    finalizePoint,
    pushByStrokeState,
    pushManyByStrokeState,
    replacePendingPoints,
  };
}
