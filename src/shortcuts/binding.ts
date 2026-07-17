import type { ShortcutPlatform } from '@/commands/types';

type ModifierToken = 'Ctrl' | 'Meta' | 'Alt' | 'Shift';

const MODIFIER_ORDER: ModifierToken[] = ['Ctrl', 'Meta', 'Alt', 'Shift'];
const MODIFIER_SET = new Set<ModifierToken>(MODIFIER_ORDER);

function isModifierToken(token: string): token is ModifierToken {
  return MODIFIER_SET.has(token as ModifierToken);
}

function normalizeModifierToken(token: string): ModifierToken | null {
  const lower = token.trim().toLowerCase();
  if (lower === 'ctrl' || lower === 'control') return 'Ctrl';
  if (lower === 'meta' || lower === 'cmd' || lower === 'command') return 'Meta';
  if (lower === 'alt' || lower === 'option' || lower === 'opt') return 'Alt';
  if (lower === 'shift') return 'Shift';
  return null;
}

function normalizeKeyToken(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  const modifier = normalizeModifierToken(trimmed);
  if (modifier) return modifier;

  const lower = trimmed.toLowerCase();
  if (lower === 'esc' || lower === 'escape') return 'Escape';
  if (lower === 'enter' || lower === 'return') return 'Enter';
  if (lower === 'del' || lower === 'delete') return 'Delete';
  if (lower === 'backspace') return 'Backspace';
  if (lower === 'space' || lower === 'spacebar') return 'Space';
  if (
    lower === 'mouseright' ||
    lower === 'mouse-right' ||
    lower === 'mouse right' ||
    lower === 'rightmouse' ||
    lower === 'right-click' ||
    lower === 'rightclick' ||
    lower === 'rightbutton' ||
    lower === 'mouse2'
  ) {
    return 'MouseRight';
  }
  if (
    lower === 'mouseleft' ||
    lower === 'mouse-left' ||
    lower === 'mouse left' ||
    lower === 'leftmouse' ||
    lower === 'left-click' ||
    lower === 'leftclick' ||
    lower === 'leftbutton' ||
    lower === 'mouse1'
  ) {
    return 'MouseLeft';
  }
  if (trimmed === '[' || lower === 'bracketleft') return '[';
  if (trimmed === ']' || lower === 'bracketright') return ']';
  if (/^f([1-9]|1\d|2[0-4])$/i.test(trimmed)) {
    return `F${trimmed.slice(1)}`;
  }
  if (/^[a-z]$/i.test(trimmed)) return trimmed.toUpperCase();
  if (/^\d$/.test(trimmed)) return trimmed;
  return null;
}

function composeBinding(modifiers: Set<ModifierToken>, key: string): string {
  const parts: string[] = [];
  for (const modifier of MODIFIER_ORDER) {
    if (modifiers.has(modifier)) parts.push(modifier);
  }
  parts.push(key);
  return parts.join('+');
}

export function normalizeBinding(binding: string): string | null {
  if (!binding || typeof binding !== 'string') return null;
  const tokens = binding
    .split('+')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;

  const modifiers = new Set<ModifierToken>();
  let key: string | null = null;
  for (const token of tokens) {
    const normalized = normalizeKeyToken(token);
    if (!normalized) return null;
    if (isModifierToken(normalized)) {
      modifiers.add(normalized);
      continue;
    }
    if (key) return null;
    key = normalized;
  }

  if (!key) return null;
  return composeBinding(modifiers, key);
}

function resolveKeyFromKeyboardEvent(event: KeyboardEvent): string | null {
  const { code, key } = event;
  if (/^Key[A-Z]$/i.test(code)) {
    return code.slice(3).toUpperCase();
  }
  if (/^Digit\d$/.test(code)) {
    return code.slice(5);
  }
  if (/^F([1-9]|1\d|2[0-4])$/i.test(code)) {
    return code.toUpperCase();
  }
  switch (code) {
    case 'Backspace':
      return 'Backspace';
    case 'Delete':
      return 'Delete';
    case 'Enter':
    case 'NumpadEnter':
      // Main Enter and Numpad Enter share one logical binding key.
      return 'Enter';
    case 'Escape':
      return 'Escape';
    case 'Space':
      return 'Space';
    case 'BracketLeft':
      return '[';
    case 'BracketRight':
      return ']';
    default: {
      const normalized = normalizeKeyToken(key);
      if (!normalized || isModifierToken(normalized)) return null;
      return normalized;
    }
  }
}

export function keyboardEventToBinding(event: KeyboardEvent): string | null {
  const key = resolveKeyFromKeyboardEvent(event);
  if (!key) return null;

  const modifiers = new Set<ModifierToken>();
  if (event.ctrlKey) modifiers.add('Ctrl');
  if (event.metaKey) modifiers.add('Meta');
  if (event.altKey) modifiers.add('Alt');
  if (event.shiftKey) modifiers.add('Shift');

  return composeBinding(modifiers, key);
}

export function pointerEventToBinding(event: PointerEvent): string | null {
  let buttonKey: 'MouseLeft' | 'MouseRight';
  if (event.button === 0) {
    buttonKey = 'MouseLeft';
  } else if (event.button === 2) {
    buttonKey = 'MouseRight';
  } else {
    return null;
  }

  const modifiers = new Set<ModifierToken>();
  if (event.ctrlKey) modifiers.add('Ctrl');
  if (event.metaKey) modifiers.add('Meta');
  if (event.altKey) modifiers.add('Alt');
  if (event.shiftKey) modifiers.add('Shift');

  return composeBinding(modifiers, buttonKey);
}

export function uniqueNormalizedBindings(bindings: string[]): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const normalized = normalizeBinding(binding);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    next.push(normalized);
  }
  return next;
}

function mapModifierForDisplay(token: ModifierToken, platform: ShortcutPlatform): string {
  if (platform === 'mac') {
    if (token === 'Meta') return 'Cmd';
    if (token === 'Alt') return 'Option';
  } else if (token === 'Meta') {
    return 'Win';
  }
  return token;
}

function mapKeyForDisplay(token: string): string {
  if (token === 'Escape') return 'Esc';
  if (token === 'Space') return 'Space';
  if (token === 'MouseLeft') return 'Mouse Left';
  if (token === 'MouseRight') return 'Mouse Right';
  return token;
}

export function formatBindingForDisplay(
  binding: string | null | undefined,
  platform: ShortcutPlatform
): string {
  if (!binding) return '';
  const normalized = normalizeBinding(binding);
  if (!normalized) return '';
  const tokens = normalized.split('+');
  const rendered = tokens.map((token) => {
    if (isModifierToken(token)) return mapModifierForDisplay(token, platform);
    return mapKeyForDisplay(token);
  });
  return rendered.join('+');
}

export function formatBindingsForDisplay(
  bindings: string[],
  platform: ShortcutPlatform,
  separator: string = ', '
): string {
  return bindings
    .map((binding) => formatBindingForDisplay(binding, platform))
    .filter((binding) => binding.length > 0)
    .join(separator);
}
