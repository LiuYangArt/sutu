import type { MutableRefObject } from 'react';
import type { DualBrushSettings } from '@/stores/tool';
import type { RandomFn } from '@/utils/shapeDynamics';
import type { KritaPressurePipeline, DualBrushSecondaryPipeline } from '@/engine/kritaParityInput';
import type {
  BrushRenderConfig,
  RenderPipelineDab,
  StrokeDualBrushLockState,
  StrokeFinalizeTrigger,
} from './types';
import type { StrokeFinalizeDebugSnapshot } from '@/utils/strokeBuffer';

interface FinalizeDebugArgs {
  strokeFinalizeDebugSnapshotRef: MutableRefObject<StrokeFinalizeDebugSnapshot | null>;
  reason: 'no_active_stroke' | 'no_pending_segment' | 'emitted_segment';
  emittedDabCount: number;
}

export function setFinalizeDebugSnapshot({
  strokeFinalizeDebugSnapshotRef,
  reason,
  emittedDabCount,
}: FinalizeDebugArgs): void {
  strokeFinalizeDebugSnapshotRef.current = {
    reason,
    speedPxPerMs: 0,
    normalizedSpeed: 0,
    finalSegmentDistance: 0,
    emittedDabCount,
    remainingDistancePx: 0,
    remainingTimeMs: 0,
  };
}

interface FinalizeStrokeOnceArgs {
  trigger: StrokeFinalizeTrigger;
  strokeFinalizeRef: MutableRefObject<{
    finalized: boolean;
    trigger: StrokeFinalizeTrigger | null;
  }>;
  strokeCancelledRef: MutableRefObject<boolean>;
  lastConfigRef: MutableRefObject<BrushRenderConfig | null>;
  lastPointerDynamicsRef: MutableRefObject<{ tiltX: number; tiltY: number; rotation: number }>;
  strokeDualBrushLockRef: MutableRefObject<StrokeDualBrushLockState>;
  primaryPipelineRef: MutableRefObject<KritaPressurePipeline>;
  secondaryPipelineRef: MutableRefObject<DualBrushSecondaryPipeline>;
  strokeFinalizeDebugSnapshotRef: MutableRefObject<StrokeFinalizeDebugSnapshot | null>;
  stampSecondaryDabs: (
    secondaryDabs: Array<{ x: number; y: number }>,
    secondarySize: number,
    dualBrushSettings: DualBrushSettings,
    tilingEnabled: boolean,
    random: RandomFn
  ) => void;
  renderPrimaryDabs: (
    dabs: RenderPipelineDab[],
    config: BrushRenderConfig,
    dynamics: { tiltX: number; tiltY: number; rotation: number },
    random: RandomFn
  ) => void;
}

export function finalizeStrokeOnce(args: FinalizeStrokeOnceArgs): void {
  const {
    trigger,
    strokeFinalizeRef,
    strokeCancelledRef,
    lastConfigRef,
    lastPointerDynamicsRef,
    strokeDualBrushLockRef,
    primaryPipelineRef,
    secondaryPipelineRef,
    strokeFinalizeDebugSnapshotRef,
    stampSecondaryDabs,
    renderPrimaryDabs,
  } = args;

  if (strokeFinalizeRef.current.finalized) {
    return;
  }
  strokeFinalizeRef.current = {
    finalized: true,
    trigger,
  };

  const finalizeWithoutActiveStroke = (): void => {
    primaryPipelineRef.current.finalize();
    secondaryPipelineRef.current.finalize();
    setFinalizeDebugSnapshot({
      strokeFinalizeDebugSnapshotRef,
      reason: 'no_active_stroke',
      emittedDabCount: 0,
    });
  };

  if (strokeCancelledRef.current) {
    finalizeWithoutActiveStroke();
    lastConfigRef.current = null;
    strokeCancelledRef.current = false;
    return;
  }

  const config = lastConfigRef.current;
  if (!config) {
    finalizeWithoutActiveStroke();
    return;
  }

  const finalizeInfos = primaryPipelineRef.current.finalize();
  const finalizeDabs = finalizeInfos.map((info) => ({
    x: info.x_px,
    y: info.y_px,
    pressure: info.pressure_01,
    timestampMs: info.time_us / 1000,
    normalizedSpeed: info.drawing_speed_01,
    timeUs: info.time_us,
  }));
  const dualBrushLock = strokeDualBrushLockRef.current;
  const secondaryFinalizeDabs = secondaryPipelineRef.current.finalize();
  if (dualBrushLock.enabled && dualBrushLock.dualBrush && secondaryFinalizeDabs.length > 0) {
    stampSecondaryDabs(
      secondaryFinalizeDabs,
      dualBrushLock.dualBrush.size,
      dualBrushLock.dualBrush,
      config.tilingEnabled === true,
      Math.random
    );
  }
  if (finalizeDabs.length > 0) {
    renderPrimaryDabs(finalizeDabs, config, lastPointerDynamicsRef.current, Math.random);
  }
  const emittedDabCount = finalizeDabs.length + secondaryFinalizeDabs.length;
  setFinalizeDebugSnapshot({
    strokeFinalizeDebugSnapshotRef,
    reason: emittedDabCount > 0 ? 'emitted_segment' : 'no_pending_segment',
    emittedDabCount,
  });
  lastConfigRef.current = null;
}
