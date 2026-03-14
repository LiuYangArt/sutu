import type React from 'react';
import {
  ChevronDown,
  ChevronUp,
  Grid3X3,
  Play,
  Timer,
  Zap,
  Download,
  RotateCcw,
} from 'lucide-react';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import type {
  BenchmarkStatsData,
  DebugPanelActions,
  DebugPanelSharedState,
  TestResult,
  TestStatus,
} from '../types';

export function GpuTestsTab({
  state,
  actions,
}: {
  state: DebugPanelSharedState;
  actions: Pick<
    DebugPanelActions,
    | 'startFixedRecording'
    | 'stopAndSaveFixedRecording'
    | 'stopAndSaveSplineLabRecording'
    | 'replayLatestSplineLabAsSession'
    | 'toggleDebugRects'
    | 'toggleBatchUnion'
    | 'toggleTabletInputTrace'
    | 'resetGpuDiagnostics'
    | 'runPhase6AutoGate'
    | 'runM4FeatureParityGate'
    | 'runKritaPressureFullGate'
    | 'runPhase6BPerfGate'
    | 'runPhase6B3ReadbackCompare'
    | 'runNoReadbackPilotGate'
    | 'toggleNoReadbackPilot'
    | 'toggleGpuSelectionPipelineV2'
    | 'recordPhase6ManualGate'
    | 'updateManualGateChecklist'
  >;
}) {
  return (
    <div className="debug-section">
      <h3>GPU Brush</h3>
      <div className="debug-button-row">
        <button
          className="debug-btn secondary"
          onClick={actions.startFixedRecording}
          disabled={state.recordingActive}
          title="window.__strokeCaptureStart()"
        >
          <span>Start Recording</span>
        </button>
        <button
          className="debug-btn secondary"
          onClick={() => {
            void actions.stopAndSaveFixedRecording();
          }}
          title="window.__strokeCaptureStop() + window.__strokeCaptureLast() + window.__strokeCaptureSaveFixed()"
        >
          <span>Stop & Save Fixed Case</span>
        </button>
        <button
          className="debug-btn secondary"
          onClick={() => {
            void actions.stopAndSaveSplineLabRecording();
          }}
          title="window.__strokeCaptureStop() + window.__strokeCaptureLast() + window.__splineLabSaveCase()"
        >
          <span>Stop & Save Spline Lab Case</span>
        </button>
        <button
          className="debug-btn secondary"
          onClick={() => {
            void actions.replayLatestSplineLabAsSession();
          }}
          title="window.__splineLabReplayLatestAsSession()"
        >
          <span>Load Latest As Spline</span>
        </button>
      </div>
      {state.recordingMessage && <div className="debug-note">{state.recordingMessage}</div>}
      {state.phase6GateCaptureName && (
        <>
          <div className="debug-note">Fixed capture: {state.phase6GateCaptureName}</div>
          {state.captureSourceLabel && (
            <div className="debug-note">Capture source: {state.captureSourceLabel}</div>
          )}
          {state.capturePathLabel && (
            <div className="debug-note">Capture path: {state.capturePathLabel}</div>
          )}
        </>
      )}
      {state.splineLabLatestPathLabel && (
        <div className="debug-note">Spline Lab latest: {state.splineLabLatestPathLabel}</div>
      )}
      {state.splineLabHistoryPathLabel && (
        <div className="debug-note">Spline Lab history: {state.splineLabHistoryPathLabel}</div>
      )}
      <div className="debug-button-row" style={{ marginTop: '8px' }}>
        <button
          className={`debug-btn secondary ${state.debugRectsEnabled ? 'active' : ''}`}
          onClick={actions.toggleDebugRects}
          title="window.__gpuBrushDebugRects"
        >
          <span>Debug Rects</span>
        </button>
        <button
          className={`debug-btn secondary ${state.batchUnionEnabled ? 'active' : ''}`}
          onClick={actions.toggleBatchUnion}
          title="window.__gpuBrushUseBatchUnionRect"
        >
          <span>Batch-Union Preview</span>
        </button>
      </div>
      <div className="debug-button-row" style={{ marginTop: '8px' }}>
        <button
          className={`debug-btn secondary ${state.tabletInputTraceEnabled ? 'active' : ''}`}
          onClick={() => {
            void actions.toggleTabletInputTrace();
          }}
          disabled={state.tabletInputTraceBusy}
          title="window.__tabletInputTraceSet(true/false)"
        >
          <span>Tablet Trace: {state.tabletInputTraceEnabled ? 'ON' : 'OFF'}</span>
        </button>
      </div>
      {state.tabletInputTraceMessage && (
        <div className="debug-note" style={{ marginTop: '6px' }}>
          {state.tabletInputTraceMessage}
        </div>
      )}
      {state.isDevBuild && (
        <div className="debug-button-row" style={{ marginTop: '8px' }}>
          <button
            className="debug-btn secondary"
            onClick={actions.resetGpuDiagnostics}
            title="Reset GPU diagnostics counters/session only (no render state changes)"
          >
            <span>Reset GPU Diag</span>
          </button>
        </div>
      )}
      <DebugActionButton
        title={`Reset diagnostics and replay fixed capture debug capture 3 times`}
        label="Run Phase6A Auto Gate"
        onClick={() => {
          void actions.runPhase6AutoGate();
        }}
        disabled={!!state.runningTest}
      />
      <DebugActionButton
        title="Run M4 feature parity gate with fixed capture"
        label="Run M4 Feature Parity Gate"
        onClick={() => {
          void actions.runM4FeatureParityGate();
        }}
        disabled={!!state.runningTest}
      />
      <DebugActionButton
        title="Run Krita pressure full gate with fixed capture"
        label="Run Krita Pressure Full Gate"
        onClick={() => {
          void actions.runKritaPressureFullGate();
        }}
        disabled={!!state.runningTest}
      />
      <DebugActionButton
        title="Run 30s replay-based perf gate"
        label="Run Phase6B Perf Gate (30s)"
        onClick={() => {
          void actions.runPhase6BPerfGate();
        }}
        disabled={!!state.runningTest}
      />
      <DebugActionButton
        title="Run fixed capture readback A/B compare"
        label="Run Phase6B-3 Readback A/B Compare"
        onClick={() => {
          void actions.runPhase6B3ReadbackCompare();
        }}
        disabled={!!state.runningTest}
      />
      <DebugActionButton
        title="Run fixed capture with pilot enabled for 30s replay-only acceptance checks"
        label="Run No-Readback Pilot Gate (30s)"
        onClick={() => {
          void actions.runNoReadbackPilotGate();
        }}
        disabled={!!state.runningTest}
      />
      <DebugActionButton
        title="No-readback live mode toggle"
        label={`No-Readback Pilot: ${state.noReadbackPilotEnabled ? 'ON' : 'OFF'}`}
        onClick={actions.toggleNoReadbackPilot}
        disabled={!!state.runningTest}
        active={state.noReadbackPilotEnabled}
      />
      <DebugActionButton
        title="Toggle M5 full-GPU selection pipeline"
        label={`GPU Selection Pipeline: ${state.gpuSelectionPipelineV2Enabled ? 'ON' : 'OFF'}`}
        onClick={actions.toggleGpuSelectionPipelineV2}
        disabled={!!state.runningTest}
        active={state.gpuSelectionPipelineV2Enabled}
      />
      <DebugActionButton
        title="Record final manual 20-stroke pressure gate result"
        label="Record 20-Stroke Manual Gate"
        onClick={actions.recordPhase6ManualGate}
        disabled={!!state.runningTest}
      />
      {state.noReadbackPilotEnabled && (
        <div className="debug-note" style={{ marginTop: '6px' }}>
          No-Readback active: Undo/Redo use on-demand GPU-to-CPU sync; export uses GPU export
          readback path.
        </div>
      )}
      {state.noReadbackPilotMessage && (
        <div className="debug-note" style={{ marginTop: '6px' }}>
          {state.noReadbackPilotMessage}
        </div>
      )}
      {state.gpuSelectionPipelineV2Message && (
        <div className="debug-note" style={{ marginTop: '6px' }}>
          {state.gpuSelectionPipelineV2Message}
        </div>
      )}
      <div className="debug-note" style={{ marginTop: '8px' }}>
        Manual checklist:
      </div>
      <label className="debug-note" style={{ display: 'block' }}>
        <input
          type="checkbox"
          checked={state.manualGateChecklist.noThinStart}
          onChange={(e) =>
            actions.updateManualGateChecklist('noThinStart', e.currentTarget.checked)
          }
          disabled={!!state.runningTest}
          style={{ marginRight: '6px' }}
        />
        无起笔细头
      </label>
      <label className="debug-note" style={{ display: 'block' }}>
        <input
          type="checkbox"
          checked={state.manualGateChecklist.noMissingOrDisappear}
          onChange={(e) =>
            actions.updateManualGateChecklist('noMissingOrDisappear', e.currentTarget.checked)
          }
          disabled={!!state.runningTest}
          style={{ marginRight: '6px' }}
        />
        无丢笔触/无预览后消失
      </label>
      <label className="debug-note" style={{ display: 'block' }}>
        <input
          type="checkbox"
          checked={state.manualGateChecklist.noTailDab}
          onChange={(e) => actions.updateManualGateChecklist('noTailDab', e.currentTarget.checked)}
          disabled={!!state.runningTest}
          style={{ marginRight: '6px' }}
        />
        无尾部延迟 dab
      </label>
      {state.gpuDiagResetMessage && (
        <div className="debug-note" style={{ marginTop: '6px' }}>
          {state.gpuDiagResetMessage}
        </div>
      )}
      {state.gpuLayerStackStats?.enabled && (
        <div className="debug-note" style={{ marginTop: '6px' }}>
          LayerStack below-cache: hits={state.gpuLayerStackStats.belowCacheHits ?? 0}, misses=
          {state.gpuLayerStackStats.belowCacheMisses ?? 0}, tiles=
          {state.gpuLayerStackStats.belowCacheTileCount ?? 0}
          {state.gpuLayerStackStats.lastInvalidationReason
            ? `, invalidation=${state.gpuLayerStackStats.lastInvalidationReason}`
            : ''}
        </div>
      )}
      <div className="debug-note">No console commands needed for these toggles.</div>
    </div>
  );
}

