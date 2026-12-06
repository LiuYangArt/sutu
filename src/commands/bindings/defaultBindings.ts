import type { CommandDefinition, DefaultBinding, ShortcutPlatform } from '@/commands/types';
import {
  bindingLookupKey,
  isPointerChord,
  normalizeBinding,
  type ShortcutBinding,
} from '@/shortcuts/binding';

export function normalizeDefaultBinding(entry: DefaultBinding): ShortcutBinding | null {
  if (typeof entry === 'string') {
    const chord = normalizeBinding(entry);
    if (!chord) return null;
    return isPointerChord(chord)
      ? { kind: 'pointer', chord, gesture: 'click' }
      : { kind: 'keyboard', chord };
  }
  const chord = normalizeBinding(entry.pointer);
  if (!chord || !isPointerChord(chord)) return null;
  return { kind: 'pointer', chord, gesture: entry.gesture };
}

function sanitizeBindings(
  commandId: string,
  bindings: readonly DefaultBinding[]
): ShortcutBinding[] {
  const unique = new Set<string>();
  const next: ShortcutBinding[] = [];
  for (const entry of bindings) {
    const normalized = normalizeDefaultBinding(entry);
    if (!normalized) {
      const printable = typeof entry === 'string' ? entry : entry.pointer;
      if (printable.trim().length > 0) {
        console.warn(`[shortcuts] Invalid default binding dropped for ${commandId}: ${printable}`);
      }
      continue;
    }
    const key = bindingLookupKey(normalized);
    if (unique.has(key)) continue;
    unique.add(key);
    next.push(normalized);
  }
  return next;
}

export function resolveCommandDefaultBindings(
  definition: CommandDefinition,
  platform: ShortcutPlatform
): ShortcutBinding[] {
  return sanitizeBindings(
    definition.id,
    platform === 'mac' ? definition.defaultBindings.mac : definition.defaultBindings.windows
  );
}

export function buildDefaultBindingsMap(
  definitions: readonly CommandDefinition[],
  platform: ShortcutPlatform
): Record<string, ShortcutBinding[]> {
  const result: Record<string, ShortcutBinding[]> = {};
  for (const definition of definitions) {
    result[definition.id] = resolveCommandDefaultBindings(definition, platform);
  }
  return result;
}
