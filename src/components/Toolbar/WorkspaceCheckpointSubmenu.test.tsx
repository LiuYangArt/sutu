import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceCheckpointSubmenu } from './WorkspaceCheckpointSubmenu';

describe('WorkspaceCheckpointSubmenu', () => {
  const baseProps = {
    autosaveLabel: 'Autosave',
    currentLabel: 'Current',
    currentLocale: 'en-US',
    emptyLabel: 'No checkpoints',
    isLoading: false,
    isMenuLoading: false,
    isOpen: true,
    lastSavedLabel: 'Last Saved',
    loadingLabel: 'Loading',
    menuLabel: 'Restore Checkpoint',
    onClose: vi.fn(),
    onOpen: vi.fn(),
    onRestore: vi.fn(),
    savedLabel: 'Saved',
    untitledLabel: 'Untitled checkpoint',
  };

  it('renders sutu checkpoints with timestamp-first labels and reason badges', () => {
    render(
      <WorkspaceCheckpointSubmenu
        {...baseProps}
        checkpoints={[
          {
            checkpointId: 'checkpoint_1',
            createdAtMs: new Date(2026, 3, 15, 9, 34, 12).getTime(),
            sourceFilePath: 'C:\\boards\\board.sutu',
            reason: 'manual-save-sync',
            isLastManualSyncHead: true,
          },
          {
            checkpointId: 'checkpoint_2',
            createdAtMs: new Date(2026, 3, 15, 9, 34, 58).getTime(),
            sourceFilePath: 'C:\\boards\\board.sutu',
            reason: 'autosave',
          },
        ]}
      />
    );

    expect(screen.getByText('04/15 09:34:12 · Last Saved')).toBeInTheDocument();
    expect(screen.getByText('04/15 09:34:58 · Autosave')).toBeInTheDocument();
    expect(screen.queryByText(/board\.sutu/)).not.toBeInTheDocument();
  });

  it('shows current and last-saved badges without duplicating a saved reason label', () => {
    render(
      <WorkspaceCheckpointSubmenu
        {...baseProps}
        checkpoints={[
          {
            checkpointId: 'checkpoint_current',
            createdAtMs: new Date(2026, 3, 15, 10, 5, 7).getTime(),
            sourceFilePath: null,
            reason: 'manual-save-sync',
            isActiveHead: true,
            isLastManualSyncHead: true,
          },
        ]}
      />
    );

    expect(screen.getByText('04/15 10:05:07 · Current · Last Saved')).toBeInTheDocument();
  });

  it('keeps legacy workspace checkpoint labels file-first', () => {
    render(
      <WorkspaceCheckpointSubmenu
        {...baseProps}
        checkpoints={[
          {
            checkpointId: 'legacy_checkpoint',
            createdAtMs: new Date(2026, 3, 15, 11, 22, 33).getTime(),
            sourceFilePath: 'C:\\boards\\legacy-board.sutu',
          },
        ]}
      />
    );

    expect(screen.getByText('legacy-board.sutu · 04/15 11:22:33')).toBeInTheDocument();
  });
});