export function GeneralTab({
  state,
  actions,
}: {
  state: DebugPanelSharedState;
  actions: Pick<
    DebugPanelActions,
    'handleRunTest' | 'runFullBenchmark' | 'clearCanvas' | 'exportReport'
  >;
}) {
  return (
    <>
      <div className="debug-section">
        <h3>Stroke Tests</h3>
        <ActionGrid onRunTest={actions.handleRunTest} isRunning={!!state.runningTest} />
      </div>

      <div className="debug-section">
        <h3>Performance Benchmark</h3>
        {state.benchmarkStats ? (
          <BenchmarkStatsView stats={state.benchmarkStats} envInfo={state.envInfo} />
        ) : (
          <div className="stat-placeholder">Benchmarks initializing...</div>
        )}
      </div>

      <div className="debug-section">
        <h3>Actions</h3>
        <div className="debug-button-row">
          <button
            className="debug-btn"
            onClick={() => {
              void actions.runFullBenchmark();
            }}
            disabled={!!state.runningTest}
            title="Run automated benchmark"
          >
            <Timer size={16} />
            <span>Run Benchmark</span>
          </button>
        </div>
        <div className="debug-button-row" style={{ marginTop: '8px' }}>
          <button
            className="debug-btn secondary"
            onClick={actions.clearCanvas}
            disabled={!!state.runningTest}
          >
            <RotateCcw size={16} />
            <span>Clear</span>
          </button>
          <button
            className="debug-btn secondary"
            onClick={actions.exportReport}
            disabled={!state.hasExportableData}
          >
            <Download size={16} />
            <span>Export</span>
          </button>
        </div>
      </div>
    </>
  );
}

