import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadShortcutsResult } from '@/shortcuts/persistence';

vi.mock('@/shortcuts/persistence', () => ({
  SHORTCUTS_FILE_NAME: 'shortcuts.json',
  loadShortcutsFile: vi.fn(),
  saveShortcutsFile: vi.fn(async () => true),
}));

import { loadShortcutsFile, saveShortcutsFile } from '@/shortcuts/persistence';
import { createShortcutsFile } from '@/shortcuts/schema';
import { useShortcutStore } from '@/shortcuts/store';

const mockedLoad = vi.mocked(loadShortcutsFile);
const mockedSave = vi.mocked(saveShortcutsFile);

const initialState = useShortcutStore.getState();

function stubLoadedFile(bindings: Record<string, string[]> | null): void {
  const result: LoadShortcutsResult = {
    file: bindings ? createShortcutsFile(bindings) : null,
    warnings: [],
  };
  mockedLoad.mockResolvedValue(result);
}

describe('shortcut store initialize', () => {
  beforeEach(() => {
    mockedLoad.mockReset();
    mockedSave.mockClear();
    useShortcutStore.setState({
      bindings: initialState.defaultBindings,
      bindingLabels: initialState.bindingLabels,
      commandIdsByBinding: initialState.commandIdsByBinding,
      paletteOpen: false,
      recording: false,
      initialized: false,
      loading: false,
      loadError: null,
    });
  });

  afterEach(() => {
    useShortcutStore.setState({
      bindings: initialState.defaultBindings,
      bindingLabels: initialState.bindingLabels,
      commandIdsByBinding: initialState.commandIdsByBinding,
      paletteOpen: false,
      recording: false,
      initialized: false,
      loading: false,
      loadError: null,
    });
    vi.restoreAllMocks();
  });

  it('uses registry defaults when no shortcuts file exists', async () => {
    stubLoadedFile(null);

    await useShortcutStore.getState().initialize();

    const state = useShortcutStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.bindings).toEqual(state.defaultBindings);
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('merges user bindings and fills defaults for commands missing from the file', async () => {
    stubLoadedFile({ 'tool.brush': ['U'] });

    await useShortcutStore.getState().initialize();

    const state = useShortcutStore.getState();
    expect(state.bindings['tool.brush']).toEqual(['U']);
    expect(state.bindings['tool.eraser']).toEqual(state.defaultBindings['tool.eraser']);
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('adjudicates load conflicts per binding without dropping other customs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLoadedFile({
      'layer.mergeSelected': ['U'],
      'tool.brush': ['U'],
      'tool.eraser': ['Y'],
    });

    await useShortcutStore.getState().initialize();

    const state = useShortcutStore.getState();
    // Neither default owns "U": the lexicographically smaller id wins.
    expect(state.bindings['layer.mergeSelected']).toEqual(['U']);
    expect(state.bindings['tool.brush']).toEqual([]);
    // Unrelated custom binding survives the adjudication.
    expect(state.bindings['tool.eraser']).toEqual(['Y']);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('Conflict on U'))).toBe(true);
    // Adjudication stays in memory; initialize never rewrites shortcuts.json.
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('keeps mouse button tokens across export/import roundtrip', async () => {
    stubLoadedFile(null);
    await useShortcutStore.getState().initialize();

    const setResult = useShortcutStore
      .getState()
      .setCommandBindings('view.skysphereOrbit', ['Ctrl+Alt+MouseLeft']);
    expect(setResult.ok).toBe(true);

    const exported = useShortcutStore.getState().exportBindingsToJson();
    expect(exported).toContain('Ctrl+Alt+MouseLeft');

    const importResult = useShortcutStore.getState().importBindingsFromJson(exported);
    expect(importResult.ok).toBe(true);
    expect(useShortcutStore.getState().bindings['view.skysphereOrbit']).toEqual([
      'Ctrl+Alt+MouseLeft',
    ]);
  });
});
