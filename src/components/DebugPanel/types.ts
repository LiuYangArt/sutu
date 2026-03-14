import type React from 'react';
import type { LatencyProfilerStats, FrameStats, LagometerStats } from '@/benchmark/types';
import type { GpuBrushCommitMetricsSnapshot, GpuBrushCommitReadbackMode } from '@/gpu';
import type { KritaPressureGateResult } from '@/engine/kritaParityInput/testing/gateRunner';
import type { StrokeCaptureData } from '../../test';

export interface DebugPanelProps {
  canvas: HTMLCanvasElement | null;
  onClose: () => void;
}

export type TestStatus = 'idle' | 'running' | 'passed' | 'failed';

export interface TestResult {
  name: string;
  status: TestStatus;
  report?: string;
  timestamp: Date;
}

export interface BenchmarkStatsData {
  latency: LatencyProfilerStats;
  fps: FrameStats;
  lagometer: LagometerStats;
  queueDepth: number;
}

export interface ManualGateChecklist {
  noThinStart: boolean;
  noMissingOrDisappear: boolean;
  noTailDab: boolean;
}

export type GpuBrushDiagnosticsSnapshot = {
  diagnosticsSessionId?: number;
  uncapturedErrors?: unknown[];
  deviceLost?: boolean;
};

export type GpuLayerStackCacheStatsSnapshot = {
  enabled?: boolean;
  belowCacheHits?: number;
  belowCacheMisses?: number;
  belowCacheTileCount?: number;
  lastInvalidationReason?: string | null;
};

export type RAfFrameSamplingSummary = {
  sampleCount: number;
  avgMs: number;
  p95Ms: number;
  p99Ms: number;
  droppedFrames: number;
};

export type DebugPanelTab = 'gpu-tests' | 'general';

export type RAfFrameSlice = {
  frameTimes: number[];
  frameCount: number;
};

export type TabletInputTraceToggleResult = {
  frontendEnabled: boolean;
  backendEnabled: boolean;
  traceFile: { baseDir: 'AppConfig'; relativePath: string };
};

export type DebugPanelWindow = Window & {
  __tabletInputTraceGet?: () => boolean;
  __tabletInputTraceSet?: (enabled: boolean) => Promise<TabletInputTraceToggleResult>;
};

export type Phase6B3RoundResult = {
  mode: GpuBrushCommitReadbackMode;
  sequenceIndex: number;
  didResetDiag: boolean;
  didResetCommitMetrics: boolean;
  clearPerRound: boolean;
  replayCount: number;
  replayElapsedMs: number;
  clearElapsedMs: number;
  frameSlice: RAfFrameSlice;
  commitSnapshot: GpuBrushCommitMetricsSnapshot | null;
  uncapturedErrors: unknown[];
  deviceLost: boolean;
  sessionAfterReset: number | string;
  sessionAfterRun: number | string;
  passed: boolean;
};

export type Phase6B3ModeAggregate = {
  mode: GpuBrushCommitReadbackMode;
  rounds: number;
  replayElapsedMs: number;
  clearElapsedMs: number;
  frameSummary: RAfFrameSamplingSummary;
  commitSnapshot: GpuBrushCommitMetricsSnapshot;
  uncapturedErrors: number;
  deviceLost: boolean;
};

export type Phase6B3CaptureResult = {
  capture: StrokeCaptureData;
  name: string;
  source: 'appconfig' | 'localstorage';
  path: string;
};

export type M4ParityGateCaseResult = {
  caseId: string;
  passed: boolean;
  meanAbsDiff: number;
  mismatchRatio: number;
  maxDiff: number;
  pixelCount: number;
  error?: string;
};

export type M4ParityGateResult = {
  passed: boolean;
  report: string;
  captureName: string;
  captureSource: string;
  capturePath: string;
  thresholds: {
    meanAbsDiffMax: number;
    mismatchRatioMax: number;
  };
  uncapturedErrors: number;
  deviceLost: boolean;
  cases: M4ParityGateCaseResult[];
};

export type DebugPanelSharedState = {
  activeTab: DebugPanelTab;
  setActiveTab: (tab: DebugPanelTab) => void;
  results: TestResult[];
  runningTest: string | null;
  progress: number;
  expandedResult: number | null;
  setExpandedResult: React.Dispatch<React.SetStateAction<number | null>>;
  benchmarkStats: BenchmarkStatsData | null;
  copiedResultIndex: number | null;
  toggleDebugShortcut: string;
  phase6GateCaptureName: string;
  captureSourceLabel: string;
  capturePathLabel: string;
  splineLabLatestPathLabel: string;
  splineLabHistoryPathLabel: string;
  debugRectsEnabled: boolean;
  batchUnionEnabled: boolean;
  tabletInputTraceEnabled: boolean;
  tabletInputTraceBusy: boolean;
  tabletInputTraceMessage: string;
  isDevBuild: boolean;
  noReadbackPilotEnabled: boolean;
  noReadbackPilotMessage: string;
  gpuSelectionPipelineV2Enabled: boolean;
  gpuSelectionPipelineV2Message: string;
  manualGateChecklist: ManualGateChecklist;
  gpuDiagResetMessage: string;
  gpuLayerStackStats: GpuLayerStackCacheStatsSnapshot | null;
  recordingActive: boolean;
  recordingMessage: string;
  envInfo: {
    runtime: string;
    engine: string;
  };
  hasExportableData: boolean;
};

export type DebugPanelActions = {
  toggleDebugRects: () => void;
  toggleBatchUnion: () => void;
  toggleTabletInputTrace: () => Promise<void>;
  resetGpuDiagnostics: () => void;
  runPhase6AutoGate: () => Promise<void>;
  runM4FeatureParityGate: () => Promise<void>;
  runKritaPressureFullGate: () => Promise<void>;
  runPhase6BPerfGate: () => Promise<void>;
  runPhase6B3ReadbackCompare: () => Promise<void>;
  runNoReadbackPilotGate: () => Promise<void>;
  toggleNoReadbackPilot: () => void;
  toggleGpuSelectionPipelineV2: () => void;
  recordPhase6ManualGate: () => void;
  updateManualGateChecklist: (key: keyof ManualGateChecklist, checked: boolean) => void;
  startFixedRecording: () => void;
  stopAndSaveFixedRecording: () => Promise<void>;
  stopAndSaveSplineLabRecording: () => Promise<void>;
  replayLatestSplineLabAsSession: () => Promise<void>;
  handleRunTest: (id: string) => void;
  runFullBenchmark: () => Promise<void>;
  clearCanvas: () => void;
  exportReport: () => void;
  copyResultReport: (
    event: React.MouseEvent<HTMLButtonElement>,
    index: number,
    result: TestResult
  ) => Promise<void>;
};

export type DebugPanelController = DebugPanelSharedState & DebugPanelActions;

export type SharedGateTypes = {
  asKritaPressureGateResult: (value: unknown) => KritaPressureGateResult | null;
};
