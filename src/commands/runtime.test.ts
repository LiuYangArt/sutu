import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dispatchShortcutKeyboardEvent,
  executeCommandById,
  executeResolvedPointerShortcut,
  resolvePointerShortcutGestures,
} from '@/commands/runtime';
import { useShortcutStore } from '@/shortcuts/store';
import { useAppExitStore } from '@/stores/appExit';
import { useArtboardStore } from '@/stores/artboard';
import { useDocumentStore } from '@/stores/document';
import { useSettingsStore } from '@/stores/settings';
import { useToolStore } from '@/stores/tool';
import { useViewportStore } from '@/stores/viewport';

interface PointerEventInitLike {
  type?: string;
  isPrimary?: boolean;
  button?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  clientX?: number;
  clientY?: number;
  target?: EventTarget | null;
}

function createPointerEvent(init: PointerEventInitLike = {}): PointerEvent {
  return {
    type: init.type ?? 'pointerdown',
    isPrimary: init.isPrimary ?? true,
    button: init.button ?? 0,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    target: init.target ?? null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as PointerEvent;
}

const initialShortcutState = useShortcutStore.getState();
const initialAppMode = useArtboardStore.getState().appMode;
const initialToolState = useToolStore.getState();
const initialDocumentMetadata = useDocumentStore.getState().metadata;

function restoreStores(): void {
  useAppExitStore.getState().reset();
  useShortcutStore.setState({
    bindings: initialShortcutState.defaultBindings,
    bindingLabels: initialShortcutState.bindingLabels,
    commandIdsByBinding: initialShortcutState.commandIdsByBinding,
    paletteOpen: false,
    recording: false,
  });
  useArtboardStore.setState({ appMode: initialAppMode, canvasEntryState: 'idle' });
  useSettingsStore.setState({ isOpen: false });
  useViewportStore.setState({ skysphereViewMode: 'plane' });
  useToolStore.setState({ ...initialToolState, currentTool: 'brush' });
  useDocumentStore.setState({ metadata: initialDocumentMetadata });
  document.body.innerHTML = '';
}

describe('resolvePointerShortcutGestures', () => {
  beforeEach(() => {
    restoreStores();
  });

  afterEach(() => {
    restoreStores();
    vi.restoreAllMocks();
  });

  function bindCommandIds(map: Record<string, string[]>): void {
    useShortcutStore.setState({ commandIdsByBinding: map });
  }

  it('resolves a bound click gesture to its command id', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });

    const resolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 2, shiftKey: true })
    );

    expect(resolution?.click?.commandId).toBe('color.openQuickPicker');
    expect(resolution?.clickDrag).toBeNull();
  });

  it('resolves a bound click drag gesture to its command id', () => {
    bindCommandIds({ 'pointer:clickDrag:MouseRight': ['brush.adjustParameters'] });

    const resolution = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));

    expect(resolution?.clickDrag?.commandId).toBe('brush.adjustParameters');
    expect(resolution?.click).toBeNull();
  });

  it('resolves click and click drag candidates of one chord in a single pass', () => {
    // Registry defaults: MouseRight Click opens the canvas context menu,
    // MouseRight Click Drag adjusts brush parameters (canvas2d, brush tool).
    const resolution = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));

    expect(resolution?.click?.commandId).toBe('canvas.contextMenu');
    expect(resolution?.clickDrag?.commandId).toBe('brush.adjustParameters');
  });

  it('shares one captured runtime state between both gesture candidates', () => {
    const resolution = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));

    expect(resolution?.click?.runtimeState).toBe(resolution?.clickDrag?.runtimeState);
    expect(resolution?.click?.runtimeState.activeContexts).toContain('canvas2d');
  });

  it('prefers the skysphere drag command over the canvas2d one in sphere mode', () => {
    useDocumentStore.setState({
      metadata: { ...initialDocumentMetadata, documentKind: 'skysphere' },
    });
    useViewportStore.setState({ skysphereViewMode: 'sphere' });

    const resolution = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));

    expect(resolution?.clickDrag?.commandId).toBe('view.skysphereOrbit');
    expect(resolution?.click?.commandId).toBe('canvas.contextMenu');
    expect(resolution?.clickDrag?.runtimeState.activeContexts).toContain('skysphere');
    expect(resolution?.clickDrag?.runtimeState.activeContexts).toContain('tool');
  });

  it('drops the brush adjust candidate when the tool is not brush or eraser', () => {
    useToolStore.setState({ ...initialToolState, currentTool: 'move' });

    const resolution = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));

    expect(resolution?.clickDrag).toBeNull();
    expect(resolution?.click?.commandId).toBe('canvas.contextMenu');
  });

  it('picks the command with the highest active context priority', () => {
    useArtboardStore.setState({ appMode: 'artboard-browse' });
    bindCommandIds({
      'pointer:click:Shift+MouseRight': ['file.newArtboard', 'artboard.newCanvas'],
    });

    const resolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 2, shiftKey: true })
    );

    expect(resolution?.click?.commandId).toBe('artboard.newCanvas');
  });

  it('returns null when the command palette is active', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });
    useShortcutStore.setState({ paletteOpen: true });

    expect(
      resolvePointerShortcutGestures(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('returns null when a modal is active', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });
    useSettingsStore.setState({ isOpen: true });

    expect(
      resolvePointerShortcutGestures(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('returns null when the command when-gate rejects', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['view.skysphereOrbit'] });

    expect(
      resolvePointerShortcutGestures(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('shares when-gates and context priority with keyboard dispatch', () => {
    bindCommandIds({
      'keyboard:F13': ['view.skysphereOrbit'],
      'pointer:click:Shift+MouseRight': ['view.skysphereOrbit'],
    });
    useDocumentStore.setState({
      metadata: { ...initialDocumentMetadata, documentKind: 'skysphere' },
    });
    useViewportStore.setState({ skysphereViewMode: 'sphere' });

    const pointerResolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 2, shiftKey: true })
    );
    expect(pointerResolution?.click?.commandId).toBe('view.skysphereOrbit');

    const keyboardEvent = new KeyboardEvent('keydown', {
      code: 'F13',
      bubbles: true,
      cancelable: true,
    });
    expect(dispatchShortcutKeyboardEvent(keyboardEvent)).toBe(true);
  });

  it('returns null for editable targets like keyboard dispatch does', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    const resolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 2, shiftKey: true, target: input })
    );

    expect(resolution).toBeNull();
  });

  it('returns null for unbound gestures', () => {
    bindCommandIds({});
    expect(
      resolvePointerShortcutGestures(createPointerEvent({ button: 0, altKey: true }))
    ).toBeNull();
  });

  it('returns null while shortcut recording is active', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });
    useShortcutStore.setState({ recording: true });

    expect(
      resolvePointerShortcutGestures(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('returns null for non-pointerdown events', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });

    expect(
      resolvePointerShortcutGestures(
        createPointerEvent({ type: 'pointermove', button: 2, shiftKey: true })
      )
    ).toBeNull();
  });

  it('returns null for non-primary pointers', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });

    expect(
      resolvePointerShortcutGestures(
        createPointerEvent({ isPrimary: false, button: 2, shiftKey: true })
      )
    ).toBeNull();
  });

  it('never runs the command and never touches DOM event controls', () => {
    bindCommandIds({ 'pointer:click:Shift+MouseRight': ['color.openQuickPicker'] });
    const openQuickPanel = vi.fn();
    (
      window as { __canvasOpenColorQuickPanel?: (x: number, y: number) => void }
    ).__canvasOpenColorQuickPanel = openQuickPanel;

    const event = createPointerEvent({ button: 2, shiftKey: true });
    const resolution = resolvePointerShortcutGestures(event);

    expect(resolution?.click?.commandId).toBe('color.openQuickPicker');
    expect(openQuickPanel).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();

    delete (window as { __canvasOpenColorQuickPanel?: unknown }).__canvasOpenColorQuickPanel;
  });
});

