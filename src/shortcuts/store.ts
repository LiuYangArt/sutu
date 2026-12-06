import { create } from 'zustand';
import { buildDefaultBindingsMap } from '@/commands/bindings/defaultBindings';
import { persistRoutingModeOverride } from '@/commands/routingMode';
import { getCommandDefinitions, type CommandId } from '@/commands/registry';
import type { CommandDefinition, ShortcutPlatform } from '@/commands/types';
import { detectPlatformKind } from '@/utils/platform';
import {
  bindingLookupKey,
  formatShortcutBindingsForDisplay,
  uniqueShortcutBindings,
  type PointerGestureDisplayLabels,
  type ShortcutBinding,
} from '@/shortcuts/binding';
import {
  detectAllShortcutConflicts,
  detectConflictsForCommand,
  type ShortcutConflict,
} from '@/shortcuts/conflict';
import { mergeShortcutBindingsWithDiagnostics } from '@/shortcuts/mergeBindings';
import { loadShortcutsFile, saveShortcutsFile } from '@/shortcuts/persistence';
import {
  CLICK_DRAG_THRESHOLD_DEFAULT_PX,
  createShortcutsFile,
  parseShortcutsFile,
  sanitizeClickDragThresholdPx,
} from '@/shortcuts/schema';
import { useI18nStore } from '@/stores/i18n';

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
  commandDefinitions: readonly CommandDefinition[];
  defaultBindings: Record<string, ShortcutBinding[]>;
  bindings: Record<string, ShortcutBinding[]>;
  bindingLabels: Record<string, string>;
  commandIdsByBinding: Record<string, string[]>;
  clickDragThresholdPx: number;
  paletteOpen: boolean;
  recording: boolean;
  initialized: boolean;
  loading: boolean;
  loadError: string | null;
  initialize: () => Promise<void>;
  setPaletteOpen: (open: boolean) => void;
  setRecording: (recording: boolean) => void;
  setCommandBindings: (commandId: string, bindings: ShortcutBinding[]) => SetCommandBindingsResult;
  setClickDragThresholdPx: (thresholdPx: number) => void;
  resetCommandBindings: (commandId: string) => void;
  resetAllBindings: () => void;
  importBindingsFromJson: (rawText: string) => ImportBindingsResult;
  exportBindingsToJson: () => string;
  getBindingsForCommand: (commandId: string) => ShortcutBinding[];
  getCommandIdsForBinding: (binding: ShortcutBinding) => string[];
}

const commandDefinitions = getCommandDefinitions();
const definitionsById = new Map<string, CommandDefinition>(
  commandDefinitions.map((definition) => [definition.id, definition])
);
const knownCommandIds = new Set<string>(commandDefinitions.map((definition) => definition.id));

function resolveShortcutPlatform(): ShortcutPlatform {
  const platform = detectPlatformKind();
  if (platform === 'macos' || platform === 'ios') return 'mac';
  return 'windows';
}

function gestureDisplayLabels(): PointerGestureDisplayLabels {
  const translate = useI18nStore.getState().translate;
  return {
    click: translate('shortcutKeys.gesture.click'),
    clickDrag: translate('shortcutKeys.gesture.clickDrag'),
  };
}

function mergeKnownBindings(
  defaults: Record<string, ShortcutBinding[]>,
  loaded: Record<string, ShortcutBinding[]>
): Record<string, ShortcutBinding[]> {
  const next: Record<string, ShortcutBinding[]> = {};
  for (const [commandId, defaultBindings] of Object.entries(defaults)) {
    if (!knownCommandIds.has(commandId)) continue;
    if (!Object.prototype.hasOwnProperty.call(loaded, commandId)) {
      next[commandId] = [...defaultBindings];
      continue;
    }
    const candidate = loaded[commandId];
    next[commandId] = uniqueShortcutBindings(candidate ?? []);
  }
  return next;
}

function buildBindingLabels(
  bindings: Record<string, ShortcutBinding[]>,
  platform: ShortcutPlatform
): Record<string, string> {
  const labels: Record<string, string> = {};
  const gestureLabels = gestureDisplayLabels();
  for (const definition of commandDefinitions) {
    labels[definition.id] = formatShortcutBindingsForDisplay(
      bindings[definition.id] ?? [],
      platform,
      gestureLabels
    );
  }
  return labels;
}

function buildCommandIdsByBinding(
  bindings: Record<string, ShortcutBinding[]>
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const definition of commandDefinitions) {
    const commandId = definition.id;
    const list = uniqueShortcutBindings(bindings[commandId] ?? []);
    for (const binding of list) {
      const key = bindingLookupKey(binding);
      if (!next[key]) next[key] = [];
      next[key].push(commandId);
    }
  }
  return next;
}

