import { create } from 'zustand';
import { buildDefaultBindingsMap } from '@/commands/bindings/defaultBindings';
import {
  getDefaultRoutingMode,
  loadRoutingModeOverride,
  persistRoutingModeOverride,
  type ShortcutRoutingMode,
} from '@/commands/routingMode';
import { getCommandDefinitions } from '@/commands/registry';
import type { CommandDefinition, ShortcutPlatform } from '@/commands/types';
import { detectPlatformKind } from '@/utils/platform';
import {
  formatBindingsForDisplay,
  normalizeBinding,
  uniqueNormalizedBindings,
} from '@/shortcuts/binding';
import {
  detectAllShortcutConflicts,
  detectConflictsForCommand,
  type ShortcutConflict,
} from '@/shortcuts/conflict';
import { loadShortcutsFile, saveShortcutsFile } from '@/shortcuts/persistence';
import { createShortcutsFile, parseShortcutsFile } from '@/shortcuts/schema';

interface SetCommandBindingsResult {
  ok: boolean;
  error?: string;
  conflicts?: ShortcutConflict[];
}

interface ImportBindingsResult {
  ok: boolean;
  error?: string;
  conflicts?: ShortcutConflict[];
}

interface ShortcutStoreState {
  platform: ShortcutPlatform;
  commandDefinitions: CommandDefinition[];
  defaultBindings: Record<string, string[]>;
  bindings: Record<string, string[]>;
  bindingLabels: Record<string, string>;
  commandIdsByBinding: Record<string, string[]>;
  routingMode: ShortcutRoutingMode;
  paletteOpen: boolean;
  recording: boolean;
  initialized: boolean;
  loading: boolean;
  loadError: string | null;
  initialize: () => Promise<void>;
  setPaletteOpen: (open: boolean) => void;
  setRecording: (recording: boolean) => void;
  setRoutingMode: (mode: ShortcutRoutingMode) => void;
  setCommandBindings: (commandId: string, bindings: string[]) => SetCommandBindingsResult;
  resetCommandBindings: (commandId: string) => void;
  resetAllBindings: () => void;
  importBindingsFromJson: (rawText: string) => ImportBindingsResult;
  exportBindingsToJson: () => string;
  getBindingsForCommand: (commandId: string) => string[];
  getCommandIdsForBinding: (binding: string) => string[];
}

const commandDefinitions = getCommandDefinitions();
const definitionsById = new Map(
  commandDefinitions.map((definition) => [definition.id, definition])
);
const knownCommandIds = new Set(commandDefinitions.map((definition) => definition.id));

function resolveShortcutPlatform(): ShortcutPlatform {
  const platform = detectPlatformKind();
  if (platform === 'macos' || platform === 'ios') return 'mac';
  return 'windows';
}

function mergeKnownBindings(
  defaults: Record<string, string[]>,
  loaded: Record<string, string[]>
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [commandId, defaultBindings] of Object.entries(defaults)) {
    if (!knownCommandIds.has(commandId)) continue;
    if (!Object.prototype.hasOwnProperty.call(loaded, commandId)) {
      next[commandId] = [...defaultBindings];
      continue;
    }
    const candidate = loaded[commandId];
    next[commandId] = uniqueNormalizedBindings(candidate ?? []);
  }
  return next;
}

function buildBindingLabels(
  bindings: Record<string, string[]>,
  platform: ShortcutPlatform
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const definition of commandDefinitions) {
    labels[definition.id] = formatBindingsForDisplay(bindings[definition.id] ?? [], platform);
  }
  return labels;
}

function buildCommandIdsByBinding(bindings: Record<string, string[]>): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const definition of commandDefinitions) {
    const commandId = definition.id;
    const list = uniqueNormalizedBindings(bindings[commandId] ?? []);
    for (const binding of list) {
      if (!next[binding]) next[binding] = [];
      next[binding].push(commandId);
    }
  }
  return next;
}

function buildDerivedState(
  bindings: Record<string, string[]>,
  platform: ShortcutPlatform
): Pick<ShortcutStoreState, 'bindingLabels' | 'commandIdsByBinding'> {
  return {
    bindingLabels: buildBindingLabels(bindings, platform),
    commandIdsByBinding: buildCommandIdsByBinding(bindings),
  };
}

function logWarnings(warnings: string[]): void {
  if (warnings.length === 0) return;
  for (const warning of warnings) {
    console.warn(`[shortcuts] ${warning}`);
  }
}

async function persistShortcuts(
  bindings: Record<string, string[]>,
  routingMode: ShortcutRoutingMode
): Promise<void> {
  await saveShortcutsFile(createShortcutsFile(bindings, routingMode));
}

const platform = resolveShortcutPlatform();
const defaultBindings = buildDefaultBindingsMap(commandDefinitions, platform);
const initialDerived = buildDerivedState(defaultBindings, platform);