describe('executeResolvedPointerShortcut', () => {
  beforeEach(() => {
    restoreStores();
  });

  afterEach(() => {
    restoreStores();
    vi.restoreAllMocks();
  });

  it('executes the resolved click command with the pointerup event', () => {
    const openQuickPanel = vi.fn();
    (
      window as { __canvasOpenColorQuickPanel?: (x: number, y: number) => void }
    ).__canvasOpenColorQuickPanel = openQuickPanel;

    const resolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 2, shiftKey: true, clientX: 10, clientY: 20 })
    );
    expect(resolution?.click?.commandId).toBe('color.openQuickPicker');

    const executed = executeResolvedPointerShortcut(
      resolution!.click!,
      createPointerEvent({ type: 'pointerup', button: 2, shiftKey: true, clientX: 12, clientY: 24 })
    );

    expect(executed).toBe(true);
    expect(openQuickPanel).toHaveBeenCalledWith(12, 24);

    delete (window as { __canvasOpenColorQuickPanel?: unknown }).__canvasOpenColorQuickPanel;
  });

  it('executes without re-running the pointerdown gates', () => {
    const openContextMenu = vi.fn();
    (
      window as { __canvasOpenContextMenu?: (x: number, y: number) => void }
    ).__canvasOpenContextMenu = openContextMenu;

    const resolution = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));
    expect(resolution?.click?.commandId).toBe('canvas.contextMenu');

    // A modal opening mid-sequence must not block the already-resolved Click.
    useSettingsStore.setState({ isOpen: true });
    expect(
      executeResolvedPointerShortcut(
        resolution!.click!,
        createPointerEvent({ type: 'pointerup', button: 2, clientX: 5, clientY: 6 })
      )
    ).toBe(true);
    expect(openContextMenu).toHaveBeenCalledWith(5, 6);

    delete (window as { __canvasOpenContextMenu?: unknown }).__canvasOpenContextMenu;
  });

  it('returns false for an unknown command id', () => {
    const runtimeState = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }))!.click!
      .runtimeState;
    expect(
      executeResolvedPointerShortcut(
        { commandId: 'ghost.command', runtimeState },
        createPointerEvent()
      )
    ).toBe(false);
  });
});

