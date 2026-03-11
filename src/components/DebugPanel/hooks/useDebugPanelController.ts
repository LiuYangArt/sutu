import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import {
  BenchmarkRunner,
  DEFAULT_SCENARIOS,
  downloadBenchmarkReport,
  type BenchmarkReport,
  type FPSCounter,
  type LagometerMonitor,
  type LatencyProfiler,
} from '@/benchmark';
import { useShortcutLabel } from '@/shortcuts/store';
import { runLatencyBenchmark } from '@/utils/LatencyTest';
import {
  InputSimulator,
  chaosMixed,
  formatChaosReport,
  formatVerificationReport,
  getTestReport,
  installDiagnosticHooks,
  verifyGrid,
  type ChaosTestResult,
  type DiagnosticHooks,
} from '../../../test';
import { DEFAULT_DEBUG_PANEL_SIZE, useDraggable, useResizable } from './useFloatingPanel';
import {
  FIXED_CAPTURE_MISSING_MESSAGE,
  DEFAULT_MANUAL_GATE_CHECKLIST,
  PHASE6B3_READBACK_SEQUENCE,
  PHASE6B_TARGET_DURATION_MS,
  PILOT_BASELINE_A_TOTAL_MS,
  PILOT_READBACK_NEAR_ZERO_MS,
  aggregatePhase6B3ModeResults,
  asGpuBrushCommitMetricsSnapshot,
  asGpuDiagnosticsSnapshot,
  asGpuLayerStackCacheStatsSnapshot,
  asKritaPressureGateResult,
  asM4ParityGateResult,
  copyTextToClipboard,
  isGpuBrushCommitReadbackMode,
  loadFixedCaptureFromGlobalApi,
  mergeRafFrameSlices,
  readBatchUnionFlag,
  readDebugRectsFlag,
  readTabletInputTraceFlag,
  sampleRafFramesDuringReplay,
  startRafFrameSampler,
  waitForAnimationFrame,
} from '../debugPanelUtils';
import type {
  BenchmarkStatsData,
  DebugPanelProps,
  DebugPanelSharedState,
  ManualGateChecklist,
  Phase6B3CaptureResult,
  Phase6B3RoundResult,
  RAfFrameSamplingSummary,
  RAfFrameSlice,
  TestResult,
  TestStatus,
} from '../types';
import type { GpuLayerStackCacheStatsSnapshot } from '../types';

