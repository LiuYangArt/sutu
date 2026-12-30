import { invoke } from '@/platform/adapter';
import { toUint8Array, type BinaryPayload, type ProjectDataV2 } from '@/platform/formats/types';
import type {
  WorkspaceCheckpointSummary,
  WorkspaceCheckpointSaveRequest,
  WorkspaceCheckpointSaveResult,
  WorkspaceRecoveryPayload,
} from '@/platform/workspace/types';
import {
  buildWorkspaceCheckpointRawFrame,
  readWorkspaceRecoveryFrame,
} from './workspaceCheckpointRawFrame';

export type DesktopWorkspaceCheckpointTransport = 'raw' | 'json';

export interface DesktopWorkspaceCheckpointIpcMetrics {
  transport: DesktopWorkspaceCheckpointTransport;
  framePackMs: number;
  payloadBytes: number;
  ipcMs: number;
}

export interface DesktopWorkspaceCheckpointSaveOutcome {
  result: WorkspaceCheckpointSaveResult;
  ipcMetrics: DesktopWorkspaceCheckpointIpcMetrics;
}

type TransportWindow = Window & {
  __sutuDesktopWorkspaceTransport?: DesktopWorkspaceCheckpointTransport;
};

let configuredDesktopWorkspaceTransport: DesktopWorkspaceCheckpointTransport = 'raw';

export function getDesktopWorkspaceCheckpointTransport(): DesktopWorkspaceCheckpointTransport {
  if (typeof window !== 'undefined') {
    const override = (window as TransportWindow).__sutuDesktopWorkspaceTransport;
    if (override === 'raw' || override === 'json') {
      return override;
    }
  }
  return configuredDesktopWorkspaceTransport;
}

export function setDesktopWorkspaceCheckpointTransport(
  transport: DesktopWorkspaceCheckpointTransport
): void {
  configuredDesktopWorkspaceTransport = transport;
}

export function resetDesktopWorkspaceCheckpointTransportForTests(): void {
  configuredDesktopWorkspaceTransport = 'raw';
  if (typeof window !== 'undefined') {
    delete (window as TransportWindow).__sutuDesktopWorkspaceTransport;
  }
}

function toJsonByteArray(payload?: BinaryPayload): number[] | undefined {
  if (payload === undefined) return undefined;
  if (Array.isArray(payload)) return payload;
  const bytes = toUint8Array(payload);
  return bytes ? Array.from(bytes) : undefined;
}

function normalizeProjectForJsonCheckpoint(project: ProjectDataV2): ProjectDataV2 {
  return {
    ...project,
    layers: project.layers.map((layer) => ({
      ...layer,
      layerPngBytes: toJsonByteArray(layer.layerPngBytes),
    })),
    thumbnailPngBytes: toJsonByteArray(project.thumbnailPngBytes),
    flattenedPngBytes: toJsonByteArray(project.flattenedPngBytes),
  };
}

function estimateJsonPayloadBytes(request: WorkspaceCheckpointSaveRequest): number {
  let bytes = 512;
  for (const layer of request.project.layers) {
    if (Array.isArray(layer.layerPngBytes)) {
      bytes += layer.layerPngBytes.length * 4;
    }
  }
  if (Array.isArray(request.project.thumbnailPngBytes)) {
    bytes += request.project.thumbnailPngBytes.length * 4;
  }
  if (Array.isArray(request.project.flattenedPngBytes)) {
    bytes += request.project.flattenedPngBytes.length * 4;
  }
  return bytes;
}

export async function saveDesktopWorkspaceCheckpointWithMetrics(
  request: WorkspaceCheckpointSaveRequest,
  options?: { transport?: DesktopWorkspaceCheckpointTransport }
): Promise<DesktopWorkspaceCheckpointSaveOutcome> {
  const transport = options?.transport ?? getDesktopWorkspaceCheckpointTransport();

  if (transport === 'raw') {
    const packStart = performance.now();
    const frame = buildWorkspaceCheckpointRawFrame(request);
    const framePackMs = Math.max(0, performance.now() - packStart);

    const ipcStart = performance.now();
    const result = await invoke<WorkspaceCheckpointSaveResult>(
      'save_workspace_checkpoint_raw',
      frame
    );
    const ipcMs = Math.max(0, performance.now() - ipcStart);

    return {
      result,
      ipcMetrics: {
        transport: 'raw',
        framePackMs,
        payloadBytes: frame.byteLength,
        ipcMs,
      },
    };
  }

  const packStart = performance.now();
  const jsonRequest: WorkspaceCheckpointSaveRequest = {
    ...request,
    project: normalizeProjectForJsonCheckpoint(request.project),
  };
  const framePackMs = Math.max(0, performance.now() - packStart);
  const payloadBytes = estimateJsonPayloadBytes(jsonRequest);

  const ipcStart = performance.now();
  const result = await invoke<WorkspaceCheckpointSaveResult>('save_workspace_checkpoint', {
    request: jsonRequest,
  });
  const ipcMs = Math.max(0, performance.now() - ipcStart);

  return {
    result,
    ipcMetrics: {
      transport: 'json',
      framePackMs,
      payloadBytes,
      ipcMs,
    },
  };
}

export async function saveDesktopWorkspaceCheckpoint(
  request: WorkspaceCheckpointSaveRequest,
  options?: { transport?: DesktopWorkspaceCheckpointTransport }
): Promise<WorkspaceCheckpointSaveResult> {
  const { result } = await saveDesktopWorkspaceCheckpointWithMetrics(request, options);
  return result;
}

export async function loadDesktopWorkspaceRecovery(): Promise<WorkspaceRecoveryPayload | null> {
  return readWorkspaceRecoveryFrame(await invoke<ArrayBuffer | null>('load_workspace_recovery'));
}

export async function listDesktopWorkspaceCheckpoints(): Promise<WorkspaceCheckpointSummary[]> {
  return await invoke<WorkspaceCheckpointSummary[]>('list_workspace_checkpoints');
}

export async function loadDesktopWorkspaceCheckpoint(
  checkpointId: string
): Promise<WorkspaceRecoveryPayload | null> {
  return readWorkspaceRecoveryFrame(
    await invoke<ArrayBuffer | null>('load_workspace_checkpoint', { checkpointId })
  );
}
