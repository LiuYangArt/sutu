import { committedSnapshotCurrent, documentTarget } from '@/document/transactions';
import { useToolStore } from '@/stores/tool';
import type { MutableRefObject } from 'react';
import type { EyedropperSampleSize } from '@/stores/tool';

export interface EyedropperSessionState {
  active: boolean;
  pointerId: number | null;
  token: number;
  released?: boolean;
}

interface CreateEyedropperSessionControllerParams {
  sessionRef: MutableRefObject<EyedropperSessionState>;
  latestPointRef: MutableRefObject<{ x: number; y: number; pointerId: number } | null>;
  rafRef: MutableRefObject<number | null>;
  samplingInFlightRef: MutableRefObject<boolean>;
  lastPixelRef: MutableRefObject<{ x: number; y: number; sampleSize: EyedropperSampleSize } | null>;
  width: number;
  height: number;
  sampleSize: EyedropperSampleSize;
  readColorAt: (
    canvasX: number,
    canvasY: number,
    sampleSize: EyedropperSampleSize
  ) => Promise<string | null>;
  setBrushColor: (color: string) => void;
  guardRelease?: () => () => boolean;
  onSessionReset?: () => void;
}

export function createEyedropperSessionController({
  sessionRef,
  latestPointRef,
  rafRef,
  samplingInFlightRef,
  lastPixelRef,
  width,
  height,
  sampleSize,
  readColorAt,
  setBrushColor,
  guardRelease,
  onSessionReset,
}: CreateEyedropperSessionControllerParams) {
  const resetSamplingState = (): void => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    latestPointRef.current = null;
    samplingInFlightRef.current = false;
    lastPixelRef.current = null;
    onSessionReset?.();
  };

  const invalidateSession = (pointerId?: number): void => {
    const session = sessionRef.current;
    if (
      typeof pointerId === 'number' &&
      session.pointerId !== null &&
      session.pointerId !== pointerId
    ) {
      return;
    }
    sessionRef.current = {
      active: false,
      pointerId: null,
      token: session.token + 1,
    };
    resetSamplingState();
  };

  const commitSample = async (
    canvasX: number,
    canvasY: number,
    pointerId: number,
    token: number
  ): Promise<void> => {
    const x = Math.floor(canvasX);
    const y = Math.floor(canvasY);
    if (x < 0 || x >= width || y < 0 || y >= height) {
      return;
    }

    const lastPixel = lastPixelRef.current;
    if (
      lastPixel &&
      lastPixel.x === x &&
      lastPixel.y === y &&
      lastPixel.sampleSize === sampleSize
    ) {
      return;
    }

    const initial = sessionRef.current;
    const stillCurrent = guardRelease?.();
    const color = await readColorAt(x, y, sampleSize);
    const session = sessionRef.current;
    // Only an ordinary pointerup can finish the first, already submitted read.
    if (initial.released && !session.active && session.token === token + 1 && !lastPixel) {
      if (color && stillCurrent?.()) setBrushColor(color);
      return;
    }
    if (!session.active || session.token !== token || session.pointerId !== pointerId) {
      return;
    }

    lastPixelRef.current = { x, y, sampleSize };
    if (!color) {
      return;
    }
    setBrushColor(color);
  };

  const sampleLatestPoint = async (): Promise<void> => {
    if (samplingInFlightRef.current) {
      return;
    }
    const session = sessionRef.current;
    if (!session.active || session.pointerId === null) {
      return;
    }
    const latestPoint = latestPointRef.current;
    if (!latestPoint || latestPoint.pointerId !== session.pointerId) {
      return;
    }

    samplingInFlightRef.current = true;
    latestPointRef.current = null;
    const pointerId = session.pointerId;
    const token = session.token;
    try {
      await commitSample(latestPoint.x, latestPoint.y, pointerId, token);
    } finally {
      if (sessionRef.current.token === token) samplingInFlightRef.current = false;
    }
    const nextSession = sessionRef.current;
    if (
      !nextSession.active ||
      nextSession.pointerId !== pointerId ||
      nextSession.token !== token ||
      !latestPointRef.current ||
      rafRef.current !== null
    ) {
      return;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      void sampleLatestPoint();
    });
  };

  const scheduleSampling = (): void => {
    if (rafRef.current !== null) {
      return;
    }
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      void sampleLatestPoint();
    });
  };

  const queueSample = (
    pointerId: number,
    canvasX: number,
    canvasY: number,
    mode: 'immediate' | 'raf' = 'raf'
  ): void => {
    const session = sessionRef.current;
    if (!session.active || session.pointerId !== pointerId) {
      return;
    }
    latestPointRef.current = {
      x: canvasX,
      y: canvasY,
      pointerId,
    };
    if (mode === 'immediate') {
      void sampleLatestPoint();
      return;
    }
    scheduleSampling();
  };

  const hasActiveSession = (): boolean => sessionRef.current.active;

  const getActivePointerId = (): number | null => sessionRef.current.pointerId;

  const isActiveForPointer = (pointerId: number): boolean => {
    const session = sessionRef.current;
    return session.active && session.pointerId === pointerId;
  };

  return {
    getActivePointerId,
    hasActiveSession,
    invalidateSession,
    isActiveForPointer,
    queueSample,
    resetSamplingState,
    sampleLatestPoint,
  };
}

export function guardEyedropperRelease() {
  const target = documentTarget();
  const before = useToolStore.getState().brushColor;
  return () => {
    const tool = useToolStore.getState();
    return (
      tool.currentTool === 'eyedropper' &&
      tool.brushColor === before &&
      committedSnapshotCurrent(target)
    );
  };
}
