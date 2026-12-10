import { useEffect, useMemo, useRef, useState } from 'react';
import { getRuntimeAdapterKind } from '@/platform/adapter';
import {
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  Edit2,
  FolderPlus,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { BrushPresetThumbnail } from '@/components/BrushPanel/BrushPresetThumbnail';
import {
  useBrushLibraryStore,
  useGroupedBrushPresets,
  useSelectedPresetIdForCurrentTool,
} from '@/stores/brushLibrary';
import { useI18n } from '@/i18n';
import { pickAbrImportSources } from '@/utils/abrImportService';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { useModalDialog } from '@/hooks/useModalDialog';
import { InlinePromptModal } from '@/components/UI/InlinePromptModal';
import { ConfirmUnsavedChangesDialog } from '@/components/ConfirmUnsavedChangesDialog';
import { useToastStore } from '@/stores/toast';
import { scheduleDeferredUndoDelete } from '@/utils/deferredUndoDelete';
import './BrushLibraryPanel.css';

type BrushLibraryPromptState =
  | { kind: 'rename-preset'; id: string; initialValue: string }
  | { kind: 'move-preset'; id: string; initialValue: string }
  | { kind: 'rename-group'; groupName: string; initialValue: string }
  | null;

interface BrushLibraryPanelProps {
  isOpen: boolean;
  onClose: () => void;
}

export function BrushLibraryPanel({ isOpen, onClose }: BrushLibraryPanelProps): JSX.Element | null {
  const { t } = useI18n();
  const contentScroll = useStableScrollbarDrag<HTMLDivElement>();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [promptState, setPromptState] = useState<BrushLibraryPromptState>(null);
  const [confirmClearCacheOpen, setConfirmClearCacheOpen] = useState(false);
  const [isDragOverAbr, setIsDragOverAbr] = useState(false);
  const pushToast = useToastStore((state) => state.pushToast);
  const isWebRuntime = getRuntimeAdapterKind() === 'web';
  const presetCount = useBrushLibraryStore((state) => state.presets.length);
  const tipsCount = useBrushLibraryStore((state) => state.tips.length);
  const groups = useBrushLibraryStore((state) => state.groups);
  const selectedPresetId = useSelectedPresetIdForCurrentTool();
  const existingGroupNames = useMemo(
    () => groups.map((group) => group.name).filter((name) => name.trim().length > 0),
    [groups]
  );
  const {
    isLoading,
    error,
    persistenceStatus,
    persistenceNotice,
    searchQuery,
    setSearchQuery,
    loadLibrary,
    importAbrFile,
    renamePreset,
    deletePreset,
    deleteGroup,
    movePresetToGroup,
    renameGroup,
    applyPresetById,
    clearError,
    clearPersistenceNotice,
    clearWebBrushCache,
  } = useBrushLibraryStore();

  const groupedPresets = useGroupedBrushPresets();
  const selectedPreset = useMemo(() => {
    for (const group of groupedPresets) {
      const found = group.presets.find((preset) => preset.id === selectedPresetId);
      if (found) {
        return found;
      }
    }
    return null;
  }, [groupedPresets, selectedPresetId]);

  useEffect(() => {
    if (isOpen && presetCount === 0) {
      void loadLibrary();
    }
  }, [isOpen, presetCount, loadLibrary]);

  const handleImport = async () => {
    try {
      const sources = await pickAbrImportSources({ multiple: true });
      for (const source of sources) {
        await importAbrFile(source);
      }
    } catch (err) {
      console.error('[BrushLibrary] import failed', err);
    }
  };

  const handleDropAbrFiles = async (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragOverAbr(false);
    const files = Array.from(event.dataTransfer.files).filter((file) =>
      file.name.toLowerCase().endsWith('.abr')
    );
    if (files.length === 0) return;
    try {
      for (const file of files) {
        await importAbrFile({ kind: 'file', file });
      }
    } catch (err) {
      console.error('[BrushLibrary] drag-drop import failed', err);
    }
  };

  const handleDelete = () => {
    const presetId = selectedPresetId;
    if (!presetId) {
      return;
    }
    const storeSnapshot = useBrushLibraryStore.getState();
    const targetPreset = storeSnapshot.presets.find((preset) => preset.id === presetId);
    if (!targetPreset) return;

    const previousPresets = storeSnapshot.presets;
    const previousGroups = storeSnapshot.groups;
    const previousSelection = { ...storeSnapshot.selectedPresetByTool };

    scheduleDeferredUndoDelete({
      message: t('brushLibrary.toast.deletedPreset', { presetName: targetPreset.name }),
      undoLabel: t('common.undo'),
      applyOptimistic: () => {
        useBrushLibraryStore.setState((state) => ({
          presets: state.presets.filter((preset) => preset.id !== presetId),
          groups: state.groups
            .map((group) => ({
              ...group,
              presetIds: group.presetIds.filter((id) => id !== presetId),
            }))
            .filter((group) => group.presetIds.length > 0),
          selectedPresetByTool: {
            brush:
              state.selectedPresetByTool.brush === presetId
                ? null
                : state.selectedPresetByTool.brush,
            eraser:
              state.selectedPresetByTool.eraser === presetId
                ? null
                : state.selectedPresetByTool.eraser,
          },
        }));
      },
      restore: () => {
        useBrushLibraryStore.setState({
          presets: previousPresets,
          groups: previousGroups,
          selectedPresetByTool: previousSelection,
        });
      },
      commit: async () => {
        await deletePreset(presetId);
      },
      onCommitError: (err) => {
        pushToast(
          t('brushLibrary.toast.deleteFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
          { variant: 'error' }
        );
      },
    });
  };

  const handleClearWebCache = () => {
    setConfirmClearCacheOpen(true);
  };

  const handleConfirmClearWebCache = async () => {
    setConfirmClearCacheOpen(false);
    try {
      await clearWebBrushCache();
    } catch (err) {
      console.error('[BrushLibrary] clear web cache failed', err);
    }
  };

  const handleRenamePreset = () => {
    if (!selectedPreset) {
      return;
    }
    setPromptState({
      kind: 'rename-preset',
      id: selectedPreset.id,
      initialValue: selectedPreset.name,
    });
  };

  const handleMovePreset = () => {
    if (!selectedPreset) {
      return;
    }
    setPromptState({
      kind: 'move-preset',
      id: selectedPreset.id,
      initialValue: selectedPreset.group ?? '',
    });
  };

  const handleRenameGroup = (groupName: string) => {
    setPromptState({
      kind: 'rename-group',
      groupName,
      initialValue: groupName,
    });
  };

  const handleConfirmPrompt = async (nextValue: string) => {
    if (!promptState) return;
    try {
      if (promptState.kind === 'rename-preset') {
        if (nextValue !== promptState.initialValue) {
          await renamePreset(promptState.id, nextValue);
        }
      } else if (promptState.kind === 'move-preset') {
        await movePresetToGroup(promptState.id, nextValue);
      } else if (promptState.kind === 'rename-group') {
        if (nextValue !== promptState.groupName) {
          await renameGroup(promptState.groupName, nextValue);
          setCollapsedGroups((prev) => {
            if (!prev.has(promptState.groupName)) return prev;
            const next = new Set(prev);
            next.delete(promptState.groupName);
            next.add(nextValue);
            return next;
          });
        }
      }
      setPromptState(null);
    } catch (err) {
      console.error('[BrushLibrary] prompt action failed', err);
    }
  };

  const handleDeleteGroup = (groupName: string, presetTotal: number) => {
    const storeSnapshot = useBrushLibraryStore.getState();
    const previousPresets = storeSnapshot.presets;
    const previousGroups = storeSnapshot.groups;
    const previousSelection = { ...storeSnapshot.selectedPresetByTool };
    const previousCollapsed = new Set(collapsedGroups);
    const removedIds = new Set(
      previousPresets.filter((preset) => preset.group === groupName).map((preset) => preset.id)
    );

    scheduleDeferredUndoDelete({
      message: t('brushLibrary.toast.deletedGroup', { groupName, presetTotal }),
      undoLabel: t('common.undo'),
      applyOptimistic: () => {
        useBrushLibraryStore.setState((state) => ({
          presets: state.presets.filter((preset) => preset.group !== groupName),
          groups: state.groups.filter((group) => group.name !== groupName),
          selectedPresetByTool: {
            brush:
              state.selectedPresetByTool.brush && removedIds.has(state.selectedPresetByTool.brush)
                ? null
                : state.selectedPresetByTool.brush,
            eraser:
              state.selectedPresetByTool.eraser && removedIds.has(state.selectedPresetByTool.eraser)
                ? null
                : state.selectedPresetByTool.eraser,
          },
        }));
        setCollapsedGroups((prev) => {
          if (!prev.has(groupName)) return prev;
          const next = new Set(prev);
          next.delete(groupName);
          return next;
        });
      },
      restore: () => {
        useBrushLibraryStore.setState({
          presets: previousPresets,
          groups: previousGroups,
          selectedPresetByTool: previousSelection,
        });
        setCollapsedGroups(previousCollapsed);
      },
      commit: async () => {
        await deleteGroup(groupName);
      },
      onCommitError: (err) => {
        pushToast(
          t('brushLibrary.toast.deleteFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
          { variant: 'error' }
        );
      },
    });
  };

  const toggleGroupCollapsed = (groupName: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupName)) {
        next.delete(groupName);
      } else {
        next.add(groupName);
      }
      return next;
    });
  };

  const { backdropProps, dialogProps } = useModalDialog({
    isOpen,
    onClose,
    dismissOnEscape: promptState === null && !confirmClearCacheOpen,
    dismissOnBackdrop: promptState === null && !confirmClearCacheOpen,
    initialFocusRef: searchInputRef,
    dialogRef,
  });

  if (!isOpen) {
    return null;
  }

  const persistenceMessage = (() => {
    if (!persistenceNotice) {
      return null;
    }

    switch (persistenceNotice.status) {
      case 'restoring':
        return t('brushLibrary.web.notice.restoring');
      case 'origin-mismatch':
        return t('brushLibrary.web.notice.originMismatch');
      case 'restore-error':
        if (persistenceNotice.reason === 'schema-mismatch') {
          return t('brushLibrary.web.notice.schemaMismatch');
        }
        if (persistenceNotice.reason === 'open-failed') {
          return t('brushLibrary.web.notice.openFailed');
        }
        return t('brushLibrary.web.notice.restoreError');
      case 'persist-warning':
        if (persistenceNotice.reason === 'quota-exceeded') {
          return t('brushLibrary.web.notice.quotaExceeded');
        }
        if (persistenceNotice.reason === 'legacy-migration-warning') {
          return t('brushLibrary.web.notice.legacyMigrationFailed');
        }
        return t('brushLibrary.web.notice.persistWarning');
      default:
        return null;
    }
  })();

  const persistenceActionLabel = (() => {
    if (!persistenceNotice?.action) {
      return null;
    }
    return persistenceNotice.action === 'clear-web-cache'
      ? t('brushLibrary.web.action.clearCache')
      : t('brushLibrary.web.action.reimport');
  })();

  return (
    <div className="brush-library-overlay" role="presentation" {...backdropProps}>
      <div
        ref={dialogRef}
        className={`brush-library-panel mica-panel ${isDragOverAbr ? 'is-drag-over' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="brush-library-dialog-title"
        {...dialogProps}
        onClick={(event) => event.stopPropagation()}
        onDragOver={(event) => {
          event.preventDefault();
          if (!isDragOverAbr) setIsDragOverAbr(true);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setIsDragOverAbr(false);
        }}
        onDrop={(event) => void handleDropAbrFiles(event)}
      >
        {isDragOverAbr && (
          <div className="brush-library-drop-banner" aria-live="polite">
            <Upload size={16} />
            <span>{t('brushLibrary.dropHint')}</span>
          </div>
        )}
        <div className="mica-panel-header brush-library-header">
          <h2 id="brush-library-dialog-title">{t('brushLibrary.title')}</h2>
          <button
            type="button"
            className="brush-library-close-btn"
            onClick={onClose}
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={18} />
          </button>
        </div>

        <div className="brush-library-toolbar">
          <div className="brush-library-search">
            <Search size={14} />
            <input
              ref={searchInputRef}
              type="text"
              placeholder={t('brushLibrary.searchPlaceholder')}
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>

          <div className="brush-library-actions">
            <button className="brush-library-btn primary" onClick={handleImport}>
              <Upload size={14} />
              {t('brushLibrary.importAbr')}
            </button>
            {isWebRuntime && (
              <button className="brush-library-btn" onClick={handleClearWebCache}>
                <Trash2 size={14} />
                {t('brushLibrary.web.clearCache')}
              </button>
            )}
            <button
              className="brush-library-btn"
              onClick={handleDelete}
              disabled={!selectedPresetId}
              title={t('brushLibrary.deleteSelectedPreset')}
            >
              <Trash2 size={14} />
            </button>
            <button
              className="brush-library-btn"
              onClick={handleRenamePreset}
              disabled={!selectedPresetId}
              title={t('brushLibrary.renameSelectedPreset')}
            >
              <Edit2 size={14} />
            </button>
            <button
              className="brush-library-btn"
              onClick={handleMovePreset}
              disabled={!selectedPresetId}
              title={t('brushLibrary.moveSelectedPreset')}
            >
              <ArrowRightLeft size={14} />
            </button>
          </div>
        </div>

        {persistenceNotice && persistenceMessage && (
          <div
            className={`brush-library-notice brush-library-notice-${persistenceNotice.status}`}
            role="status"
          >
            <div className="brush-library-notice-copy">
              <strong>{persistenceMessage}</strong>
              {persistenceNotice.status !== 'restoring' && (
                <span>{t('brushLibrary.web.notice.lossReasons')}</span>
              )}
              {persistenceNotice.detail && persistenceNotice.status !== 'restoring' && (
                <span className="brush-library-notice-detail">{persistenceNotice.detail}</span>
              )}
            </div>
            <div className="brush-library-notice-actions">
              {persistenceActionLabel && (
                <button
                  className="brush-library-btn"
                  onClick={() => {
                    if (persistenceNotice.action === 'clear-web-cache') {
                      handleClearWebCache();
                      return;
                    }
                    void handleImport();
                  }}
                >
                  {persistenceActionLabel}
                </button>
              )}
              {persistenceNotice.status !== 'restoring' && (
                <button className="brush-library-notice-dismiss" onClick={clearPersistenceNotice}>
                  {t('brushLibrary.web.action.dismiss')}
                </button>
              )}
            </div>
          </div>
        )}

        {error && (
          <div className="brush-library-error" role="alert">
            <span>{error}</span>
            <div className="brush-library-error-actions">
              <button
                type="button"
                className="brush-library-error-retry"
                onClick={() => {
                  clearError();
                  void loadLibrary();
                }}
              >
                {t('common.retry')}
              </button>
              <button
                type="button"
                onClick={clearError}
                title={t('common.close')}
                aria-label={t('common.close')}
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <div
          className="brush-library-content"
          ref={contentScroll.containerRef}
          {...contentScroll.events}
        >
          {isLoading ? (
            <div className="brush-library-loading" aria-busy="true">
              <div className="brush-library-skeleton-grid" aria-hidden="true">
                {Array.from({ length: 8 }).map((_, idx) => (
                  <div key={idx} className="brush-library-skeleton-card" />
                ))}
              </div>
              <span>
                {persistenceStatus === 'restoring'
                  ? t('brushLibrary.web.loading.restore')
                  : t('brushLibrary.loading')}
              </span>
            </div>
          ) : groupedPresets.length === 0 ? (
            searchQuery.trim().length > 0 && presetCount > 0 ? (
              <div className="brush-library-empty">
                <Search size={40} strokeWidth={1.25} />
                <h3>{t('brushLibrary.noSearchResults', { query: searchQuery.trim() })}</h3>
                <button
                  type="button"
                  className="brush-library-btn"
                  onClick={() => setSearchQuery('')}
                >
                  {t('brushLibrary.clearSearch')}
                </button>
              </div>
            ) : (
              <div className="brush-library-empty">
                <FolderPlus size={48} strokeWidth={1} />
                <h3>{t('brushLibrary.noBrushes')}</h3>
                <p>{t('brushLibrary.importHint')}</p>
                <button className="brush-library-btn primary" onClick={handleImport}>
                  <Upload size={14} />
                  {t('brushLibrary.importBrushes')}
                </button>
              </div>
            )
          ) : (
            groupedPresets.map((group) => {
              const isVirtualGroup = group.presets.every((preset) => preset.group !== group.name);
              const isCollapsed = collapsedGroups.has(group.name);
              return (
                <div key={group.name} className="brush-group">
                  <div className="brush-group-header">
                    <div className="brush-group-header-main">
                      <span className="brush-group-name">{group.name}</span>
                      <span className="brush-group-count">{group.presets.length}</span>
                      <button
                        className="brush-group-icon-btn"
                        onClick={() => handleRenameGroup(group.name)}
                        disabled={isVirtualGroup}
                        title={
                          isVirtualGroup
                            ? t('brushLibrary.virtualGroupCannotRename')
                            : t('brushLibrary.renameGroup')
                        }
                        aria-label={t('brushLibrary.renameGroupAria', { groupName: group.name })}
                      >
                        <Edit2 size={12} />
                      </button>
                      <button
                        className="brush-group-icon-btn danger"
                        onClick={() => handleDeleteGroup(group.name, group.presets.length)}
                        disabled={isVirtualGroup}
                        title={
                          isVirtualGroup
                            ? t('brushLibrary.virtualGroupCannotDelete')
                            : t('brushLibrary.deleteGroup')
                        }
                        aria-label={t('brushLibrary.deleteGroupAria', { groupName: group.name })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                    <button
                      className="brush-group-toggle-btn"
                      onClick={() => toggleGroupCollapsed(group.name)}
                      title={
                        isCollapsed
                          ? t('brushLibrary.expandGroup')
                          : t('brushLibrary.collapseGroup')
                      }
                      aria-label={t('brushLibrary.toggleGroupAria', {
                        action: isCollapsed ? t('brushLibrary.expand') : t('brushLibrary.collapse'),
                        groupName: group.name,
                      })}
                    >
                      {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </button>
                  </div>

                  {!isCollapsed && (
                    <div className="brush-grid">
                      {group.presets.map((preset) => (
                        <button
                          key={preset.id}
                          className={`brush-grid-item ${selectedPresetId === preset.id ? 'selected' : ''}`}
                          onClick={() => {
                            applyPresetById(preset.id);
                          }}
                          title={preset.name}
                        >
                          <BrushPresetThumbnail
                            preset={preset}
                            size={48}
                            className="brush-grid-thumb"
                          />
                          <span className="brush-grid-name">{preset.name}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {isWebRuntime && (
          <div className="brush-library-web-hint">{t('brushLibrary.web.notice.lossReasons')}</div>
        )}

        <div className="brush-library-footer">
          <span>{t('brushLibrary.footer.presets', { count: presetCount })}</span>
          <span>{t('brushLibrary.footer.tips', { count: tipsCount })}</span>
        </div>
      </div>

      <InlinePromptModal
        isOpen={promptState !== null}
        title={
          promptState?.kind === 'move-preset'
            ? t('brushLibrary.moveSelectedPreset')
            : promptState?.kind === 'rename-group'
              ? t('brushLibrary.renameGroup')
              : t('brushLibrary.renameSelectedPreset')
        }
        label={
          promptState?.kind === 'move-preset'
            ? t('brushLibrary.prompt.targetGroup')
            : promptState?.kind === 'rename-group'
              ? t('brushLibrary.prompt.renameGroup')
              : t('brushLibrary.prompt.presetName')
        }
        initialValue={promptState?.initialValue ?? ''}
        suggestions={promptState?.kind === 'move-preset' ? existingGroupNames : undefined}
        onConfirm={handleConfirmPrompt}
        onCancel={() => setPromptState(null)}
      />

      <ConfirmUnsavedChangesDialog
        isOpen={confirmClearCacheOpen}
        title={t('brushLibrary.title')}
        message={t('brushLibrary.web.confirm.clearCache')}
        onCancel={() => setConfirmClearCacheOpen(false)}
        actions={[
          {
            label: t('brushLibrary.web.clearCache'),
            onClick: handleConfirmClearWebCache,
            tone: 'danger',
          },
        ]}
      />
    </div>
  );
}
