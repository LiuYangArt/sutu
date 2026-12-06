import type { CommandContext, CommandDefinition } from '@/commands/types';
import {
  bindingLookupKey,
  uniqueShortcutBindings,
  type ShortcutBinding,
} from '@/shortcuts/binding';

export interface ShortcutConflict {
  commandId: string;
  otherCommandId: string;
  binding: ShortcutBinding;
  sharedContexts: CommandContext[];
}

function resolveSharedContexts(
  left: CommandDefinition,
  right: CommandDefinition
): CommandContext[] {
  const rightSet = new Set(right.contexts);
  return left.contexts.filter((context) => rightSet.has(context));
}

function getCommand(
  definitionsById: Map<string, CommandDefinition>,
  commandId: string
): CommandDefinition | null {
  return definitionsById.get(commandId) ?? null;
}

/**
 * Index bindings by their stable lookup key (kind + gesture + chord), so a
 * Click and a Click Drag on the same chord never collide while identical
 * chord + gesture pairs do.
 */
function toBindingKeyMap(bindings: ShortcutBinding[] | undefined): Map<string, ShortcutBinding> {
  const map = new Map<string, ShortcutBinding>();
  for (const binding of uniqueShortcutBindings(bindings ?? [])) {
    map.set(bindingLookupKey(binding), binding);
  }
  return map;
}

export function detectConflictsForCommand(
  commandId: string,
  candidateBindings: ShortcutBinding[],
  allBindings: Record<string, ShortcutBinding[]>,
  definitionsById: Map<string, CommandDefinition>
): ShortcutConflict[] {
  const definition = getCommand(definitionsById, commandId);
  if (!definition) return [];

  const conflicts: ShortcutConflict[] = [];
  const candidateMap = toBindingKeyMap(candidateBindings);
  if (candidateMap.size === 0) return conflicts;

  for (const [otherCommandId, otherBindings] of Object.entries(allBindings)) {
    if (otherCommandId === commandId) continue;
    const otherDefinition = getCommand(definitionsById, otherCommandId);
    if (!otherDefinition) continue;
    const sharedContexts = resolveSharedContexts(definition, otherDefinition);
    if (sharedContexts.length === 0) continue;

    const otherMap = toBindingKeyMap(otherBindings);
    for (const [key, binding] of candidateMap) {
      if (!otherMap.has(key)) continue;
      conflicts.push({
        commandId,
        otherCommandId,
        binding,
        sharedContexts,
      });
    }
  }

  return conflicts;
}

export function detectAllShortcutConflicts(
  allBindings: Record<string, ShortcutBinding[]>,
  definitions: readonly CommandDefinition[]
): ShortcutConflict[] {
  const definitionsById = new Map(definitions.map((definition) => [definition.id, definition]));
  const conflicts: ShortcutConflict[] = [];
  const commandIds = Object.keys(allBindings);

  for (let index = 0; index < commandIds.length; index += 1) {
    const commandId = commandIds[index];
    if (!commandId) continue;
    const definition = definitionsById.get(commandId);
    if (!definition) continue;

    const leftMap = toBindingKeyMap(allBindings[commandId]);
    if (leftMap.size === 0) continue;

    for (let nextIndex = index + 1; nextIndex < commandIds.length; nextIndex += 1) {
      const otherCommandId = commandIds[nextIndex];
      if (!otherCommandId) continue;
      const otherDefinition = definitionsById.get(otherCommandId);
      if (!otherDefinition) continue;
      const sharedContexts = resolveSharedContexts(definition, otherDefinition);
      if (sharedContexts.length === 0) continue;

      const rightMap = toBindingKeyMap(allBindings[otherCommandId]);
      for (const [key, binding] of leftMap) {
        if (!rightMap.has(key)) continue;
        conflicts.push({
          commandId,
          otherCommandId,
          binding,
          sharedContexts,
        });
      }
    }
  }

  return conflicts;
}
