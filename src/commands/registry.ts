import { dispatchDocumentAction } from '@/document/actions';
import { runCanvasHistory } from '@/commands/canvasHistory';
import { toneCommands } from './toneCommands';
import { isToneTool } from '@/utils/toneStroke';
import type { CommandDefinition } from '@/commands/types';
import { getArtboardWorkspaceAction } from '@/artboard/actionBridge';
import { useDocumentStore } from '@/stores/document';
import { useArtboardStore } from '@/stores/artboard';
import { useFileStore } from '@/stores/file';
import { useHistoryStore } from '@/stores/history';
import { usePanelStore } from '@/stores/panel';
import { didSelectionChange, useSelectionStore } from '@/stores/selection';
import { hasFloatingSelectionSession } from '@/stores/floatingSelectionSession';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore, type ToolType } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';
import { useTransformToolbarStore } from '@/stores/transformToolbar';
import { t } from '@/i18n';
import { stepBrushSizeBySliderProgress } from '@/utils/sliderScales';
import { getNextAutoLayerName } from '@/utils/layerName';

type CommandWindow = Window & {
  __requestNewFile?: (mode?: 'canvas' | 'skysphere') => void;
  __openCanvasSizePanel?: () => void;
  __openQuickExportPanel?: () => void;
  __togglePatternLibrary?: () => void;
  __openPatternLibrary?: () => void;
  __toggleBrushLibrary?: () => void;
  __openBrushLibrary?: () => void;
  __toggleDebugPanel?: () => void;
  __canvasOpenContextMenu?: (x: number, y: number) => void;
  __canvasOpenColorQuickPanel?: (x: number, y: number) => void;
  __canvasOpenColorQuickPanelAtLastPointer?: () => void;
  __canvasFillLayer?: (color: string) => void;
  __canvasRemoveLayer?: (id: string) => void;
  __canvasRemoveLayers?: (ids: string[]) => void;
  __canvasDuplicateLayer?: (from: string, to: string) => void;
  __canvasDuplicateActiveLayer?: () => void;
  __canvasMergeSelectedLayers?: (ids?: string[]) => number;
  __canvasMergeAllLayers?: () => number;
  __curvesShortcutSessionActive?: boolean;
  __canvasOpenFreeTransform?: () => boolean;
  __canvasOpenSelectionFeatherDialog?: () => void;
  __layerPanelStartRename?: () => void;
  __canvasCopyImage?: () => void | Promise<void>;
  __canvasBeforeSelectionMutation?: (reason?: string) => void;
};

function getCommandWindow(): CommandWindow {
  return window as CommandWindow;
}

function isCurvesShortcutSessionActive(): boolean {
  return Boolean(getCommandWindow().__curvesShortcutSessionActive);
}

function notifyBeforeSelectionMutation(reason?: string): void {
  getCommandWindow().__canvasBeforeSelectionMutation?.(reason);
}

function runSelectionMutation(action: () => void, reason = 'selection-mutation'): void {
  const skipSelectionHistory = hasFloatingSelectionSession();
  notifyBeforeSelectionMutation(reason);
  const afterAnchor = useSelectionStore.getState().createSnapshot();
  action();
  const after = useSelectionStore.getState().createSnapshot();
  if (!skipSelectionHistory && didSelectionChange(afterAnchor, after)) {
    useHistoryStore.getState().pushSelection(afterAnchor);
  }
}

function removeActiveLayerOrClearSelection(): void {
  const win = getCommandWindow();
  const { hasSelection, selectionMaskPending } = useSelectionStore.getState();
  if (selectionMaskPending || hasSelection) {
    void dispatchDocumentAction({ type: 'selection.clear' });
    return;
  }

  const { activeLayerId, layers, selectedLayerIds } = useDocumentStore.getState();
  if (selectedLayerIds.length > 1) {
    win.__canvasRemoveLayers?.(selectedLayerIds);
    return;
  }
  if (!activeLayerId) return;
  const activeLayer = layers.find((layer) => layer.id === activeLayerId);
  if (activeLayer && !activeLayer.isBackground) {
    win.__canvasRemoveLayer?.(activeLayerId);
  }
}

