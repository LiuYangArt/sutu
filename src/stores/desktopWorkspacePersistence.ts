import { invoke } from '@/platform/adapter';
import type {
  WorkspaceCheckpointSummary,
  WorkspaceCheckpointSaveRequest,
  WorkspaceCheckpointSaveResult,
  WorkspaceRecoveryPayload,
} from '@/platform/workspace/types';

export async function saveDesktopWorkspaceCheckpoint(
  request: WorkspaceCheckpointSaveRequest
): Promise<WorkspaceCheckpointSaveResult> {
  return await invoke<WorkspaceCheckpointSaveResult>('save_workspace_checkpoint', { request });
}

export async function loadDesktopWorkspaceRecovery(): Promise<WorkspaceRecoveryPayload | null> {
  return await invoke<WorkspaceRecoveryPayload | null>('load_workspace_recovery');
}

export async function listDesktopWorkspaceCheckpoints(): Promise<WorkspaceCheckpointSummary[]> {
  return await invoke<WorkspaceCheckpointSummary[]>('list_workspace_checkpoints');
}

export async function loadDesktopWorkspaceCheckpoint(
  checkpointId: string
): Promise<WorkspaceRecoveryPayload | null> {
  return await invoke<WorkspaceRecoveryPayload | null>('load_workspace_checkpoint', {
    checkpointId,
  });
}
