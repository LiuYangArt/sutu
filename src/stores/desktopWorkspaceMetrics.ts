import { logAppExitEvent } from '@/appExitDiagnostics';

export type DesktopWorkspaceSaveTransport =
  | 'raw'
  | 'json'
  | 'short-circuit-recoverable'
  | 'short-circuit-clean-file';

export interface DesktopWorkspaceSaveMetrics {
  requestId: string;
  trigger: string;
  transport: DesktopWorkspaceSaveTransport;
  width: number;
  height: number;
  layerCount: number;
  reusedLayerCount: number;
  readbackLayerCount: number;
  allocatedTileCount: number;
  waitQueueMs: number;
  prepareSnapshotMs: number;
  gpuReadbackMs: number;
  imageBitmapMs: number;
  pngEncodeMs: number;
  framePackMs: number;
  payloadBytes: number;
  ipcMs: number;
  sessionUpdateMs: number;
  totalMs: number;
}

let requestSequence = 0;
let lastDesktopWorkspaceSaveMetrics: DesktopWorkspaceSaveMetrics | null = null;
const lastGpuLayerReadbackTileCounts = new Map<string, number>();

export function nextDesktopWorkspaceRequestId(): string {
  requestSequence += 1;
  return `ws_req_${Date.now()}_${requestSequence}`;
}

type WorkspacePerfWindow = Window & {
  __SUTU_WORKSPACE_PERF__?: boolean;
};

const WORKSPACE_PERF_STORAGE_KEY = 'sutu.workspacePerf';

function isDesktopWorkspacePerfLoggingEnabled(): boolean {
  if (
    typeof window !== 'undefined' &&
    (window as WorkspacePerfWindow).__SUTU_WORKSPACE_PERF__ === true
  ) {
    return true;
  }
  try {
    return (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(WORKSPACE_PERF_STORAGE_KEY) === '1'
    );
  } catch {
    return false;
  }
}

export async function recordDesktopWorkspaceSaveMetrics(
  metrics: DesktopWorkspaceSaveMetrics
): Promise<void> {
  lastDesktopWorkspaceSaveMetrics = { ...metrics };
  if (isDesktopWorkspacePerfLoggingEnabled()) {
    await logAppExitEvent(`[DesktopWorkspaceSave] ${JSON.stringify(metrics)}`);
  }
}

export function getLastDesktopWorkspaceSaveMetrics(): DesktopWorkspaceSaveMetrics | null {
  return lastDesktopWorkspaceSaveMetrics ? { ...lastDesktopWorkspaceSaveMetrics } : null;
}

export function recordLastGpuLayerReadbackTileCount(layerId: string, tileCount: number): void {
  const normalized = Number.isFinite(tileCount) ? Math.max(0, Math.floor(tileCount)) : 0;
  lastGpuLayerReadbackTileCounts.set(layerId, normalized);
}

export function consumeLastGpuLayerReadbackTileCount(layerId: string): number {
  const count = lastGpuLayerReadbackTileCounts.get(layerId) ?? 0;
  lastGpuLayerReadbackTileCounts.delete(layerId);
  return count;
}

export function resetDesktopWorkspaceMetricsForTests(): void {
  requestSequence = 0;
  lastDesktopWorkspaceSaveMetrics = null;
  lastGpuLayerReadbackTileCounts.clear();
}
