import { describe, expect, it } from 'vitest';
import {
  formatBindingForDisplay,
  keyboardEventToBinding,
  normalizeBinding,
  pointerEventToBinding,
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