function buildDerivedState(
  bindings: Record<string, ShortcutBinding[]>,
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
  bindings: Record<string, ShortcutBinding[]>,
  clickDragThresholdPx: number
): Promise<void> {
  await saveShortcutsFile(createShortcutsFile(bindings, clickDragThresholdPx));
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
  clickDragThresholdPx: CLICK_DRAG_THRESHOLD_DEFAULT_PX,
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
    let nextThreshold = state.clickDragThresholdPx;

    if (loaded.file) {
      // Conflicts are adjudicated per binding inside the merge helper; a
      // conflict never falls the whole file back to defaults, and the
      // adjudicated result stays in memory without rewriting shortcuts.json.
      const merged = mergeShortcutBindingsWithDiagnostics(
        state.defaultBindings,
        loaded.file.bindings,
        commandDefinitions
      );
      logWarnings(merged.diagnostics);
      nextBindings = merged.bindings;
      nextThreshold = loaded.file.settings.clickDragThresholdPx;
    }

    const derived = buildDerivedState(nextBindings, state.platform);
    set({
      bindings: nextBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
      clickDragThresholdPx: nextThreshold,
      initialized: true,
      loading: false,
      loadError: null,
    });
    persistRoutingModeOverride();
  },

  setPaletteOpen: (open) => {
    set({ paletteOpen: open });
  },

  setRecording: (recording) => {
    set({ recording });
  },

  setCommandBindings: (commandId, nextBindings) => {
    const state = get();
    if (!definitionsById.has(commandId)) {
      return { ok: false, error: `Unknown command id: ${commandId}` };
    }

    const normalized = uniqueShortcutBindings(nextBindings);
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
    void persistShortcuts(candidateBindings, state.clickDragThresholdPx);
    return { ok: true };
  },

  setClickDragThresholdPx: (thresholdPx) => {
    const state = get();
    const warnings: string[] = [];
    const sanitized = sanitizeClickDragThresholdPx(thresholdPx, warnings);
    logWarnings(warnings);
    if (sanitized === state.clickDragThresholdPx) return;
    set({ clickDragThresholdPx: sanitized });
    void persistShortcuts(state.bindings, sanitized);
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
    void persistShortcuts(candidateBindings, state.clickDragThresholdPx);
  },

  resetAllBindings: () => {
    const state = get();
    const candidateBindings = mergeKnownBindings(state.defaultBindings, {});
    const derived = buildDerivedState(candidateBindings, state.platform);
    set({
      bindings: candidateBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
      clickDragThresholdPx: CLICK_DRAG_THRESHOLD_DEFAULT_PX,
    });
    void persistShortcuts(candidateBindings, CLICK_DRAG_THRESHOLD_DEFAULT_PX);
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

    const nextThreshold = parsed.file.settings.clickDragThresholdPx;
    const derived = buildDerivedState(candidateBindings, state.platform);
    set({
      bindings: candidateBindings,
      bindingLabels: derived.bindingLabels,
      commandIdsByBinding: derived.commandIdsByBinding,
      clickDragThresholdPx: nextThreshold,
    });
    persistRoutingModeOverride();
    void persistShortcuts(candidateBindings, nextThreshold);
    return { ok: true };
  },

  exportBindingsToJson: () => {
    const state = get();
    return JSON.stringify(createShortcutsFile(state.bindings, state.clickDragThresholdPx), null, 2);
  },

  getBindingsForCommand: (commandId) => {
    const state = get();
    return state.bindings[commandId] ?? [];
  },

  getCommandIdsForBinding: (binding) => {
    const state = get();
    return state.commandIdsByBinding[bindingLookupKey(binding)] ?? [];
  },
}));

// Binding labels embed localized pointer-gesture text; rebuild them when the
// locale changes so menus/tooltips never show stale gesture wording.
useI18nStore.subscribe((state, previous) => {
  if (state.currentLocale === previous.currentLocale) return;
  const shortcutState = useShortcutStore.getState();
  useShortcutStore.setState({
    bindingLabels: buildBindingLabels(shortcutState.bindings, shortcutState.platform),
  });
});

export async function initializeShortcuts(): Promise<void> {
  await useShortcutStore.getState().initialize();
}

export function useShortcutLabel(commandId: CommandId): string {
  return useShortcutStore((state) => state.bindingLabels[commandId] ?? '');
}

export function useShortcutBindings(commandId: CommandId): ShortcutBinding[] {
  return useShortcutStore((state) => state.bindings[commandId] ?? []);
}

export function getShortcutLabel(commandId: CommandId): string {
  return useShortcutStore.getState().bindingLabels[commandId] ?? '';
}
