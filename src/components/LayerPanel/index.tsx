import { useState, useEffect, useCallback, memo, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Eye,
  EyeOff,
  Plus,
  Trash2,
  Lock,
  Unlock,
  GripVertical,
  Eraser,
  Copy,
  FolderPlus,
  Pencil,
  SlidersHorizontal,
  Layers,
  Move,
} from 'lucide-react';
import { useDocumentStore, type BlendMode } from '@/stores/document';
import { useToastStore } from '@/stores/toast';
import { useI18n } from '@/i18n';
import { executeCommandById, isShortcutEventConsumed } from '@/commands/runtime';
import { useShortcutLabel, useShortcutStore } from '@/shortcuts/store';
import { BLEND_MODE_MENU_ITEMS, getBlendModeLabelKey } from '@/utils/blendModeMenu';
import { getNextAutoLayerName } from '@/utils/layerName';
import { useStableScrollbarDrag } from '@/hooks/useStableScrollbarDrag';
import { useStableRangeInput } from '@/hooks/useStableRangeInput';
import {
  dispatchGlobalContextMenuOpened,
  subscribeGlobalContextMenuOpened,
} from '@/utils/contextMenuBus';
import './LayerPanel.css';
const CONTEXT_MENU_ESTIMATED_WIDTH = 240;
const CONTEXT_MENU_ESTIMATED_HEIGHT = 404;
const CONTEXT_MENU_GUTTER = 8;

interface ContextMenuState {
  visible: boolean;
  x: number;
  y: number;
  layerId: string | null;
}

interface RenameDialogState {
  visible: boolean;
  mode: 'single' | 'batch';
  targetIds: string[];
  value: string;
}

function resolveContextMenuLayerId(
  selectedLayerIds: string[],
  activeLayerId: string | null
): string | null {
  const selectedActiveLayerId = selectedLayerIds.find((layerId) => layerId === activeLayerId);
  return selectedActiveLayerId ?? selectedLayerIds[0] ?? activeLayerId ?? null;
}

