import type { PointerGestureType, ShortcutPlatform } from '@/commands/types';

type ModifierToken = 'Ctrl' | 'Meta' | 'Alt' | 'Shift';

/**
 * A normalized shortcut binding. The pointer gesture type is an explicit
 * property of the binding — never inferred from the command it is attached
 * to — so one mouse chord may own both a Click and a Click Drag command.
 */
export type ShortcutBinding =
  | { kind: 'keyboard'; chord: string }
  | { kind: 'pointer'; chord: string; gesture: PointerGestureType };

const POINTER_KEY_TOKENS = new Set(['MouseLeft', 'MouseRight']);

export function isPointerChord(chord: string): boolean {
  const keyToken = chord.split('+').pop() ?? '';
  return POINTER_KEY_TOKENS.has(keyToken);
}

export function isPointerGestureType(value: unknown): value is PointerGestureType {
  return value === 'click' || value === 'clickDrag';
}

/**
 * Normalize a raw chord string into a structured binding. Pointer chords
 * become `click` bindings unless `pointerGesture` says otherwise; non-pointer
 * chords are always keyboard bindings.
 */
export function normalizeShortcutBinding(
  raw: string,
  pointerGesture: PointerGestureType = 'click'
): ShortcutBinding | null {
  const chord = normalizeBinding(raw);
  if (!chord) return null;
  if (isPointerChord(chord)) {
    return { kind: 'pointer', chord, gesture: pointerGesture };
  }
  return { kind: 'keyboard', chord };
}

/**
 * Stable identity key for a binding, used by lookup maps and conflict
 * detection. Display text is never an identity.
 */
export function bindingLookupKey(binding: ShortcutBinding): string {
  if (binding.kind === 'keyboard') return `keyboard:${binding.chord}`;
  return `pointer:${binding.gesture}:${binding.chord}`;
}

export function uniqueShortcutBindings(bindings: ShortcutBinding[]): ShortcutBinding[] {
  const next: ShortcutBinding[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const key = bindingLookupKey(binding);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(binding);
  }
  return next;
}

/** Canonical developer-facing description used in diagnostics, never in UI. */
export function describeShortcutBinding(binding: ShortcutBinding): string {
  if (binding.kind === 'keyboard') return binding.chord;
  return `${binding.chord} (${binding.gesture})`;
}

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

export interface PointerGestureDisplayLabels {
  click: string;
  clickDrag: string;
}

export function formatShortcutBindingForDisplay(
  binding: ShortcutBinding,
  platform: ShortcutPlatform,
  gestureLabels: PointerGestureDisplayLabels
): string {
  const chordLabel = formatBindingForDisplay(binding.chord, platform);
  if (binding.kind === 'keyboard') return chordLabel;
  if (!chordLabel) return '';
  const gestureLabel =
    binding.gesture === 'clickDrag' ? gestureLabels.clickDrag : gestureLabels.click;
  return `${chordLabel} · ${gestureLabel}`;
}

export function formatShortcutBindingsForDisplay(
  bindings: ShortcutBinding[],
  platform: ShortcutPlatform,
  gestureLabels: PointerGestureDisplayLabels,
  separator: string = ', '
): string {
  return bindings
    .map((binding) => formatShortcutBindingForDisplay(binding, platform, gestureLabels))
    .filter((binding) => binding.length > 0)
    .join(separator);
}