export function useDebugPanelController({ canvas }: Pick<DebugPanelProps, 'canvas'>) {
  const panelContentScroll = useStableScrollbarDrag<HTMLDivElement>();
  const isDevBuild = import.meta.env.DEV || import.meta.env.MODE === 'test';
  const toggleDebugShortcut = useShortcutLabel('debug.toggle', 'Ctrl+Shift+D');
  const [activeTab, setActiveTab] = useState<'gpu-tests' | 'general'>('gpu-tests');
  const [results, setResults] = useState<TestResult[]>([]);
  const [runningTest, setRunningTest] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [expandedResult, setExpandedResult] = useState<number | null>(null);
  const [benchmarkStats, setBenchmarkStats] = useState<BenchmarkStatsData | null>(null);
  const [lastReport, setLastReport] = useState<BenchmarkReport | null>(null);
  const [copiedResultIndex, setCopiedResultIndex] = useState<number | null>(null);
  const [debugRectsEnabled, setDebugRectsEnabled] = useState(readDebugRectsFlag);
  const [batchUnionEnabled, setBatchUnionEnabled] = useState(readBatchUnionFlag);
  const [tabletInputTraceEnabled, setTabletInputTraceEnabled] = useState(readTabletInputTraceFlag);
  const [tabletInputTraceBusy, setTabletInputTraceBusy] = useState(false);
  const [tabletInputTraceMessage, setTabletInputTraceMessage] = useState('');
  const [gpuDiagResetMessage, setGpuDiagResetMessage] = useState('');
  const [gpuLayerStackStats, setGpuLayerStackStats] =
    useState<GpuLayerStackCacheStatsSnapshot | null>(null);
  const [noReadbackPilotEnabled, setNoReadbackPilotEnabled] = useState(false);
  const [noReadbackPilotMessage, setNoReadbackPilotMessage] = useState('');
  const [gpuSelectionPipelineV2Enabled, setGpuSelectionPipelineV2Enabled] = useState(false);
  const [gpuSelectionPipelineV2Message, setGpuSelectionPipelineV2Message] = useState('');
  const [phase6GateCaptureName, setPhase6GateCaptureName] = useState('');
  const [captureSourceLabel, setCaptureSourceLabel] = useState('');
  const [capturePathLabel, setCapturePathLabel] = useState('');
  const [recordingActive, setRecordingActive] = useState(false);
  const [recordingMessage, setRecordingMessage] = useState('');
  const [manualGateChecklist, setManualGateChecklist] = useState<ManualGateChecklist>({
    ...DEFAULT_MANUAL_GATE_CHECKLIST,
  });

  const diagnosticsRef = useRef<DiagnosticHooks | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const { position, handleDragStart, handleDragMove, handleDragEnd } = useDraggable();
  const { size, handleResizeStart, handleResizeMove, handleResizeEnd } =
    useResizable(DEFAULT_DEBUG_PANEL_SIZE);

  const envInfo = useMemo(() => {
    const isTauri = '__TAURI_INTERNALS__' in window;
    const ua = navigator.userAgent;
    const isChrome = ua.includes('Chrome/') && !ua.includes('Edg/');
    const isEdge = ua.includes('Edg/');
    const isWebView2 = isTauri && isEdge;

    return {
      runtime: isTauri ? 'Tauri App' : 'Browser',
      engine: isWebView2 ? 'WebView2' : isChrome ? 'Chrome' : isEdge ? 'Edge' : 'Other',
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      const bench = window.__benchmark;
      if (bench) {
        setBenchmarkStats({
          latency: bench.latencyProfiler.getStats(),
          fps: bench.fpsCounter.getStats(),
          lagometer: bench.lagometer.getStats(),
          queueDepth: bench.getQueueDepth?.() ?? 0,
        });
      }

      const getLayerStackStats = (
        window as Window & {
          __gpuLayerStackCacheStats?: () => unknown;
        }
      ).__gpuLayerStackCacheStats;
      if (typeof getLayerStackStats === 'function') {
        setGpuLayerStackStats(asGpuLayerStackCacheStatsSnapshot(getLayerStackStats()));
      }
    }, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    diagnosticsRef.current = installDiagnosticHooks();
    return () => diagnosticsRef.current?.cleanup();
  }, []);

  const toggleDebugRects = useCallback(() => {
    const next = !debugRectsEnabled;
    window.__gpuBrushDebugRects = next;
    setDebugRectsEnabled(next);
  }, [debugRectsEnabled]);

  const toggleBatchUnion = useCallback(() => {
    const next = !batchUnionEnabled;
    window.__gpuBrushUseBatchUnionRect = next;
    setBatchUnionEnabled(next);
  }, [batchUnionEnabled]);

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
  }, []);

  const refreshNoReadbackPilotState = useCallback(() => {
    const getter = window.__gpuBrushNoReadbackPilot;
    setNoReadbackPilotEnabled(typeof getter === 'function' ? Boolean(getter()) : false);
  }, []);

  useEffect(() => {
    refreshNoReadbackPilotState();
  }, [refreshNoReadbackPilotState]);

  const refreshGpuSelectionPipelineV2State = useCallback(() => {
    const getter = window.__gpuSelectionPipelineV2;
    setGpuSelectionPipelineV2Enabled(typeof getter === 'function' ? Boolean(getter()) : false);
  }, []);

  useEffect(() => {
    refreshGpuSelectionPipelineV2State();
  }, [refreshGpuSelectionPipelineV2State]);

  useEffect(() => {
    setTabletInputTraceEnabled(readTabletInputTraceFlag());
  }, []);

  const toggleTabletInputTrace = useCallback(async () => {
    const debugWindow = window as Window & {
      __tabletInputTraceGet?: () => boolean;
      __tabletInputTraceSet?: (enabled: boolean) => Promise<{
        frontendEnabled: boolean;
        backendEnabled: boolean;
        traceFile: { baseDir: 'AppConfig'; relativePath: string };
      }>;
    };
    const getter = debugWindow.__tabletInputTraceGet;
    const setter = debugWindow.__tabletInputTraceSet;
    if (typeof setter !== 'function') {
      setTabletInputTraceMessage('Tablet trace API unavailable');
      return;
    }

    const next = typeof getter === 'function' ? !getter() : !tabletInputTraceEnabled;
    setTabletInputTraceBusy(true);
    try {
      const result = await setter(next);
      const current =
        typeof getter === 'function' ? Boolean(getter()) : Boolean(result.frontendEnabled);
      setTabletInputTraceEnabled(current);
      setTabletInputTraceMessage(
        `Tablet Trace ${current ? 'ON' : 'OFF'} | backend=${result.backendEnabled ? 'ON' : 'OFF'} | ${result.traceFile.baseDir}/${result.traceFile.relativePath}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setTabletInputTraceEnabled(
        typeof getter === 'function' ? Boolean(getter()) : tabletInputTraceEnabled
      );
      setTabletInputTraceMessage(`Tablet Trace toggle failed: ${message}`);
    } finally {
      setTabletInputTraceBusy(false);
    }
  }, [tabletInputTraceEnabled]);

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
  }, []);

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
  }, []);

  const applyCaptureMeta = useCallback((captureResult: Phase6B3CaptureResult) => {
    setPhase6GateCaptureName(captureResult.name);
    setCaptureSourceLabel(captureResult.source);
    setCapturePathLabel(captureResult.path);
  }, []);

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
  }, []);

  const stopAndSaveFixedRecording = useCallback(async () => {
    const stop = window.__strokeCaptureStop;
    const saveFixed = window.__strokeCaptureSaveFixed;
    if (typeof stop !== 'function' || typeof saveFixed !== 'function') {
      setRecordingMessage('Fixed capture save API unavailable');
      return;
    }

    const capture = stop();
    setRecordingActive(false);
    if (!capture) {
      setRecordingMessage('No capture data to save');
      return;
    }

    const saved = await saveFixed(capture);
    if (!saved.ok) {
      setRecordingMessage(`Save failed: ${saved.error ?? 'unknown error'}`);
      return;
    }

    setPhase6GateCaptureName(saved.name);
    setCaptureSourceLabel(saved.source);
    setCapturePathLabel(saved.path);
    setRecordingMessage(`Saved fixed capture: ${saved.path}`);
  }, []);

  const addResult = useCallback((name: string, status: TestStatus, report?: string) => {
    const next = { name, status, report, timestamp: new Date() };
    setResults((prev) => {
      if (status === 'running') {
        const withoutSameRunning = prev.filter(
          (entry) => !(entry.name === name && entry.status === 'running')
        );
        return [next, ...withoutSameRunning.slice(0, 9)];
      }

      const runningIndex = prev.findIndex(
        (entry) => entry.name === name && entry.status === 'running'
      );
      if (runningIndex >= 0) {
        const updated = [...prev];
        updated[runningIndex] = next;
        return updated.slice(0, 10);
      }

      return [next, ...prev.slice(0, 9)];
    });
  }, []);

  const updateManualGateChecklist = useCallback(
    (key: keyof ManualGateChecklist, checked: boolean) => {
      setManualGateChecklist((prev) => ({ ...prev, [key]: checked }));
    },
    []
  );

  const runPhase6AutoGate = useCallback(async () => {
    if (runningTest) return;
    setRunningTest('phase6a:auto');
    setProgress(0);
    addResult('Phase6A Auto Gate', 'running');

    try {
      const replay = window.__strokeCaptureReplay;
      const clearLayer = window.__canvasClearLayer;
      const getDiag = window.__gpuBrushDiagnostics;
      const reset = window.__gpuBrushDiagnosticsReset;
      if (typeof replay !== 'function')
        throw new Error('Missing API: window.__strokeCaptureReplay');
      if (typeof clearLayer !== 'function')
        throw new Error('Missing API: window.__canvasClearLayer');
      if (typeof getDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnostics');
      if (typeof reset !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnosticsReset');

      diagnosticsRef.current?.reset();
      const didReset = reset();
      const resetSnapshot = asGpuDiagnosticsSnapshot(getDiag());
      const captureResult = await loadFixedCaptureFromGlobalApi();
      if (!captureResult) {
        addResult('Phase6A Auto Gate', 'failed', FIXED_CAPTURE_MISSING_MESSAGE);
        return;
      }
      applyCaptureMeta(captureResult);

      let clearPerRound = true;
      for (let i = 1; i <= 3; i += 1) {
        try {
          clearLayer();
        } catch {
          clearPerRound = false;
        }
        await waitForAnimationFrame();
        await replay(captureResult.capture);
        setProgress(i / 3);
      }

      const finalSnapshot = asGpuDiagnosticsSnapshot(getDiag());
      const sessionId = finalSnapshot.diagnosticsSessionId ?? '?';
      const uncapturedErrors = Array.isArray(finalSnapshot.uncapturedErrors)
        ? finalSnapshot.uncapturedErrors
        : [];
      const deviceLost = Boolean(finalSnapshot.deviceLost);
      const passed = didReset && clearPerRound && uncapturedErrors.length === 0 && !deviceLost;

      addResult(
        'Phase6A Auto Gate',
        passed ? 'passed' : 'failed',
        [
          `Capture: ${captureResult.name}`,
          `Capture source: ${captureResult.source}`,
          `Capture path: ${captureResult.path}`,
          `Reset: ${didReset ? 'OK' : 'FAILED'}`,
          `clearPerRound: ${clearPerRound ? 'YES' : 'NO'}`,
          `Session after reset: ${resetSnapshot.diagnosticsSessionId ?? '?'}`,
          `Session after replay x3: ${sessionId}`,
          `Uncaptured errors: ${uncapturedErrors.length}`,
          `Device lost: ${deviceLost ? 'YES' : 'NO'}`,
          `Auto Gate: ${passed ? 'PASS' : 'FAIL'}`,
          '',
          'Next: run 20 pressure strokes manually, then click "Record 20-Stroke Manual Gate".',
        ].join('\n')
      );
    } catch (e) {
      addResult('Phase6A Auto Gate', 'failed', String(e));
    } finally {
      setRunningTest(null);
      setProgress(0);
    }
  }, [runningTest, addResult, applyCaptureMeta]);

  const runM4FeatureParityGate = useCallback(async () => {
    if (runningTest) return;
    setRunningTest('m4:feature-parity');
    setProgress(0);
    addResult('M4 Feature Parity Gate', 'running');

    try {
      const gate = (window as Window & { __gpuM4ParityGate?: () => Promise<unknown> })
        .__gpuM4ParityGate;
      if (typeof gate !== 'function') throw new Error('Missing API: window.__gpuM4ParityGate');

      setProgress(0.2);
      const rawResult = await gate();
      const result = asM4ParityGateResult(rawResult);
      if (!result) throw new Error('Invalid result from window.__gpuM4ParityGate');

      setPhase6GateCaptureName(result.captureName);
      setCaptureSourceLabel(
        result.captureSource === 'appconfig' || result.captureSource === 'localstorage'
          ? result.captureSource
          : ''
      );
      setCapturePathLabel(result.capturePath);

      const caseLines = result.cases.map((caseResult) =>
        caseResult.error
          ? `${caseResult.caseId}: FAIL (${caseResult.error})`
          : `${caseResult.caseId}: ${caseResult.passed ? 'PASS' : 'FAIL'} | meanAbsDiff=${caseResult.meanAbsDiff.toFixed(3)} mismatchRatio=${caseResult.mismatchRatio.toFixed(3)}%`
      );
      addResult(
        'M4 Feature Parity Gate',
        result.passed ? 'passed' : 'failed',
        [
          `Capture: ${result.captureName}`,
          `Capture source: ${result.captureSource}`,
          `Capture path: ${result.capturePath}`,
          `Threshold meanAbsDiff <= ${result.thresholds.meanAbsDiffMax.toFixed(2)}`,
          `Threshold mismatchRatio <= ${result.thresholds.mismatchRatioMax.toFixed(2)}%`,
          '',
          ...caseLines,
          '',
          `uncapturedErrors=${result.uncapturedErrors}`,
          `deviceLost=${result.deviceLost ? 'YES' : 'NO'}`,
          `M4 Gate: ${result.passed ? 'PASS' : 'FAIL'}`,
        ].join('\n')
      );
      setProgress(1);
    } catch (error) {
      addResult('M4 Feature Parity Gate', 'failed', String(error));
    } finally {
      setRunningTest(null);
      setProgress(0);
    }
  }, [runningTest, addResult]);

  const runKritaPressureFullGate = useCallback(async () => {
    if (runningTest) return;
    setRunningTest('krita-pressure:full-gate');
    setProgress(0);
    addResult('Krita Pressure Full Gate', 'running');

    try {
      const gate = (
        window as Window & {
          __kritaPressureFullGate?: () => Promise<unknown>;
        }
      ).__kritaPressureFullGate;
      if (typeof gate !== 'function') {
        throw new Error('Missing API: window.__kritaPressureFullGate');
      }

      setProgress(0.2);
      const rawResult = await gate();
      const result = asKritaPressureGateResult(rawResult);
      if (!result) throw new Error('Invalid result from window.__kritaPressureFullGate');

      const semanticLines = Object.entries(result.semantic_checks ?? {}).map(
        ([key, status]) => `${key}: ${status}`
      );
      const caseLines = (result.case_results ?? []).map(
        (item) =>
          `${item.case_id}-${item.case_name}: ${item.overall.toUpperCase()} (stage=${item.stage_gate}, final=${item.final_gate}, fast=${item.fast_gate})`
      );
      const presetLines = (result.preset_results ?? []).map(
        (item) =>
          `${item.preset_id}: ${item.overall.toUpperCase()} (sensor_mae=${item.sensor_map_mae.toFixed(4)}, combiner_mae=${item.combiner_output_mae.toFixed(4)})`
      );
      addResult(
        'Krita Pressure Full Gate',
        result.overall === 'pass' ? 'passed' : 'failed',
        [
          `run_id: ${result.run_meta?.run_id ?? 'unknown'}`,
          `baseline: ${result.baseline_version}`,
          `threshold: ${result.threshold_version}`,
          `input_hash: ${result.input_hash}`,
          `overall=${result.overall}`,
          `stage_gate=${result.stage_gate}`,
          `final_gate=${result.final_gate}`,
          `fast_gate=${result.fast_gate}`,
          '',
          'semantic_checks:',
          ...semanticLines,
          '',
          'case_results:',
          ...caseLines,
          '',
          'preset_results:',
          ...presetLines,
          '',
          `blocking_failures: ${(result.blocking_failures ?? []).join(', ') || 'none'}`,
        ].join('\n')
      );
      setProgress(1);
    } catch (error) {
      addResult('Krita Pressure Full Gate', 'failed', String(error));
    } finally {
      setRunningTest(null);
      setProgress(0);
    }
  }, [runningTest, addResult]);

  const runPhase6BPerfGate = useCallback(async () => {
    if (runningTest) return;
    setRunningTest('phase6b:perf');
    setProgress(0);
    addResult('Phase6B Perf Gate (30s)', 'running');

    let stopFrameSampler: (() => Promise<RAfFrameSamplingSummary>) | null = null;
    try {
      const replay = window.__strokeCaptureReplay;
      const clearLayer = window.__canvasClearLayer;
      const getDiag = window.__gpuBrushDiagnostics;
      const resetDiag = window.__gpuBrushDiagnosticsReset;
      const getCommitMetrics = window.__gpuBrushCommitMetrics;
      const resetCommitMetrics = window.__gpuBrushCommitMetricsReset;
      if (typeof replay !== 'function')
        throw new Error('Missing API: window.__strokeCaptureReplay');
      if (typeof clearLayer !== 'function')
        throw new Error('Missing API: window.__canvasClearLayer');
      if (typeof getDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnostics');
      if (typeof resetDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnosticsReset');
      if (typeof getCommitMetrics !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitMetrics');
      if (typeof resetCommitMetrics !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitMetricsReset');

      const captureResult = await loadFixedCaptureFromGlobalApi();
      if (!captureResult) {
        addResult('Phase6B Perf Gate (30s)', 'failed', FIXED_CAPTURE_MISSING_MESSAGE);
        return;
      }
      applyCaptureMeta(captureResult);

      diagnosticsRef.current?.reset();
      const didResetDiag = resetDiag();
      const didResetCommitMetrics = resetCommitMetrics();
      const resetDiagSnapshot = asGpuDiagnosticsSnapshot(getDiag());
      try {
        clearLayer();
      } catch {
        // Best-effort cleanup only.
      }

      stopFrameSampler = startRafFrameSampler().stop;
      const startMs = performance.now();
      let replayCount = 0;
      while (performance.now() - startMs < PHASE6B_TARGET_DURATION_MS) {
        await replay(captureResult.capture);
        replayCount += 1;
        setProgress(Math.min((performance.now() - startMs) / PHASE6B_TARGET_DURATION_MS, 1));
      }

      const frameSummary = stopFrameSampler ? await stopFrameSampler() : mergeRafFrameSlices([]);
      stopFrameSampler = null;
      const finalSnapshot = asGpuDiagnosticsSnapshot(getDiag());
      const commitSnapshot = asGpuBrushCommitMetricsSnapshot(getCommitMetrics());
      const uncapturedErrors = Array.isArray(finalSnapshot.uncapturedErrors)
        ? finalSnapshot.uncapturedErrors
        : [];
      const deviceLost = Boolean(finalSnapshot.deviceLost);
      const passed =
        didResetDiag &&
        didResetCommitMetrics &&
        uncapturedErrors.length === 0 &&
        !deviceLost &&
        frameSummary.sampleCount > 0 &&
        (commitSnapshot?.committedCount ?? 0) > 0;

      addResult(
        'Phase6B Perf Gate (30s)',
        passed ? 'passed' : 'failed',
        [
          `Capture: ${captureResult.name}`,
          `Capture source: ${captureResult.source}`,
          `Capture path: ${captureResult.path}`,
          `Replay loops: ${replayCount}`,
          `Frame avg/p95/p99: ${frameSummary.avgMs.toFixed(2)} / ${frameSummary.p95Ms.toFixed(2)} / ${frameSummary.p99Ms.toFixed(2)}ms`,
          `Dropped frames: ${frameSummary.droppedFrames}`,
          `Reset diagnostics/metrics: ${didResetDiag ? 'OK' : 'FAILED'}/${didResetCommitMetrics ? 'OK' : 'FAILED'}`,
          `Diag session reset->run: ${resetDiagSnapshot.diagnosticsSessionId ?? '?'} -> ${finalSnapshot.diagnosticsSessionId ?? '?'}`,
          `uncapturedErrors=${uncapturedErrors.length}`,
          `deviceLost=${deviceLost ? 'YES' : 'NO'}`,
          `commit avg total=${(commitSnapshot?.avgTotalMs ?? 0).toFixed(2)}ms`,
          `Perf Gate: ${passed ? 'PASS' : 'FAIL'}`,
        ].join('\n')
      );
    } catch (e) {
      addResult('Phase6B Perf Gate (30s)', 'failed', String(e));
    } finally {
      if (stopFrameSampler) {
        await stopFrameSampler();
      }
      setRunningTest(null);
      setProgress(0);
    }
  }, [runningTest, addResult, applyCaptureMeta]);

  const runPhase6B3ReadbackCompare = useCallback(async () => {
    if (runningTest) return;
    setRunningTest('phase6b3:ab-compare');
    setProgress(0);
    addResult('Phase6B-3 Readback A/B Compare', 'running');

    let originalReadbackMode: 'enabled' | 'disabled' | null = null;
    try {
      const replay = window.__strokeCaptureReplay;
      const clearLayer = window.__canvasClearLayer;
      const getDiag = window.__gpuBrushDiagnostics;
      const resetDiag = window.__gpuBrushDiagnosticsReset;
      const getCommitMetrics = window.__gpuBrushCommitMetrics;
      const resetCommitMetrics = window.__gpuBrushCommitMetricsReset;
      const getReadbackMode = window.__gpuBrushCommitReadbackMode;
      const setReadbackMode = window.__gpuBrushCommitReadbackModeSet;
      if (typeof replay !== 'function')
        throw new Error('Missing API: window.__strokeCaptureReplay');
      if (typeof clearLayer !== 'function')
        throw new Error('Missing API: window.__canvasClearLayer');
      if (typeof getDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnostics');
      if (typeof resetDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnosticsReset');
      if (typeof getCommitMetrics !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitMetrics');
      if (typeof resetCommitMetrics !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitMetricsReset');
      if (typeof getReadbackMode !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitReadbackMode');
      if (typeof setReadbackMode !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitReadbackModeSet');

      const captureResult = await loadFixedCaptureFromGlobalApi();
      if (!captureResult) {
        addResult('Phase6B-3 Readback A/B Compare', 'failed', FIXED_CAPTURE_MISSING_MESSAGE);
        return;
      }
      applyCaptureMeta(captureResult);

      const currentMode = getReadbackMode();
      if (!isGpuBrushCommitReadbackMode(currentMode)) {
        throw new Error(`Invalid readback mode from API: ${String(currentMode)}`);
      }
      originalReadbackMode = currentMode;

      const roundResults: Phase6B3RoundResult[] = [];
      for (let i = 0; i < PHASE6B3_READBACK_SEQUENCE.length; i += 1) {
        const mode = PHASE6B3_READBACK_SEQUENCE[i]!;
        const setOk = setReadbackMode(mode);
        if (!setOk || getReadbackMode() !== mode) {
          throw new Error(`Failed to switch readback mode to ${mode}`);
        }

        diagnosticsRef.current?.reset();
        const didResetDiag = resetDiag();
        const didResetCommitMetrics = resetCommitMetrics();
        const resetDiagSnapshot = asGpuDiagnosticsSnapshot(getDiag());
        let replayElapsedMs = 0;
        let clearElapsedMs = 0;
        let replayCount = 0;
        let clearPerRound = true;
        const frameSlices: RAfFrameSlice[] = [];

        while (replayElapsedMs < PHASE6B_TARGET_DURATION_MS) {
          const clearStart = performance.now();
          try {
            clearLayer();
          } catch {
            clearPerRound = false;
          }
          await waitForAnimationFrame();
          clearElapsedMs += performance.now() - clearStart;

          const { result: replayDurationMs, frameSlice } = await sampleRafFramesDuringReplay(
            async () => {
              const replayStart = performance.now();
              await replay(captureResult.capture);
              return performance.now() - replayStart;
            }
          );
          replayElapsedMs += replayDurationMs;
          replayCount += 1;
          frameSlices.push(frameSlice);
          setProgress(
            (i + Math.min(replayElapsedMs / PHASE6B_TARGET_DURATION_MS, 1)) /
              PHASE6B3_READBACK_SEQUENCE.length
          );
        }

        const frameSummary = mergeRafFrameSlices(frameSlices);
        const finalSnapshot = asGpuDiagnosticsSnapshot(getDiag());
        const commitSnapshot = asGpuBrushCommitMetricsSnapshot(getCommitMetrics());
        const uncapturedErrors = Array.isArray(finalSnapshot.uncapturedErrors)
          ? finalSnapshot.uncapturedErrors
          : [];
        const deviceLost = Boolean(finalSnapshot.deviceLost);
        roundResults.push({
          mode,
          sequenceIndex: i + 1,
          didResetDiag,
          didResetCommitMetrics,
          clearPerRound,
          replayCount,
          replayElapsedMs,
          clearElapsedMs,
          frameSlice: {
            frameTimes: frameSlices.flatMap((slice) => slice.frameTimes),
            frameCount: frameSlices.reduce((sum, slice) => sum + slice.frameCount, 0),
          },
          commitSnapshot,
          uncapturedErrors,
          deviceLost,
          sessionAfterReset: resetDiagSnapshot.diagnosticsSessionId ?? '?',
          sessionAfterRun: finalSnapshot.diagnosticsSessionId ?? '?',
          passed:
            didResetDiag &&
            didResetCommitMetrics &&
            clearPerRound &&
            uncapturedErrors.length === 0 &&
            !deviceLost &&
            (commitSnapshot?.committedCount ?? 0) > 0 &&
            frameSummary.sampleCount > 0 &&
            (commitSnapshot?.readbackMode ?? mode) === mode,
        });
      }

      const enabledAggregate = aggregatePhase6B3ModeResults(
        'enabled',
        roundResults.filter((round) => round.mode === 'enabled')
      );
      const disabledAggregate = aggregatePhase6B3ModeResults(
        'disabled',
        roundResults.filter((round) => round.mode === 'disabled')
      );
      const modeRestored =
        originalReadbackMode !== null &&
        setReadbackMode(originalReadbackMode) &&
        getReadbackMode() === originalReadbackMode;
      const passed =
        modeRestored &&
        roundResults.length === PHASE6B3_READBACK_SEQUENCE.length &&
        roundResults.every((round) => round.passed);

      addResult(
        'Phase6B-3 Readback A/B Compare',
        passed ? 'passed' : 'failed',
        [
          `Capture: ${captureResult.name}`,
          `Capture source: ${captureResult.source}`,
          `Capture path: ${captureResult.path}`,
          `Sequence: ${PHASE6B3_READBACK_SEQUENCE.join(' -> ')}`,
          `Enabled rounds: ${enabledAggregate.rounds}`,
          `Disabled rounds: ${disabledAggregate.rounds}`,
          `Enabled avg total: ${enabledAggregate.commitSnapshot.avgTotalMs.toFixed(2)}ms`,
          `Disabled avg total: ${disabledAggregate.commitSnapshot.avgTotalMs.toFixed(2)}ms`,
          `Mode restored: ${modeRestored ? 'YES' : 'NO'}`,
          `Compare: ${passed ? 'PASS' : 'FAIL'}`,
        ].join('\n')
      );
    } catch (e) {
      addResult('Phase6B-3 Readback A/B Compare', 'failed', String(e));
    } finally {
      if (originalReadbackMode) {
        try {
          window.__gpuBrushCommitReadbackModeSet?.(originalReadbackMode);
        } catch {
          // Best-effort restore only.
        }
      }
      refreshNoReadbackPilotState();
      setRunningTest(null);
      setProgress(0);
    }
  }, [runningTest, addResult, refreshNoReadbackPilotState, applyCaptureMeta]);

  const runNoReadbackPilotGate = useCallback(async () => {
    if (runningTest) return;
    setRunningTest('pilot:no-readback-gate');
    setProgress(0);
    addResult('No-Readback Pilot Gate (30s)', 'running');

    let originalPilotEnabled: boolean | null = null;
    try {
      const replay = window.__strokeCaptureReplay;
      const clearLayer = window.__canvasClearLayer;
      const getDiag = window.__gpuBrushDiagnostics;
      const resetDiag = window.__gpuBrushDiagnosticsReset;
      const getCommitMetrics = window.__gpuBrushCommitMetrics;
      const resetCommitMetrics = window.__gpuBrushCommitMetricsReset;
      const getPilot = window.__gpuBrushNoReadbackPilot;
      const setPilot = window.__gpuBrushNoReadbackPilotSet;
      if (typeof replay !== 'function')
        throw new Error('Missing API: window.__strokeCaptureReplay');
      if (typeof clearLayer !== 'function')
        throw new Error('Missing API: window.__canvasClearLayer');
      if (typeof getDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnostics');
      if (typeof resetDiag !== 'function')
        throw new Error('Missing API: window.__gpuBrushDiagnosticsReset');
      if (typeof getCommitMetrics !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitMetrics');
      if (typeof resetCommitMetrics !== 'function')
        throw new Error('Missing API: window.__gpuBrushCommitMetricsReset');
      if (typeof getPilot !== 'function')
        throw new Error('Missing API: window.__gpuBrushNoReadbackPilot');
      if (typeof setPilot !== 'function')
        throw new Error('Missing API: window.__gpuBrushNoReadbackPilotSet');

      const captureResult = await loadFixedCaptureFromGlobalApi();
      if (!captureResult) {
        addResult('No-Readback Pilot Gate (30s)', 'failed', FIXED_CAPTURE_MISSING_MESSAGE);
        return;
      }
      applyCaptureMeta(captureResult);

      originalPilotEnabled = Boolean(getPilot());
      const didEnablePilot = setPilot(true) && Boolean(getPilot());
      if (!didEnablePilot) throw new Error('Failed to enable No-Readback Pilot');
      setNoReadbackPilotEnabled(true);
      setNoReadbackPilotMessage('No-Readback Pilot ON');

      diagnosticsRef.current?.reset();
      const didResetDiag = resetDiag();
      const didResetCommitMetrics = resetCommitMetrics();
      const resetDiagSnapshot = asGpuDiagnosticsSnapshot(getDiag());
      let replayElapsedMs = 0;
      let clearElapsedMs = 0;
      let replayCount = 0;
      const frameSlices: RAfFrameSlice[] = [];
      let clearPerRound = true;

      while (replayElapsedMs < PHASE6B_TARGET_DURATION_MS) {
        const clearStart = performance.now();
        try {
          clearLayer();
        } catch {
          clearPerRound = false;
        }
        await waitForAnimationFrame();
        clearElapsedMs += performance.now() - clearStart;
        const { result: replayDurationMs, frameSlice } = await sampleRafFramesDuringReplay(
          async () => {
            const replayStart = performance.now();
            await replay(captureResult.capture);
            return performance.now() - replayStart;
          }
        );
        replayElapsedMs += replayDurationMs;
        replayCount += 1;
        frameSlices.push(frameSlice);
        setProgress(Math.min(replayElapsedMs / PHASE6B_TARGET_DURATION_MS, 1));
      }

      const frameSummary = mergeRafFrameSlices(frameSlices);
      const finalSnapshot = asGpuDiagnosticsSnapshot(getDiag());
      const commitSnapshot = asGpuBrushCommitMetricsSnapshot(getCommitMetrics());
      const uncapturedErrors = Array.isArray(finalSnapshot.uncapturedErrors)
        ? finalSnapshot.uncapturedErrors
        : [];
      const deviceLost = Boolean(finalSnapshot.deviceLost);
      const avgTotalMs = commitSnapshot?.avgTotalMs ?? 0;
      const readbackNearZero =
        (commitSnapshot?.avgReadbackMs ?? Number.POSITIVE_INFINITY) <= PILOT_READBACK_NEAR_ZERO_MS;
      const pilotRestored =
        setPilot(originalPilotEnabled) && Boolean(getPilot()) === originalPilotEnabled;
      setNoReadbackPilotEnabled(Boolean(getPilot()));
      const passed =
        didResetDiag &&
        didResetCommitMetrics &&
        clearPerRound &&
        uncapturedErrors.length === 0 &&
        !deviceLost &&
        (commitSnapshot?.committedCount ?? 0) > 0 &&
        frameSummary.sampleCount > 0 &&
        (commitSnapshot?.readbackMode ?? 'enabled') === 'disabled' &&
        readbackNearZero &&
        (commitSnapshot?.readbackBypassedCount ?? 0) > 0 &&
        avgTotalMs - PILOT_BASELINE_A_TOTAL_MS < 0 &&
        pilotRestored;

      addResult(
        'No-Readback Pilot Gate (30s)',
        passed ? 'passed' : 'failed',
        [
          `Capture: ${captureResult.name}`,
          `Replay loops: ${replayCount}`,
          `Clear duration: ${Math.round(clearElapsedMs)}ms`,
          `Diag session reset->run: ${resetDiagSnapshot.diagnosticsSessionId ?? '?'} -> ${finalSnapshot.diagnosticsSessionId ?? '?'}`,
          `uncapturedErrors=${uncapturedErrors.length}`,
          `deviceLost=${deviceLost ? 'YES' : 'NO'}`,
          `avg total=${avgTotalMs.toFixed(2)}ms`,
          `readback near zero=${readbackNearZero ? 'YES' : 'NO'}`,
          `pilot restored=${pilotRestored ? 'YES' : 'NO'}`,
          `Pilot Gate: ${passed ? 'PASS' : 'FAIL'}`,
        ].join('\n')
      );
    } catch (e) {
      addResult('No-Readback Pilot Gate (30s)', 'failed', String(e));
    } finally {
      if (originalPilotEnabled !== null) {
        try {
          window.__gpuBrushNoReadbackPilotSet?.(originalPilotEnabled);
        } catch {
          // Best-effort restore only.
        }
      }
      refreshNoReadbackPilotState();
      setRunningTest(null);
      setProgress(0);
    }
  }, [runningTest, addResult, refreshNoReadbackPilotState, applyCaptureMeta]);

  const recordPhase6ManualGate = useCallback(() => {
    const getDiag = window.__gpuBrushDiagnostics;
    if (typeof getDiag !== 'function') {
      addResult('Phase6A Manual 20-Stroke', 'failed', 'Missing API: window.__gpuBrushDiagnostics');
      return;
    }
    const snapshot = asGpuDiagnosticsSnapshot(getDiag());
    const uncapturedErrors = Array.isArray(snapshot.uncapturedErrors)
      ? snapshot.uncapturedErrors
      : [];
    const deviceLost = Boolean(snapshot.deviceLost);
    const checklistPass =
      manualGateChecklist.noThinStart &&
      manualGateChecklist.noMissingOrDisappear &&
      manualGateChecklist.noTailDab;
    const passed = checklistPass && uncapturedErrors.length === 0 && !deviceLost;
    addResult(
      'Phase6A Manual 20-Stroke',
      passed ? 'passed' : 'failed',
      [
        `Capture used: ${phase6GateCaptureName || 'N/A'}`,
        `Session: ${snapshot.diagnosticsSessionId ?? '?'}`,
        `Uncaptured errors: ${uncapturedErrors.length}`,
        `Device lost: ${deviceLost ? 'YES' : 'NO'}`,
        `manualChecklist: ${JSON.stringify(manualGateChecklist)}`,
        `Manual Gate: ${passed ? 'PASS' : 'FAIL'}`,
      ].join('\n')
    );
  }, [addResult, phase6GateCaptureName, manualGateChecklist]);

  const runTestWrapper = useCallback(
    async (
      testId: string,
      testName: string,
      testFn: () => Promise<{ passed: boolean; report: string }>
    ) => {
      if (!canvas || runningTest) return;
      setRunningTest(testId);
      setProgress(0);
      addResult(testName, 'running');
      diagnosticsRef.current?.reset();

      try {
        const { passed, report } = await testFn();
        const telemetry = diagnosticsRef.current ? getTestReport(diagnosticsRef.current) : '';
        addResult(
          testName,
          passed ? 'passed' : 'failed',
          report + (telemetry ? `\n\n${telemetry}` : '')
        );
      } catch (e) {
        addResult(testName, 'failed', String(e));
      } finally {
        setRunningTest(null);
        setProgress(0);
      }
    },
    [canvas, runningTest, addResult]
  );

  const handleRunTest = useCallback(
    (id: string) => {
      switch (id) {
        case 'grid':
          runTestWrapper('grid', 'Grid Test (10x10)', async () => {
            const simulator = new InputSimulator(canvas!);
            const points = await simulator.drawGrid(10, 10, 30, {
              startX: 50,
              startY: 50,
              intervalMs: 20,
            });
            await new Promise((r) => setTimeout(r, 500));
            const result = await verifyGrid(canvas!, points);
            return { passed: result.passed, report: formatVerificationReport(result) };
          });
          break;
        case 'rapid':
          runTestWrapper('rapid', 'Rapid Taps (100x)', async () => {
            const simulator = new InputSimulator(canvas!);
            const points = await simulator.rapidTaps(
              100,
              { x: 50, y: 50, width: canvas!.width - 100, height: canvas!.height - 100 },
              5
            );
            await new Promise((r) => setTimeout(r, 500));
            const result = await verifyGrid(canvas!, points, { sampleRadius: 5 });
            return {
              passed: result.passed,
              report: `Taps: ${points.length}\n${formatVerificationReport(result)}`,
            };
          });
          break;
        case 'chaos':
          runTestWrapper('chaos', 'Chaos Test (5s)', async () => {
            const result: ChaosTestResult = await chaosMixed(canvas!, {
              duration: 5000,
              strokeProbability: 0.3,
              onProgress: setProgress,
            });
            return { passed: result.errors === 0, report: formatChaosReport(result) };
          });
          break;
        case 'latency':
          runTestWrapper('latency', 'Rust Channel Latency (2s)', async () => {
            const result = await runLatencyBenchmark(240, 2000);
            return {
              passed: result.avgJitter < 1.0,
              report: `Freq: 240Hz, Duration: ${result.duration}ms\nMsgs Recv: ${result.msgCount}\nAvg Jitter: ${result.avgJitter.toFixed(3)}ms\nMax Jitter: ${result.maxJitter.toFixed(3)}ms\nStatus: ${result.avgJitter < 1.0 ? 'PASS' : 'FAIL(<1.0ms)'}`,
            };
          });
          break;
      }
    },
    [canvas, runTestWrapper]
  );

  const runFullBenchmark = useCallback(async () => {
    if (!canvas || runningTest) return;
    setRunningTest('benchmark');
    setProgress(0);
    addResult('Benchmark Suite', 'running');

    const bench = window.__benchmark;
    if (!bench) {
      addResult('Benchmark Suite', 'failed', 'Benchmark not initialized');
      setRunningTest(null);
      return;
    }

    try {
      const runner = new BenchmarkRunner(canvas);
      runner.setProgressCallback((p, name) => {
        setProgress(p);
        if (name !== 'Complete') setRunningTest(`benchmark: ${name}`);
      });
      const report = await runner.runScenarios(DEFAULT_SCENARIOS, {
        latencyProfiler: bench.latencyProfiler as LatencyProfiler,
        fpsCounter: bench.fpsCounter as FPSCounter,
        lagometer: bench.lagometer as LagometerMonitor,
      });
      setLastReport(report);
      addResult(
        'Benchmark Suite',
        'passed',
        `Avg FPS: ${report.summary.avgFps.toFixed(1)}\nAvg Latency: ${report.summary.avgRenderLatency.toFixed(2)}ms\nMax Lag: ${report.summary.maxVisualLag.toFixed(1)}px`
      );
    } catch (e) {
      addResult('Benchmark Suite', 'failed', String(e));
    } finally {
      setRunningTest(null);
      setProgress(0);
    }
  }, [canvas, runningTest, addResult]);

  const clearCanvas = useCallback(() => {
    if (!canvas) return;
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    diagnosticsRef.current?.reset();
    window.__benchmark?.latencyProfiler.reset();
    window.__benchmark?.lagometer.reset();
  }, [canvas]);

  const exportReport = useCallback(() => {
    if (lastReport) {
      downloadBenchmarkReport(lastReport);
      return;
    }
    if (results.length <= 0) return;

    const content = results
      .map((r) => `[${r.timestamp.toISOString()}] ${r.name}: ${r.status}\n${r.report || ''}`)
      .join('\n\n---\n\n');
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `debug-report-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  }, [lastReport, results]);

  const copyResultReport = useCallback(
    async (event: React.MouseEvent<HTMLButtonElement>, index: number, result: TestResult) => {
      event.stopPropagation();
      if (!result.report) return;
      const content = `[${result.timestamp.toISOString()}] ${result.name}: ${result.status}\n${result.report}`;
      const copied = await copyTextToClipboard(content);
      if (!copied) return;
      setCopiedResultIndex(index);
      window.setTimeout(() => {
        setCopiedResultIndex((current) => (current === index ? null : current));
      }, 2000);
    },
    []
  );

  const hasResults = results.length > 0;
  const hasExportableData = Boolean(lastReport) || hasResults;
  const panelStyle: React.CSSProperties = { width: size.width, height: size.height };
  if (position) {
    panelStyle.left = position.x;
    panelStyle.top = position.y;
    panelStyle.right = 'auto';
  }

  const sharedState: DebugPanelSharedState = {
    activeTab,
    setActiveTab,
    results,
    runningTest,
    progress,
    expandedResult,
    setExpandedResult,
    benchmarkStats,
    copiedResultIndex,
    toggleDebugShortcut,
    phase6GateCaptureName,
    captureSourceLabel,
    capturePathLabel,
    debugRectsEnabled,
    batchUnionEnabled,
    tabletInputTraceEnabled,
    tabletInputTraceBusy,
    tabletInputTraceMessage,
    isDevBuild,
    noReadbackPilotEnabled,
    noReadbackPilotMessage,
    gpuSelectionPipelineV2Enabled,
    gpuSelectionPipelineV2Message,
    manualGateChecklist,
    gpuDiagResetMessage,
    gpuLayerStackStats,
    recordingActive,
    recordingMessage,
    envInfo,
    hasExportableData,
  };

  return {
    panelContentScroll,
    panelRef,
    panelStyle,
    dragHandlers: { handleDragStart, handleDragMove, handleDragEnd },
    resizeHandlers: { handleResizeStart, handleResizeMove, handleResizeEnd },
    sharedState,
    actions: {
      toggleDebugRects,
      toggleBatchUnion,
      toggleTabletInputTrace,
      resetGpuDiagnostics,
      runPhase6AutoGate,
      runM4FeatureParityGate,
      runKritaPressureFullGate,
      runPhase6BPerfGate,
      runPhase6B3ReadbackCompare,
      runNoReadbackPilotGate,
      toggleNoReadbackPilot,
      toggleGpuSelectionPipelineV2,
      recordPhase6ManualGate,
      updateManualGateChecklist,
      startFixedRecording,
      stopAndSaveFixedRecording,
      handleRunTest,
      runFullBenchmark,
      clearCanvas,
      exportReport,
      copyResultReport,
    },
  };
}
