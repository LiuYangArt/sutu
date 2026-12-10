import { useEffect, useMemo, useRef, useState } from 'react';
import { confirm, getRuntimeAdapterKind } from '@/platform/adapter';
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
import './BrushLibraryPanel.css';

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
  const isWebRuntime = getRuntimeAdapterKind() === 'web';
  const presetCount = useBrushLibraryStore((state) => state.presets.length);
  const tipsCount = useBrushLibraryStore((state) => state.tips.length);
  const selectedPresetId = useSelectedPresetIdForCurrentTool();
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

  const confirmDelete = async (message: string): Promise<boolean> =>
    confirm(message, {
      title: t('brushLibrary.title'),
      kind: 'warning',
    });

  const confirmClearWebCache = async (): Promise<boolean> =>
    confirm(t('brushLibrary.web.confirm.clearCache'), {
      title: t('brushLibrary.title'),
      kind: 'warning',
    });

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

  const handleDelete = async () => {
    const presetId = selectedPresetId;
    if (!presetId) {
      return;
    }
    const confirmed = await confirmDelete(
      t('brushLibrary.confirm.deletePreset', {
        presetName: selectedPreset?.name ?? presetId,
      })
    );
    if (!confirmed) {
      return;
    }
    try {
      await deletePreset(presetId);
    } catch (err) {
      console.error('[BrushLibrary] delete failed', err);
    }
  };

  const handleClearWebCache = async () => {
    const confirmed = await confirmClearWebCache();
    if (!confirmed) {
      return;
    }
    try {
      await clearWebBrushCache();
    } catch (err) {
      console.error('[BrushLibrary] clear web cache failed', err);
    }
  };

  const handleRenamePreset = async () => {
    if (!selectedPreset) {
      return;
    }

    const newName = window.prompt(t('brushLibrary.prompt.presetName'), selectedPreset.name)?.trim();
    if (!newName || newName === selectedPreset.name) {
      return;
    }

    try {
      await renamePreset(selectedPreset.id, newName);
    } catch (err) {
      console.error('[BrushLibrary] rename preset failed', err);
    }
  };

  const handleMovePreset = async () => {
    if (!selectedPreset) {
      return;
    }

    const group = window
      .prompt(t('brushLibrary.prompt.targetGroup'), selectedPreset.group ?? '')
      ?.trim();
    if (!group) {
      return;
    }

    try {
      await movePresetToGroup(selectedPreset.id, group);
    } catch (err) {
      console.error('[BrushLibrary] move preset failed', err);
    }
  };

  const handleRenameGroup = async (groupName: string) => {
    const nextName = window.prompt(t('brushLibrary.prompt.renameGroup'), groupName)?.trim();
    if (!nextName || nextName === groupName) {
      return;
    }

    try {
      await renameGroup(groupName, nextName);
      setCollapsedGroups((prev) => {
        if (!prev.has(groupName)) {
          return prev;
        }

        const next = new Set(prev);
        next.delete(groupName);
        next.add(nextName);
        return next;
      });
    } catch (err) {
      console.error('[BrushLibrary] rename group failed', err);
    }
  };

  const handleDeleteGroup = async (groupName: string, presetTotal: number) => {
    const confirmed = await confirmDelete(
      t('brushLibrary.confirm.deleteGroup', { groupName, presetTotal })
    );
    if (!confirmed) {
      return;
    }

    try {
      await deleteGroup(groupName);
      setCollapsedGroups((prev) => {
        if (!prev.has(groupName)) {
          return prev;
        }

        const next = new Set(prev);
        next.delete(groupName);
        return next;
      });
    } catch (err) {
      console.error('[BrushLibrary] delete group failed', err);
    }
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
        className="brush-library-panel mica-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="brush-library-dialog-title"
        {...dialogProps}
        onClick={(event) => event.stopPropagation()}
      >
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
              <button className="brush-library-btn" onClick={() => void handleClearWebCache()}>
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
                      void handleClearWebCache();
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
          <div className="brush-library-error">
            <span>{error}</span>
            <button onClick={clearError}>x</button>
          </div>
        )}

        <div
          className="brush-library-content"
          ref={contentScroll.containerRef}
          {...contentScroll.events}
        >
          {isLoading ? (
            <div className="brush-library-loading">
              {persistenceStatus === 'restoring'
                ? t('brushLibrary.web.loading.restore')
                : t('brushLibrary.loading')}
            </div>
          ) : groupedPresets.length === 0 ? (
            <div className="brush-library-empty">
              <FolderPlus size={48} strokeWidth={1} />
              <h3>{t('brushLibrary.noBrushes')}</h3>
              <p>{t('brushLibrary.importHint')}</p>
              <button className="brush-library-btn primary" onClick={handleImport}>
                <Upload size={14} />
                {t('brushLibrary.importBrushes')}
              </button>
            </div>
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
                        onClick={() => {
                          void handleRenameGroup(group.name);
                        }}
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
                        onClick={() => {
                          void handleDeleteGroup(group.name, group.presets.length);
                        }}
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
    </div>
  );
}