export function LayerPanel(): JSX.Element {
  const { t } = useI18n();
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [draggedIds, setDraggedIds] = useState<string[]>([]);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [editingLayerId, setEditingLayerId] = useState<string | null>(null);
  const [blendMenuOpen, setBlendMenuOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({
    visible: false,
    x: 0,
    y: 0,
    layerId: null,
  });
  const [renameDialog, setRenameDialog] = useState<RenameDialogState>({
    visible: false,
    mode: 'single',
    targetIds: [],
    value: '',
  });
  const blendMenuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const {
    layers,
    activeLayerId,
    selectedLayerIds,
    layerSelectionAnchorId,
    setActiveLayer,
    setLayerSelection,
    addLayer,
    removeLayer,
    duplicateLayer,
    toggleLayerVisibility,
    setLayerOpacity,
    setLayerBlendMode,
    toggleLayerLock,
    renameLayer,
    moveLayer,
    moveLayers,
    width,
    height,
  } = useDocumentStore((s) => ({
    layers: s.layers,
    activeLayerId: s.activeLayerId,
    selectedLayerIds: s.selectedLayerIds,
    layerSelectionAnchorId: s.layerSelectionAnchorId,
    setActiveLayer: s.setActiveLayer,
    setLayerSelection: s.setLayerSelection,
    addLayer: s.addLayer,
    removeLayer: s.removeLayer,
    duplicateLayer: s.duplicateLayer,
    toggleLayerVisibility: s.toggleLayerVisibility,
    setLayerOpacity: s.setLayerOpacity,
    setLayerBlendMode: s.setLayerBlendMode,
    toggleLayerLock: s.toggleLayerLock,
    renameLayer: s.renameLayer,
    moveLayer: s.moveLayer,
    moveLayers: s.moveLayers,
    width: s.width,
    height: s.height,
  }));
  const pushToast = useToastStore((s) => s.pushToast);
  const selectedLayerIdSet = useMemo(() => new Set(selectedLayerIds), [selectedLayerIds]);
  const layerListScroll = useStableScrollbarDrag<HTMLDivElement>();
  const blendDropdownScroll = useStableScrollbarDrag<HTMLDivElement>();
  const activeLayer = layers.find((l) => l.id === activeLayerId);
  const opacityRangeInput = useStableRangeInput({
    min: 0,
    max: 100,
    step: 1,
    disabled: !activeLayer,
    onValueChange: (nextValue) => applyBatchLayerOpacity(Math.round(nextValue)),
  });
  const activeBlendMode = activeLayer?.blendMode ?? 'normal';
  const activeBlendModeLabel = t(getBlendModeLabelKey(activeBlendMode));
  const displayLayers = [...layers].reverse();
  const displayLayerIds = displayLayers.map((layer) => layer.id);
  const { width: thumbWidth, height: thumbHeight } = calculateThumbnailDimensions(width, height);

  const applyLayerSelection = useCallback(
    (nextSelectedIds: string[], nextActiveId?: string | null, nextAnchorId?: string | null) => {
      setLayerSelection(nextSelectedIds, nextActiveId, nextAnchorId);
    },
    [setLayerSelection]
  );

  const closeContextMenu = useCallback(() => {
    setContextMenu((prev) => ({ ...prev, visible: false }));
  }, []);
  const clearBlendModePreview = useCallback(() => {
    const win = window as Window & {
      __canvasClearLayerBlendModePreview?: () => number;
    };
    win.__canvasClearLayerBlendModePreview?.();
  }, []);
  const closeBlendModeMenu = useCallback(() => {
    clearBlendModePreview();
    setBlendMenuOpen(false);
  }, [clearBlendModePreview]);

  const openContextMenuAt = useCallback((x: number, y: number, layerId: string | null) => {
    setContextMenu({
      visible: true,
      x,
      y,
      layerId,
    });
    dispatchGlobalContextMenuOpened('layer-panel');
  }, []);

  const getDisplayOrderedSelectionIds = useCallback(
    (ids: string[]): string[] => {
      const idSet = new Set(ids);
      return displayLayers.filter((layer) => idSet.has(layer.id)).map((layer) => layer.id);
    },
    [displayLayers]
  );

  const closeRenameDialog = useCallback(() => {
    setRenameDialog((prev) => ({ ...prev, visible: false }));
  }, []);

  const openRenameDialog = useCallback(
    (targetIds: string[], mode: 'single' | 'batch') => {
      const orderedIds = getDisplayOrderedSelectionIds(targetIds);
      if (orderedIds.length === 0) return;

      const firstTarget = layers.find((layer) => layer.id === orderedIds[0]);
      setRenameDialog({
        visible: true,
        mode,
        targetIds: orderedIds,
        value:
          mode === 'batch'
            ? t('layerPanel.renameDialog.defaultBatchBaseName')
            : (firstTarget?.name ?? ''),
      });
      setEditingLayerId(null);
      closeContextMenu();
    },
    [closeContextMenu, getDisplayOrderedSelectionIds, layers, t]
  );

  const handleRenameDialogChange = useCallback((value: string) => {
    setRenameDialog((prev) => ({ ...prev, value }));
  }, []);

  const applyRenameDialog = useCallback(() => {
    const baseName = renameDialog.value.trim();
    if (!baseName) {
      pushToast(t('layerPanel.toast.layerNameEmpty'), { variant: 'error' });
      return;
    }

    renameDialog.targetIds.forEach((id, index) => {
      if (renameDialog.mode === 'batch') {
        const nextName = index === 0 ? baseName : `${baseName}_${String(index).padStart(3, '0')}`;
        renameLayer(id, nextName);
        return;
      }
      renameLayer(id, baseName);
    });

    closeRenameDialog();
  }, [closeRenameDialog, pushToast, renameDialog, renameLayer, t]);

  // Close context menu when clicking outside
  useEffect(() => {
    if (!contextMenu.visible) return;
    function handleClickOutside(): void {
      closeContextMenu();
    }
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [closeContextMenu, contextMenu.visible]);

  useEffect(() => {
    return subscribeGlobalContextMenuOpened('layer-panel', closeContextMenu);
  }, [closeContextMenu]);

  // Close blend mode dropdown when clicking outside
  useEffect(() => {
    if (!blendMenuOpen) return;
    function handlePointerDown(e: MouseEvent) {
      if (blendMenuRef.current && !blendMenuRef.current.contains(e.target as Node)) {
        closeBlendModeMenu();
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        closeBlendModeMenu();
      }
    }
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [blendMenuOpen, closeBlendModeMenu]);

  useEffect(() => {
    if (!renameDialog.visible) return;
    const frame = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [renameDialog.visible]);

  useEffect(() => {
    return () => {
      clearBlendModePreview();
    };
  }, [clearBlendModePreview]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent, layerId: string) => {
      e.preventDefault();
      e.stopPropagation();
      if (!selectedLayerIdSet.has(layerId)) {
        applyLayerSelection([layerId], layerId, layerId);
      }
      openContextMenuAt(e.clientX, e.clientY, layerId);
    },
    [applyLayerSelection, openContextMenuAt, selectedLayerIdSet]
  );

  const handleLayerListContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const fallbackLayerId = resolveContextMenuLayerId(selectedLayerIds, activeLayerId);
      openContextMenuAt(e.clientX, e.clientY, fallbackLayerId);
    },
    [activeLayerId, openContextMenuAt, selectedLayerIds]
  );

  const handleDuplicateLayer = useCallback(() => {
    if (contextMenu.layerId) {
      const newLayerId = duplicateLayer(contextMenu.layerId);
      // Trigger canvas to copy layer content
      if (newLayerId) {
        const win = window as Window & {
          __canvasDuplicateLayer?: (from: string, to: string) => void;
        };
        if (win.__canvasDuplicateLayer) {
          win.__canvasDuplicateLayer(contextMenu.layerId, newLayerId);
        }
      }
    }
    closeContextMenu();
  }, [contextMenu.layerId, duplicateLayer, closeContextMenu]);

  // Helper to remove layer via Canvas interface (saves history)
  const safeRemoveLayer = useCallback(
    (id: string) => {
      const win = window as Window & { __canvasRemoveLayer?: (id: string) => void };
      if (win.__canvasRemoveLayer) {
        win.__canvasRemoveLayer(id);
      } else {
        removeLayer(id);
      }
    },
    [removeLayer]
  );

  const getUniqueLayerIds = useCallback((ids: string[]): string[] => {
    return Array.from(new Set(ids));
  }, []);

  const safeRemoveLayers = useCallback(
    (ids: string[]) => {
      const uniqueIds = getUniqueLayerIds(ids);
      if (uniqueIds.length === 0) return;
      const win = window as Window & {
        __canvasRemoveLayers?: (layerIds: string[]) => number;
      };
      if (win.__canvasRemoveLayers) {
        win.__canvasRemoveLayers(uniqueIds);
        return;
      }
      for (const id of uniqueIds) {
        safeRemoveLayer(id);
      }
    },
    [getUniqueLayerIds, safeRemoveLayer]
  );

  const safeMergeSelectedLayers = useCallback(
    (ids: string[]) => {
      const uniqueIds = getUniqueLayerIds(ids);
      if (uniqueIds.length < 2) return;
      const win = window as Window & {
        __canvasMergeSelectedLayers?: (layerIds?: string[]) => number;
      };
      win.__canvasMergeSelectedLayers?.(uniqueIds);
    },
    [getUniqueLayerIds]
  );

  const safeMergeAllLayers = useCallback(() => {
    const win = window as Window & {
      __canvasMergeAllLayers?: () => number;
    };
    if (win.__canvasMergeAllLayers) {
      win.__canvasMergeAllLayers();
      return;
    }
    safeMergeSelectedLayers(layers.map((layer) => layer.id));
  }, [layers, safeMergeSelectedLayers]);

  const safeSetLayerOpacity = useCallback(
    (ids: string[], opacity: number) => {
      const uniqueIds = getUniqueLayerIds(ids);
      if (uniqueIds.length === 0) return;
      const win = window as Window & {
        __canvasSetLayerOpacity?: (layerIds: string[], value: number) => number;
      };
      if (win.__canvasSetLayerOpacity) {
        win.__canvasSetLayerOpacity(uniqueIds, opacity);
        return;
      }
      for (const layerId of uniqueIds) {
        setLayerOpacity(layerId, opacity);
      }
    },
    [getUniqueLayerIds, setLayerOpacity]
  );

  const safeSetLayerBlendMode = useCallback(
    (ids: string[], blendMode: BlendMode) => {
      const uniqueIds = getUniqueLayerIds(ids);
      if (uniqueIds.length === 0) return;
      const win = window as Window & {
        __canvasSetLayerBlendMode?: (layerIds: string[], value: BlendMode) => number;
      };
      if (win.__canvasSetLayerBlendMode) {
        win.__canvasSetLayerBlendMode(uniqueIds, blendMode);
        return;
      }
      for (const layerId of uniqueIds) {
        setLayerBlendMode(layerId, blendMode);
      }
    },
    [getUniqueLayerIds, setLayerBlendMode]
  );

  const safePreviewLayerBlendMode = useCallback(
    (ids: string[], blendMode: BlendMode) => {
      const uniqueIds = getUniqueLayerIds(ids);
      if (uniqueIds.length === 0) return;
      const win = window as Window & {
        __canvasPreviewLayerBlendMode?: (layerIds: string[], value: BlendMode) => number;
      };
      win.__canvasPreviewLayerBlendMode?.(uniqueIds, blendMode);
    },
    [getUniqueLayerIds]
  );

  const getContextSelectionIds = useCallback((): string[] => {
    if (!contextMenu.layerId) return [];
    if (selectedLayerIds.length > 1 && selectedLayerIds.includes(contextMenu.layerId)) {
      return selectedLayerIds;
    }
    return [contextMenu.layerId];
  }, [contextMenu.layerId, selectedLayerIds]);

  const handleOpenRenameFromContextMenu = useCallback(() => {
    const targetIds = getContextSelectionIds();
    if (targetIds.length === 0) {
      closeContextMenu();
      return;
    }
    openRenameDialog(targetIds, targetIds.length > 1 ? 'batch' : 'single');
  }, [closeContextMenu, getContextSelectionIds, openRenameDialog]);

  const handleCreateLayerFromContextMenu = useCallback(() => {
    addLayer({
      name: getNextAutoLayerName(layers, t('layerPanel.defaultLayerName')),
      type: 'raster',
    });
    closeContextMenu();
  }, [addLayer, closeContextMenu, layers, t]);

  const handleDeleteLayer = useCallback(() => {
    const targetIds = getContextSelectionIds();
    if (targetIds.length === 0) {
      closeContextMenu();
      return;
    }
    if (targetIds.length > 1) {
      safeRemoveLayers(targetIds);
    } else {
      const [targetId] = targetIds;
      if (targetId) {
        safeRemoveLayer(targetId);
      }
    }
    closeContextMenu();
  }, [closeContextMenu, getContextSelectionIds, safeRemoveLayer, safeRemoveLayers]);

  const handleOpenCurvesFromContextMenu = useCallback(() => {
    executeCommandById('panel.curves.open');
    closeContextMenu();
  }, [closeContextMenu]);

  const handleOpenFreeTransformFromContextMenu = useCallback(() => {
    executeCommandById('transform.free');
    closeContextMenu();
  }, [closeContextMenu]);

  const handleCopyLayerImageFromContextMenu = useCallback(() => {
    executeCommandById('edit.copyLayerImage');
    closeContextMenu();
  }, [closeContextMenu]);

  const handleMergeLayerSelection = useCallback(() => {
    const targetIds = getContextSelectionIds();
    if (targetIds.length > 1) {
      safeMergeSelectedLayers(targetIds);
    }
    closeContextMenu();
  }, [closeContextMenu, getContextSelectionIds, safeMergeSelectedLayers]);

  const handleMergeAllLayersFromContextMenu = useCallback(() => {
    safeMergeAllLayers();
    closeContextMenu();
  }, [closeContextMenu, safeMergeAllLayers]);

  const getBatchTargetLayerIds = useCallback((): string[] => {
    if (selectedLayerIds.length > 1) return selectedLayerIds;
    if (activeLayerId) return [activeLayerId];
    return [];
  }, [activeLayerId, selectedLayerIds]);

  const collectEditableBatchLayerIds = useCallback(
    (
      targetIds: string[],
      options: { showSkippedToast?: boolean } = { showSkippedToast: true }
    ): string[] => {
      let lockedSkipped = 0;
      let backgroundSkipped = 0;
      const editableLayerIds: string[] = [];

      for (const layerId of targetIds) {
        const layer = layers.find((item) => item.id === layerId);
        if (!layer) continue;
        if (layer.locked) {
          lockedSkipped += 1;
          continue;
        }
        if (layer.isBackground) {
          backgroundSkipped += 1;
          continue;
        }
        editableLayerIds.push(layerId);
      }

      if (
        options.showSkippedToast !== false &&
        editableLayerIds.length > 0 &&
        (lockedSkipped > 0 || backgroundSkipped > 0)
      ) {
        pushToast(
          t('layerPanel.toast.skippedLockedBackground', {
            locked: lockedSkipped,
            background: backgroundSkipped,
          }),
          {
            variant: 'info',
          }
        );
      }

      return editableLayerIds;
    },
    [layers, pushToast, t]
  );

  const resolveBatchLayerTargetIds = useCallback(
    (options: { showSkippedToast?: boolean } = { showSkippedToast: true }): string[] => {
      const targetIds = getBatchTargetLayerIds();
      if (targetIds.length <= 1) {
        return targetIds;
      }
      return collectEditableBatchLayerIds(targetIds, options);
    },
    [collectEditableBatchLayerIds, getBatchTargetLayerIds]
  );

  function handleDragStart(e: React.DragEvent, layerId: string): void {
    const idsToDrag =
      selectedLayerIdSet.has(layerId) && selectedLayerIds.length > 1
        ? layers.filter((layer) => selectedLayerIdSet.has(layer.id)).map((layer) => layer.id)
        : [layerId];
    setDraggedId(layerId);
    setDraggedIds(idsToDrag);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', JSON.stringify(idsToDrag));
  }

  function handleDragOver(e: React.DragEvent, layerId: string): void {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (layerId !== draggedId) {
      setDropTargetId(layerId);
    }
  }

  function handleDragLeave(): void {
    setDropTargetId(null);
  }

  function handleDrop(e: React.DragEvent, targetLayerId: string): void {
    e.preventDefault();
    setDropTargetId(null);
    const draggedIdsSnapshot = draggedIds.length > 0 ? draggedIds : draggedId ? [draggedId] : [];
    setDraggedId(null);
    setDraggedIds([]);

    if (draggedIdsSnapshot.length === 0) return;
    if (draggedIdsSnapshot.includes(targetLayerId) && draggedIdsSnapshot.length > 1) return;

    const primaryDraggedId = draggedIdsSnapshot[0];
    if (!primaryDraggedId) return;
    const fromIndex = layers.findIndex((l) => l.id === primaryDraggedId);
    const toIndex = layers.findIndex((l) => l.id === targetLayerId);

    if (fromIndex !== -1 && toIndex !== -1) {
      if (draggedIdsSnapshot.length > 1) {
        moveLayers(draggedIdsSnapshot, toIndex);
      } else {
        moveLayer(primaryDraggedId, toIndex);
      }
    }
  }

  function handleDragEnd(): void {
    setDraggedId(null);
    setDraggedIds([]);
    setDropTargetId(null);
  }

  const handleLayerActivate = useCallback(
    (layerId: string, e: React.MouseEvent) => {
      const withShift = e.shiftKey;
      const withCtrl = e.ctrlKey || e.metaKey;

      if (withShift) {
        const anchorId = layerSelectionAnchorId ?? activeLayerId ?? layerId;
        const anchorIndex = displayLayerIds.indexOf(anchorId);
        const targetIndex = displayLayerIds.indexOf(layerId);
        if (anchorIndex >= 0 && targetIndex >= 0) {
          const start = Math.min(anchorIndex, targetIndex);
          const end = Math.max(anchorIndex, targetIndex);
          const rangeIds = displayLayerIds.slice(start, end + 1);
          applyLayerSelection(rangeIds, layerId, anchorId);
          return;
        }
      }

      if (withCtrl) {
        const next = new Set(selectedLayerIds);
        if (next.has(layerId)) {
          next.delete(layerId);
        } else {
          next.add(layerId);
        }
        const nextIds = Array.from(next);
        const nextActive =
          nextIds.includes(activeLayerId ?? '') || nextIds.length === 0 ? activeLayerId : layerId;
        const nextAnchor =
          layerSelectionAnchorId && nextIds.includes(layerSelectionAnchorId)
            ? layerSelectionAnchorId
            : layerId;
        applyLayerSelection(nextIds, nextActive, nextAnchor);
        return;
      }

      if (layerId === activeLayerId) {
        setActiveLayer(layerId);
        return;
      }

      const win = window as Window & {
        __canvasCommitTransformBeforeLayerSwitch?: (nextLayerId: string) => Promise<boolean>;
      };
      const commitBeforeLayerSwitch = win.__canvasCommitTransformBeforeLayerSwitch;
      if (!commitBeforeLayerSwitch) {
        setActiveLayer(layerId);
        return;
      }

      void commitBeforeLayerSwitch(layerId)
        .then((canSwitch) => {
          if (!canSwitch) {
            pushToast(t('transform.toast.commitFailed'), { variant: 'error' });
            return;
          }
          setActiveLayer(layerId);
        })
        .catch((error) => {
          console.warn('[LayerPanel] Failed to commit transform before switching layer', error);
          pushToast(t('transform.toast.commitFailed'), { variant: 'error' });
        });
    },
    [
      activeLayerId,
      applyLayerSelection,
      displayLayerIds,
      layerSelectionAnchorId,
      pushToast,
      selectedLayerIds,
      setActiveLayer,
      t,
    ]
  );

  const applyBatchLayerOpacity = useCallback(
    (opacity: number) => {
      const editableLayerIds = resolveBatchLayerTargetIds();
      if (editableLayerIds.length === 0) return;
      safeSetLayerOpacity(editableLayerIds, opacity);
    },
    [resolveBatchLayerTargetIds, safeSetLayerOpacity]
  );

  const applyBatchLayerBlendMode = useCallback(
    (blendMode: BlendMode) => {
      const editableLayerIds = resolveBatchLayerTargetIds();
      if (editableLayerIds.length === 0) return;
      safeSetLayerBlendMode(editableLayerIds, blendMode);
    },
    [resolveBatchLayerTargetIds, safeSetLayerBlendMode]
  );

  const previewBatchLayerBlendMode = useCallback(
    (blendMode: BlendMode) => {
      const editableLayerIds = resolveBatchLayerTargetIds({
        showSkippedToast: false,
      });
      if (editableLayerIds.length === 0) return;
      safePreviewLayerBlendMode(editableLayerIds, blendMode);
    },
    [resolveBatchLayerTargetIds, safePreviewLayerBlendMode]
  );

  function handleClearLayer(): void {
    const win = window as Window & { __canvasClearLayer?: () => void };
    if (win.__canvasClearLayer) {
      win.__canvasClearLayer();
    }
  }

  function handleAddLayer(): void {
    addLayer({
      name: getNextAutoLayerName(layers, t('layerPanel.defaultLayerName')),
      type: 'raster',
    });
  }

  // Handle rename completion
  const handleRenameComplete = useCallback(
    (id: string, newName: string) => {
      if (newName.trim()) {
        renameLayer(id, newName.trim());
      }
      setEditingLayerId(null);
    },
    [renameLayer]
  );

  // Delete active layer from toolbar
  const handleDeleteActiveLayer = useCallback(() => {
    if (selectedLayerIds.length > 1) {
      safeRemoveLayers(selectedLayerIds);
      return;
    }
    if (activeLayerId) {
      safeRemoveLayer(activeLayerId);
    }
  }, [activeLayerId, safeRemoveLayer, safeRemoveLayers, selectedLayerIds]);

  // Toggle lock on active layer
  const handleToggleActiveLock = useCallback(() => {
    if (activeLayerId) {
      toggleLayerLock(activeLayerId);
    }
  }, [activeLayerId, toggleLayerLock]);

  // F2 shortcut to rename active layer
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (isShortcutEventConsumed(e)) return;
      const shortcutState = useShortcutStore.getState();
      if (shortcutState.initialized) return;
      if (e.key !== 'F2' || editingLayerId || renameDialog.visible) return;
      if (isEditableTarget(e.target)) return;
      if (selectedLayerIds.length > 1) {
        e.preventDefault();
        openRenameDialog(selectedLayerIds, 'batch');
        return;
      }
      if (activeLayerId) {
        e.preventDefault();
        setEditingLayerId(activeLayerId);
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [activeLayerId, editingLayerId, openRenameDialog, renameDialog.visible, selectedLayerIds]);

  useEffect(() => {
    const win = window as Window & { __layerPanelStartRename?: () => void };
    win.__layerPanelStartRename = () => {
      if (editingLayerId || renameDialog.visible) return;
      if (selectedLayerIds.length > 1) {
        openRenameDialog(selectedLayerIds, 'batch');
        return;
      }
      if (activeLayerId) {
        setEditingLayerId(activeLayerId);
      }
    };
    return () => {
      delete win.__layerPanelStartRename;
    };
  }, [activeLayerId, editingLayerId, openRenameDialog, renameDialog.visible, selectedLayerIds]);

  const contextSelectionIds = getContextSelectionIds();
  const contextSelectionCount = contextSelectionIds.length;
  const contextHasLayer = contextMenu.layerId !== null;
  const canMergeContextSelection = contextSelectionCount > 1;
  const canDeleteContextSelection = contextSelectionCount > 0 && layers.length > 1;
  const contextDeleteLabel =
    contextSelectionCount > 1
      ? t('layerPanel.contextMenu.deleteLayers', { count: contextSelectionCount })
      : t('layerPanel.contextMenu.deleteLayer');
  const renameDialogTitle =
    renameDialog.mode === 'batch'
      ? t('layerPanel.renameDialog.batchTitle')
      : t('layerPanel.renameDialog.title');
  const renameDialogInputLabel =
    renameDialog.mode === 'batch'
      ? t('layerPanel.renameDialog.baseName')
      : t('layerPanel.renameDialog.layerName');
  const contextMenuPosition = clampContextMenuPosition(contextMenu.x, contextMenu.y);
  const shortcutCreateLayer = useShortcutLabel('layer.create', 'N');
  const shortcutRenameLayer = useShortcutLabel('layer.rename', 'F2');
  const shortcutOpenCurves = useShortcutLabel('panel.curves.open', 'Ctrl+M');
  const shortcutFreeTransform = useShortcutLabel('transform.free', 'Ctrl+T');
  const shortcutCopyLayerImage = useShortcutLabel('edit.copyLayerImage', 'Ctrl+C');
  const shortcutMergeSelected = useShortcutLabel('layer.mergeSelected', 'Ctrl+E');
  const shortcutMergeAll = useShortcutLabel('layer.mergeAll', 'Ctrl+Alt+E');
  const shortcutDelete = useShortcutLabel('layer.deleteOrClearSelection', 'Delete');

  return (
    <aside className="layer-panel">
      <div
        className="layer-list"
        ref={layerListScroll.containerRef}
        {...layerListScroll.events}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
        }}
        onContextMenu={handleLayerListContextMenu}
      >
        {layers.length === 0 ? (
          <div className="layer-empty">{t('layerPanel.empty')}</div>
        ) : (
          displayLayers.map((layer) => (
            <LayerItem
              key={layer.id}
              layer={layer}
              isActive={activeLayerId === layer.id}
              isSelected={selectedLayerIdSet.has(layer.id)}
              isEditing={editingLayerId === layer.id}
              isDragging={draggedIds.includes(layer.id)}
              isDropTarget={dropTargetId === layer.id}
              thumbDimensions={{ width: thumbWidth, height: thumbHeight }}
              onActivate={handleLayerActivate}
              onToggleVisibility={toggleLayerVisibility}
              onContextMenu={handleContextMenu}
              onDragStart={handleDragStart}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              onDragLeave={handleDragLeave}
              onDragEnd={handleDragEnd}
              onRenameComplete={handleRenameComplete}
              onRenameCancel={() => setEditingLayerId(null)}
              onStartEditing={setEditingLayerId}
            />
          ))
        )}
      </div>

      <footer className="layer-panel-footer">
        <div className={`blend-mode-select ${!activeLayer ? 'disabled' : ''}`} ref={blendMenuRef}>
          <button
            type="button"
            className="blend-mode-trigger"
            disabled={!activeLayer}
            onClick={() => {
              if (blendMenuOpen) {
                closeBlendModeMenu();
                return;
              }
              setBlendMenuOpen(true);
            }}
            aria-haspopup="listbox"
            aria-expanded={blendMenuOpen}
            title={activeBlendModeLabel}
          >
            <span className="blend-mode-trigger-label">{activeBlendModeLabel}</span>
            <span className="blend-mode-trigger-chevron" aria-hidden>
              ▾
            </span>
          </button>

          {blendMenuOpen && activeLayer && (
            <div
              className="blend-mode-dropdown"
              role="listbox"
              aria-label={t('layerPanel.blendMode')}
              onMouseLeave={clearBlendModePreview}
              ref={blendDropdownScroll.containerRef}
              {...blendDropdownScroll.events}
            >
              {BLEND_MODE_MENU_ITEMS.map((item) => {
                if (item.kind === 'separator') {
                  return <div key={item.key} className="blend-mode-divider" aria-hidden />;
                }
                const isActive = item.value === activeBlendMode;
                return (
                  <button
                    key={item.value}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`blend-mode-option ${isActive ? 'active' : ''}`}
                    onMouseEnter={() => previewBatchLayerBlendMode(item.value)}
                    onFocus={() => previewBatchLayerBlendMode(item.value)}
                    onClick={() => {
                      clearBlendModePreview();
                      applyBatchLayerBlendMode(item.value);
                      setBlendMenuOpen(false);
                    }}
                  >
                    {t(item.labelKey)}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <label className="opacity-control">
          <span>{t('layerPanel.opacity')}</span>
          <input
            ref={opacityRangeInput.inputRef}
            type="range"
            min="0"
            max="100"
            value={activeLayer?.opacity ?? 100}
            onChange={(e) => {
              applyBatchLayerOpacity(Number(e.target.value));
            }}
            disabled={!activeLayer}
            {...opacityRangeInput.events}
          />
          <span>{activeLayer?.opacity ?? 100}%</span>
        </label>

        <div className="layer-toolbar">
          <button
            className="toolbar-btn"
            onClick={handleAddLayer}
            title={t('layerPanel.toolbar.newLayer')}
          >
            <Plus size={16} />
          </button>
          <button
            className="toolbar-btn"
            onClick={handleClearLayer}
            title={t('layerPanel.toolbar.clearLayer')}
            disabled={!activeLayerId}
          >
            <Eraser size={16} />
          </button>
          <button
            className={`toolbar-btn ${activeLayer?.locked ? 'active' : ''}`}
            onClick={handleToggleActiveLock}
            title={
              activeLayer?.locked
                ? t('layerPanel.toolbar.unlockLayer')
                : t('layerPanel.toolbar.lockLayer')
            }
            disabled={!activeLayerId}
          >
            {activeLayer?.locked ? <Lock size={16} /> : <Unlock size={16} />}
          </button>
          <button
            className="toolbar-btn danger"
            onClick={handleDeleteActiveLayer}
            title={t('layerPanel.toolbar.deleteLayer')}
            disabled={!activeLayerId || layers.length <= 1}
          >
            <Trash2 size={16} />
          </button>
        </div>
      </footer>

      {/* Context Menu */}
      {contextMenu.visible &&
        createPortal(
          <div
            className="layer-context-menu"
            style={{
              position: 'fixed',
              left: contextMenuPosition.left,
              top: contextMenuPosition.top,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button className="context-menu-item" onClick={handleCreateLayerFromContextMenu}>
              <Plus size={14} />
              <span>{t('layerPanel.contextMenu.newLayer')}</span>
              <span className="context-menu-shortcut">{shortcutCreateLayer}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={handleOpenRenameFromContextMenu}
              disabled={contextSelectionCount === 0}
            >
              <Pencil size={14} />
              <span>
                {contextSelectionCount > 1
                  ? t('layerPanel.contextMenu.batchRename')
                  : t('layerPanel.contextMenu.rename')}
              </span>
              <span className="context-menu-shortcut">{shortcutRenameLayer}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={handleOpenCurvesFromContextMenu}
              disabled={!contextHasLayer}
            >
              <SlidersHorizontal size={14} />
              <span>{t('layerPanel.contextMenu.curvesAdjustment')}</span>
              <span className="context-menu-shortcut">{shortcutOpenCurves}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={handleOpenFreeTransformFromContextMenu}
              disabled={!contextHasLayer}
            >
              <Move size={14} />
              <span>{t('layerPanel.contextMenu.freeTransform')}</span>
              <span className="context-menu-shortcut">{shortcutFreeTransform}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={handleCopyLayerImageFromContextMenu}
              disabled={!contextHasLayer}
            >
              <Copy size={14} />
              <span>{t('commands.edit.copyLayerImage')}</span>
              <span className="context-menu-shortcut">{shortcutCopyLayerImage}</span>
            </button>
            <div className="context-menu-divider" />
            <button
              className="context-menu-item"
              onClick={handleDuplicateLayer}
              disabled={!contextHasLayer}
            >
              <Copy size={14} />
              <span>{t('layerPanel.contextMenu.duplicateLayer')}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={handleMergeLayerSelection}
              disabled={!canMergeContextSelection}
            >
              <FolderPlus size={14} />
              <span>{t('layerPanel.contextMenu.mergeSelectedLayers')}</span>
              <span className="context-menu-shortcut">{shortcutMergeSelected}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={handleMergeAllLayersFromContextMenu}
              disabled={layers.length < 2}
            >
              <Layers size={14} />
              <span>{t('layerPanel.contextMenu.mergeAllLayers')}</span>
              <span className="context-menu-shortcut">{shortcutMergeAll}</span>
            </button>
            <div className="context-menu-divider" />
            <button
              className="context-menu-item danger"
              onClick={handleDeleteLayer}
              disabled={!canDeleteContextSelection}
            >
              <Trash2 size={14} />
              <span>{contextDeleteLabel}</span>
              <span className="context-menu-shortcut">{shortcutDelete}</span>
            </button>
          </div>,
          document.body
        )}

      {renameDialog.visible &&
        createPortal(
          <div className="layer-rename-overlay" onMouseDown={closeRenameDialog}>
            <div
              className="layer-rename-panel mica-panel"
              role="dialog"
              aria-modal="true"
              aria-labelledby="layer-rename-title"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="mica-panel-header layer-rename-header">
                <h2 id="layer-rename-title">{renameDialogTitle}</h2>
              </div>
              <div className="layer-rename-body">
                <label className="layer-rename-label" htmlFor="layer-rename-input">
                  {renameDialogInputLabel}
                </label>
                <input
                  id="layer-rename-input"
                  ref={renameInputRef}
                  className="layer-rename-input"
                  type="text"
                  value={renameDialog.value}
                  data-testid="layer-rename-input"
                  onChange={(e) => handleRenameDialogChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      applyRenameDialog();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      closeRenameDialog();
                    }
                  }}
                />
                {renameDialog.mode === 'batch' && (
                  <p className="layer-rename-tip">{t('layerPanel.renameDialog.batchTip')}</p>
                )}
                <div className="layer-rename-actions">
                  <button type="button" className="layer-rename-btn" onClick={closeRenameDialog}>
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className="layer-rename-btn primary"
                    onClick={applyRenameDialog}
                    disabled={!renameDialog.value.trim()}
                  >
                    {t('common.apply')}
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </aside>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  );
}

function clampContextMenuPosition(x: number, y: number): { left: number; top: number } {
  const maxLeft = Math.max(
    CONTEXT_MENU_GUTTER,
    window.innerWidth - CONTEXT_MENU_ESTIMATED_WIDTH - CONTEXT_MENU_GUTTER
  );
  const maxTop = Math.max(
    CONTEXT_MENU_GUTTER,
    window.innerHeight - CONTEXT_MENU_ESTIMATED_HEIGHT - CONTEXT_MENU_GUTTER
  );
  return {
    left: Math.min(Math.max(x, CONTEXT_MENU_GUTTER), maxLeft),
    top: Math.min(Math.max(y, CONTEXT_MENU_GUTTER), maxTop),
  };
}

interface LayerItemProps {
  layer: {
    id: string;
    name: string;
    visible: boolean;
    locked: boolean;
    thumbnail?: string;
  };
  isActive: boolean;
  isSelected: boolean;
  isEditing: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  thumbDimensions: { width: number; height: number };
  onActivate: (id: string, e: React.MouseEvent) => void;
  onToggleVisibility: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
  onDragStart: (e: React.DragEvent, id: string) => void;
  onDragOver: (e: React.DragEvent, id: string) => void;
  onDrop: (e: React.DragEvent, id: string) => void;
  onDragLeave: () => void;
  onDragEnd: () => void;
  onRenameComplete: (id: string, newName: string) => void;
  onRenameCancel: () => void;
  onStartEditing: (id: string) => void;
}

const LayerItem = memo(function LayerItem({
  layer,
  isActive,
  isSelected,
  isEditing,
  isDragging,
  isDropTarget,
  thumbDimensions,
  onActivate,
  onToggleVisibility,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDrop,
  onDragLeave,
  onDragEnd,
  onRenameComplete,
  onRenameCancel,
  onStartEditing,
}: LayerItemProps) {
  const { t } = useI18n();
  // Track if drag started from handle
  const dragFromHandleRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [editValue, setEditValue] = useState(layer.name);

  // Focus input when editing starts
  useEffect(() => {
    if (isEditing && inputRef.current) {
      setEditValue(layer.name);
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing, layer.name]);

  const handleInputKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onRenameComplete(layer.id, editValue);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onRenameCancel();
    }
  };

  const handleInputBlur = () => {
    onRenameComplete(layer.id, editValue);
  };

  return (
    <div
      className={`layer-item ${isActive ? 'active' : ''} ${isSelected ? 'selected' : ''} ${
        isDragging ? 'dragging' : ''
      } ${isDropTarget ? 'drop-target' : ''} ${layer.locked ? 'locked' : ''}`}
      data-testid="layer-item"
      draggable
      onMouseDown={(e) => {
        // Record if mousedown happened on the drag handle
        const target = e.target as HTMLElement;
        dragFromHandleRef.current = !!target.closest('.drag-handle');
      }}
      onDragStart={(e) => {
        // Only allow drag if mousedown was on the handle
        if (!dragFromHandleRef.current) {
          e.preventDefault();
          return;
        }
        onDragStart(e, layer.id);
      }}
      onDragOver={(e) => onDragOver(e, layer.id)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, layer.id)}
      onDragEnd={onDragEnd}
      onClick={(e) => onActivate(layer.id, e)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onStartEditing(layer.id);
      }}
      onContextMenu={(e) => onContextMenu(e, layer.id)}
    >
      <div className="drag-handle">
        <GripVertical size={14} />
      </div>

      <button
        className={`visibility-toggle ${layer.visible ? 'visible' : 'hidden'}`}
        data-testid="layer-visibility-toggle"
        draggable={false}
        onClick={(e) => {
          e.stopPropagation();
          onToggleVisibility(layer.id);
        }}
        title={
          layer.visible ? t('layerPanel.layerItem.hideLayer') : t('layerPanel.layerItem.showLayer')
        }
      >
        {layer.visible ? <Eye size={14} /> : <EyeOff size={14} />}
      </button>

      <div
        className="layer-thumbnail"
        draggable={false}
        style={{
          width: thumbDimensions.width,
          height: thumbDimensions.height,
        }}
      >
        {layer.thumbnail && <img src={layer.thumbnail} alt={layer.name} draggable={false} />}
      </div>

      {isEditing ? (
        <input
          ref={inputRef}
          className="layer-name-input"
          type="text"
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onKeyDown={handleInputKeyDown}
          onBlur={handleInputBlur}
          onClick={(e) => e.stopPropagation()}
          draggable={false}
        />
      ) : (
        <span className="layer-name" data-testid="layer-name" draggable={false}>
          {layer.name}
        </span>
      )}

      {layer.locked && <Lock size={12} className="lock-indicator" />}
    </div>
  );
});

const MAX_THUMB_HEIGHT = 32;
const MAX_THUMB_WIDTH = 80;

function calculateThumbnailDimensions(
  width: number,
  height: number
): { width: number; height: number } {
  const aspectRatio = width / height;
  const thumbHeight = MAX_THUMB_HEIGHT;
  const thumbWidth = Math.max(
    MAX_THUMB_HEIGHT,
    Math.min(MAX_THUMB_HEIGHT * aspectRatio, MAX_THUMB_WIDTH)
  );

  return { width: thumbWidth, height: thumbHeight };
}
