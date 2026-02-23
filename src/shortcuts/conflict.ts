import type { CommandContext, CommandDefinition } from '@/commands/types';
import { uniqueNormalizedBindings } from '@/shortcuts/binding';

export interface ShortcutConflict {
  commandId: string;
  otherCommandId: string;
  binding: string;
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

function toBindingSet(bindings: string[] | undefined): Set<string> {
  return new Set(uniqueNormalizedBindings(bindings ?? []));
}

export function detectConflictsForCommand(
  commandId: string,
  candidateBindings: string[],
  allBindings: Record<string, string[]>,
  definitionsById: Map<string, CommandDefinition>
): ShortcutConflict[] {
  const definition = getCommand(definitionsById, commandId);
  if (!definition) return [];

  const conflicts: ShortcutConflict[] = [];
  const candidateSet = toBindingSet(candidateBindings);
  if (candidateSet.size === 0) return conflicts;

  for (const [otherCommandId, otherBindings] of Object.entries(allBindings)) {
    if (otherCommandId === commandId) continue;
    const otherDefinition = getCommand(definitionsById, otherCommandId);
    if (!otherDefinition) continue;
    const sharedContexts = resolveSharedContexts(definition, otherDefinition);
    if (sharedContexts.length === 0) continue;

    const otherSet = toBindingSet(otherBindings);
    for (const binding of candidateSet) {
      if (!otherSet.has(binding)) continue;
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
  allBindings: Record<string, string[]>,
  definitions: CommandDefinition[]
): ShortcutConflict[] {
  const definitionsById = new Map(definitions.map((definition) => [definition.id, definition]));
  const conflicts: ShortcutConflict[] = [];
  const commandIds = Object.keys(allBindings);

  for (let index = 0; index < commandIds.length; index += 1) {
    const commandId = commandIds[index];
    if (!commandId) continue;
    const definition = definitionsById.get(commandId);
    if (!definition) continue;

    const leftBindings = toBindingSet(allBindings[commandId]);
    if (leftBindings.size === 0) continue;

    for (let nextIndex = index + 1; nextIndex < commandIds.length; nextIndex += 1) {
      const otherCommandId = commandIds[nextIndex];
      if (!otherCommandId) continue;
      const otherDefinition = definitionsById.get(otherCommandId);
      if (!otherDefinition) continue;
      const sharedContexts = resolveSharedContexts(definition, otherDefinition);
      if (sharedContexts.length === 0) continue;

      const rightBindings = toBindingSet(allBindings[otherCommandId]);
      for (const binding of leftBindings) {
        if (!rightBindings.has(binding)) continue;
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
