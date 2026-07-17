import { describe, expect, it } from 'vitest';
import {
  bindingLookupKey,
  describeShortcutBinding,
  formatBindingForDisplay,
  formatShortcutBindingForDisplay,
  isPointerChord,
  keyboardEventToBinding,
  normalizeBinding,
  normalizeShortcutBinding,
  pointerEventToBinding,
  uniqueShortcutBindings,
  type ShortcutBinding,
} from '@/shortcuts/binding';

function createKeyboardEvent(init: {
  code: string;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    code: init.code,
    key: init.key ?? init.code,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    altKey: init.altKey ?? false,
    shiftKey: init.shiftKey ?? false,
  });
}

function createPointerEvent(init: {
  button: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}): PointerEvent {
  return init as PointerEvent;
}

describe('shortcut binding Enter key', () => {
  it('normalizes Enter token aliases to the single logical Enter key', () => {
    expect(normalizeBinding('Enter')).toBe('Enter');
    expect(normalizeBinding('enter')).toBe('Enter');
    expect(normalizeBinding('return')).toBe('Enter');
  });

  it('keeps modifier order stable for Enter bindings', () => {
    expect(normalizeBinding('shift+ctrl+enter')).toBe('Ctrl+Shift+Enter');
  });

  it('maps both main Enter and Numpad Enter to the logical Enter binding', () => {
    expect(keyboardEventToBinding(createKeyboardEvent({ code: 'Enter', key: 'Enter' }))).toBe(
      'Enter'
    );
    expect(keyboardEventToBinding(createKeyboardEvent({ code: 'NumpadEnter', key: 'Enter' }))).toBe(
      'Enter'
    );
  });

  it('combines modifiers for both physical Enter keys', () => {
    expect(
      keyboardEventToBinding(createKeyboardEvent({ code: 'Enter', key: 'Enter', shiftKey: true }))
    ).toBe('Shift+Enter');
    expect(
      keyboardEventToBinding(
        createKeyboardEvent({ code: 'NumpadEnter', key: 'Enter', ctrlKey: true })
      )
    ).toBe('Ctrl+Enter');
  });

  it('formats Enter for settings display', () => {
    expect(formatBindingForDisplay('Enter', 'windows')).toBe('Enter');
  });
});

describe('shortcut binding pointer gestures', () => {
  it('normalizes right mouse bindings', () => {
    expect(normalizeBinding('Shift+MouseRight')).toBe('Shift+MouseRight');
    expect(normalizeBinding('shift+right-click')).toBe('Shift+MouseRight');
  });

  it('normalizes left mouse binding aliases', () => {
    expect(normalizeBinding('MouseLeft')).toBe('MouseLeft');
    expect(normalizeBinding('mouseleft')).toBe('MouseLeft');
    expect(normalizeBinding('mouse-left')).toBe('MouseLeft');
    expect(normalizeBinding('mouse left')).toBe('MouseLeft');
    expect(normalizeBinding('leftmouse')).toBe('MouseLeft');
    expect(normalizeBinding('left-click')).toBe('MouseLeft');
    expect(normalizeBinding('leftclick')).toBe('MouseLeft');
    expect(normalizeBinding('leftbutton')).toBe('MouseLeft');
    expect(normalizeBinding('mouse1')).toBe('MouseLeft');
  });

  it('keeps modifier order stable for mouse bindings', () => {
    expect(normalizeBinding('shift+alt+MouseLeft')).toBe('Alt+Shift+MouseLeft');
    expect(normalizeBinding('alt+ctrl+MouseLeft')).toBe('Ctrl+Alt+MouseLeft');
  });

  it('creates a binding from right-button pointer events', () => {
    const event = createPointerEvent({ button: 2, shiftKey: true });
    expect(pointerEventToBinding(event)).toBe('Shift+MouseRight');
  });

  it('creates a binding from left-button pointer events', () => {
    expect(pointerEventToBinding(createPointerEvent({ button: 0 }))).toBe('MouseLeft');
    expect(
      pointerEventToBinding(createPointerEvent({ button: 0, altKey: true, shiftKey: true }))
    ).toBe('Alt+Shift+MouseLeft');
    expect(
      pointerEventToBinding(createPointerEvent({ button: 0, ctrlKey: true, altKey: true }))
    ).toBe('Ctrl+Alt+MouseLeft');
  });

  it('returns null for non-left non-right pointer buttons', () => {
    expect(pointerEventToBinding(createPointerEvent({ button: 1 }))).toBeNull();
    expect(pointerEventToBinding(createPointerEvent({ button: 3 }))).toBeNull();
  });

  it('formats right mouse bindings for settings display', () => {
    expect(formatBindingForDisplay('Shift+MouseRight', 'windows')).toBe('Shift+Mouse Right');
  });

  it('formats left mouse bindings for settings display', () => {
    expect(formatBindingForDisplay('Alt+Shift+MouseLeft', 'windows')).toBe('Alt+Shift+Mouse Left');
    expect(formatBindingForDisplay('Ctrl+Alt+MouseLeft', 'mac')).toBe('Ctrl+Option+Mouse Left');
  });
});

