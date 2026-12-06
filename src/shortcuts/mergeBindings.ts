import type { CommandContext, CommandDefinition } from '@/commands/types';
import {
  bindingLookupKey,
  describeShortcutBinding,
  uniqueShortcutBindings,
  type ShortcutBinding,
} from '@/shortcuts/binding';
import { detectAllShortcutConflicts } from '@/shortcuts/conflict';

export interface MergedShortcutBindings {
  bindings: Record<string, ShortcutBinding[]>;
  diagnostics: string[];
}

function intersectContexts(
  left: readonly CommandContext[],
  right: readonly CommandContext[]
): CommandContext[] {
  const rightSet = new Set(right);
  return left.filter((context) => rightSet.has(context));
}

function sortedNormalizedDefaults(
  defaults: Record<string, ShortcutBinding[]>,
  commandId: string
): ShortcutBinding[] {
  return uniqueShortcutBindings(defaults[commandId] ?? []);
}

function hasBinding(bindings: ShortcutBinding[] | undefined, lookupKey: string): boolean {
  return (bindings ?? []).some((binding) => bindingLookupKey(binding) === lookupKey);
}

function withoutBinding(
  bindings: ShortcutBinding[] | undefined,
  lookupKey: string
): ShortcutBinding[] {
  return (bindings ?? []).filter((binding) => bindingLookupKey(binding) !== lookupKey);
}

/**
 * Merge a loaded shortcuts file into the registry defaults and adjudicate
 * conflicts at binding granularity.
 *
 * Adjudication contract (per binding, all contenders at once):
 * - candidates are ordered by "registry default owns the binding" first, then
 *   by ascending command id, so the outcome never depends on input object
 *   enumeration order;
 * - a candidate stays a winner only when its contexts are disjoint from every
 *   existing winner, so one binding may legitimately live in disjoint contexts;
 * - losers lose only the conflicted binding and keep every other custom
 *   binding — there is no whole-file fallback;
 * - two registry defaults owning the same binding in intersecting contexts is
 *   a registry bug and throws instead of guessing an owner.
 *
 * Binding identity is the stable lookup key (kind + gesture + chord): a Click
 * and a Click Drag on the same chord are different bindings and never
 * adjudicate against each other.
 */
export function mergeShortcutBindingsWithDiagnostics(
  defaults: Record<string, ShortcutBinding[]>,
  loaded: Record<string, ShortcutBinding[]>,
  definitions: readonly CommandDefinition[]
): MergedShortcutBindings {
  const definitionsById = new Map(definitions.map((definition) => [definition.id, definition]));

  const merged: Record<string, ShortcutBinding[]> = {};
  for (const definition of definitions) {
    if (!Object.prototype.hasOwnProperty.call(loaded, definition.id)) {
      merged[definition.id] = sortedNormalizedDefaults(defaults, definition.id);
      continue;
    }
    merged[definition.id] = uniqueShortcutBindings(loaded[definition.id] ?? []);
  }

  const diagnostics: string[] = [];
  const conflicts = detectAllShortcutConflicts(merged, definitions);
  const conflictedKeys = [
    ...new Set(conflicts.map((conflict) => bindingLookupKey(conflict.binding))),
  ].sort();
  const conflictLabels = new Map<string, string>();
  for (const conflict of conflicts) {
    const key = bindingLookupKey(conflict.binding);
    if (!conflictLabels.has(key)) {
      conflictLabels.set(key, describeShortcutBinding(conflict.binding));
    }
  }

  for (const lookupKey of conflictedKeys) {
    const label = conflictLabels.get(lookupKey) ?? lookupKey;
    const isDefaultOwner = (commandId: string): boolean =>
      hasBinding(sortedNormalizedDefaults(defaults, commandId), lookupKey);
    const contenders = Object.keys(merged)
      .filter((commandId) => hasBinding(merged[commandId], lookupKey))
      .sort((left, right) => {
        const leftDefault = isDefaultOwner(left) ? 0 : 1;
        const rightDefault = isDefaultOwner(right) ? 0 : 1;
        if (leftDefault !== rightDefault) return leftDefault - rightDefault;
        return left.localeCompare(right);
      });

    const defaultOwners = contenders.filter(isDefaultOwner);
    for (let index = 0; index < defaultOwners.length; index += 1) {
      for (let nextIndex = index + 1; nextIndex < defaultOwners.length; nextIndex += 1) {
        const left = definitionsById.get(defaultOwners[index]!);
        const right = definitionsById.get(defaultOwners[nextIndex]!);
        const shared = left && right ? intersectContexts(left.contexts, right.contexts) : [];
        if (shared.length > 0) {
          throw new Error(
            `[shortcuts] registry default binding conflict: ${label} is owned by both ` +
              `${defaultOwners[index]} and ${defaultOwners[nextIndex]} (contexts: ${shared.join(', ')})`
          );
        }
      }
    }

    const winners: string[] = [];
    const losers: string[] = [];
    const winnerReasons = new Map<string, string>();
    const collidedContexts = new Set<CommandContext>();

    for (const contender of contenders) {
      const contenderDefinition = definitionsById.get(contender);
      if (!contenderDefinition) continue;
      let collides = false;
      for (const winner of winners) {
        const winnerDefinition = definitionsById.get(winner);
        if (!winnerDefinition) continue;
        const shared = intersectContexts(contenderDefinition.contexts, winnerDefinition.contexts);
        if (shared.length > 0) {
          collides = true;
          for (const context of shared) collidedContexts.add(context);
          break;
        }
      }
      if (collides) {
        losers.push(contender);
        continue;
      }
      if (winners.length === 0) {
        winnerReasons.set(
          contender,
          isDefaultOwner(contender) ? 'registry default' : 'command id order'
        );
      } else {
        winnerReasons.set(contender, 'disjoint contexts');
      }
      winners.push(contender);
    }

    for (const loser of losers) {
      merged[loser] = withoutBinding(merged[loser], lookupKey);
    }

    if (losers.length > 0) {
      const winnerSummary = winners
        .map((winner) => `${winner} (${winnerReasons.get(winner) ?? 'unknown'})`)
        .join(', ');
      diagnostics.push(
        `Conflict on ${label}: contenders=[${contenders.join(', ')}], ` +
          `winners=[${winnerSummary}], losers=[${losers.join(', ')}], ` +
          `shared contexts=[${[...collidedContexts].sort().join(', ')}]; ` +
          'losers keep their other bindings'
      );
    }
  }

  const remaining = detectAllShortcutConflicts(merged, definitions);
  if (remaining.length > 0) {
    const summary = remaining
      .map(
        (conflict) =>
          `${describeShortcutBinding(conflict.binding)} (${conflict.commandId} vs ${conflict.otherCommandId} ` +
          `in ${conflict.sharedContexts.join(', ')})`
      )
      .join('; ');
    throw new Error(`[shortcuts] unresolved binding conflicts after adjudication: ${summary}`);
  }

  return { bindings: merged, diagnostics };
}
