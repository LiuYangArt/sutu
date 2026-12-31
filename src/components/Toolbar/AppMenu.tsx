import { ProofMenu } from './ProofMenu';
import { listDrafts, deleteDraft } from '@/stores/switchDrafts';
import { useToastStore } from '@/stores/toast';
import { parkedDocument } from '@/stores/parkedDocument';
import { useState, useRef, useEffect, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Undo2,
  Menu,
  Settings,
  LayoutGrid,
  Save,
  FolderOpen,
  FilePlus,
  LogOut,
  Info,
  ChevronRight,
  Check,
  Paintbrush,
  Grid3x3,
  Share,
  Terminal,
} from 'lucide-react';
import { usePanelStore } from '@/stores/panel';
import { useSettingsStore } from '@/stores/settings';
import { useFileStore } from '@/stores/file';
import { useArtboardStore } from '@/stores/artboard';
import { useDocumentStore } from '@/stores/document';
import { useI18n } from '@/i18n';
import { useShortcutLabel, useShortcutStore } from '@/shortcuts/store';
import { isTauriRuntime } from '@/platform/runtime';
import type { CheckpointMenuSummary } from './WorkspaceCheckpointSubmenu';
import { GradientToolIcon } from '@/components/common/GradientToolIcon';
import { WorkspaceCheckpointSubmenu } from './WorkspaceCheckpointSubmenu';
import './AppMenu.css';

type AppMenuSubmenu = 'none' | 'openRecent' | 'restoreCheckpoint' | 'panels';

function getFileNameFromPath(path: string): string {
  const fileName = path.split(/[\\/]/).pop()?.trim();
  return fileName && fileName.length > 0 ? fileName : path;
}