describe('structured shortcut bindings', () => {
  const gestureLabels = { click: 'Click', clickDrag: 'Click Drag' };

  it('detects pointer chords by their key token', () => {
    expect(isPointerChord('MouseRight')).toBe(true);
    expect(isPointerChord('Shift+MouseLeft')).toBe(true);
    expect(isPointerChord('Ctrl+Alt+MouseLeft')).toBe(true);
    expect(isPointerChord('Ctrl+S')).toBe(false);
    expect(isPointerChord('Mouse')).toBe(false);
  });

  it('normalizes plain chords into keyboard bindings', () => {
    expect(normalizeShortcutBinding('ctrl+s')).toEqual({ kind: 'keyboard', chord: 'Ctrl+S' });
  });

  it('normalizes pointer chords into click bindings by default', () => {
    expect(normalizeShortcutBinding('shift+mouseright')).toEqual({
      kind: 'pointer',
      chord: 'Shift+MouseRight',
      gesture: 'click',
    });
  });

  it('normalizes pointer chords into click drag bindings when requested', () => {
    expect(normalizeShortcutBinding('MouseRight', 'clickDrag')).toEqual({
      kind: 'pointer',
      chord: 'MouseRight',
      gesture: 'clickDrag',
    });
  });

  it('ignores the gesture hint for keyboard chords', () => {
    expect(normalizeShortcutBinding('Ctrl+S', 'clickDrag')).toEqual({
      kind: 'keyboard',
      chord: 'Ctrl+S',
    });
  });

  it('returns null for invalid chords', () => {
    expect(normalizeShortcutBinding('NotAKey')).toBeNull();
  });

  it('builds stable lookup keys that include kind and gesture', () => {
    expect(bindingLookupKey({ kind: 'keyboard', chord: 'Ctrl+S' })).toBe('keyboard:Ctrl+S');
    expect(bindingLookupKey({ kind: 'pointer', chord: 'MouseRight', gesture: 'click' })).toBe(
      'pointer:click:MouseRight'
    );
    expect(bindingLookupKey({ kind: 'pointer', chord: 'MouseRight', gesture: 'clickDrag' })).toBe(
      'pointer:clickDrag:MouseRight'
    );
  });

  it('lets click and click drag coexist on one chord as distinct identities', () => {
    const click = normalizeShortcutBinding('MouseRight', 'click')!;
    const drag = normalizeShortcutBinding('MouseRight', 'clickDrag')!;
    expect(bindingLookupKey(click)).not.toBe(bindingLookupKey(drag));
    expect(uniqueShortcutBindings([click, drag])).toEqual([click, drag]);
  });

  it('dedupes bindings by lookup key instead of display text', () => {
    const first = normalizeShortcutBinding('shift+mouseright', 'click')!;
    const second = normalizeShortcutBinding('Shift+MouseRight', 'click')!;
    const keyboard = normalizeShortcutBinding('Shift+MouseRight'.replace('MouseRight', 'S'))!;
    expect(uniqueShortcutBindings([first, second, keyboard])).toEqual([first, keyboard]);
  });

  it('never conflates keyboard and pointer bindings that render alike', () => {
    const pointer = normalizeShortcutBinding('MouseLeft')!;
    const keyboard: ShortcutBinding = { kind: 'keyboard', chord: 'MouseLeft' };
    expect(bindingLookupKey(pointer)).not.toBe(bindingLookupKey(keyboard));
  });

  it('formats pointer bindings with chord and gesture labels', () => {
    expect(
      formatShortcutBindingForDisplay(
        { kind: 'pointer', chord: 'MouseRight', gesture: 'clickDrag' },
        'windows',
        gestureLabels
      )
    ).toBe('Mouse Right · Click Drag');
    expect(
      formatShortcutBindingForDisplay(
        { kind: 'pointer', chord: 'Shift+MouseRight', gesture: 'click' },
        'windows',
        gestureLabels
      )
    ).toBe('Shift+Mouse Right · Click');
  });

  it('formats keyboard bindings without a gesture suffix', () => {
    expect(
      formatShortcutBindingForDisplay(
        { kind: 'keyboard', chord: 'Ctrl+S' },
        'windows',
        gestureLabels
      )
    ).toBe('Ctrl+S');
  });

  it('describes bindings canonically for diagnostics', () => {
    expect(describeShortcutBinding({ kind: 'keyboard', chord: 'Ctrl+F12' })).toBe('Ctrl+F12');
    expect(
      describeShortcutBinding({ kind: 'pointer', chord: 'MouseRight', gesture: 'clickDrag' })
    ).toBe('MouseRight (clickDrag)');
  });
});
