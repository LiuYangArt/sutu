import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById } from './registry';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';

type DuplicateCommandWindow = Window & {
  __canvasDuplicateActiveLayer?: () => void;
  __canvasBeforeSelectionMutation?: (reason?: string) => void;
};

function getDuplicateCommandWindow(): DuplicateCommandWindow {
  return window as DuplicateCommandWindow;
}

const commandRuntime = {
  trigger: 'shortcut' as const,
  event: null,
  runtimeState: {
    activeContexts: ['tool' as const],
    isEditableTarget: false,
    isComposing: false,
    panelActive: false,
    modalActive: false,
    paletteActive: false,
    target: null,
    event: null,
  },
  setPaletteOpen: vi.fn(),
};

describe('command registry', () => {
  beforeEach(() => {
    delete getDuplicateCommandWindow().__canvasDuplicateActiveLayer;
    delete getDuplicateCommandWindow().__canvasBeforeSelectionMutation;
    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete getDuplicateCommandWindow().__canvasDuplicateActiveLayer;
    delete getDuplicateCommandWindow().__canvasBeforeSelectionMutation;
    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
  });

  it('routes layer.duplicate through canvas active-layer duplicate bridge', () => {
    const duplicateActiveLayer = vi.fn();
    getDuplicateCommandWindow().__canvasDuplicateActiveLayer = duplicateActiveLayer;

    const command = getCommandDefinitionById('layer.duplicate');
    expect(command).not.toBeNull();

    command!.run(commandRuntime);

    expect(duplicateActiveLayer).toHaveBeenCalledTimes(1);
  });

  it('anchors before Ctrl+D deselect and skips separate selection history', () => {
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 2;
    floatingCanvas.height = 2;
    upsertFloatingSelectionSession({
      sessionId: 'floating-deselect',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 0, y: 0, width: 2, height: 2 },
      mask: new ImageData(2, 2),
      floatingCanvas,
      offsetX: 1,
      offsetY: 0,
      canvasWidth: 10,
      canvasHeight: 10,
      revision: 1,
      historyEntryId: 'move-entry',
    });
    const beforeMutation = vi.fn(() => {
      useHistoryStore.getState().pushStroke({
        layerId: 'layer-1',
        entryId: 'move-entry',
        snapshotMode: 'gpu',
      });
      clearFloatingSelectionSession();
    });
    getDuplicateCommandWindow().__canvasBeforeSelectionMutation = beforeMutation;

    getCommandDefinitionById('selection.deselectAll')!.run(commandRuntime);

    expect(beforeMutation).toHaveBeenCalledWith('selection-deselect');
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
    expect(useHistoryStore.getState().undoStack[0]?.type).toBe('stroke');
  });

  it('anchors selection invert through the shared mutation bridge', () => {
    useDocumentStore.setState({ width: 4, height: 3 });
    useSelectionStore.setState({
      hasSelection: true,
      selectionMask: new ImageData(4, 3),
      selectionMaskPending: false,
      selectionPath: [],
      bounds: { x: 0, y: 0, width: 2, height: 2 },
    });
    const beforeMutation = vi.fn();
    getDuplicateCommandWindow().__canvasBeforeSelectionMutation = beforeMutation;

    getCommandDefinitionById('selection.invert')!.run(commandRuntime);

    expect(beforeMutation).toHaveBeenCalledWith('selection-invert');
    expect(useSelectionStore.getState().bounds).toEqual({ x: 0, y: 0, width: 4, height: 3 });
    expect(useHistoryStore.getState().undoStack).toHaveLength(1);
  });

  it('routes Escape cancel without a second selection cancel when floating session exists', () => {
    const floatingCanvas = document.createElement('canvas');
    floatingCanvas.width = 2;
    floatingCanvas.height = 2;
    upsertFloatingSelectionSession({
      sessionId: 'floating-escape-command',
      layerId: 'layer-1',
      ownerTool: 'move',
      sourceBounds: { x: 0, y: 0, width: 2, height: 2 },
      mask: new ImageData(2, 2),
      floatingCanvas,
      offsetX: 1,
      offsetY: 0,
      canvasWidth: 10,
      canvasHeight: 10,
      revision: 1,
      historyEntryId: 'move-entry',
    });
    const beforeMutation = vi.fn(() => clearFloatingSelectionSession());
    const cancelSelection = vi.spyOn(useSelectionStore.getState(), 'cancelSelection');
    getDuplicateCommandWindow().__canvasBeforeSelectionMutation = beforeMutation;

    getCommandDefinitionById('selection.cancel')!.run(commandRuntime);

    expect(beforeMutation).toHaveBeenCalledWith('cancel');
    expect(cancelSelection).not.toHaveBeenCalled();
  });
});
