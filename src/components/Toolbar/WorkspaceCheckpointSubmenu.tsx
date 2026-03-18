import { ChevronRight, FolderOpen } from 'lucide-react';
import type { WorkspaceCheckpointSummary } from '@/platform/workspace/types';

interface WorkspaceCheckpointSubmenuProps {
  checkpoints: WorkspaceCheckpointSummary[];
  currentLocale: string;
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

function getFileNameFromPath(path: string): string {
  const fileName = path.split(/[\\/]/).pop()?.trim();
  return fileName && fileName.length > 0 ? fileName : path;
}

function formatCheckpointLabel(
  checkpoint: WorkspaceCheckpointSummary,
  locale: string,
  untitledLabel: string
): string {
  const fileLabel = checkpoint.sourceFilePath
    ? getFileNameFromPath(checkpoint.sourceFilePath)
    : untitledLabel;
  const timeLabel = new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(checkpoint.createdAtMs));
  return `${fileLabel} · ${timeLabel}`;
}

export function WorkspaceCheckpointSubmenu(props: WorkspaceCheckpointSubmenuProps): JSX.Element {
  const {
    checkpoints,
    currentLocale,
    emptyLabel,
    isLoading,
    isMenuLoading,
    isOpen,
    loadingLabel,
    menuLabel,
    onClose,
    onOpen,
    onRestore,
    untitledLabel,
  } = props;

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
                  {formatCheckpointLabel(checkpoint, currentLocale, untitledLabel)}
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
