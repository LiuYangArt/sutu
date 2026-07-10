import { describe, expect, it } from 'vitest';
import {
  formatBindingForDisplay,
  normalizeBinding,
  pointerEventToBinding,
} from '@/shortcuts/binding';

describe('shortcut binding pointer gestures', () => {
  it('normalizes right mouse bindings', () => {
    expect(normalizeBinding('Shift+MouseRight')).toBe('Shift+MouseRight');
    expect(normalizeBinding('shift+right-click')).toBe('Shift+MouseRight');
  });

  it('creates a binding from right-button pointer events', () => {
    const event = { button: 2, shiftKey: true } as PointerEvent;
    expect(pointerEventToBinding(event)).toBe('Shift+MouseRight');
  });

  it('formats right mouse bindings for settings display', () => {
    expect(formatBindingForDisplay('Shift+MouseRight', 'windows')).toBe('Shift+Mouse Right');
  });
});