/** App Menu component */
export function AppMenu(): JSX.Element {
  const { t, currentLocale } = useI18n();
  const [drafts, setDrafts] = useState<Awaited<ReturnType<typeof listDrafts>>>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<AppMenuSubmenu>('none');
  const [workspaceCheckpoints, setWorkspaceCheckpoints] = useState<CheckpointMenuSummary[]>([]);
  const [workspaceCheckpointLoading, setWorkspaceCheckpointLoading] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const isDesktopRuntime = isTauriRuntime();

  // Floating panels shown in menu.
  const brushPanel = usePanelStore((s) => s.panels['brush-panel']);
  const gradientPanel = usePanelStore((s) => s.panels['gradient-panel']);
  const historyPanel = usePanelStore((s) => s.panels['history-panel']);
  const openPanel = usePanelStore((s) => s.openPanel);
  const closePanel = usePanelStore((s) => s.closePanel);

  // Settings
  const openSettings = useSettingsStore((s) => s.openSettings);
  const setSettingsTab = useSettingsStore((s) => s.setActiveTab);
  const recentFiles = useSettingsStore((s) => s.general.recentFiles);
  const appMode = useArtboardStore((s) => s.appMode);
  const createNewArtboard = useArtboardStore((s) => s.createNewArtboard);
  const currentBoard = useArtboardStore((s) => s.currentBoard);
  const currentBoardPath = useArtboardStore((s) => s.currentBoardPath);
  const saveCurrentBoard = useArtboardStore((s) => s.saveCurrentBoard);
  const listCurrentBoardCheckpoints = useArtboardStore((s) => s.listCurrentBoardCheckpoints);
  const restoreCurrentBoardCheckpoint = useArtboardStore((s) => s.restoreCurrentBoardCheckpoint);
  const isArtboardSaving = useArtboardStore((s) => s.isSaving);

  // File operations
  const fileSave = useFileStore((s) => s.save);
  const fileOpen = useFileStore((s) => s.open);
  const fileOpenPath = useFileStore((s) => s.openPath);
  const listWorkspaceCheckpoints = useFileStore((s) => s.listDesktopWorkspaceCheckpoints);
  const openWorkspaceCheckpoint = useFileStore((s) => s.openDesktopWorkspaceCheckpoint);
  const isSaving = useFileStore((s) => s.isSaving);
  const isLoading = useFileStore((s) => s.isLoading);
  const isDirty = useDocumentStore((s) => s.isDirty);
  const filePath = useDocumentStore((s) => s.filePath);
  const showUnsavedIndicator = appMode === 'artboard-browse' ? false : isDirty || !filePath;
  const isArtboardBrowseMode = appMode === 'artboard-browse';
  const isEditingArtboardCanvas = appMode === 'artboard-inline-edit' && currentBoard !== null;
  const isAnySavePending = isSaving || isArtboardSaving;
  const shortcutNew = useShortcutLabel('file.new');
  const shortcutNewArtboard = useShortcutLabel('file.newArtboard');
  const shortcutOpen = useShortcutLabel('file.open');
  const shortcutSave = useShortcutLabel('file.save');
  const shortcutSaveAs = useShortcutLabel('file.saveAs');
  const shortcutQuickExport = useShortcutLabel('file.quickExport');
  const shortcutSettings = useShortcutLabel('settings.toggle');
  const shortcutBrushPanel = useShortcutLabel('panel.brushSettings.toggle');
  const shortcutHistoryPanel = useShortcutLabel('panel.history.toggle');
  const shortcutPatternLibrary = useShortcutLabel('panel.patternLibrary.toggle');
  const shortcutBrushLibrary = useShortcutLabel('panel.brushLibrary.toggle');
  const shortcutCommandPalette = useShortcutLabel('palette.open');
  const setPaletteOpen = useShortcutStore((s) => s.setPaletteOpen);

  // Close menu when clicking outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setActiveSubmenu('none');
      }
    }
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isDesktopRuntime || typeof indexedDB === 'undefined') return;
    let current = true;
    void listDrafts()
      .then((rows) => {
        if (current) setDrafts(rows);
      })
      .catch(() => {
        if (current)
          useToastStore
            .getState()
            .pushToast(t('toolbar.menu.draftReadFailed'), { variant: 'error' });
      });
    return () => {
      current = false;
    };
  }, [isOpen, isDesktopRuntime, t]);
  const handleToggleBrushPanel = () => {
    if (brushPanel?.isOpen) {
      closePanel('brush-panel');
    } else {
      openPanel('brush-panel');
    }
  };

  const handleToggleGradientPanel = () => {
    if (gradientPanel?.isOpen) {
      closePanel('gradient-panel');
    } else {
      openPanel('gradient-panel');
    }
  };

  const handleToggleHistoryPanel = () => {
    if (historyPanel?.isOpen) {
      closePanel('history-panel');
    } else {
      openPanel('history-panel');
    }
  };

  const handleOpenSettings = () => {
    setIsOpen(false);
    openSettings();
  };

  const handleOpenAbout = () => {
    setIsOpen(false);
    setActiveSubmenu('none');
    setSettingsTab('about');
    openSettings();
  };

  const handleOpen = async () => {
    setIsOpen(false);
    await fileOpen();
  };

  const handleOpenRecentPath = async (path: string) => {
    setIsOpen(false);
    setActiveSubmenu('none');
    await fileOpenPath(path, {
      rememberAsLastSaved: true,
      clearUnsavedTemp: true,
    });
  };

  const shouldUseSutuCheckpoints =
    isDesktopRuntime &&
    typeof currentBoardPath === 'string' &&
    currentBoardPath.toLowerCase().endsWith('.sutu');

  const handleOpenCheckpointSubmenu = async () => {
    setActiveSubmenu('restoreCheckpoint');
    if (!isDesktopRuntime) {
      setWorkspaceCheckpoints([]);
      return;
    }
    setWorkspaceCheckpointLoading(true);
    try {
      const checkpoints = shouldUseSutuCheckpoints
        ? await listCurrentBoardCheckpoints()
        : await listWorkspaceCheckpoints();
      setWorkspaceCheckpoints(checkpoints);
    } finally {
      setWorkspaceCheckpointLoading(false);
    }
  };

  const handleOpenWorkspaceCheckpoint = async (checkpointId: string) => {
    setIsOpen(false);
    setActiveSubmenu('none');
    if (shouldUseSutuCheckpoints) {
      await restoreCurrentBoardCheckpoint(checkpointId);
      return;
    }
    await openWorkspaceCheckpoint(checkpointId);
  };

  function handleNew(): void {
    setIsOpen(false);
    setActiveSubmenu('none');
    const win = window as Window & { __requestNewFile?: () => void };
    win.__requestNewFile?.();
  }

  const handleNewArtboard = async () => {
    setIsOpen(false);
    setActiveSubmenu('none');
    await createNewArtboard();
  };

  const handleSave = async () => {
    setIsOpen(false);
    await fileSave(false);
  };

  const handleSaveAs = async () => {
    setIsOpen(false);
    await fileSave(true);
  };

  const handleSaveArtboardWorkspace = async (saveAs: boolean) => {
    setIsOpen(false);
    await saveCurrentBoard(saveAs, 'all', 'explicit');
  };

  const handleOpenQuickExport = () => {
    setIsOpen(false);
    const win = window as Window & { __openQuickExportPanel?: () => void };
    win.__openQuickExportPanel?.();
  };

  const handleOpenCommandPalette = () => {
    setIsOpen(false);
    setActiveSubmenu('none');
    setPaletteOpen(true);
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (activeSubmenu !== 'none') {
        setActiveSubmenu('none');
        return;
      }
      setIsOpen(false);
      menuButtonRef.current?.focus();
      return;
    }

    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }

    const container = dropdownRef.current;
    if (!container) return;
    const focusableItems = Array.from(
      container.querySelectorAll<HTMLButtonElement>(':scope > button.menu-item:not(:disabled)')
    );
    if (focusableItems.length === 0) return;

    event.preventDefault();
    const currentIndex = focusableItems.findIndex((item) => item === document.activeElement);
    if (event.key === 'Home') {
      focusableItems[0]?.focus();
      return;
    }
    if (event.key === 'End') {
      focusableItems[focusableItems.length - 1]?.focus();
      return;
    }
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex =
      currentIndex < 0
        ? delta > 0
          ? 0
          : focusableItems.length - 1
        : (currentIndex + delta + focusableItems.length) % focusableItems.length;
    focusableItems[nextIndex]?.focus();
  };

  const handleToggleMenu = () => {
    setActiveSubmenu('none');
    setIsOpen((prev) => !prev);
  };

  function handleExit(): void {
    setIsOpen(false);
    const win = window as Window & { __requestAppExit?: () => void };
    win.__requestAppExit?.();
  }

  return (
    <div className="app-menu" ref={menuRef}>
      <button
        ref={menuButtonRef}
        type="button"
        className="menu-btn"
        onClick={handleToggleMenu}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={t('toolbar.menu.title')}
        aria-label={showUnsavedIndicator ? t('toolbar.menu.titleUnsaved') : t('toolbar.menu.title')}
      >
        <Menu size={20} strokeWidth={1.5} />
        {showUnsavedIndicator && (
          <span
            className="menu-unsaved-dot"
            title={t('toolbar.menu.titleUnsaved')}
            aria-hidden="true"
          />
        )}
      </button>

      {isOpen && (
        <div ref={dropdownRef} className="menu-dropdown" role="menu" onKeyDown={handleMenuKeyDown}>
          <button className="menu-item" onClick={handleNew}>
            <FilePlus size={16} />
            <span>{t('toolbar.menu.new')}</span>
            <span className="shortcut">{shortcutNew}</span>
          </button>

          <button className="menu-item" onClick={() => void handleNewArtboard()}>
            <LayoutGrid size={16} />
            <span>{t('toolbar.menu.newArtboard')}</span>
            <span className="shortcut">{shortcutNewArtboard}</span>
          </button>

          <button className="menu-item" onClick={handleOpen} disabled={isLoading}>
            <FolderOpen size={16} />
            <span>{t('toolbar.menu.open')}</span>
            <span className="shortcut">{shortcutOpen}</span>
          </button>
          {isDesktopRuntime &&
            appMode === 'canvas-edit' &&
            drafts.map((row) => (
              <div key={row.id} style={{ display: 'flex' }}>
                <button
                  type="button"
                  className="menu-item"
                  data-id={row.id}
                  data-testid="open-switch-draft"
                  disabled={isLoading || isSaving}
                  onClick={async () => {
                    setIsOpen(false);
                    try {
                      if (await useFileStore.getState().openSwitchDraft(row.id)) return;
                    } catch {
                      /* show read failure below */
                    }
                    useToastStore
                      .getState()
                      .pushToast(t('toolbar.menu.draftReadFailed'), { variant: 'error' });
                  }}
                >
                  <FolderOpen size={16} />
                  {t('toolbar.menu.draft')} {row.name} {new Date(row.time).toLocaleString()}
                </button>
                <button
                  type="button"
                  disabled={isLoading || isSaving}
                  aria-label={t('toolbar.menu.removeDraft')}
                  onClick={async () => {
                    if (!window.confirm(t('toolbar.menu.removeDraft'))) return;
                    try {
                      await deleteDraft(row.id);
                      setDrafts((rows) => rows.filter((r) => r.id !== row.id));
                    } catch {
                      useToastStore
                        .getState()
                        .pushToast(t('toolbar.menu.draftReadFailed'), { variant: 'error' });
                    }
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          {isDesktopRuntime && appMode === 'canvas-edit' && parkedDocument() && (
            <button
              type="button"
              className="menu-item"
              data-testid="open-previous-copy"
              disabled={isLoading || isSaving || isDirty}
              onClick={() => {
                setIsOpen(false);
                void useFileStore.getState().openPreviousCopy();
              }}
            >
              <FolderOpen size={16} />
              <span>{t('toolbar.menu.openPreviousCopy')}</span>
            </button>
          )}

          <div
            className="menu-item has-submenu"
            onMouseEnter={() => setActiveSubmenu('openRecent')}
            onMouseLeave={() => setActiveSubmenu('none')}
          >
            <FolderOpen size={16} />
            <span>{t('toolbar.menu.openRecent')}</span>
            <ChevronRight size={14} className="submenu-arrow" />

            {activeSubmenu === 'openRecent' && (
              <div className="submenu">
                {recentFiles.length === 0 ? (
                  <div className="menu-item submenu-empty">{t('toolbar.menu.noRecentFiles')}</div>
                ) : (
                  recentFiles.map((path) => (
                    <button
                      key={path}
                      className="menu-item recent-file-item"
                      onClick={() => void handleOpenRecentPath(path)}
                      disabled={isLoading}
                      title={path}
                    >
                      <FolderOpen size={14} />
                      <span className="recent-file-label">{getFileNameFromPath(path)}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {isDesktopRuntime ? (
            <WorkspaceCheckpointSubmenu
              checkpoints={workspaceCheckpoints}
              autosaveLabel={t('toolbar.menu.checkpointAutosave')}
              currentLabel={t('toolbar.menu.checkpointCurrent')}
              currentLocale={currentLocale}
              emptyLabel={t('toolbar.menu.noCheckpoints')}
              isLoading={isLoading}
              isMenuLoading={workspaceCheckpointLoading}
              isOpen={activeSubmenu === 'restoreCheckpoint'}
              lastSavedLabel={t('toolbar.menu.checkpointLastSaved')}
              loadingLabel={t('toolbar.menu.loadingCheckpoints')}
              menuLabel={t('toolbar.menu.restoreCheckpoint')}
              onClose={() => setActiveSubmenu('none')}
              onOpen={() => void handleOpenCheckpointSubmenu()}
              onRestore={(checkpointId) => void handleOpenWorkspaceCheckpoint(checkpointId)}
              savedLabel={t('toolbar.menu.checkpointSaved')}
              untitledLabel={t('toolbar.menu.checkpointUntitled')}
            />
          ) : null}

          <button className="menu-item" onClick={handleSave} disabled={isAnySavePending}>
            <Save size={16} />
            <span>
              {t(isArtboardBrowseMode ? 'toolbar.menu.saveArtboardWorkspace' : 'toolbar.menu.save')}
              {showUnsavedIndicator ? ' *' : ''}
            </span>
            <span className="shortcut">{shortcutSave}</span>
          </button>

          <button className="menu-item" onClick={handleSaveAs} disabled={isAnySavePending}>
            <Save size={16} />
            <span>
              {t(
                isArtboardBrowseMode
                  ? 'toolbar.menu.saveArtboardWorkspaceAs'
                  : 'toolbar.menu.saveAs'
              )}
            </span>
            <span className="shortcut">{shortcutSaveAs}</span>
          </button>

          {isEditingArtboardCanvas ? (
            <>
              <button
                className="menu-item"
                onClick={() => void handleSaveArtboardWorkspace(false)}
                disabled={isAnySavePending}
              >
                <LayoutGrid size={16} />
                <span>{t('toolbar.menu.saveArtboardWorkspace')}</span>
              </button>
              <button
                className="menu-item"
                onClick={() => void handleSaveArtboardWorkspace(true)}
                disabled={isAnySavePending}
              >
                <LayoutGrid size={16} />
                <span>{t('toolbar.menu.saveArtboardWorkspaceAs')}</span>
              </button>
            </>
          ) : null}

          <button className="menu-item" onClick={handleOpenQuickExport}>
            <Share size={16} />
            <span>{t('toolbar.menu.export')}</span>
            <span className="shortcut">{shortcutQuickExport}</span>
          </button>

          <div className="menu-divider" />

          <button type="button" className="menu-item" onClick={handleOpenCommandPalette}>
            <Terminal size={16} />
            <span>{t('commands.palette.open')}</span>
            <span className="shortcut">{shortcutCommandPalette}</span>
          </button>

          <ProofMenu close={() => setIsOpen(false)} />
          <button type="button" className="menu-item" onClick={handleOpenSettings}>
            <Settings size={16} />
            <span>{t('toolbar.menu.settings')}</span>
            <span className="shortcut">{shortcutSettings}</span>
          </button>

          <div
            className="menu-item has-submenu"
            onMouseEnter={() => setActiveSubmenu('panels')}
            onMouseLeave={() => setActiveSubmenu('none')}
          >
            <LayoutGrid size={16} />
            <span>{t('toolbar.menu.panels')}</span>
            <ChevronRight size={14} className="submenu-arrow" />

            {activeSubmenu === 'panels' && (
              <div className="submenu">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(brushPanel?.isOpen)}
                  className={`menu-item ${brushPanel?.isOpen ? 'active' : ''}`}
                  onClick={handleToggleBrushPanel}
                >
                  <Paintbrush size={14} />
                  <span>{t('toolbar.menu.panels.brushSettings')}</span>
                  {brushPanel?.isOpen && <Check size={12} className="menu-item-check" />}
                  <span className="shortcut">{shortcutBrushPanel}</span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(gradientPanel?.isOpen)}
                  className={`menu-item ${gradientPanel?.isOpen ? 'active' : ''}`}
                  onClick={handleToggleGradientPanel}
                >
                  <GradientToolIcon size={14} strokeWidth={1.5} />
                  <span>{t('toolbar.menu.panels.gradientEditor')}</span>
                  {gradientPanel?.isOpen && <Check size={12} className="menu-item-check" />}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(historyPanel?.isOpen)}
                  className={`menu-item ${historyPanel?.isOpen ? 'active' : ''}`}
                  onClick={handleToggleHistoryPanel}
                >
                  <Undo2 size={14} />
                  <span>{t('toolbar.menu.panels.history')}</span>
                  {historyPanel?.isOpen && <Check size={12} className="menu-item-check" />}
                  <span className="shortcut">{shortcutHistoryPanel}</span>
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    const win = window as Window & { __openPatternLibrary?: () => void };
                    win.__openPatternLibrary?.();
                    setIsOpen(false);
                  }}
                >
                  <Grid3x3 size={14} />
                  <span>{t('toolbar.menu.panels.patternLibrary')}</span>
                  <span className="shortcut">{shortcutPatternLibrary}</span>
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    const win = window as Window & { __openBrushLibrary?: () => void };
                    win.__openBrushLibrary?.();
                    setIsOpen(false);
                  }}
                >
                  <Paintbrush size={14} />
                  <span>{t('toolbar.menu.panels.brushLibrary')}</span>
                  <span className="shortcut">{shortcutBrushLibrary}</span>
                </button>
              </div>
            )}
          </div>

          <button className="menu-item" onClick={handleOpenAbout}>
            <Info size={16} />
            <span>{t('toolbar.menu.about')}</span>
          </button>

          <div className="menu-divider" />

          <button className="menu-item" onClick={handleExit}>
            <LogOut size={16} />
            <span>{t('toolbar.menu.exit')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
