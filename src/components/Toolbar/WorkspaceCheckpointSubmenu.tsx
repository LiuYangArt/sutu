import { ChevronRight, FolderOpen } from 'lucide-react';

const SUTU_AUTOSAVE_REASON = 'autosave';
const SUTU_MANUAL_SAVE_REASON = 'manual-save-sync';

export interface CheckpointMenuSummary {
  checkpointId: string;
  createdAtMs: number;
  sourceFilePath: string | null;
  reason?: string;
  isActiveHead?: boolean;
  isLastManualSyncHead?: boolean;
}

interface WorkspaceCheckpointSubmenuProps {
  checkpoints: CheckpointMenuSummary[];
  currentLocale: string;
  currentLabel: string;
  lastSavedLabel: string;
  autosaveLabel: string;
  savedLabel: string;
  isLoading: boolean;
  isMenuLoading: boolean;
  isOpen: boolean;
  loadingLabel: string;
  menuLabel: string;
  onClose: () => void;
  onOpen: () => void;
  onRestore: (checkpointId: string) => void;
  emptyLabel: string;
  untitledLabel: string;
}

interface CheckpointLabelCopy {
  autosaveLabel: string;
  currentLabel: string;
  lastSavedLabel: string;
  savedLabel: string;
  untitledLabel: string;
}

function getFileNameFromPath(path: string): string {
  const fileName = path.split(/[\\/]/).pop()?.trim();
  return fileName && fileName.length > 0 ? fileName : path;
}

function padDatePart(value: number): string {
  return String(value).padStart(2, '0');
}

function formatCheckpointTimestamp(createdAtMs: number, locale: string): string {
  const createdAt = new Date(createdAtMs);
  const parts = new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(createdAt);
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value])
  );
  const month = values.month ?? padDatePart(createdAt.getMonth() + 1);
  const day = values.day ?? padDatePart(createdAt.getDate());
  const hour = values.hour ?? padDatePart(createdAt.getHours());
  const minute = values.minute ?? padDatePart(createdAt.getMinutes());
  const second = values.second ?? padDatePart(createdAt.getSeconds());
  return `${month}/${day} ${hour}:${minute}:${second}`;
}

function isSutuCheckpointReason(reason: string | undefined): boolean {
  return reason === SUTU_AUTOSAVE_REASON || reason === SUTU_MANUAL_SAVE_REASON;
}

function buildLegacyCheckpointLabels(
  checkpoint: CheckpointMenuSummary,
  copy: CheckpointLabelCopy
): string[] {
  const statusLabels: string[] = [];
  if (checkpoint.isActiveHead) {
    statusLabels.push(copy.currentLabel);
  }
  if (checkpoint.isLastManualSyncHead) {
    statusLabels.push(copy.lastSavedLabel);
  }
  return statusLabels;
}

function buildSutuCheckpointLabels(
  checkpoint: CheckpointMenuSummary,
  copy: CheckpointLabelCopy
): string[] {
  const labels: string[] = [];
  if (checkpoint.reason === SUTU_AUTOSAVE_REASON) {
    labels.push(copy.autosaveLabel);
  } else if (checkpoint.reason === SUTU_MANUAL_SAVE_REASON && !checkpoint.isLastManualSyncHead) {
    labels.push(copy.savedLabel);
  }
  if (checkpoint.isActiveHead) {
    labels.push(copy.currentLabel);
  }
  if (checkpoint.isLastManualSyncHead) {
    labels.push(copy.lastSavedLabel);
  }
  return labels;
}

function formatCheckpointLabel(
  checkpoint: CheckpointMenuSummary,
  locale: string,
  copy: CheckpointLabelCopy
): string {
  const timestampLabel = formatCheckpointTimestamp(checkpoint.createdAtMs, locale);
  if (isSutuCheckpointReason(checkpoint.reason)) {
    return [timestampLabel, ...buildSutuCheckpointLabels(checkpoint, copy)].join(' · ');
  }

  const fileLabel = checkpoint.sourceFilePath
    ? getFileNameFromPath(checkpoint.sourceFilePath)
    : copy.untitledLabel;
  return [fileLabel, timestampLabel, ...buildLegacyCheckpointLabels(checkpoint, copy)].join(' · ');
}

export function WorkspaceCheckpointSubmenu(props: WorkspaceCheckpointSubmenuProps): JSX.Element {
  const {
    checkpoints,
    autosaveLabel,
    currentLabel,
    currentLocale,
    emptyLabel,
    isLoading,
    isMenuLoading,
    isOpen,
    lastSavedLabel,
    loadingLabel,
    menuLabel,
    onClose,
    onOpen,
    onRestore,
    savedLabel,
    untitledLabel,
  } = props;

  const labelCopy: CheckpointLabelCopy = {
    autosaveLabel,
    currentLabel,
    lastSavedLabel,
    savedLabel,
    untitledLabel,
  };

  return (
    <div className="menu-item has-submenu" onMouseEnter={onOpen} onMouseLeave={onClose}>
      <FolderOpen size={16} />
      <span>{menuLabel}</span>
      <ChevronRight size={14} className="submenu-arrow" />

      {isOpen ? (
        <div className="submenu">
          {isMenuLoading ? (
            <div className="menu-item submenu-empty">{loadingLabel}</div>
          ) : checkpoints.length === 0 ? (
            <div className="menu-item submenu-empty">{emptyLabel}</div>
          ) : (
            checkpoints.map((checkpoint) => (
              <button
                key={checkpoint.checkpointId}
                className="menu-item recent-file-item"
                onClick={() => onRestore(checkpoint.checkpointId)}
                disabled={isLoading}
                title={checkpoint.sourceFilePath ?? untitledLabel}
              >
                <FolderOpen size={14} />
                <span className="recent-file-label">
                  {formatCheckpointLabel(checkpoint, currentLocale, labelCopy)}
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
