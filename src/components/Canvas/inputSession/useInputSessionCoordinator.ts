import { useCallback, useRef } from 'react';
import { logTabletTrace } from '@/utils/tabletTrace';
import {
  createDefaultSessionLaneMeta,
  isLowPressureNormalizedPressure,
  type InputSessionDropReasonLabel,
  type InputSessionIngressPathLabel,
  type InputSessionLaneMeta,
  type InputSessionOwnerLabel,
  type InputSessionSeedStateLabel,
} from './types';

interface LowPressureCounters {
  accepted_count: number;
  session_drop_count: number;
}

interface LowPressureAcceptedInput {
  pointIndex: number | null;
  source: 'wintab' | 'macnative' | 'pointerevent';
  phase: 'down' | 'move' | 'up' | 'hover';
  pressure01: number;
  hostTimeUs: number | null;
  deviceTimeUs: number | null;
}

interface LowPressureDropInput {
  pressure01: number;
  dropReason: InputSessionDropReasonLabel;
  pointerId: number | null;
  hostTimeUs?: number | null;
}

function shouldTrackLowPressurePhase(phase: LowPressureAcceptedInput['phase']): boolean {
  return phase === 'down' || phase === 'move';
}

export function useInputSessionCoordinator() {
  const laneMetaRef = useRef<InputSessionLaneMeta>(createDefaultSessionLaneMeta());
  const lowPressureCountersRef = useRef<LowPressureCounters>({
    accepted_count: 0,
    session_drop_count: 0,
  });

  const getSessionLaneMeta = useCallback((): InputSessionLaneMeta => {
    return laneMetaRef.current;
  }, []);

  const setSessionLaneMeta = useCallback(
    (
      owner: InputSessionOwnerLabel,
      ingressPath: InputSessionIngressPathLabel,
      seedState: InputSessionSeedStateLabel
    ) => {
      laneMetaRef.current = {
        sessionOwner: owner,
        ingressPath,
        seedState,
      };
    },
    []
  );

  const setDomSeededSession = useCallback(
    (seedState: InputSessionSeedStateLabel = 'seed_bound') => {
      setSessionLaneMeta('dom_seeded', 'pointerdown_seed', seedState);
    },
    [setSessionLaneMeta]
  );

  const setNativeFallbackSession = useCallback(
    (ingressPath: 'native_tick' | 'native_pump_debug') => {
      setSessionLaneMeta('native_fallback', ingressPath, 'seed_bound');
    },
    [setSessionLaneMeta]
  );

  const clearSessionLaneMeta = useCallback(() => {
    laneMetaRef.current = createDefaultSessionLaneMeta();
  }, []);

  const getDecisionLabels = useCallback((dropReason?: InputSessionDropReasonLabel) => {
    const laneMeta = laneMetaRef.current;
    return {
      session_owner: laneMeta.sessionOwner,
      ingress_path: laneMeta.ingressPath,
      seed_state: laneMeta.seedState,
      drop_reason: dropReason ?? null,
    };
  }, []);

  const recordLowPressureAccepted = useCallback((input: LowPressureAcceptedInput): void => {
    if (!shouldTrackLowPressurePhase(input.phase)) return;
    if (!isLowPressureNormalizedPressure(input.pressure01)) return;
    const laneMeta = laneMetaRef.current;
    lowPressureCountersRef.current.accepted_count += 1;
    logTabletTrace('frontend.low_pressure.accepted', {
      point_index: input.pointIndex,
      source: input.source,
      phase: input.phase,
      pressure_0_1: input.pressure01,
      host_time_us: input.hostTimeUs,
      device_time_us: input.deviceTimeUs,
      session_owner: laneMeta.sessionOwner,
      ingress_path: laneMeta.ingressPath,
      seed_state: laneMeta.seedState,
      accepted_count: lowPressureCountersRef.current.accepted_count,
    });
  }, []);

  const recordLowPressureSessionDrop = useCallback((input: LowPressureDropInput): void => {
    if (!isLowPressureNormalizedPressure(input.pressure01)) return;
    const laneMeta = laneMetaRef.current;
    lowPressureCountersRef.current.session_drop_count += 1;
    logTabletTrace('frontend.low_pressure.session_drop', {
      pointer_id: input.pointerId,
      pressure_0_1: input.pressure01,
      host_time_us: input.hostTimeUs ?? null,
      session_owner: laneMeta.sessionOwner,
      ingress_path: laneMeta.ingressPath,
      seed_state: laneMeta.seedState,
      drop_reason: input.dropReason,
      session_drop_count: lowPressureCountersRef.current.session_drop_count,
    });
  }, []);

  return {
    clearSessionLaneMeta,
    getDecisionLabels,
    getSessionLaneMeta,
    recordLowPressureAccepted,
    recordLowPressureSessionDrop,
    setDomSeededSession,
    setNativeFallbackSession,
  };
}