export const useShortcutStore = create<ShortcutStoreState>((set, get) => ({
  platform,
  commandDefinitions,
  defaultBindings,
  bindings: defaultBindings,
  bindingLabels: initialDerived.bindingLabels,
  commandIdsByBinding: initialDerived.commandIdsByBinding,
  routingMode: loadRoutingModeOverride() ?? getDefaultRoutingMode(),
  paletteOpen: false,
  recording: false,
  initialized: false,
  loading: false,
  loadError: null,

  initialize: async () => {
    const state = get();
    if (state.initialized || state.loading) return;
    set({ loading: true, loadError: null });

    const loaded = await loadShortcutsFile(knownCommandIds);
    logWarnings(loaded.warnings);

    let nextBindings = state.defaultBindings;
    let nextRoutingMode = state.routingMode;

    if (loaded.file) {
      const candidateBindings = mergeKnownBindings(state.defaultBindings, loaded.file.bindings);
      const conflicts = detectAllShortcutConflicts(candidateBindings, commandDefinitions);
      if (conflicts.length > 0) {
        console.warn(
          '[shortcuts] Loaded shortcuts.json has conflicts, fallback to defaults',
          conflicts
        );
      } else {
        nextBindings = candidateBindings;
      }
      if (loaded.file.routingMode) {
        nextRoutingMode = loaded.file.routingMode;
      }
    }

    const derived = buildDerivedState(nextBindings, state.platform);
    set({
      bindings: nextBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
      routingMode: nextRoutingMode,
      initialized: true,
      loading: false,
      loadError: null,
    });
    persistRoutingModeOverride(nextRoutingMode);
  },

  setPaletteOpen: (open) => {
    set({ paletteOpen: open });
  },

  setRecording: (recording) => {
    set({ recording });
  },

  setRoutingMode: (mode) => {
    const state = get();
    if (state.routingMode === mode) return;
    set({ routingMode: mode });
    persistRoutingModeOverride(mode);
    void persistShortcuts(state.bindings, mode);
  },

  setCommandBindings: (commandId, nextBindings) => {
    const state = get();
    if (!definitionsById.has(commandId)) {
      return { ok: false, error: `Unknown command id: ${commandId}` };
    }

    const normalized = uniqueNormalizedBindings(nextBindings);
    const candidateBindings = {
      ...state.bindings,
      [commandId]: normalized,
    };
    const conflicts = detectConflictsForCommand(
      commandId,
      normalized,
      candidateBindings,
      definitionsById
    );
    if (conflicts.length > 0) {
      return { ok: false, conflicts };
    }

    const derived = buildDerivedState(candidateBindings, state.platform);
    set({
      bindings: candidateBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
    });
    void persistShortcuts(candidateBindings, state.routingMode);
    return { ok: true };
  },

  resetCommandBindings: (commandId) => {
    const state = get();
    if (!definitionsById.has(commandId)) return;
    const candidateBindings = {
      ...state.bindings,
      [commandId]: [...(state.defaultBindings[commandId] ?? [])],
    };
    const derived = buildDerivedState(candidateBindings, state.platform);
    set({
      bindings: candidateBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
    });
    void persistShortcuts(candidateBindings, state.routingMode);
  },

  resetAllBindings: () => {
    const state = get();
    const candidateBindings = mergeKnownBindings(state.defaultBindings, {});
    const derived = buildDerivedState(candidateBindings, state.platform);
    set({
      bindings: candidateBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
    });
    void persistShortcuts(candidateBindings, state.routingMode);
  },

  importBindingsFromJson: (rawText) => {
    const state = get();
    const parsed = parseShortcutsFile(rawText, knownCommandIds);
    logWarnings(parsed.warnings);
    if (!parsed.file) {
      return { ok: false, error: 'Invalid shortcuts file' };
    }

    const candidateBindings = mergeKnownBindings(state.defaultBindings, parsed.file.bindings);
    const conflicts = detectAllShortcutConflicts(candidateBindings, commandDefinitions);
    if (conflicts.length > 0) {
      return { ok: false, conflicts };
    }

    const nextRoutingMode = parsed.file.routingMode ?? state.routingMode;
    const derived = buildDerivedState(candidateBindings, state.platform);
    set({
      bindings: candidateBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
      routingMode: nextRoutingMode,
    });
    persistRoutingModeOverride(nextRoutingMode);
    void persistShortcuts(candidateBindings, nextRoutingMode);
    return { ok: true };
  },

  exportBindingsToJson: () => {
    const state = get();
    return JSON.stringify(createShortcutsFile(state.bindings, state.routingMode), null, 2);
  },

  getBindingsForCommand: (commandId) => {
    const state = get();
    return state.bindings[commandId] ?? [];
  },

  getCommandIdsForBinding: (binding) => {
    const normalized = normalizeBinding(binding);
    if (!normalized) return [];
    const state = get();
    return state.commandIdsByBinding[normalized] ?? [];
  },
}));

export async function initializeShortcuts(): Promise<void> {
  await useShortcutStore.getState().initialize();
}

export function useShortcutLabel(commandId: string, fallback: string = ''): string {
  return useShortcutStore((state) => state.bindingLabels[commandId] ?? fallback);
}

export function useShortcutBindings(commandId: string): string[] {
  return useShortcutStore((state) => state.bindings[commandId] ?? []);
}

export function getShortcutLabel(commandId: string, fallback: string = ''): string {
  return useShortcutStore.getState().bindingLabels[commandId] ?? fallback;
}
