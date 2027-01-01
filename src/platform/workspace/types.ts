import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';

export type WorkspaceCheckpointReason =
  | 'autosave'
  | 'manual-save-sync'
  | 'crash-recovery'
  | 'imported-file';

export interface WorkspaceCheckpointSaveRequest {
  project: ProjectDataV2;
  reason: WorkspaceCheckpointReason;
  sourceFilePath: string | null;
  sourceFormatHint: ProjectFormat | null;
  clearRecoverable?: boolean;
  keepAutosaveCount?: number;
}

export interface WorkspaceCheckpointSaveResult {
  checkpointId: string;
  workspaceDbPath: string;
  recoverable: boolean;
}

export interface WorkspaceRecoveryPayload {
  journalDegraded?: boolean;
  journalRevision?: number;
  checkpointId: string;
  reason: WorkspaceCheckpointReason;
  createdAtMs: number;
  sourceFilePath: string | null;
  sourceFormatHint: ProjectFormat | null;
  project: ProjectDataV2;
}

export interface WorkspaceCheckpointSummary {
  checkpointId: string;
  reason: WorkspaceCheckpointReason;
  createdAtMs: number;
  sourceFilePath: string | null;
  sourceFormatHint: ProjectFormat | null;
  isRecoverableHead: boolean;
  isActiveHead: boolean;
  isLastManualSyncHead: boolean;
}