function DebugActionButton({
  label,
  onClick,
  disabled,
  title,
  active = false,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  title: string;
  active?: boolean;
}) {
  return (
    <div className="debug-button-row" style={{ marginTop: '8px' }}>
      <button
        className={`debug-btn secondary ${active ? 'active' : ''}`}
        onClick={onClick}
        disabled={disabled}
        title={title}
      >
        <span>{label}</span>
      </button>
    </div>
  );
}

function BenchmarkStatsView({
  stats,
  envInfo,
}: {
  stats: BenchmarkStatsData;
  envInfo: { runtime: string; engine: string };
}) {
  const { latency, fps, lagometer, queueDepth } = stats;

  return (
    <div className="benchmark-stats">
      <StatRow
        label="FPS"
        value={fps.fps.toFixed(1)}
        sub={`(σ: ${fps.frameTimeStdDev.toFixed(2)}ms)`}
      />
      <StatRow
        label="Dropped"
        value={fps.droppedFrames}
        sub={`(max consec: ${fps.consecutiveDrops})`}
      />
      <StatRow label="P99 Frame" value={`${fps.p99FrameTime.toFixed(2)}ms`} />
      <StatRow
        label="Render Latency (Avg)"
        value={`${latency.avgTotalRenderLatency.toFixed(2)}ms`}
      />
      <StatRow label="Render Latency (P99)" value={`${latency.p99RenderLatency.toFixed(2)}ms`} />
      <StatRow label="Input Latency" value={`${latency.avgInputLatency.toFixed(2)}ms`} />

      <div className="stat-row segment-breakdown">
        <span className="stat-label">├ Event→Queue:</span>
        <span className="stat-value">{latency.segments.inputToQueue.toFixed(2)}ms</span>
      </div>
      <div className="stat-row segment-breakdown">
        <span className="stat-label">├ Queue Wait:</span>
        <span className="stat-value">{latency.segments.queueWait.toFixed(2)}ms</span>
        <span className="stat-sub">{latency.segments.queueWait > 5 ? '⚠️' : ''}</span>
      </div>
      <div className="stat-row segment-breakdown">
        <span className="stat-label">├ CPU Encode:</span>
        <span className="stat-value">{latency.segments.cpuEncode.toFixed(2)}ms</span>
      </div>
      <div className="stat-row segment-breakdown">
        <span className="stat-label">└ GPU Execute:</span>
        <span className="stat-value">{latency.segments.gpuExecute.toFixed(2)}ms</span>
      </div>

      <StatRow
        label="Visual Lag (Max)"
        value={`${lagometer.maxLagDistance.toFixed(1)}px`}
        sub={`(${lagometer.lagAsScreenPercent.toFixed(1)}%, ${lagometer.lagAsBrushRadii.toFixed(1)}x)`}
      />
      <div className="stat-row">
        <span className="stat-label">Queue Depth:</span>
        <span className="stat-value">{queueDepth}</span>
        <span className="stat-sub">{queueDepth > 10 ? '⚠️ Backlog' : '✅ OK'}</span>
      </div>

      <div
        className="stat-row"
        style={{ marginTop: '8px', borderTop: '1px solid var(--border-color)', paddingTop: '8px' }}
      >
        <span className="stat-label">Environment:</span>
        <span className="stat-value">{envInfo.runtime}</span>
        <span className="stat-sub">({envInfo.engine})</span>
      </div>
    </div>
  );
}

