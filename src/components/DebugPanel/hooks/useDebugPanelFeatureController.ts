import { useCallback, useEffect } from 'react';
import { readTabletInputTraceFlag } from '../debugPanelUtils';
import type { SplineLabSaveResult } from '../../Canvas/splineStroke/splineLabArtifact';

interface TabletTraceToggleResult {
  frontendEnabled: boolean;
  backendEnabled: boolean;
  traceFile: { baseDir: 'AppConfig'; relativePath: string };
}

interface ReplayLatestSplineResult {
  ok: boolean;
  path?: string;
  anchorCount?: number;
  selectedStrokeIndex?: number;
  error?: string;
}

function readBooleanGetterValue(getter: (() => boolean) | undefined, fallback: boolean): boolean {
  return typeof getter === 'function' ? Boolean(getter()) : fallback;
}

interface UseDebugPanelFeatureControllerParams {
  debugRectsEnabled: boolean;
  batchUnionEnabled: boolean;
  tabletInputTraceEnabled: boolean;
  setDebugRectsEnabled: (value: boolean) => void;
  setBatchUnionEnabled: (value: boolean) => void;
  setTabletInputTraceEnabled: (value: boolean) => void;
  setTabletInputTraceBusy: (value: boolean) => void;
  setTabletInputTraceMessage: (value: string) => void;
  setGpuDiagResetMessage: (value: string) => void;
  setNoReadbackPilotEnabled: (value: boolean) => void;
  setNoReadbackPilotMessage: (value: string) => void;
  setGpuSelectionPipelineV2Enabled: (value: boolean) => void;
  setGpuSelectionPipelineV2Message: (value: string) => void;
  setPhase6GateCaptureName: (value: string) => void;
  setCaptureSourceLabel: (value: string) => void;
  setCapturePathLabel: (value: string) => void;
  setSplineLabLatestPathLabel: (value: string) => void;
  setSplineLabHistoryPathLabel: (value: string) => void;
  setRecordingActive: (value: boolean) => void;
  setRecordingMessage: (value: string) => void;
}

function buildSplineLabSaveMessage(saved: SplineLabSaveResult): string {
  if (!saved.diagnostics) {
    return `Saved spline lab case: ${saved.latestPath}`;
  }
  const baseParts = [
    `Saved spline lab case: ${saved.latestPath}`,
    `selectedStroke=${saved.diagnostics.selectedStrokeSampleCount}`,
    `selectedAnchors=${saved.diagnostics.anchorCount}`,
    `resampled=${saved.diagnostics.resampledPointCount}`,
    `fitMax=${saved.diagnostics.maxFitErrorPx.toFixed(2)}px`,
    `fitMean=${saved.diagnostics.meanFitErrorPx.toFixed(2)}px`,
    `selectedCollapsed=${saved.diagnostics.collapsedHandleNonEndpointCount}`,
    `selectedMaxDist=${saved.diagnostics.maxDistancePx.toFixed(2)}px`,
    `selectedRms=${saved.diagnostics.rmsDistancePx.toFixed(2)}px`,
  ];
  if (
    typeof saved.diagnostics.strokeCountInCapture === 'number' &&
    typeof saved.diagnostics.analyzedStrokeCount === 'number' &&
    typeof saved.diagnostics.totalCollapsedHandleNonEndpointCount === 'number' &&
    typeof saved.diagnostics.worstMaxDistancePx === 'number'
  ) {
    baseParts.push(`strokes=${saved.diagnostics.strokeCountInCapture}`);
    baseParts.push(`analyzed=${saved.diagnostics.analyzedStrokeCount}`);
    baseParts.push(`collapsedTotal=${saved.diagnostics.totalCollapsedHandleNonEndpointCount}`);
    if (typeof saved.diagnostics.worstStrokeIndex === 'number') {
      baseParts.push(`worstStroke=#${saved.diagnostics.worstStrokeIndex}`);
    }
    baseParts.push(`worstMaxDist=${saved.diagnostics.worstMaxDistancePx.toFixed(2)}px`);
    if (typeof saved.diagnostics.meanRmsDistancePx === 'number') {
      baseParts.push(`meanRms=${saved.diagnostics.meanRmsDistancePx.toFixed(2)}px`);
    }
  }
  return baseParts.join(' | ');
}

