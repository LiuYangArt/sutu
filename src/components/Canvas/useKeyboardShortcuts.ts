import { useEffect, useRef, useState, useCallback, type MutableRefObject } from 'react';
import { isShortcutEventConsumed } from '@/commands/runtime';
import { useSelectionStore, didSelectionChange } from '@/stores/selection';
import { useHistoryStore } from '@/stores/history';
import { floatingEditSessionStore } from './floatingEdit/public';
import { useShortcutStore } from '@/shortcuts/store';
import { ToolType } from '@/stores/tool';
import { stepBrushSizeBySliderProgress } from '@/utils/sliderScales';

const TEXT_EDITING_COMMAND_CODES = new Set([
  'KeyA',
  'KeyZ',
  'KeyY',
  'KeyX',
  'KeyC',
  'KeyV',
  'KeyJ',
]);

const TEXT_EDITABLE_INPUT_TYPES = new Set([
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) {
    const inputType = target.type?.toLowerCase() ?? 'text';
    return TEXT_EDITABLE_INPUT_TYPES.has(inputType);
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

function isTextEditingCommand(code: string): boolean {
  return TEXT_EDITING_COMMAND_CODES.has(code);
}

interface UseKeyboardShortcutsParams {
  currentTool: ToolType;
  currentSize: number;
  setTool: (tool: ToolType) => void;
  setCurrentSize: (size: number) => void;
  handleUndo: () => void;
  handleRedo: () => void;
  selectAll: (width: number, height: number) => void;
  deselectAll: () => void;
  cancelSelection: () => void;
  width: number;
  height: number;
  setIsPanning: (isPanning: boolean) => void;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  onBeforeSelectionMutation?: (reason?: string) => void;
  handleDuplicateActiveLayer?: () => void;
  handleCopyImage?: () => void | Promise<void>;
  handleCreateLayer?: () => void;
  handleMergeSelectedLayers?: () => void;
  handleMergeAllLayers?: () => void;
  handleOpenCurvesPanel?: () => void;
  handleToggleHistoryPanel?: () => void;
  handleOpenFreeTransform?: () => void;
  abortCurrentStroke?: () => void | Promise<void>;
  isDrawingRef?: MutableRefObject<boolean>;
}

export function useKeyboardShortcuts({
  currentTool,
  currentSize,
  setTool,
  setCurrentSize,
  handleUndo,
  handleRedo,
  selectAll,
  deselectAll,
  cancelSelection,
  width,
  height,
  setIsPanning,
  panStartRef,
  onBeforeSelectionMutation,
  handleDuplicateActiveLayer,
  handleCopyImage,
  handleCreateLayer,
  handleMergeSelectedLayers,
  handleMergeAllLayers,
  handleOpenCurvesPanel,
  handleToggleHistoryPanel,
  handleOpenFreeTransform,
  abortCurrentStroke,
  isDrawingRef,
}: UseKeyboardShortcutsParams): {
  spacePressed: boolean;
  spacePressedRef: MutableRefObject<boolean>;
} {
  const [spacePressed, setSpacePressed] = useState(false);
  const spacePressedRef = useRef(false);
  const pushSelection = useHistoryStore((s) => s.pushSelection);
  const recordSelectionChange = useCallback(
    (action: () => void, reason = 'selection-mutation'): void => {
      const selStore = useSelectionStore.getState();
      const skipSelectionHistory = floatingEditSessionStore.hasActive();
      onBeforeSelectionMutation?.(reason);
      const before = selStore.createSnapshot();
      action();
      const after = selStore.createSnapshot();
      if (!skipSelectionHistory && didSelectionChange(before, after)) {
        pushSelection(before);
      }
    },
    [onBeforeSelectionMutation, pushSelection]
  );

  const toggleSelectionShape = useCallback((): void => {
    const selectionState = useSelectionStore.getState();
    if (selectionState.selectionShape === 'rect') {
      selectionState.setSelectionShape('circle');
      return;
    }
    selectionState.setSelectionShape('rect');
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isShortcutEventConsumed(e)) return;
      const shortcutState = useShortcutStore.getState();
      const isUnifiedMode = shortcutState.initialized;
      const editableTarget = isEditableTarget(e.target);
      if (e.code === 'Space' && !e.repeat && !editableTarget) {
        spacePressedRef.current = true;
        setSpacePressed(true);
      }
      if (isUnifiedMode) {
        if (e.code === 'Space' && !editableTarget) {
          e.preventDefault();
        }
        return;
      }

      // 优先处理修饰键组合 (Undo/Redo/Selection)
      if (e.ctrlKey || e.metaKey) {
        if (
          isEditableTarget(e.target) &&
          (isTextEditingCommand(e.code) ||
            e.code === 'KeyE' ||
            e.code === 'KeyM' ||
            e.code === 'KeyH' ||
            e.code === 'KeyT')
        ) {
          return;
        }
        if (e.repeat) {
          return;
        }

        switch (e.code) {
          case 'KeyZ': {
            e.preventDefault();
            e.stopPropagation();
            if (e.shiftKey) {
              handleRedo();
            } else {
              handleUndo();
            }
            return;
          }
          case 'KeyY': {
            e.preventDefault();
            e.stopPropagation();
            handleRedo();
            return;
          }
          case 'KeyA': {
            // Ctrl+A: Select All
            e.preventDefault();
            recordSelectionChange(() => selectAll(width, height), 'selection-select-all');
            return;
          }
          case 'KeyD': {
            // Ctrl+D: Deselect
            e.preventDefault();
            recordSelectionChange(() => deselectAll(), 'selection-deselect');
            return;
          }
          case 'KeyJ': {
            e.preventDefault();
            handleDuplicateActiveLayer?.();
            return;
          }
          case 'KeyC': {
            e.preventDefault();
            void handleCopyImage?.();
            return;
          }
          case 'KeyE': {
            if (e.altKey && !e.shiftKey) {
              e.preventDefault();
              handleMergeAllLayers?.();
              return;
            }
            if (!e.altKey && !e.shiftKey) {
              e.preventDefault();
              handleMergeSelectedLayers?.();
              return;
            }
            return;
          }
          case 'KeyM': {
            e.preventDefault();
            handleOpenCurvesPanel?.();
            return;
          }
          case 'KeyH': {
            if (e.shiftKey) {
              e.preventDefault();
              handleToggleHistoryPanel?.();
              return;
            }
            return;
          }
          case 'KeyT': {
            e.preventDefault();
            handleOpenFreeTransform?.();
            return;
          }
          case 'KeyV': {
            // Let native paste event flow through so clipboard image reading can
            // use event.clipboardData without triggering permission prompts.
            return;
          }
          default:
            return;
        }
      }

      // Skip tool shortcuts if focus is on input elements (e.g., search boxes)
      // Allow Ctrl/Meta combos (handled above) and ESC to work normally
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }

      // ESC: Cancel selection move or creation
      if (e.code === 'Escape') {
        if (currentTool === 'fan-brush' && isDrawingRef?.current) {
          e.preventDefault();
          e.stopImmediatePropagation();
          void abortCurrentStroke?.();
          return;
        }
        const selState = useSelectionStore.getState();
        if (floatingEditSessionStore.hasActive()) {
          onBeforeSelectionMutation?.('cancel');
          return;
        }
        onBeforeSelectionMutation?.();
        if (selState.isMoving) {
          selState.cancelMove();
        } else {
          cancelSelection();
        }
        return;
      }

      // 忽略不需要重复触发的按键 (除了 [] 笔刷大小调节)
      const isBracket = e.code === 'BracketLeft' || e.code === 'BracketRight';
      if (e.repeat && !isBracket) return;

      switch (e.code) {
        case 'Space':
          e.preventDefault();
          spacePressedRef.current = true;
          setSpacePressed(true);
          break;

        // Alt key handling is delegated to useAltEyedropper
        // to ensure it captures the first keydown event (repeat: false)

        case 'KeyZ':
          if (!e.altKey) {
            e.preventDefault();
            if (currentTool !== 'zoom') setTool('zoom');
          }
          break;

        case 'BracketLeft':
          e.preventDefault();
          setCurrentSize(stepBrushSizeBySliderProgress(currentSize, -1));
          break;

        case 'BracketRight':
          e.preventDefault();
          setCurrentSize(stepBrushSizeBySliderProgress(currentSize, 1));
          break;

        case 'KeyB':
          if (!e.altKey) {
            e.preventDefault();
            setTool('brush');
          }
          break;

        case 'KeyN':
          if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            e.preventDefault();
            handleCreateLayer?.();
          }
          break;

        case 'KeyE':
          if (!e.altKey) {
            e.preventDefault();
            setTool('eraser');
          }
          break;

        case 'KeyM':
          if (!e.altKey) {
            e.preventDefault();
            if (e.shiftKey) {
              toggleSelectionShape();
            }
            setTool('select');
          }
          break;

        case 'KeyG':
          if (!e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            setTool('gradient');
          }
          break;

        case 'KeyS':
          if (!e.altKey && !e.ctrlKey) {
            e.preventDefault();
            setTool('lasso');
          }
          break;

        case 'KeyV':
          if (!e.altKey && !e.ctrlKey) {
            e.preventDefault();
            setTool('move');
          }
          break;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        spacePressedRef.current = false;
        setSpacePressed(false);
        if (panStartRef.current === null) {
          setIsPanning(false);
        }
      }
      // Alt key release is handled in useAltEyedropper
    };

    const handleWindowBlur = () => {
      spacePressedRef.current = false;
      setSpacePressed(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [
    setIsPanning,
    handleUndo,
    handleRedo,
    currentTool,
    setTool,
    currentSize,
    setCurrentSize,
    selectAll,
    deselectAll,
    cancelSelection,
    width,
    height,
    panStartRef,
    recordSelectionChange,
    onBeforeSelectionMutation,
    handleDuplicateActiveLayer,
    handleCopyImage,
    handleCreateLayer,
    handleMergeSelectedLayers,
    handleMergeAllLayers,
    handleOpenCurvesPanel,
    handleToggleHistoryPanel,
    handleOpenFreeTransform,
    abortCurrentStroke,
    isDrawingRef,
    toggleSelectionShape,
  ]);

  return { spacePressed, spacePressedRef };
}