function StatRow({
  label,
  value,
  sub,
}: {
  label: string;
  value: string | number;
  sub?: React.ReactNode;
}) {
  return (
    <div className="stat-row">
      <span className="stat-label">{label}:</span>
      <span className="stat-value">{value}</span>
      {sub && <span className="stat-sub">{sub}</span>}
    </div>
  );
}

function ActionGrid({
  onRunTest,
  isRunning,
}: {
  onRunTest: (id: string) => void;
  isRunning: boolean;
}) {
  const actions = [
    { id: 'grid', label: 'Grid 10x10', icon: Grid3X3, title: 'Draw 10x10 grid of taps' },
    { id: 'rapid', label: 'Rapid 100x', icon: Zap, title: '100 rapid random taps' },
    { id: 'chaos', label: 'Chaos 5s', icon: Play, title: '5 seconds of random input' },
    { id: 'latency', label: 'Channel Jitter', icon: Zap, title: 'Rust->Frontend Channel Jitter' },
  ];

  return (
    <div className="debug-button-grid">
      {actions.map((action) => (
        <button
          key={action.id}
          className="debug-btn"
          onClick={() => onRunTest(action.id)}
          disabled={isRunning}
          title={action.title}
        >
          <action.icon size={16} />
          <span>{action.label}</span>
        </button>
      ))}
    </div>
  );
}

export function ResultsSection({
  results,
  expandedResult,
  copiedResultIndex,
  onToggleExpanded,
  onCopyReport,
}: {
  results: TestResult[];
  expandedResult: number | null;
  copiedResultIndex: number | null;
  onToggleExpanded: (index: number) => void;
  onCopyReport: (
    event: React.MouseEvent<HTMLButtonElement>,
    index: number,
    result: TestResult
  ) => void;
}) {
  const resultsScroll = useStableScrollbarDrag<HTMLDivElement>();
  if (results.length === 0) {
    return null;
  }

  return (
    <div className="debug-section">
      <h3>Results</h3>
      <div className="debug-results" ref={resultsScroll.containerRef} {...resultsScroll.events}>
        {results.map((result, index) => (
          <div
            key={index}
            className={`debug-result ${result.status}`}
            onClick={() => onToggleExpanded(index)}
          >
            <div className="debug-result-header">
              <StatusIcon status={result.status} />
              <span className="debug-result-name">{result.name}</span>
              {result.report && (
                <button
                  type="button"
                  className="debug-result-copy-btn"
                  aria-label="Copy Report"
                  title="Copy this report to clipboard"
                  onClick={(event) => {
                    onCopyReport(event, index, result);
                  }}
                >
                  {copiedResultIndex === index ? 'Copied' : 'Copy'}
                </button>
              )}
              <span className="debug-result-time">{result.timestamp.toLocaleTimeString()}</span>
              {result.report &&
                (expandedResult === index ? <ChevronUp size={14} /> : <ChevronDown size={14} />)}
            </div>
            {expandedResult === index && result.report && <ResultReport report={result.report} />}
          </div>
        ))}
      </div>
    </div>
  );
}

function ResultReport({ report }: { report: string }): JSX.Element {
  const reportScroll = useStableScrollbarDrag<HTMLPreElement>();
  return (
    <pre className="debug-result-report" ref={reportScroll.containerRef} {...reportScroll.events}>
      {report}
    </pre>
  );
}

function StatusIcon({ status }: { status: TestStatus }) {
  switch (status) {
    case 'running':
      return <span className="status-icon running">⏳</span>;
    case 'passed':
      return <span className="status-icon passed">✅</span>;
    case 'failed':
      return <span className="status-icon failed">❌</span>;
    default:
      return null;
  }
}
