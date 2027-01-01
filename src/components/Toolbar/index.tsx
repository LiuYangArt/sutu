import { ToolbarGroup, IconButton } from '../../../packages/ui-kit';
import { runCanvasHistory } from '@/commands/canvasHistory';
import {
  Undo2,
  Redo2,
  ZoomIn,
  ZoomOut,
  ImageUpscale,
  Share,
  Sparkles,
  CornerUpLeft,
  Globe2,
} from 'lucide-react';
import { isToneTool } from '@/utils/toneStroke';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';
import { useHistoryStore } from '@/stores/history';
import { usePanelStore } from '@/stores/panel';
import { useArtboardStore } from '@/stores/artboard';
import { useDocumentStore } from '@/stores/document';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { useShortcutLabel } from '@/shortcuts/store';
import { formatHistoryEntryLabel } from '@/components/HistoryPanel/historyTimeline';
import { AppMenu } from './AppMenu';
import { BrushToolbar } from './BrushToolbar';
import { FanBrushToolbar } from './FanBrushToolbar';
import { GradientToolbar } from './GradientToolbar';
import { EyedropperToolbar } from './EyedropperToolbar';
import { SelectionToolbar } from './SelectionToolbar';
import { TextureLassoToolbar } from './TextureLassoToolbar';
import { ZoomToolOptions } from './ZoomToolOptions';
import { TransformToolbar } from './TransformToolbar';
import './ToolbarChrome.css';
import './Toolbar.css';

export { AppMenu };

/** Common icon props for toolbar icons */
const ICON_PROPS = { size: 18, strokeWidth: 1.5 } as const;
const SKYSPHERE_ASPECT_WIDTH = 2;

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

  const { canUndo, canRedo, undoStack, redoStack } = useHistoryStore();
  const quickExportShortcut = useShortcutLabel('file.quickExport');
  const undoShortcut = useShortcutLabel('edit.undo');
  const redoShortcut = useShortcutLabel('edit.redo');

  const topUndoEntry = undoStack[undoStack.length - 1];
  const topRedoEntry = redoStack[redoStack.length - 1];
  const undoTitleBase = topUndoEntry
    ? t('toolbar.undoAction', { action: formatHistoryEntryLabel(topUndoEntry) })
    : t('toolbar.undo');
  const redoTitleBase = topRedoEntry
    ? t('toolbar.redoAction', { action: formatHistoryEntryLabel(topRedoEntry) })
    : t('toolbar.redo');
  const undoTitle = undoShortcut ? `${undoTitleBase} (${undoShortcut})` : undoTitleBase;
  const redoTitle = redoShortcut ? `${redoTitleBase} (${redoShortcut})` : redoTitleBase;

  const zoomPercent = Math.round(scale * 100);

  const handleUndo = () => {
    runCanvasHistory('undo');
  };

  const handleRedo = () => {
    runCanvasHistory('redo');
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
      const targetHeight = Math.max(1, documentHeight);
      const targetWidth = targetHeight * SKYSPHERE_ASPECT_WIDTH;
      pushToast(t('toolbar.skysphereEnter.requires2to1'), {
        variant: 'error',
        durationMs: 6000,
        action: {
          label: t('toolbar.skysphereEnter.resizeTo2to1'),
          onClick: () => {
            const win = window as Window & {
              __openCanvasSizePanel?: (prefill?: {
                width: number;
                height: number;
                keepAspectRatio?: boolean;
              }) => void;
            };
            win.__openCanvasSizePanel?.({
              width: targetWidth,
              height: targetHeight,
              keepAspectRatio: false,
            });
          },
        },
      });
      return;
    }
    setDocumentKind('skysphere');
    setSkysphereViewMode('sphere');
  };

  return (
    <header className="toolbar">
      <AppMenu />

      <div className="toolbar-divider" />

      <ToolbarGroup name="tool-options">
        {(currentTool === 'brush' || currentTool === 'eraser' || isToneTool(currentTool)) && (
          <BrushToolbar />
        )}
        {currentTool === 'fan-brush' && <FanBrushToolbar />}
        {currentTool === 'gradient' && <GradientToolbar />}
        {currentTool === 'eyedropper' && <EyedropperToolbar />}
        {(currentTool === 'select' || currentTool === 'lasso') && <SelectionToolbar />}
        {currentTool === 'texture-lasso' && <TextureLassoToolbar />}
        {(currentTool === 'zoom' || currentTool === 'move') && <ZoomToolOptions />}
        {currentTool === 'transform' && <TransformToolbar />}
      </ToolbarGroup>

      <div className="toolbar-spacer" />

      <ToolbarGroup name="canvas-actions">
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
          <Sparkles {...ICON_PROPS} />
        </button>
      </ToolbarGroup>

      <div className="toolbar-divider" />

      <ToolbarGroup name="zoom-controls">
        <IconButton onClick={() => zoomOut()} title={t('toolbar.zoomOut')}>
          <ZoomOut {...ICON_PROPS} />
        </IconButton>
        <button className="zoom-level" onClick={resetZoom} title={t('toolbar.resetZoom')}>
          {zoomPercent}%
        </button>
        <IconButton onClick={() => zoomIn()} title={t('toolbar.zoomIn')}>
          <ZoomIn {...ICON_PROPS} />
        </IconButton>
      </ToolbarGroup>

      <div className="toolbar-divider" />

      <ToolbarGroup name="history-actions">
        <button
          data-testid="undo-btn"
          disabled={!canUndo()}
          onClick={handleUndo}
          title={undoTitle}
          aria-label={undoTitle}
        >
          <Undo2 {...ICON_PROPS} />
        </button>
        <button
          data-testid="redo-btn"
          disabled={!canRedo()}
          onClick={handleRedo}
          title={redoTitle}
          aria-label={redoTitle}
        >
          <Redo2 {...ICON_PROPS} />
        </button>
      </ToolbarGroup>
    </header>
  );
}
