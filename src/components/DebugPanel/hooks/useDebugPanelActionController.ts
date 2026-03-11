import { useCallback } from 'react';
import type { MutableRefObject } from 'react';
import {
  BenchmarkRunner,
  DEFAULT_SCENARIOS,
  downloadBenchmarkReport,
  type BenchmarkReport,
  type FPSCounter,
  type LagometerMonitor,
  type LatencyProfiler,
} from '@/benchmark';
import { runLatencyBenchmark } from '@/utils/LatencyTest';
import {
  InputSimulator,
  chaosMixed,
  formatChaosReport,
  formatVerificationReport,
  getTestReport,
  verifyGrid,
  type ChaosTestResult,
  type DiagnosticHooks,
} from '../../../test';
import { copyTextToClipboard } from '../debugPanelUtils';
import type { ManualGateChecklist, TestResult, TestStatus } from '../types';

const MAX_RESULT_HISTORY = 10;
const MAX_PREVIOUS_RESULTS = MAX_RESULT_HISTORY - 1;

function formatResultReportEntry(result: TestResult): string {
  return `[${result.timestamp.toISOString()}] ${result.name}: ${result.status}\n${result.report || ''}`;
}

interface UseDebugPanelActionControllerParams {
  canvas: HTMLCanvasElement | null;
  diagnosticsRef: MutableRefObject<DiagnosticHooks | null>;
  runningTest: string | null;
  results: TestResult[];
  lastReport: BenchmarkReport | null;
  setRunningTest: (value: string | null) => void;
  setProgress: (value: number) => void;
  setResults: React.Dispatch<React.SetStateAction<TestResult[]>>;
  setLastReport: (report: BenchmarkReport | null) => void;
  setCopiedResultIndex: React.Dispatch<React.SetStateAction<number | null>>;
  setManualGateChecklist: React.Dispatch<React.SetStateAction<ManualGateChecklist>>;
}

export function useDebugPanelActionController({
  canvas,
  diagnosticsRef,
  runningTest,
  results,
  lastReport,
  setRunningTest,
  setProgress,
  setResults,
  setLastReport,
  setCopiedResultIndex,
  setManualGateChecklist,
}: UseDebugPanelActionControllerParams) {
  const addResult = useCallback(
    (name: string, status: TestStatus, report?: string) => {
      const next = { name, status, report, timestamp: new Date() };
      setResults((prev) => {
        if (status === 'running') {
          const withoutSameRunning = prev.filter(
            (entry) => !(entry.name === name && entry.status === 'running')
          );
          return [next, ...withoutSameRunning.slice(0, MAX_PREVIOUS_RESULTS)];
        }

        const runningIndex = prev.findIndex(
          (entry) => entry.name === name && entry.status === 'running'
        );
        if (runningIndex >= 0) {
          const updated = [...prev];
          updated[runningIndex] = next;
          return updated.slice(0, MAX_RESULT_HISTORY);
        }

        return [next, ...prev.slice(0, MAX_PREVIOUS_RESULTS)];
      });
    },
    [setResults]
  );

  const updateManualGateChecklist = useCallback(
    (key: keyof ManualGateChecklist, checked: boolean) => {
      setManualGateChecklist((prev) => ({ ...prev, [key]: checked }));
    },
    [setManualGateChecklist]
  );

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
    [addResult, canvas, diagnosticsRef, runningTest, setProgress, setRunningTest]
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
    [canvas, runTestWrapper, setProgress]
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
  }, [addResult, canvas, runningTest, setLastReport, setProgress, setRunningTest]);

  const clearCanvas = useCallback(() => {
    if (!canvas) return;
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    diagnosticsRef.current?.reset();
    window.__benchmark?.latencyProfiler.reset();
    window.__benchmark?.lagometer.reset();
  }, [canvas, diagnosticsRef]);

  const exportReport = useCallback(() => {
    if (lastReport) {
      downloadBenchmarkReport(lastReport);
      return;
    }
    if (results.length <= 0) return;

    const content = results.map(formatResultReportEntry).join('\n\n---\n\n');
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
      const content = formatResultReportEntry(result);
      const copied = await copyTextToClipboard(content);
      if (!copied) return;
      setCopiedResultIndex(index);
      window.setTimeout(() => {
        setCopiedResultIndex((current) => (current === index ? null : current));
      }, 2000);
    },
    [setCopiedResultIndex]
  );

  return {
    addResult,
    clearCanvas,
    copyResultReport,
    exportReport,
    handleRunTest,
    runFullBenchmark,
    runTestWrapper,
    updateManualGateChecklist,
  };
}
