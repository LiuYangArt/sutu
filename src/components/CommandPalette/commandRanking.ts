import type { CommandDefinition } from '@/commands/types';
import { appHyphenStorageKey } from '@/constants/appMeta';

const RECENT_COMMANDS_STORAGE_KEY = appHyphenStorageKey('recent-palette-commands-v1');
const MAX_RECENT_COMMANDS = 12;

export interface CommandPaletteContextSnapshot {
  isArtboardBrowse: boolean;
  hasSelectedArtboardItem: boolean;
  hasSelection: boolean;
  selectedLayerCount: number;
  isSkysphereDocument: boolean;
}

export interface CommandAvailability {
  available: boolean;
  reasonKey: string | null;
}

const SELECTION_REQUIRED_COMMANDS = new Set([
  'selection.deselectAll',
  'selection.invert',
  'selection.feather',
  'selection.toggleMarchingAnts',
  'selection.cancel',
]);

export function readRecentCommandIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_COMMANDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_COMMANDS);
  } catch {
    return [];
  }
}

export function recordRecentCommandId(commandId: string): string[] {
  const current = readRecentCommandIds();
  const next = [commandId, ...current.filter((id) => id !== commandId)].slice(
    0,
    MAX_RECENT_COMMANDS
  );
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage failures.
    }
  }
  return next;
}

export function evaluateCommandAvailability(
  definition: CommandDefinition,
  ctx: CommandPaletteContextSnapshot
): CommandAvailability {
  const isArtboardOnly =
    definition.contexts.includes('artboard') &&
    !definition.contexts.includes('global') &&
    !definition.contexts.includes('tool');
  if (isArtboardOnly) {
    if (!ctx.isArtboardBrowse) {
      return { available: false, reasonKey: 'commandPalette.unavailable.artboardOnly' };
    }
    if (
      (definition.id === 'artboard.editSelected' || definition.id === 'artboard.deleteSelected') &&
      !ctx.hasSelectedArtboardItem
    ) {
      return { available: false, reasonKey: 'commandPalette.unavailable.requiresSelectedItem' };
    }
    return { available: true, reasonKey: null };
  }

  const isCanvasOnly =
    !definition.contexts.includes('global') &&
    !definition.contexts.includes('artboard') &&
    (definition.contexts.includes('tool') ||
      definition.contexts.includes('canvas2d') ||
      definition.contexts.includes('skysphere') ||
      definition.contexts.includes('panel'));

  if (ctx.isArtboardBrowse && isCanvasOnly) {
    return { available: false, reasonKey: 'commandPalette.unavailable.canvasOnly' };
  }

  if (
    (definition.id === 'view.skysphereOrbit' || definition.id === 'view.skysphereToggle') &&
    !ctx.isSkysphereDocument
  ) {
    return { available: false, reasonKey: 'commandPalette.unavailable.skysphereOnly' };
  }

  if (SELECTION_REQUIRED_COMMANDS.has(definition.id) && !ctx.hasSelection) {
    return { available: false, reasonKey: 'commandPalette.unavailable.requiresSelection' };
  }

  if (definition.id === 'layer.mergeSelected' && ctx.selectedLayerCount < 2) {
    return { available: false, reasonKey: 'commandPalette.unavailable.requiresMultipleLayers' };
  }

  return { available: true, reasonKey: null };
}

/**
 * Returns a positive match score if query matches target (exact > prefix > substring > fuzzy),
 * or 0 if it does not match.
 */
export function scoreFuzzyMatch(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const text = target.toLowerCase();
  if (text === q) return 1000;
  if (text.startsWith(q)) return 700 - Math.min(text.length - q.length, 100);
  const substringIndex = text.indexOf(q);
  if (substringIndex >= 0) {
    const isWordBoundary = substringIndex === 0 || /[\s._/-]/.test(text.charAt(substringIndex - 1));
    return (isWordBoundary ? 500 : 350) - Math.min(substringIndex, 100);
  }

  // Ordered subsequence fuzzy match
  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let ti = 0; ti < text.length && qi < q.length; ti += 1) {
    if (text[ti] === q[qi]) {
      qi += 1;
      consecutive += 1;
      score += 10 + consecutive * 6;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}