export function useDebugPanelFeatureController({
  debugRectsEnabled,
  batchUnionEnabled,
  tabletInputTraceEnabled,
  setDebugRectsEnabled,
  setBatchUnionEnabled,
  setTabletInputTraceEnabled,
  setTabletInputTraceBusy,
  setTabletInputTraceMessage,
  setGpuDiagResetMessage,
  setNoReadbackPilotEnabled,
  setNoReadbackPilotMessage,
  setGpuSelectionPipelineV2Enabled,
  setGpuSelectionPipelineV2Message,
  setPhase6GateCaptureName,
  setCaptureSourceLabel,
  setCapturePathLabel,
  setSplineLabLatestPathLabel,
  setSplineLabHistoryPathLabel,
  setRecordingActive,
  setRecordingMessage,
}: UseDebugPanelFeatureControllerParams) {
  const toggleDebugRects = useCallback(() => {
    const next = !debugRectsEnabled;
    window.__gpuBrushDebugRects = next;
    setDebugRectsEnabled(next);
  }, [debugRectsEnabled, setDebugRectsEnabled]);

  const toggleBatchUnion = useCallback(() => {
    const next = !batchUnionEnabled;
    window.__gpuBrushUseBatchUnionRect = next;
    setBatchUnionEnabled(next);
  }, [batchUnionEnabled, setBatchUnionEnabled]);

  const resetGpuDiagnostics = useCallback(() => {
    const reset = window.__gpuBrushDiagnosticsReset;
    if (typeof reset !== 'function') {
      setGpuDiagResetMessage('Reset API unavailable');
      return;
    }

    const didReset = reset();
    const snapshot = window.__gpuBrushDiagnostics?.();
    const sessionId =
      snapshot && typeof snapshot === 'object' && 'diagnosticsSessionId' in snapshot
        ? String((snapshot as { diagnosticsSessionId?: unknown }).diagnosticsSessionId ?? '?')
        : '?';

    setGpuDiagResetMessage(
      didReset
        ? `Diagnostics reset OK (session ${sessionId})`
        : 'GPU not ready, diagnostics not reset'
    );
  }, [setGpuDiagResetMessage]);

  const refreshNoReadbackPilotState = useCallback(() => {
    const getter = window.__gpuBrushNoReadbackPilot;
    setNoReadbackPilotEnabled(readBooleanGetterValue(getter, false));
  }, [setNoReadbackPilotEnabled]);

  useEffect(() => {
    refreshNoReadbackPilotState();
  }, [refreshNoReadbackPilotState]);

  const refreshGpuSelectionPipelineV2State = useCallback(() => {
    const getter = window.__gpuSelectionPipelineV2;
    setGpuSelectionPipelineV2Enabled(readBooleanGetterValue(getter, false));
  }, [setGpuSelectionPipelineV2Enabled]);

  useEffect(() => {
    refreshGpuSelectionPipelineV2State();
  }, [refreshGpuSelectionPipelineV2State]);

  useEffect(() => {
    setTabletInputTraceEnabled(readTabletInputTraceFlag());
  }, [setTabletInputTraceEnabled]);

  const toggleTabletInputTrace = useCallback(async () => {
    const debugWindow = window as Window & {
      __tabletInputTraceGet?: () => boolean;
      __tabletInputTraceSet?: (enabled: boolean) => Promise<TabletTraceToggleResult>;
    };
    const getter = debugWindow.__tabletInputTraceGet;
    const setter = debugWindow.__tabletInputTraceSet;
    if (typeof setter !== 'function') {
      setTabletInputTraceMessage('Tablet trace API unavailable');
      return;
    }

    const next = !readBooleanGetterValue(getter, tabletInputTraceEnabled);
    setTabletInputTraceBusy(true);
    try {
      const result = await setter(next);
      const current = readBooleanGetterValue(getter, Boolean(result.frontendEnabled));
      setTabletInputTraceEnabled(current);
      setTabletInputTraceMessage(
        `Tablet Trace ${current ? 'ON' : 'OFF'} | backend=${result.backendEnabled ? 'ON' : 'OFF'} | ${result.traceFile.baseDir}/${result.traceFile.relativePath}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTabletInputTraceEnabled(readBooleanGetterValue(getter, tabletInputTraceEnabled));
      setTabletInputTraceMessage(`Tablet Trace toggle failed: ${message}`);
    } finally {
      setTabletInputTraceBusy(false);
    }
  }, [
    setTabletInputTraceBusy,
    setTabletInputTraceEnabled,
    setTabletInputTraceMessage,
    tabletInputTraceEnabled,
  ]);

  const toggleNoReadbackPilot = useCallback(() => {
    const getter = window.__gpuBrushNoReadbackPilot;
    const setter = window.__gpuBrushNoReadbackPilotSet;
    if (typeof getter !== 'function' || typeof setter !== 'function') {
      setNoReadbackPilotMessage('No-Readback Pilot API unavailable');
      return;
    }

    const next = !getter();
    const ok = setter(next);
    if (!ok) {
      setNoReadbackPilotMessage(`No-Readback Pilot ${next ? 'ON' : 'OFF'} failed`);
      return;
    }

    const current = Boolean(getter());
    setNoReadbackPilotEnabled(current);
    setNoReadbackPilotMessage(`No-Readback Pilot ${current ? 'ON' : 'OFF'}`);
  }, [setNoReadbackPilotEnabled, setNoReadbackPilotMessage]);

  const toggleGpuSelectionPipelineV2 = useCallback(() => {
    const getter = window.__gpuSelectionPipelineV2;
    const setter = window.__gpuSelectionPipelineV2Set;
    if (typeof getter !== 'function' || typeof setter !== 'function') {
      setGpuSelectionPipelineV2Message('GPU Selection Pipeline API unavailable');
      return;
    }

    const next = !getter();
    const ok = setter(next);
    if (!ok) {
      setGpuSelectionPipelineV2Message(`GPU Selection Pipeline ${next ? 'ON' : 'OFF'} failed`);
      return;
    }

    const current = Boolean(getter());
    setGpuSelectionPipelineV2Enabled(current);
    setGpuSelectionPipelineV2Message(`GPU Selection Pipeline ${current ? 'ON' : 'OFF'}`);
  }, [setGpuSelectionPipelineV2Enabled, setGpuSelectionPipelineV2Message]);

  const applyCaptureMeta = useCallback(
    (captureResult: { name: string; source: string; path: string }) => {
      setPhase6GateCaptureName(captureResult.name);
      setCaptureSourceLabel(captureResult.source);
      setCapturePathLabel(captureResult.path);
    },
    [setCapturePathLabel, setCaptureSourceLabel, setPhase6GateCaptureName]
  );

  const applySplineLabMeta = useCallback(
    (saved: Pick<SplineLabSaveResult, 'latestPath' | 'historyPath'>) => {
      setSplineLabLatestPathLabel(saved.latestPath);
      setSplineLabHistoryPathLabel(saved.historyPath ?? '');
    },
    [setSplineLabHistoryPathLabel, setSplineLabLatestPathLabel]
  );

  const startFixedRecording = useCallback(() => {
    const start = window.__strokeCaptureStart;
    if (typeof start !== 'function') {
      setRecordingMessage('Stroke capture API unavailable');
      return;
    }
    const started = start();
    if (!started) {
      setRecordingMessage('Recording did not start (canvas unavailable or already recording)');
      return;
    }
    setRecordingActive(true);
    setRecordingMessage('Recording started');
  }, [setRecordingActive, setRecordingMessage]);

  const stopAndSaveFixedRecording = useCallback(async () => {
    const stop = window.__strokeCaptureStop;
    const getLast = window.__strokeCaptureLast;
    const saveFixed = window.__strokeCaptureSaveFixed;
    if (typeof stop !== 'function' || typeof saveFixed !== 'function') {
      setRecordingMessage('Fixed capture save API unavailable');
      return;
    }

    const capture = stop();
    const fallbackCapture = typeof getLast === 'function' ? getLast() : null;
    const resolvedCapture = capture ?? fallbackCapture;
    setRecordingActive(false);
    if (!resolvedCapture) {
      setRecordingMessage('No capture data to save');
      return;
    }

    const saved = await saveFixed(resolvedCapture);
    if (!saved.ok) {
      setRecordingMessage(`Save failed: ${saved.error ?? 'unknown error'}`);
      return;
    }

    applyCaptureMeta(saved);
    setRecordingMessage(
      capture ? `Saved fixed capture: ${saved.path}` : `Saved last fixed capture: ${saved.path}`
    );
  }, [applyCaptureMeta, setRecordingActive, setRecordingMessage]);

  const stopAndSaveSplineLabRecording = useCallback(async () => {
    const stop = window.__strokeCaptureStop;
    const getLast = window.__strokeCaptureLast;
    const saveSplineLab = window.__splineLabSaveCase;
    if (typeof stop !== 'function' || typeof saveSplineLab !== 'function') {
      setRecordingMessage('Spline Lab save API unavailable');
      return;
    }

    const capture = stop();
    const fallbackCapture = typeof getLast === 'function' ? getLast() : null;
    const resolvedCapture = capture ?? fallbackCapture;
    setRecordingActive(false);
    if (!resolvedCapture) {
      setRecordingMessage('No capture data to save');
      return;
    }

    const saved = await saveSplineLab(resolvedCapture);
    if (!saved.ok) {
      setRecordingMessage(`Spline Lab save failed: ${saved.error ?? 'unknown error'}`);
      return;
    }

    applySplineLabMeta(saved);
    const savedMessage = buildSplineLabSaveMessage(saved);
    setRecordingMessage(capture ? savedMessage : savedMessage.replace('Saved', 'Saved last'));
  }, [applySplineLabMeta, setRecordingActive, setRecordingMessage]);

  const replayLatestSplineLabAsSession = useCallback(async () => {
    const replayLatest = window.__splineLabReplayLatestAsSession;
    if (typeof replayLatest !== 'function') {
      setRecordingMessage('Spline Lab replay API unavailable');
      return;
    }

    const result = (await replayLatest()) as ReplayLatestSplineResult;
    if (!result?.ok) {
      setRecordingMessage(`Spline Lab replay failed: ${result?.error ?? 'unknown error'}`);
      return;
    }

    if (typeof result.path === 'string' && result.path.length > 0) {
      setSplineLabLatestPathLabel(result.path);
    }
    setRecordingMessage(
      [
        `Spline session loaded from latest`,
        typeof result.selectedStrokeIndex === 'number'
          ? `stroke=#${result.selectedStrokeIndex}`
          : null,
        typeof result.anchorCount === 'number' ? `anchors=${result.anchorCount}` : null,
      ]
        .filter(Boolean)
        .join(' | ')
    );
  }, [setRecordingMessage, setSplineLabLatestPathLabel]);

  return {
    applyCaptureMeta,
    applySplineLabMeta,
    refreshGpuSelectionPipelineV2State,
    refreshNoReadbackPilotState,
    resetGpuDiagnostics,
    startFixedRecording,
    stopAndSaveFixedRecording,
    stopAndSaveSplineLabRecording,
    replayLatestSplineLabAsSession,
    toggleBatchUnion,
    toggleDebugRects,
    toggleGpuSelectionPipelineV2,
    toggleNoReadbackPilot,
    toggleTabletInputTrace,
  };
}
