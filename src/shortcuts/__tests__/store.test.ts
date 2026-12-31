import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShortcutBinding } from '@/shortcuts/binding';
import type { LoadShortcutsResult } from '@/shortcuts/persistence';

vi.mock('@/shortcuts/persistence', () => ({
  SHORTCUTS_FILE_NAME: 'shortcuts.json',
  loadShortcutsFile: vi.fn(),
  saveShortcutsFile: vi.fn(async () => true),
}));

import { loadShortcutsFile, saveShortcutsFile } from '@/shortcuts/persistence';
import { CLICK_DRAG_THRESHOLD_DEFAULT_PX, createShortcutsFile } from '@/shortcuts/schema';
import {
  getShortcutLabel,
  useShortcutBindings,
  useShortcutLabel,
  useShortcutStore,
} from '@/shortcuts/store';

const mockedLoad = vi.mocked(loadShortcutsFile);
const mockedSave = vi.mocked(saveShortcutsFile);

const initialState = useShortcutStore.getState();

function keyboard(chord: string): ShortcutBinding {
  return { kind: 'keyboard', chord };
}

function pointer(chord: string, gesture: 'click' | 'clickDrag'): ShortcutBinding {
  return { kind: 'pointer', chord, gesture };
}

function stubLoadedFile(
  bindings: Record<string, ShortcutBinding[]> | null,
  clickDragThresholdPx: number = CLICK_DRAG_THRESHOLD_DEFAULT_PX
): void {
  const result: LoadShortcutsResult = {
    file: bindings ? createShortcutsFile(bindings, clickDragThresholdPx) : null,
    warnings: [],
  };
  mockedLoad.mockResolvedValue(result);
}

function restoreStore(): void {
  useShortcutStore.setState({
    platform: initialState.platform,
    bindings: initialState.defaultBindings,
    bindingLabels: initialState.bindingLabels,
    commandIdsByBinding: initialState.commandIdsByBinding,
    clickDragThresholdPx: CLICK_DRAG_THRESHOLD_DEFAULT_PX,
    paletteOpen: false,
    recording: false,
    initialized: false,
    loading: false,
    loadError: null,
  });
}