function setCurrentTool(tool: ToolType): void {
  useToolStore.getState().setTool(tool);
}

function isArtboardBrowseInteractive(): boolean {
  const state = useArtboardStore.getState();
  return state.appMode === 'artboard-browse' && state.canvasEntryState !== 'persisting-board';
}

const commandDefinitions = [
  {
    id: 'canvas.contextMenu',
    titleKey: 'commands.canvas.contextMenu',
    category: 'view',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: {
      windows: [{ pointer: 'MouseRight', gesture: 'click' }],
      mac: [{ pointer: 'MouseRight', gesture: 'click' }],
    },
    run: (ctx) => {
      const event = ctx.event;
      if (event && 'clientX' in event && 'clientY' in event) {
        getCommandWindow().__canvasOpenContextMenu?.(event.clientX, event.clientY);
      }
    },
  },
  {
    id: 'view.skysphereOrbit',
    titleKey: 'commands.view.skysphereOrbit',
    category: 'view',
    contexts: ['skysphere'],
    visibility: 'user',
    defaultBindings: {
      windows: [{ pointer: 'MouseRight', gesture: 'clickDrag' }],
      mac: [{ pointer: 'MouseRight', gesture: 'clickDrag' }],
    },
    when: () => {
      return (
        useDocumentStore.getState().metadata.documentKind === 'skysphere' &&
        useViewportStore.getState().skysphereViewMode === 'sphere'
      );
    },
    // Resolve-only authorization marker: the per-move orbit deltas are driven
    // by the canvas-registered Click Drag adapter.
    run: () => undefined,
  },
  {
    id: 'brush.adjustParameters',
    titleKey: 'commands.brush.adjustParameters',
    category: 'tool',
    contexts: ['canvas2d'],
    visibility: 'user',
    defaultBindings: {
      windows: [{ pointer: 'MouseRight', gesture: 'clickDrag' }],
      mac: [{ pointer: 'MouseRight', gesture: 'clickDrag' }],
    },
    when: () => {
      const tool = useToolStore.getState().currentTool;
      return tool === 'brush' || tool === 'eraser' || isToneTool(tool);
    },
    // Resolve-only authorization marker: size updates are driven by
    // the canvas-registered Click Drag adapter.
    run: () => undefined,
  },
  {
    id: 'file.new',
    titleKey: 'toolbar.menu.new',
    category: 'file',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+N'], mac: ['Meta+N'] },
    run: () => {
      getCommandWindow().__requestNewFile?.();
    },
  },
  {
    id: 'file.newArtboard',
    titleKey: 'toolbar.menu.newArtboard',
    category: 'file',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+Alt+N'], mac: ['Meta+Alt+N'] },
    run: () => {
      void useArtboardStore.getState().createNewArtboard();
    },
  },
  {
    id: 'artboard.newCanvas',
    titleKey: 'commands.artboard.newCanvas',
    category: 'file',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: { windows: ['N'], mac: ['N'] },
    run: () => {
      void useArtboardStore.getState().createCanvasFromBoard();
    },
  },
  {
    id: 'artboard.deleteSelected',
    titleKey: 'commands.artboard.deleteSelected',
    category: 'edit',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: { windows: ['Delete'], mac: ['Backspace'] },
    run: () => {
      useArtboardStore.getState().requestDeleteSelected();
    },
  },
  {
    id: 'artboard.editSelected',
    titleKey: 'commands.artboard.editSelected',
    category: 'view',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: { windows: ['Enter'], mac: ['Enter'] },
    when: () => {
      return isArtboardBrowseInteractive() && useArtboardStore.getState().selectedItemId !== null;
    },
    run: () => {
      const enterSelectedCanvas = getArtboardWorkspaceAction('enterSelectedCanvas');
      if (!enterSelectedCanvas) {
        throw new Error(
          '[commands] artboard.editSelected requires the Artboard workspace action bridge'
        );
      }
      void enterSelectedCanvas();
    },
  },
  {
    id: 'artboard.panViewport',
    titleKey: 'commands.artboard.panViewport',
    category: 'view',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: {
      windows: [{ pointer: 'Alt+Shift+MouseLeft', gesture: 'clickDrag' }],
      mac: [{ pointer: 'Alt+Shift+MouseLeft', gesture: 'clickDrag' }],
    },
    when: () => isArtboardBrowseInteractive(),
    // Resolve-only authorization marker: the drag itself is implemented by
    // the Artboard workspace viewport session.
    run: () => undefined,
  },
  {
    id: 'artboard.zoomViewport',
    titleKey: 'commands.artboard.zoomViewport',
    category: 'view',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: {
      windows: [{ pointer: 'Ctrl+Alt+MouseLeft', gesture: 'clickDrag' }],
      mac: [{ pointer: 'Ctrl+Alt+MouseLeft', gesture: 'clickDrag' }],
    },
    when: () => isArtboardBrowseInteractive(),
    // Resolve-only authorization marker: the drag itself is implemented by
    // the Artboard workspace viewport session.
    run: () => undefined,
  },
  {
    id: 'artboard.toggleSnap',
    titleKey: 'commands.artboard.toggleSnap',
    category: 'view',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: { windows: ['Shift+S'], mac: ['Shift+S'] },
    run: () => {
      useArtboardStore.getState().toggleSnap();
    },
  },
  {
    id: 'artboard.toggleGrid',
    titleKey: 'commands.artboard.toggleGrid',
    category: 'view',
    contexts: ['artboard'],
    visibility: 'user',
    defaultBindings: { windows: ['Shift+G'], mac: ['Shift+G'] },
    run: () => {
      useArtboardStore.getState().toggleGrid();
    },
  },
  {
    id: 'file.open',
    titleKey: 'toolbar.menu.open',
    category: 'file',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+O'], mac: ['Meta+O'] },
    run: () => {
      void useFileStore.getState().open();
    },
  },
  {
    id: 'file.save',
    titleKey: 'toolbar.menu.save',
    category: 'file',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+S'], mac: ['Meta+S'] },
    run: () => {
      void useFileStore.getState().save(false);
    },
  },
  {
    id: 'file.saveAs',
    titleKey: 'toolbar.menu.saveAs',
    category: 'file',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+Shift+S'], mac: ['Meta+Shift+S'] },
    run: () => {
      void useFileStore.getState().save(true);
    },
  },
  {
    id: 'file.quickExport',
    titleKey: 'toolbar.menu.export',
    category: 'file',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+Shift+E'], mac: ['Meta+Shift+E'] },
    run: () => {
      getCommandWindow().__openQuickExportPanel?.();
    },
  },
  {
    id: 'settings.toggle',
    titleKey: 'commands.settings.toggle',
    category: 'settings',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+Alt+Shift+U'], mac: ['Meta+Alt+Shift+U'] },
    run: () => {
      const settingsStore = useSettingsStore.getState();
      if (settingsStore.isOpen) {
        settingsStore.closeSettings();
      } else {
        settingsStore.openSettings();
      }
    },
  },
  {
    id: 'panel.brushSettings.toggle',
    titleKey: 'toolbar.menu.panels.brushSettings',
    category: 'panel',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['F5'], mac: ['F5'] },
    run: () => {
      usePanelStore.getState().togglePanel('brush-panel');
    },
  },
  {
    id: 'panel.patternLibrary.toggle',
    titleKey: 'toolbar.menu.panels.patternLibrary',
    category: 'panel',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['F6'], mac: ['F6'] },
    run: () => {
      const win = getCommandWindow();
      if (win.__togglePatternLibrary) {
        win.__togglePatternLibrary();
        return;
      }
      win.__openPatternLibrary?.();
    },
  },
  {
    id: 'panel.brushLibrary.toggle',
    titleKey: 'toolbar.menu.panels.brushLibrary',
    category: 'panel',
    contexts: ['global'],
    visibility: 'user',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+F5'], mac: ['Meta+F5'] },
    run: () => {
      const win = getCommandWindow();
      if (win.__toggleBrushLibrary) {
        win.__toggleBrushLibrary();
        return;
      }
      win.__openBrushLibrary?.();
    },
  },
  {
    id: 'panel.history.toggle',
    titleKey: 'toolbar.menu.panels.history',
    category: 'panel',
    contexts: ['global', 'tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+Shift+H', 'Ctrl+Alt+H'], mac: ['Meta+Shift+H'] },
    run: () => {
      usePanelStore.getState().togglePanel('history-panel');
    },
  },
  {
    id: 'selection.toggleMarchingAnts',
    titleKey: 'commands.selection.toggleMarchingAnts',
    category: 'view',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+H'], mac: ['Meta+H'] },
    run: () => {
      const selectionStore = useSelectionStore.getState();
      if (!selectionStore.hasSelection) return;
      selectionStore.toggleMarchingAntsVisibility();
    },
  },
  {
    id: 'panel.curves.open',
    titleKey: 'layerPanel.contextMenu.curvesAdjustment',
    category: 'panel',
    contexts: ['global', 'tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+M'], mac: ['Meta+M'] },
    run: () => {
      usePanelStore.getState().openPanel('curves-panel');
    },
  },
  {
    id: 'palette.open',
    titleKey: 'commands.palette.open',
    category: 'view',
    contexts: ['global'],
    visibility: 'user',
    defaultBindings: { windows: ['F3', 'Ctrl+K'], mac: ['F3', 'Meta+Shift+P', 'Meta+K'] },
    run: ({ setPaletteOpen }) => {
      setPaletteOpen(true);
    },
  },
  {
    id: 'canvas.size',
    titleKey: 'toolbar.canvasSize',
    category: 'edit',
    contexts: ['tool', 'global'],
    visibility: 'user',
    defaultBindings: { windows: [], mac: [] },
    run: () => {
      getCommandWindow().__openCanvasSizePanel?.();
    },
  },
  {
    id: 'panel.aiGenerator.toggle',
    titleKey: 'toolbar.aiGenerator',
    category: 'panel',
    contexts: ['global'],
    visibility: 'user',
    defaultBindings: { windows: [], mac: [] },
    run: () => {
      usePanelStore.getState().togglePanel('ai-generator-panel');
    },
  },
  {
    id: 'panel.gradientEditor.toggle',
    titleKey: 'toolbar.menu.panels.gradientEditor',
    category: 'panel',
    contexts: ['global'],
    visibility: 'user',
    defaultBindings: { windows: [], mac: [] },
    run: () => {
      usePanelStore.getState().togglePanel('gradient-panel');
    },
  },
  {
    id: 'view.resetZoom',
    titleKey: 'commands.view.resetZoom',
    category: 'view',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+0'], mac: ['Meta+0'] },
    run: () => {
      useViewportStore.getState().resetZoom();
    },
  },
  {
    id: 'view.skysphereToggle',
    titleKey: 'commands.view.skysphereToggle',
    category: 'view',
    contexts: ['skysphere', 'canvas2d'],
    visibility: 'user',
    defaultBindings: { windows: [], mac: [] },
    when: () => useDocumentStore.getState().metadata.documentKind === 'skysphere',
    run: () => {
      useViewportStore.getState().toggleSkysphereViewMode();
    },
  },
  {
    id: 'debug.toggle',
    titleKey: 'commands.debug.toggle',
    category: 'debug',
    contexts: ['global'],
    visibility: 'dev',
    editablePolicy: 'allowInEditable',
    defaultBindings: { windows: ['Ctrl+Shift+D'], mac: ['Meta+Shift+D'] },
    run: () => {
      getCommandWindow().__toggleDebugPanel?.();
    },
  },
  {
    id: 'edit.undo',
    titleKey: 'toolbar.undo',
    category: 'edit',
    contexts: ['global', 'tool', 'panel'],
    visibility: 'user',
    when: () => !isCurvesShortcutSessionActive(),
    defaultBindings: { windows: ['Ctrl+Z'], mac: ['Meta+Z'] },
    run: () => {
      runCanvasHistory('undo');
    },
  },
  {
    id: 'edit.redo',
    titleKey: 'toolbar.redo',
    category: 'edit',
    contexts: ['global', 'tool', 'panel'],
    visibility: 'user',
    when: () => !isCurvesShortcutSessionActive(),
    defaultBindings: {
      windows: ['Ctrl+Y', 'Ctrl+Shift+Z'],
      mac: ['Meta+Shift+Z', 'Meta+Y'],
    },
    run: () => {
      runCanvasHistory('redo');
    },
  },
  {
    id: 'edit.copyLayerImage',
    titleKey: 'commands.edit.copyLayerImage',
    category: 'edit',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+C'], mac: ['Meta+C'] },
    run: () => {
      void getCommandWindow().__canvasCopyImage?.();
    },
  },
  {
    id: 'selection.feather',
    titleKey: 'commands.selection.feather',
    category: 'edit',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: [], mac: [] },
    run: () => {
      getCommandWindow().__canvasOpenSelectionFeatherDialog?.();
    },
  },
  {
    id: 'selection.selectAll',
    titleKey: 'commands.selection.selectAll',
    category: 'edit',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+A'], mac: ['Meta+A'] },
    run: () => {
      const { width, height } = useDocumentStore.getState();
      runSelectionMutation(() => {
        useSelectionStore.getState().selectAll(width, height);
      }, 'selection-select-all');
    },
  },
  {
    id: 'selection.deselectAll',
    titleKey: 'commands.selection.deselectAll',
    category: 'edit',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+D'], mac: ['Meta+D'] },
    run: () => {
      runSelectionMutation(() => {
        useSelectionStore.getState().deselectAll();
      }, 'selection-deselect');
    },
  },
  {
    id: 'selection.invert',
    titleKey: 'commands.selection.invert',
    category: 'edit',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+Shift+I'], mac: ['Meta+Shift+I'] },
    run: () => {
      const { width, height } = useDocumentStore.getState();
      runSelectionMutation(() => {
        useSelectionStore.getState().invertSelection(width, height);
      }, 'selection-invert');
    },
  },
  {
    id: 'selection.cancel',
    titleKey: 'commands.selection.cancel',
    category: 'edit',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Escape'], mac: ['Escape'] },
    run: () => {
      const transform = useTransformToolbarStore.getState();
      if (transform.isActive) {
        transform.onCancel();
        return;
      }
      const skipSelectionCancel = hasFloatingSelectionSession();
      notifyBeforeSelectionMutation('cancel');
      if (skipSelectionCancel) return;
      const selectionStore = useSelectionStore.getState();
      if (selectionStore.isMoving) {
        selectionStore.cancelMove();
      } else {
        selectionStore.cancelSelection();
      }
    },
  },
  {
    id: 'layer.create',
    titleKey: 'layerPanel.contextMenu.newLayer',
    category: 'layer',
    contexts: ['tool', 'panel'],
    visibility: 'user',
    defaultBindings: { windows: ['N'], mac: ['N'] },
    run: () => {
      const documentStore = useDocumentStore.getState();
      documentStore.addLayer({
        name: getNextAutoLayerName(documentStore.layers, t('layerPanel.defaultLayerName')),
        type: 'raster',
      });
    },
  },
  {
    id: 'layer.rename',
    titleKey: 'layerPanel.contextMenu.rename',
    category: 'layer',
    contexts: ['panel', 'tool'],
    visibility: 'user',
    defaultBindings: { windows: ['F2'], mac: ['F2'] },
    run: () => {
      getCommandWindow().__layerPanelStartRename?.();
    },
  },
  {
    id: 'layer.duplicate',
    titleKey: 'layerPanel.contextMenu.duplicateLayer',
    category: 'layer',
    contexts: ['tool', 'panel'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+J', 'Ctrl+Alt+D'], mac: ['Meta+J'] },
    run: () => {
      getCommandWindow().__canvasDuplicateActiveLayer?.();
    },
  },
  {
    id: 'layer.mergeSelected',
    titleKey: 'layerPanel.contextMenu.mergeSelectedLayers',
    category: 'layer',
    contexts: ['tool', 'panel'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+E'], mac: ['Meta+E'] },
    run: () => {
      const selectedIds = useDocumentStore.getState().selectedLayerIds;
      getCommandWindow().__canvasMergeSelectedLayers?.(selectedIds);
    },
  },
  {
    id: 'layer.mergeAll',
    titleKey: 'layerPanel.contextMenu.mergeAllLayers',
    category: 'layer',
    contexts: ['tool', 'panel'],
    visibility: 'user',
    defaultBindings: {
      // TODO(0.23.0): drop the Ctrl+Alt+Shift+E compatibility secondary
      // binding, kept for one release cycle after the canonical change.
      windows: ['Ctrl+Alt+E', 'Ctrl+Alt+Shift+E'],
      mac: ['Meta+Alt+E'],
    },
    run: () => {
      getCommandWindow().__canvasMergeAllLayers?.();
    },
  },
  {
    id: 'layer.deleteOrClearSelection',
    titleKey: 'commands.layer.deleteOrClearSelection',
    category: 'layer',
    contexts: ['tool', 'panel'],
    visibility: 'user',
    defaultBindings: { windows: ['Delete'], mac: ['Delete'] },
    run: () => {
      removeActiveLayerOrClearSelection();
    },
  },
  {
    id: 'layer.fillForeground',
    titleKey: 'commands.layer.fillForeground',
    category: 'layer',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Alt+Backspace'], mac: ['Alt+Backspace'] },
    run: () => {
      const brushColor = useToolStore.getState().brushColor;
      getCommandWindow().__canvasFillLayer?.(brushColor);
    },
  },
  {
    id: 'transform.free',
    titleKey: 'layerPanel.contextMenu.freeTransform',
    category: 'tool',
    contexts: ['tool', 'panel'],
    visibility: 'user',
    defaultBindings: { windows: ['Ctrl+T', 'Ctrl+Alt+T'], mac: ['Meta+T'] },
    run: () => {
      getCommandWindow().__canvasOpenFreeTransform?.();
    },
  },
  {
    id: 'color.openQuickPicker',
    titleKey: 'commands.color.openQuickPicker',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: {
      windows: [{ pointer: 'Shift+MouseRight', gesture: 'click' }],
      mac: [],
    },
    run: (ctx) => {
      const event = ctx.event;
      const win = getCommandWindow();
      if (event && 'clientX' in event && 'clientY' in event) {
        win.__canvasOpenColorQuickPanel?.(event.clientX, event.clientY);
        return;
      }
      win.__canvasOpenColorQuickPanelAtLastPointer?.();
    },
  },
  {
    id: 'color.reset',
    titleKey: 'colorPanel.resetColors',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['D'], mac: ['D'] },
    run: () => {
      useToolStore.getState().resetColors();
    },
  },
  {
    id: 'color.swap',
    titleKey: 'colorPanel.swapColors',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['X'], mac: ['X'] },
    run: () => {
      useToolStore.getState().swapColors();
    },
  },
  {
    id: 'tool.brush',
    titleKey: 'leftToolbar.tool.brush',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['B'], mac: ['B'] },
    run: () => {
      setCurrentTool('brush');
    },
  },
  {
    id: 'tool.fanBrush',
    titleKey: 'leftToolbar.tool.fan-brush',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['F'], mac: ['F'] },
    run: () => {
      setCurrentTool('fan-brush');
    },
  },
  ...toneCommands,
  {
    id: 'tool.eraser',
    titleKey: 'leftToolbar.tool.eraser',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['E'], mac: ['E'] },
    run: () => {
      setCurrentTool('eraser');
    },
  },
  {
    id: 'tool.eyedropper',
    titleKey: 'leftToolbar.tool.eyedropper',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['I'], mac: ['I'] },
    run: () => {
      setCurrentTool('eyedropper');
    },
  },
  {
    id: 'tool.gradient',
    titleKey: 'leftToolbar.tool.gradient',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['G'], mac: ['G'] },
    run: () => {
      setCurrentTool('gradient');
    },
  },
  {
    id: 'tool.select',
    titleKey: 'leftToolbar.tool.select',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['M', 'Shift+M'], mac: ['M', 'Shift+M'] },
    run: ({ event }) => {
      if (event?.shiftKey) {
        const selectionStore = useSelectionStore.getState();
        if (selectionStore.selectionShape === 'rect') {
          selectionStore.setSelectionShape('circle');
        } else {
          selectionStore.setSelectionShape('rect');
        }
      }
      setCurrentTool('select');
    },
  },
  {
    id: 'tool.lasso',
    titleKey: 'leftToolbar.tool.lasso',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['S'], mac: ['S'] },
    run: () => {
      setCurrentTool('lasso');
    },
  },
  {
    id: 'tool.move',
    titleKey: 'leftToolbar.tool.move',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['V'], mac: ['V'] },
    run: () => {
      setCurrentTool('move');
    },
  },
  {
    id: 'tool.textureLasso',
    titleKey: 'leftToolbar.tool.texture-lasso',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['L'], mac: ['L'] },
    run: () => {
      setCurrentTool('texture-lasso');
    },
  },
  {
    id: 'tool.zoom',
    titleKey: 'leftToolbar.tool.zoom',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    defaultBindings: { windows: ['Z'], mac: ['Z'] },
    run: () => {
      setCurrentTool('zoom');
    },
  },
  {
    id: 'brush.size.decrease',
    titleKey: 'commands.brush.sizeDecrease',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    repeatPolicy: 'allow',
    defaultBindings: { windows: ['['], mac: ['['] },
    run: () => {
      const toolStore = useToolStore.getState();
      toolStore.setCurrentSize(stepBrushSizeBySliderProgress(toolStore.getCurrentSize(), -1));
    },
  },
  {
    id: 'brush.size.increase',
    titleKey: 'commands.brush.sizeIncrease',
    category: 'tool',
    contexts: ['tool'],
    visibility: 'user',
    repeatPolicy: 'allow',
    defaultBindings: { windows: [']'], mac: [']'] },
    run: () => {
      const toolStore = useToolStore.getState();
      toolStore.setCurrentSize(stepBrushSizeBySliderProgress(toolStore.getCurrentSize(), 1));
    },
  },
] as const satisfies readonly CommandDefinition[];

export type CommandId = (typeof commandDefinitions)[number]['id'];

const commandDefinitionsById = new Map<string, CommandDefinition>(
  commandDefinitions.map((definition) => [definition.id, definition])
);

export function getCommandDefinitions(): readonly CommandDefinition[] {
  return commandDefinitions;
}

export function getCommandDefinitionById(commandId: string): CommandDefinition | null {
  return commandDefinitionsById.get(commandId) ?? null;
}
