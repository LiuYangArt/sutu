import { useState, useRef, useEffect } from 'react';
import {
  Undo2,
  Redo2,
  ZoomIn,
  ZoomOut,
  Menu,
  Settings,
  LayoutGrid,
  Save,
  FolderOpen,
  FilePlus,
  LogOut,
  Info,
  ChevronRight,
  Paintbrush,
  Grid3x3,
  ImageUpscale,
  Share,
  Banana,
  CornerUpLeft,
  Globe2,
} from 'lucide-react';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';
import { useHistoryStore } from '@/stores/history';
import { usePanelStore } from '@/stores/panel';
import { useSettingsStore } from '@/stores/settings';
import { useFileStore } from '@/stores/file';
import { useArtboardStore } from '@/stores/artboard';
import { useDocumentStore } from '@/stores/document';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { useShortcutLabel } from '@/shortcuts/store';
import { isTauriRuntime } from '@/platform/runtime';
import type { CheckpointMenuSummary } from './WorkspaceCheckpointSubmenu';
import { GradientToolIcon } from '@/components/common/GradientToolIcon';
import { BrushToolbar } from './BrushToolbar';
import { FanBrushToolbar } from './FanBrushToolbar';
import { GradientToolbar } from './GradientToolbar';
import { EyedropperToolbar } from './EyedropperToolbar';
import { SelectionToolbar } from './SelectionToolbar';
import { TextureLassoToolbar } from './TextureLassoToolbar';
import { ZoomToolOptions } from './ZoomToolOptions';
import { TransformToolbar } from './TransformToolbar';
import { WorkspaceCheckpointSubmenu } from './WorkspaceCheckpointSubmenu';
import './Toolbar.css';

/** Common icon props for toolbar icons */
const ICON_PROPS = { size: 18, strokeWidth: 1.5 } as const;
const SKYSPHERE_ASPECT_WIDTH = 2;
type AppMenuSubmenu = 'none' | 'openRecent' | 'restoreCheckpoint' | 'panels';

function getFileNameFromPath(path: string): string {
  const fileName = path.split(/[\\/]/).pop()?.trim();
  return fileName && fileName.length > 0 ? fileName : path;
}

