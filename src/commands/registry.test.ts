import { registerStackActions } from '@/document/stackActions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById, getCommandDefinitions } from './registry';
import { registerArtboardWorkspaceActions } from '@/artboard/actionBridge';
import {
  buildDefaultBindingsMap,
  normalizeDefaultBinding,
} from '@/commands/bindings/defaultBindings';
import { mergeShortcutBindingsWithDiagnostics } from '@/shortcuts/mergeBindings';
import { useArtboardStore } from '@/stores/artboard';
import {
  clearFloatingSelectionSession,
  upsertFloatingSelectionSession,
} from '@/stores/floatingSelectionSession';
import { useDocumentStore } from '@/stores/document';
import { useHistoryStore } from '@/stores/history';
import { useSelectionStore } from '@/stores/selection';
import { useTransformToolbarStore } from '@/stores/transformToolbar';

type DuplicateCommandWindow = Window & {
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
    delete getDuplicateCommandWindow().__canvasBeforeSelectionMutation;
    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete getDuplicateCommandWindow().__canvasBeforeSelectionMutation;
    clearFloatingSelectionSession();
    useHistoryStore.getState().clear();
  });

  it('routes layer.duplicate through a targeted document action', () => {
    const duplicateActiveLayer = vi.fn();
    const detach = registerStackActions(duplicateActiveLayer);
    const old = useDocumentStore.getState().activeLayerId;
    useDocumentStore.setState({ activeLayerId: 'source' });

    const command = getCommandDefinitionById('layer.duplicate');
    expect(command).not.toBeNull();

    command!.run(commandRuntime);

    detach();
    useDocumentStore.setState({ activeLayerId: old });
    expect(duplicateActiveLayer).toHaveBeenCalledWith({
      type: 'layer.duplicate',
      id: 'source',
      selectionOnly: useSelectionStore.getState().hasSelection,
    });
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

  it('routes Escape to the active transform without cancelling its original selection', () => {
    const onCancel = vi.fn();
    const cancel = vi.spyOn(useSelectionStore.getState(), 'cancelSelection');
    try {
      useTransformToolbarStore.setState({ isActive: true, onCancel });
      getCommandDefinitionById('selection.cancel')!.run(commandRuntime);
      expect(onCancel).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      cancel.mockRestore();
      useTransformToolbarStore.getState().reset();
    }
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

describe('registry default bindings audit', () => {
  it('keeps every registry default binding normalizable on both platforms', () => {
    for (const definition of getCommandDefinitions()) {
      for (const platform of ['windows', 'mac'] as const) {
        for (const binding of definition.defaultBindings[platform]) {
          expect(
            normalizeDefaultBinding(binding),
            `${definition.id} ${platform} binding "${JSON.stringify(binding)}" must normalize`
          ).not.toBeNull();
        }
      }
    }
  });

  it('never lets two registry defaults own the same binding in intersecting contexts', () => {
    for (const platform of ['windows', 'mac'] as const) {
      const defaults = buildDefaultBindingsMap(getCommandDefinitions(), platform);
      expect(
        () => mergeShortcutBindingsWithDiagnostics(defaults, {}, getCommandDefinitions()),
        `registry defaults must be conflict-free on ${platform}`
      ).not.toThrow();
    }
  });
});

describe('artboard navigation commands', () => {
  const runtimeState = {
    activeContexts: ['artboard' as const],
    isEditableTarget: false,
    isComposing: false,
    panelActive: false,
    modalActive: false,
    paletteActive: false,
    target: null,
    event: null,
  };

  const initialArtboardState = useArtboardStore.getState();

  beforeEach(() => {
    useArtboardStore.setState({
      appMode: 'artboard-browse',
      canvasEntryState: 'idle',
      selectedItemId: 'item-1',
    });
  });

  afterEach(() => {
    useArtboardStore.setState({
      appMode: initialArtboardState.appMode,
      canvasEntryState: initialArtboardState.canvasEntryState,
      selectedItemId: initialArtboardState.selectedItemId,
    });
  });

  it('gates artboard.editSelected on browse mode, persistence, and selection', () => {
    const command = getCommandDefinitionById('artboard.editSelected');
    expect(command).not.toBeNull();

    expect(command!.when!(runtimeState)).toBe(true);

    useArtboardStore.setState({ selectedItemId: null });
    expect(command!.when!(runtimeState)).toBe(false);

    useArtboardStore.setState({ selectedItemId: 'item-1', canvasEntryState: 'persisting-board' });
    expect(command!.when!(runtimeState)).toBe(false);

    useArtboardStore.setState({ canvasEntryState: 'idle', appMode: 'artboard-inline-edit' });
    expect(command!.when!(runtimeState)).toBe(false);
  });

  it('gates artboard pan/zoom viewport commands on interactive browse mode', () => {
    const pan = getCommandDefinitionById('artboard.panViewport');
    const zoom = getCommandDefinitionById('artboard.zoomViewport');
    expect(pan).not.toBeNull();
    expect(zoom).not.toBeNull();

    expect(pan!.when!(runtimeState)).toBe(true);
    expect(zoom!.when!(runtimeState)).toBe(true);

    useArtboardStore.setState({ canvasEntryState: 'persisting-board' });
    expect(pan!.when!(runtimeState)).toBe(false);

    useArtboardStore.setState({ canvasEntryState: 'idle', appMode: 'artboard-inline-edit' });
    expect(pan!.when!(runtimeState)).toBe(false);

    useArtboardStore.setState({ appMode: 'canvas-edit' });
    expect(zoom!.when!(runtimeState)).toBe(false);
  });

  it('declares rebindable user-visible pointer defaults for pan/zoom', () => {
    const pan = getCommandDefinitionById('artboard.panViewport');
    const zoom = getCommandDefinitionById('artboard.zoomViewport');

    expect(pan!.visibility).toBe('user');
    expect(zoom!.visibility).toBe('user');
    expect(pan!.defaultBindings).toEqual({
      windows: [{ pointer: 'Alt+Shift+MouseLeft', gesture: 'clickDrag' }],
      mac: [{ pointer: 'Alt+Shift+MouseLeft', gesture: 'clickDrag' }],
    });
    expect(zoom!.defaultBindings).toEqual({
      windows: [{ pointer: 'Ctrl+Alt+MouseLeft', gesture: 'clickDrag' }],
      mac: [{ pointer: 'Ctrl+Alt+MouseLeft', gesture: 'clickDrag' }],
    });
    expect(pan!.run(commandRuntime)).toBeUndefined();
    expect(zoom!.run(commandRuntime)).toBeUndefined();
  });

  it('throws with the command id when the editSelected action bridge is missing', () => {
    const command = getCommandDefinitionById('artboard.editSelected');

    expect(() => command!.run(commandRuntime)).toThrowError(/artboard\.editSelected/);
  });

  it('routes editSelected through the registered workspace action bridge', () => {
    const command = getCommandDefinitionById('artboard.editSelected');
    const enterSelectedCanvas = vi.fn();
    const unregister = registerArtboardWorkspaceActions({ enterSelectedCanvas });

    command!.run(commandRuntime);
    expect(enterSelectedCanvas).toHaveBeenCalledTimes(1);

    unregister();
    expect(() => command!.run(commandRuntime)).toThrowError(/artboard\.editSelected/);
  });
});

describe('merge command canonical bindings', () => {
  it('locks mergeSelected/mergeAll defaults on both platforms', () => {
    const mergeSelected = getCommandDefinitionById('layer.mergeSelected');
    const mergeAll = getCommandDefinitionById('layer.mergeAll');

    expect(mergeSelected).not.toBeNull();
    expect(mergeAll).not.toBeNull();
    expect(mergeSelected!.defaultBindings).toEqual({
      windows: ['Ctrl+E'],
      mac: ['Meta+E'],
    });
    // Ctrl+Alt+Shift+E is a time-boxed compatibility secondary binding
    // (TODO(0.23.0) in the registry); the canonical binding is Ctrl+Alt+E.
    expect(mergeAll!.defaultBindings).toEqual({
      windows: ['Ctrl+Alt+E', 'Ctrl+Alt+Shift+E'],
      mac: ['Meta+Alt+E'],
    });
  });
});