describe('resolvePointerShortcutGestures artboard viewport commands', () => {
  beforeEach(() => {
    useArtboardStore.setState({ appMode: 'artboard-browse', canvasEntryState: 'idle' });
    useSettingsStore.setState({ isOpen: false });
    document.body.innerHTML = '';
  });

  afterEach(() => {
    restoreStores();
    vi.restoreAllMocks();
  });

  it('resolves Alt+Shift+MouseLeft to artboard.panViewport click drag with default bindings', () => {
    const resolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 0, altKey: true, shiftKey: true })
    );

    expect(resolution?.clickDrag?.commandId).toBe('artboard.panViewport');
    expect(resolution?.click).toBeNull();
  });

  it('resolves Ctrl+Alt+MouseLeft to artboard.zoomViewport click drag with default bindings', () => {
    const resolution = resolvePointerShortcutGestures(
      createPointerEvent({ button: 0, ctrlKey: true, altKey: true })
    );

    expect(resolution?.clickDrag?.commandId).toBe('artboard.zoomViewport');
    expect(resolution?.click).toBeNull();
  });

  it('returns null while board persistence blocks interactions', () => {
    useArtboardStore.setState({ canvasEntryState: 'persisting-board' });

    expect(
      resolvePointerShortcutGestures(
        createPointerEvent({ button: 0, altKey: true, shiftKey: true })
      )
    ).toBeNull();
    expect(
      resolvePointerShortcutGestures(createPointerEvent({ button: 0, ctrlKey: true, altKey: true }))
    ).toBeNull();
  });

  it('returns null outside artboard browse mode', () => {
    useArtboardStore.setState({ appMode: 'canvas-edit' });

    expect(
      resolvePointerShortcutGestures(
        createPointerEvent({ button: 0, altKey: true, shiftKey: true })
      )
    ).toBeNull();
  });
});

describe('app exit shortcut gating', () => {
  beforeEach(() => {
    restoreStores();
  });

  afterEach(() => {
    restoreStores();
    vi.restoreAllMocks();
  });

  it('blocks keyboard shortcuts, direct commands, and pointer shortcuts while appExit phase is non-idle and restores on reset', () => {
    const openContextMenu = vi.fn();
    (window as { __canvasOpenContextMenu?: unknown }).__canvasOpenContextMenu = openContextMenu;

    const resolvedBeforeExit = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));
    expect(resolvedBeforeExit?.click?.commandId).toBe('canvas.contextMenu');

    useAppExitStore.getState().setSaving();

    const keyEvent = new KeyboardEvent('keydown', {
      key: 'z',
      code: 'KeyZ',
      ctrlKey: true,
      cancelable: true,
    });
    expect(dispatchShortcutKeyboardEvent(keyEvent)).toBe(false);
    expect(executeCommandById('canvas.contextMenu', 'palette')).toBe(false);
    expect(resolvePointerShortcutGestures(createPointerEvent({ button: 2 }))).toBeNull();
    expect(
      executeResolvedPointerShortcut(
        resolvedBeforeExit!.click!,
        createPointerEvent({ type: 'pointerup', button: 2, clientX: 4, clientY: 8 })
      )
    ).toBe(false);
    expect(openContextMenu).not.toHaveBeenCalled();

    // Error overlay phase continues blocking shortcuts until user cancels exit.
    useAppExitStore.getState().setError('disk full');
    expect(dispatchShortcutKeyboardEvent(keyEvent)).toBe(false);
    expect(resolvePointerShortcutGestures(createPointerEvent({ button: 2 }))).toBeNull();

    // Cancel exit -> resets to idle and restores shortcuts immediately.
    useAppExitStore.getState().reset();
    const resolvedAfterReset = resolvePointerShortcutGestures(createPointerEvent({ button: 2 }));
    expect(resolvedAfterReset?.click?.commandId).toBe('canvas.contextMenu');
    expect(
      executeResolvedPointerShortcut(
        resolvedAfterReset!.click!,
        createPointerEvent({ type: 'pointerup', button: 2, clientX: 12, clientY: 16 })
      )
    ).toBe(true);
    expect(openContextMenu).toHaveBeenCalledWith(12, 16);

    delete (window as { __canvasOpenContextMenu?: unknown }).__canvasOpenContextMenu;
  });
});
