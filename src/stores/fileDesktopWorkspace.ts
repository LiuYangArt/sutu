import { getRuntimeAdapterKind } from '@/platform/adapter';
import { t } from '@/i18n';
import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import type {
  WorkspaceCheckpointReason,
  WorkspaceCheckpointSaveResult,
  WorkspaceRecoveryPayload,
} from '@/platform/workspace/types';
import { saveDesktopWorkspaceCheckpoint } from './desktopWorkspacePersistence';
import type { FileFormat } from './document';
import { projectFormatHintToFileFormat } from './fileStoreUtils';

interface PersistDesktopWorkspaceSnapshotOptions {
  clearRecoverable: boolean;
  keepAutosaveCount: number;
  sourceFilePath: string | null;
  sourceFormatHint: ProjectFormat | null;
}

export interface WorkspaceDocumentDescriptor {
  fileFormat: FileFormat | null;
  filePath: string;
  filePathOverride: string | null;
  isUntitled: boolean;
}

export function createWorkspaceDocumentDescriptor(
  payload: Pick<WorkspaceRecoveryPayload, 'sourceFilePath' | 'sourceFormatHint'>
): WorkspaceDocumentDescriptor {
  return {
    fileFormat: projectFormatHintToFileFormat(payload.sourceFormatHint),
    filePath: payload.sourceFilePath ?? t('fileStore.dialog.saveProject.defaultPath'),
    filePathOverride: payload.sourceFilePath,
    isUntitled: payload.sourceFilePath === null,
  };
}

export async function persistDesktopWorkspaceSnapshot(
  snapshot: ProjectDataV2,
  reason: WorkspaceCheckpointReason,
  options: PersistDesktopWorkspaceSnapshotOptions
): Promise<WorkspaceCheckpointSaveResult | null> {
  if (getRuntimeAdapterKind() !== 'tauri') {
    return null;
  }

  return await saveDesktopWorkspaceCheckpoint({
    project: snapshot,
    reason,
    sourceFilePath: options.sourceFilePath,
    sourceFormatHint: options.sourceFormatHint,
    clearRecoverable: options.clearRecoverable,
    keepAutosaveCount: options.keepAutosaveCount,
  });
}
