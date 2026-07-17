import type { CommandDefinition, ShortcutPlatform } from '@/commands/types';
import { normalizeBinding } from '@/shortcuts/binding';

function sanitizeBindings(commandId: string, bindings: string[]): string[] {
  const unique = new Set<string>();
  const next: string[] = [];
  for (const binding of bindings) {
    const normalized = normalizeBinding(binding);
    if (!normalized) {
      if (binding.trim().length > 0) {
        console.warn(`[shortcuts] Invalid default binding dropped for ${commandId}: ${binding}`);
      }
      continue;
    }
    if (unique.has(normalized)) continue;
    unique.add(normalized);
    next.push(normalized);
  }
  return next;
}

export function resolveCommandDefaultBindings(
  definition: CommandDefinition,
  platform: ShortcutPlatform
): string[] {
  return sanitizeBindings(
    definition.id,
    platform === 'mac' ? definition.defaultBindings.mac : definition.defaultBindings.windows
  );
}

export function buildDefaultBindingsMap(
  definitions: CommandDefinition[],
  platform: ShortcutPlatform
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const definition of definitions) {
    result[definition.id] = resolveCommandDefaultBindings(definition, platform);
  }
  return result;
}