describe('shortcut store initialize', () => {
  beforeEach(() => {
    mockedLoad.mockReset();
    mockedSave.mockClear();
    restoreStore();
  });

  afterEach(() => {
    restoreStore();
    vi.restoreAllMocks();
  });

  it('uses registry defaults when no shortcuts file exists', async () => {
    stubLoadedFile(null);

    await useShortcutStore.getState().initialize();

    const state = useShortcutStore.getState();
    expect(state.initialized).toBe(true);
    expect(state.bindings).toEqual(state.defaultBindings);
    expect(state.clickDragThresholdPx).toBe(CLICK_DRAG_THRESHOLD_DEFAULT_PX);
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('merges user bindings and fills defaults for commands missing from the file', async () => {
    stubLoadedFile({ 'tool.brush': [keyboard('U')] });

    await useShortcutStore.getState().initialize();

    const state = useShortcutStore.getState();
    expect(state.bindings['tool.brush']).toEqual([keyboard('U')]);
    expect(state.bindings['tool.eraser']).toEqual(state.defaultBindings['tool.eraser']);
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('adjudicates load conflicts per binding without dropping other customs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubLoadedFile({
      'layer.mergeSelected': [keyboard('U')],
      'tool.brush': [keyboard('U')],
      'tool.eraser': [keyboard('Y')],
    });

    await useShortcutStore.getState().initialize();

    const state = useShortcutStore.getState();
    // Neither default owns "U": the lexicographically smaller id wins.
    expect(state.bindings['layer.mergeSelected']).toEqual([keyboard('U')]);
    expect(state.bindings['tool.brush']).toEqual([]);
    // Unrelated custom binding survives the adjudication.
    expect(state.bindings['tool.eraser']).toEqual([keyboard('Y')]);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('Conflict on U'))).toBe(true);
    // Adjudication stays in memory; initialize never rewrites shortcuts.json.
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('restores the persisted click drag threshold from the file', async () => {
    stubLoadedFile({ 'tool.brush': [keyboard('U')] }, 48);

    await useShortcutStore.getState().initialize();

    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(48);
    expect(mockedSave).not.toHaveBeenCalled();
  });

  it('keeps mouse button tokens and gestures across export/import roundtrip', async () => {
    stubLoadedFile(null);
    await useShortcutStore.getState().initialize();

    const setResult = useShortcutStore
      .getState()
      .setCommandBindings('view.skysphereOrbit', [pointer('Ctrl+Alt+MouseLeft', 'clickDrag')]);
    expect(setResult.ok).toBe(true);

    const exported = useShortcutStore.getState().exportBindingsToJson();
    expect(exported).toContain('Ctrl+Alt+MouseLeft');
    expect(exported).toContain('clickDrag');

    const importResult = useShortcutStore.getState().importBindingsFromJson(exported);
    expect(importResult.ok).toBe(true);
    expect(useShortcutStore.getState().bindings['view.skysphereOrbit']).toEqual([
      pointer('Ctrl+Alt+MouseLeft', 'clickDrag'),
    ]);
  });

  it('stores click and click drag on the same chord for different commands', async () => {
    stubLoadedFile(null);
    await useShortcutStore.getState().initialize();

    const clickResult = useShortcutStore
      .getState()
      .setCommandBindings('canvas.contextMenu', [pointer('MouseRight', 'click')]);
    expect(clickResult.ok).toBe(true);
    const dragResult = useShortcutStore
      .getState()
      .setCommandBindings('brush.adjustParameters', [pointer('MouseRight', 'clickDrag')]);
    expect(dragResult.ok).toBe(true);

    const exported = useShortcutStore.getState().exportBindingsToJson();
    const importResult = useShortcutStore.getState().importBindingsFromJson(exported);
    expect(importResult.ok).toBe(true);
    expect(useShortcutStore.getState().bindings['canvas.contextMenu']).toEqual([
      pointer('MouseRight', 'click'),
    ]);
    expect(useShortcutStore.getState().bindings['brush.adjustParameters']).toEqual([
      pointer('MouseRight', 'clickDrag'),
    ]);
  });
});

describe('shortcut store click drag threshold', () => {
  beforeEach(() => {
    mockedLoad.mockReset();
    mockedSave.mockClear();
    restoreStore();
  });

  afterEach(() => {
    restoreStore();
    vi.restoreAllMocks();
  });

  it('persists threshold changes immediately and clamps out-of-range values', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    useShortcutStore.getState().setClickDragThresholdPx(45);
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(45);
    expect(mockedSave).toHaveBeenCalledTimes(1);
    expect(mockedSave.mock.calls[0]?.[0]?.settings.clickDragThresholdPx).toBe(45);

    useShortcutStore.getState().setClickDragThresholdPx(500);
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(100);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('clamped'))).toBe(true);
  });

  it('keeps the threshold on single-command reset', () => {
    useShortcutStore.getState().setClickDragThresholdPx(40);
    mockedSave.mockClear();

    useShortcutStore.getState().resetCommandBindings('tool.brush');

    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(40);
    expect(mockedSave.mock.calls[0]?.[0]?.settings.clickDragThresholdPx).toBe(40);
  });

  it('restores the default threshold on reset all', () => {
    useShortcutStore.getState().setClickDragThresholdPx(40);

    useShortcutStore.getState().resetAllBindings();

    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(CLICK_DRAG_THRESHOLD_DEFAULT_PX);
    expect(useShortcutStore.getState().bindings).toEqual(
      useShortcutStore.getState().defaultBindings
    );
  });

  it('roundtrips the threshold through export and import', () => {
    useShortcutStore.getState().setClickDragThresholdPx(33);

    const exported = useShortcutStore.getState().exportBindingsToJson();
    useShortcutStore.getState().setClickDragThresholdPx(30);
    const importResult = useShortcutStore.getState().importBindingsFromJson(exported);

    expect(importResult.ok).toBe(true);
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(33);
  });
});

describe('shortcut label lookups', () => {
  beforeEach(() => {
    mockedLoad.mockReset();
    mockedSave.mockClear();
    restoreStore();
  });

  afterEach(() => {
    restoreStore();
    vi.restoreAllMocks();
  });

  it.each([
    ['mac', 'Option+Shift+N'],
    ['windows', 'Alt+Shift+N'],
  ] as const)(
    'derives labels before initialize and tracks rebinding/unbinding on %s',
    (platform, label) => {
      useShortcutStore.setState({ platform });
      const initialNewLabel = getShortcutLabel('file.new');
      expect(initialNewLabel.length).toBeGreaterThan(0);
      expect(getShortcutLabel('selection.feather')).toBe('');

      const rebindResult = useShortcutStore
        .getState()
        .setCommandBindings('file.new', [keyboard('Alt+Shift+N')]);
      expect(rebindResult.ok).toBe(true);
      expect(getShortcutLabel('file.new')).toBe(label);

      const unbindResult = useShortcutStore.getState().setCommandBindings('file.new', []);
      expect(unbindResult.ok).toBe(true);
      expect(getShortcutLabel('file.new')).toBe('');
    }
  );

  it('rejects hardcoded fallback strings and unregistered command ids at compile time', () => {
    const useVerifyCompileTimeConstraints = () => {
      // @ts-expect-error - fallback strings are forbidden; labels must come from the shortcut store
      useShortcutLabel('file.new', 'Ctrl+N');
      // @ts-expect-error - fallback strings are forbidden; labels must come from the shortcut store
      getShortcutLabel('file.new', 'Ctrl+N');
      // @ts-expect-error - unregistered command ids must not compile
      useShortcutLabel('file.nonexistent');
      // @ts-expect-error - unregistered command ids must not compile
      getShortcutLabel('file.nonexistent');
      // @ts-expect-error - unregistered command ids must not compile
      useShortcutBindings('file.nonexistent');
    };

    expect(typeof useVerifyCompileTimeConstraints).toBe('function');
  });
});
