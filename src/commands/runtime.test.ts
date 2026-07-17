import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchShortcutKeyboardEvent, dispatchShortcutPointerEvent } from '@/commands/runtime';
import { useShortcutStore } from '@/shortcuts/store';
import { useArtboardStore } from '@/stores/artboard';
import { useSettingsStore } from '@/stores/settings';
import { useViewportStore } from '@/stores/viewport';

interface PointerEventInitLike {
  type?: string;
  isPrimary?: boolean;
  button?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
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
    target: init.target ?? null,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as PointerEvent;
}

const initialShortcutState = useShortcutStore.getState();
const initialAppMode = useArtboardStore.getState().appMode;

describe('dispatchShortcutPointerEvent', () => {
  beforeEach(() => {
    useArtboardStore.setState({ appMode: 'canvas-edit' });
    useSettingsStore.setState({ isOpen: false });
    useViewportStore.setState({ skysphereViewMode: 'plane' });
    document.body.innerHTML = '';
  });

  afterEach(() => {
    useShortcutStore.setState({
      bindings: initialShortcutState.defaultBindings,
      bindingLabels: initialShortcutState.bindingLabels,
      commandIdsByBinding: initialShortcutState.commandIdsByBinding,
      paletteOpen: false,
      recording: false,
    });
    useArtboardStore.setState({ appMode: initialAppMode });
    useSettingsStore.setState({ isOpen: false });
    useViewportStore.setState({ skysphereViewMode: 'plane' });
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function bindCommandIds(map: Record<string, string[]>): void {
    useShortcutStore.setState({ commandIdsByBinding: map });
  }

  it('resolves a bound pointer gesture to its command id', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });

    const resolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 2, shiftKey: true })
    );

    expect(resolution).toEqual({ commandId: 'color.openQuickPicker' });
  });

  it('picks the command with the highest active context priority', () => {
    useArtboardStore.setState({ appMode: 'artboard-browse' });
    bindCommandIds({ 'Shift+MouseRight': ['file.newArtboard', 'artboard.newCanvas'] });

    const resolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 2, shiftKey: true })
    );

    expect(resolution).toEqual({ commandId: 'artboard.newCanvas' });
  });

  it('returns at most one command per pointerdown', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker', 'tool.brush'] });

    const resolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 2, shiftKey: true })
    );

    expect(resolution).not.toBeNull();
    expect(Object.keys(resolution!)).toEqual(['commandId']);
  });

  it('returns null when the command palette is active', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });
    useShortcutStore.setState({ paletteOpen: true });

    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('returns null when a modal is active', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });
    useSettingsStore.setState({ isOpen: true });

    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('returns null when the command when-gate rejects', () => {
    bindCommandIds({ 'Shift+MouseRight': ['view.skysphereOrbit'] });

    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('shares when-gates and context priority with keyboard dispatch', () => {
    bindCommandIds({
      F13: ['view.skysphereOrbit'],
      'Shift+MouseRight': ['view.skysphereOrbit'],
    });
    useViewportStore.setState({ skysphereViewMode: 'sphere' });

    const pointerResolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 2, shiftKey: true })
    );
    expect(pointerResolution).toEqual({ commandId: 'view.skysphereOrbit' });

    const keyboardEvent = new KeyboardEvent('keydown', {
      code: 'F13',
      bubbles: true,
      cancelable: true,
    });
    expect(dispatchShortcutKeyboardEvent(keyboardEvent)).toBe(true);
  });

  it('returns null for editable targets like keyboard dispatch does', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    const resolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 2, shiftKey: true, target: input })
    );

    expect(resolution).toBeNull();
  });

  it('returns null for unbound gestures', () => {
    bindCommandIds({});
    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 0, altKey: true }))
    ).toBeNull();
  });

  it('returns null while shortcut recording is active', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });
    useShortcutStore.setState({ recording: true });

    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 2, shiftKey: true }))
    ).toBeNull();
  });

  it('returns null for non-pointerdown events', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });

    expect(
      dispatchShortcutPointerEvent(
        createPointerEvent({ type: 'pointermove', button: 2, shiftKey: true })
      )
    ).toBeNull();
  });

  it('returns null for non-primary pointers', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });

    expect(
      dispatchShortcutPointerEvent(
        createPointerEvent({ isPrimary: false, button: 2, shiftKey: true })
      )
    ).toBeNull();
  });

  it('never runs the command and never touches DOM event controls', () => {
    bindCommandIds({ 'Shift+MouseRight': ['color.openQuickPicker'] });
    const openQuickPanel = vi.fn();
    (
      window as { __canvasOpenColorQuickPanel?: (x: number, y: number) => void }
    ).__canvasOpenColorQuickPanel = openQuickPanel;

    const event = createPointerEvent({ button: 2, shiftKey: true });
    const resolution = dispatchShortcutPointerEvent(event);

    expect(resolution).toEqual({ commandId: 'color.openQuickPicker' });
    expect(openQuickPanel).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();

    delete (window as { __canvasOpenColorQuickPanel?: unknown }).__canvasOpenColorQuickPanel;
  });
});

describe('dispatchShortcutPointerEvent artboard viewport commands', () => {
  beforeEach(() => {
    useArtboardStore.setState({ appMode: 'artboard-browse', canvasEntryState: 'idle' });
    useSettingsStore.setState({ isOpen: false });
    document.body.innerHTML = '';
  });

  afterEach(() => {
    useShortcutStore.setState({
      bindings: initialShortcutState.defaultBindings,
      bindingLabels: initialShortcutState.bindingLabels,
      commandIdsByBinding: initialShortcutState.commandIdsByBinding,
      paletteOpen: false,
      recording: false,
    });
    useArtboardStore.setState({ appMode: initialAppMode });
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('resolves Alt+Shift+MouseLeft to artboard.panViewport with default bindings', () => {
    const resolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 0, altKey: true, shiftKey: true })
    );

    expect(resolution).toEqual({ commandId: 'artboard.panViewport' });
  });

  it('resolves Ctrl+Alt+MouseLeft to artboard.zoomViewport with default bindings', () => {
    const resolution = dispatchShortcutPointerEvent(
      createPointerEvent({ button: 0, ctrlKey: true, altKey: true })
    );

    expect(resolution).toEqual({ commandId: 'artboard.zoomViewport' });
  });

  it('returns null while board persistence blocks interactions', () => {
    useArtboardStore.setState({ canvasEntryState: 'persisting-board' });

    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 0, altKey: true, shiftKey: true }))
    ).toBeNull();
    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 0, ctrlKey: true, altKey: true }))
    ).toBeNull();
  });

  it('returns null outside artboard browse mode', () => {
    useArtboardStore.setState({ appMode: 'canvas-edit' });

    expect(
      dispatchShortcutPointerEvent(createPointerEvent({ button: 0, altKey: true, shiftKey: true }))
    ).toBeNull();
  });
});