/** App Menu component */
export function AppMenu(): JSX.Element {
  const { t, currentLocale } = useI18n();
  const [isOpen, setIsOpen] = useState(false);
  const [activeSubmenu, setActiveSubmenu] = useState<AppMenuSubmenu>('none');
  const [workspaceCheckpoints, setWorkspaceCheckpoints] = useState<CheckpointMenuSummary[]>([]);
  const [workspaceCheckpointLoading, setWorkspaceCheckpointLoading] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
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
  const shortcutNew = useShortcutLabel('file.new', 'Ctrl+N');
  const shortcutNewArtboard = useShortcutLabel('file.newArtboard', 'Ctrl+Alt+N');
  const shortcutOpen = useShortcutLabel('file.open', 'Ctrl+O');
  const shortcutSave = useShortcutLabel('file.save', 'Ctrl+S');
  const shortcutSaveAs = useShortcutLabel('file.saveAs', 'Ctrl+Shift+S');
  const shortcutQuickExport = useShortcutLabel('file.quickExport', 'Ctrl+Shift+E');
  const shortcutSettings = useShortcutLabel('settings.toggle', 'Ctrl+Alt+Shift+U');
  const shortcutBrushPanel = useShortcutLabel('panel.brushSettings.toggle', 'F5');
  const shortcutHistoryPanel = useShortcutLabel('panel.history.toggle', 'Ctrl+Shift+H');
  const shortcutPatternLibrary = useShortcutLabel('panel.patternLibrary.toggle', 'F6');
  const shortcutBrushLibrary = useShortcutLabel('panel.brushLibrary.toggle', 'Ctrl+F5');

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
      <button className="menu-btn" onClick={handleToggleMenu} title={t('toolbar.menu.title')}>
        <Menu size={20} strokeWidth={1.5} />
      </button>

      {isOpen && (
        <div className="menu-dropdown">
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

          <button className="menu-item" onClick={handleOpenSettings}>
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
                <button className="menu-item" onClick={handleToggleBrushPanel}>
                  <Paintbrush size={14} />
                  <span>{t('toolbar.menu.panels.brushSettings')}</span>
                  <span className="shortcut">{shortcutBrushPanel}</span>
                </button>
                <button className="menu-item" onClick={handleToggleGradientPanel}>
                  <GradientToolIcon size={14} strokeWidth={1.5} />
                  <span>{t('toolbar.menu.panels.gradientEditor')}</span>
                </button>
                <button className="menu-item" onClick={handleToggleHistoryPanel}>
                  <Undo2 size={14} />
                  <span>{t('toolbar.menu.panels.history')}</span>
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

export function Toolbar(): JSX.Element {
  const { t } = useI18n();
  const currentTool = useToolStore((s) => s.currentTool);
  const openPanel = usePanelStore((s) => s.openPanel);
  const linkedSession = useArtboardStore((s) => s.linkedSession);
  const returnToBoard = useArtboardStore((s) => s.returnToBoard);
  const documentWidth = useDocumentStore((s) => s.width);
  const documentHeight = useDocumentStore((s) => s.height);
  const documentKind = useDocumentStore((s) => s.metadata.documentKind);
  const setDocumentKind = useDocumentStore((s) => s.setDocumentKind);
  const pushToast = useToastStore((s) => s.pushToast);

  const {
    scale,
    zoomIn,
    zoomOut,
    resetZoom,
    skysphereViewMode,
    setSkysphereViewMode,
    toggleSkysphereViewMode,
  } = useViewportStore();

  const { canUndo, canRedo } = useHistoryStore();
  const quickExportShortcut = useShortcutLabel('file.quickExport', 'Ctrl+Shift+E');

  const zoomPercent = Math.round(scale * 100);

  const handleUndo = () => {
    const win = window as Window & { __canvasUndo?: () => void };
    win.__canvasUndo?.();
  };

  const handleRedo = () => {
    const win = window as Window & { __canvasRedo?: () => void };
    win.__canvasRedo?.();
  };

  const handleOpenCanvasSizePanel = () => {
    const win = window as Window & { __openCanvasSizePanel?: () => void };
    win.__openCanvasSizePanel?.();
  };

  const handleOpenQuickExportPanel = () => {
    const win = window as Window & { __openQuickExportPanel?: () => void };
    win.__openQuickExportPanel?.();
  };

  const handleOpenAiGeneratorPanel = () => {
    openPanel('ai-generator-panel');
  };

  const handleEnterSkysphereMode = () => {
    if (documentWidth !== documentHeight * SKYSPHERE_ASPECT_WIDTH) {
      pushToast(t('toolbar.skysphereEnter.requires2to1'), { variant: 'error' });
      return;
    }
    setDocumentKind('skysphere');
    setSkysphereViewMode('sphere');
  };

  return (
    <header className="toolbar">
      <AppMenu />

      <div className="toolbar-divider" />

      <div className="toolbar-section tool-options">
        {(currentTool === 'brush' || currentTool === 'eraser') && <BrushToolbar />}
        {currentTool === 'fan-brush' && <FanBrushToolbar />}
        {currentTool === 'gradient' && <GradientToolbar />}
        {currentTool === 'eyedropper' && <EyedropperToolbar />}
        {(currentTool === 'select' || currentTool === 'lasso') && <SelectionToolbar />}
        {currentTool === 'texture-lasso' && <TextureLassoToolbar />}
        {(currentTool === 'zoom' || currentTool === 'move') && <ZoomToolOptions />}
        {currentTool === 'transform' && <TransformToolbar />}
      </div>

      <div className="toolbar-spacer" />

      <div className="toolbar-section canvas-actions">
        {linkedSession ? (
          <button onClick={() => void returnToBoard()} title={t('artboard.returnToBoard')}>
            <CornerUpLeft {...ICON_PROPS} />
          </button>
        ) : null}
        <button onClick={handleOpenCanvasSizePanel} title={t('toolbar.canvasSize')}>
          <ImageUpscale {...ICON_PROPS} />
        </button>
        <button
          onClick={handleOpenQuickExportPanel}
          title={t('toolbar.quickExportShortcutTitle', { shortcut: quickExportShortcut })}
        >
          <Share {...ICON_PROPS} />
        </button>
        {documentKind === 'skysphere' ? (
          <button
            className={skysphereViewMode === 'sphere' ? 'active' : ''}
            onClick={toggleSkysphereViewMode}
            title={t(
              skysphereViewMode === 'sphere'
                ? 'toolbar.skyspherePreview.plane'
                : 'toolbar.skyspherePreview.sphere'
            )}
            aria-label={t('toolbar.skyspherePreview.toggle')}
            aria-pressed={skysphereViewMode === 'sphere'}
          >
            <Globe2 {...ICON_PROPS} />
          </button>
        ) : (
          <button
            onClick={handleEnterSkysphereMode}
            title={t('toolbar.skysphereEnter.title')}
            aria-label={t('toolbar.skysphereEnter.title')}
          >
            <Globe2 {...ICON_PROPS} />
          </button>
        )}
        <button onClick={handleOpenAiGeneratorPanel} title={t('toolbar.aiGenerator')}>
          <Banana {...ICON_PROPS} />
        </button>
      </div>

      <div className="toolbar-divider" />

      <div className="toolbar-section zoom-controls">
        <button onClick={() => zoomOut()} title={t('toolbar.zoomOut')}>
          <ZoomOut {...ICON_PROPS} />
        </button>
        <button className="zoom-level" onClick={resetZoom} title={t('toolbar.resetZoom')}>
          {zoomPercent}%
        </button>
        <button onClick={() => zoomIn()} title={t('toolbar.zoomIn')}>
          <ZoomIn {...ICON_PROPS} />
        </button>
      </div>

      <div className="toolbar-divider" />

      <div className="toolbar-section history-actions">
        <button
          data-testid="undo-btn"
          disabled={!canUndo()}
          onClick={handleUndo}
          title={t('toolbar.undo')}
        >
          <Undo2 {...ICON_PROPS} />
        </button>
        <button
          data-testid="redo-btn"
          disabled={!canRedo()}
          onClick={handleRedo}
          title={t('toolbar.redo')}
        >
          <Redo2 {...ICON_PROPS} />
        </button>
      </div>
    </header>
  );
}
