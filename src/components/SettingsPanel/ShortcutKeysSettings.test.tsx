import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

import { ShortcutKeysSettings } from '@/components/SettingsPanel/ShortcutKeysSettings';
import { useShortcutStore } from '@/shortcuts/store';

const initialShortcutState = useShortcutStore.getState();

function restoreShortcutStore(): void {
  useShortcutStore.setState({
    bindings: initialShortcutState.defaultBindings,
    bindingLabels: initialShortcutState.bindingLabels,
    commandIdsByBinding: initialShortcutState.commandIdsByBinding,
    clickDragThresholdPx: 30,
    paletteOpen: false,
    recording: false,
  });
}

function getRow(container: HTMLElement, commandId: string): HTMLElement {
  const rows = Array.from(container.querySelectorAll('.shortcut-keys-row'));
  const row = rows.find(
    (element) => element.querySelector('.shortcut-keys-command-id')?.textContent === commandId
  );
  if (!row) throw new Error(`shortcut row not found: ${commandId}`);
  return row as HTMLElement;
}

function chipTexts(row: HTMLElement): string[] {
  return Array.from(row.querySelectorAll('.shortcut-chip')).map(
    (chip) => chip.childNodes[0]?.textContent?.trim() ?? ''
  );
}

function createPointerDown(init: {
  button: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  isPrimary?: boolean;
}): MouseEvent {
  const event = new MouseEvent('pointerdown', {
    bubbles: true,
    cancelable: true,
    button: init.button,
    altKey: init.altKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
  });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

describe('ShortcutKeysSettings pointer recording', () => {
  beforeEach(() => {
    restoreShortcutStore();
  });

  afterEach(() => {
    cleanup();
    restoreShortcutStore();
    vi.restoreAllMocks();
  });

  it('records a pointer binding in append mode and saves it as a click', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));
    fireEvent.click(within(row).getByLabelText('shortcutKeys.appendBinding'));

    const table = container.querySelector('.shortcut-keys-table') as HTMLElement;
    fireEvent(table, createPointerDown({ button: 2, altKey: true, shiftKey: true }));

    expect(chipTexts(row)).toEqual(['B', 'Alt+Shift+Mouse Right · shortcutKeys.gesture.click']);

    fireEvent.click(within(row).getByLabelText('common.apply'));
    expect(useShortcutStore.getState().bindings['tool.brush']).toEqual([
      { kind: 'keyboard', chord: 'B' },
      { kind: 'pointer', chord: 'Alt+Shift+MouseRight', gesture: 'click' },
    ]);
  });

  it('replaces an existing binding with a left-mouse gesture', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));

    const chip = within(row).getByText('B');
    fireEvent.doubleClick(chip);

    const table = container.querySelector('.shortcut-keys-table') as HTMLElement;
    fireEvent(table, createPointerDown({ button: 0, altKey: true, shiftKey: true }));

    expect(chipTexts(row)).toEqual(['Alt+Shift+Mouse Left · shortcutKeys.gesture.click']);
  });

  it('keeps the replaced pointer binding gesture type during replace capture', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'artboard.panViewport');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));

    // The default is a Click Drag binding; replacing the chord must keep it.
    expect(chipTexts(row)).toEqual(['Alt+Shift+Mouse Left · shortcutKeys.gesture.clickDrag']);
    fireEvent.doubleClick(
      within(row).getByText('Alt+Shift+Mouse Left · shortcutKeys.gesture.clickDrag')
    );

    const table = container.querySelector('.shortcut-keys-table') as HTMLElement;
    fireEvent(table, createPointerDown({ button: 2, ctrlKey: true }));

    expect(chipTexts(row)).toEqual(['Ctrl+Mouse Right · shortcutKeys.gesture.clickDrag']);
  });

  it('switches a pointer chip between click and click drag via the selector', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'artboard.panViewport');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));

    const selector = within(row).getByLabelText('shortcutKeys.gesture.label');
    expect((selector as HTMLSelectElement).value).toBe('clickDrag');
    fireEvent.change(selector, { target: { value: 'click' } });

    expect(chipTexts(row)).toEqual(['Alt+Shift+Mouse Left · shortcutKeys.gesture.click']);

    fireEvent.click(within(row).getByLabelText('common.apply'));
    expect(useShortcutStore.getState().bindings['artboard.panViewport']).toEqual([
      { kind: 'pointer', chord: 'Alt+Shift+MouseLeft', gesture: 'click' },
    ]);
  });

  it('does not offer a gesture selector for keyboard chips', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));

    expect(within(row).queryByLabelText('shortcutKeys.gesture.label')).toBeNull();
  });

  it('keeps recording after ignoring middle-button and non-primary presses', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));
    fireEvent.click(within(row).getByLabelText('shortcutKeys.appendBinding'));

    const table = container.querySelector('.shortcut-keys-table') as HTMLElement;
    fireEvent(table, createPointerDown({ button: 1 }));
    fireEvent(table, createPointerDown({ button: 0, isPrimary: false }));

    expect(chipTexts(row)).toEqual(['B']);
    expect(row.textContent).toContain('shortcutKeys.captureHint.append');

    fireEvent(table, createPointerDown({ button: 2, shiftKey: true }));
    expect(chipTexts(row)).toEqual(['B', 'Shift+Mouse Right · shortcutKeys.gesture.click']);
  });

  it('lets interactive controls work during capture instead of recording them', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));
    fireEvent.click(within(row).getByLabelText('shortcutKeys.appendBinding'));

    const cancelButton = within(row).getByLabelText('common.cancel');
    fireEvent(cancelButton, createPointerDown({ button: 0 }));
    fireEvent.click(cancelButton);

    expect(useShortcutStore.getState().bindings['tool.brush']).toEqual([
      { kind: 'keyboard', chord: 'B' },
    ]);
    expect(within(row).queryByLabelText('common.cancel')).toBeNull();
    expect(chipTexts(row)).toEqual(['B']);
  });

  it('does not record the click that starts capture', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));

    const appendButton = within(row).getByLabelText('shortcutKeys.appendBinding');
    fireEvent(appendButton, createPointerDown({ button: 0 }));
    fireEvent.click(appendButton);

    expect(chipTexts(row)).toEqual(['B']);
    expect(row.textContent).toContain('shortcutKeys.captureHint.append');
  });

  it('still cancels capture with Escape without changing bindings', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));
    fireEvent.click(within(row).getByLabelText('shortcutKeys.appendBinding'));

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(row.textContent).toContain('shortcutKeys.editHint');
    expect(chipTexts(row)).toEqual(['B']);
  });
});

describe('ShortcutKeysSettings click drag threshold', () => {
  beforeEach(() => {
    restoreShortcutStore();
  });

  afterEach(() => {
    cleanup();
    restoreShortcutStore();
    vi.restoreAllMocks();
  });

  it('updates the threshold immediately from the slider', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const slider = container.querySelector('.shortcut-keys-threshold-slider') as HTMLInputElement;

    expect(slider.value).toBe('30');
    fireEvent.change(slider, { target: { value: '45' } });

    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(45);
  });

  it('commits the trailing number input with the same clamp semantics', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { container } = render(<ShortcutKeysSettings />);
    const numberInput = container.querySelector(
      '.shortcut-keys-threshold-row .settings-number-input'
    ) as HTMLInputElement;

    fireEvent.change(numberInput, { target: { value: '80' } });
    fireEvent.blur(numberInput);
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(80);

    fireEvent.change(numberInput, { target: { value: '500' } });
    fireEvent.keyDown(numberInput, { key: 'Enter' });
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(100);
    expect(numberInput.value).toBe('100');
  });

  it('restores the threshold on Reset All but not on single-command reset', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const slider = container.querySelector('.shortcut-keys-threshold-slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '55' } });
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(55);

    act(() => {
      useShortcutStore.getState().resetCommandBindings('tool.brush');
    });
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(55);

    fireEvent.click(within(container).getByText('shortcutKeys.resetAll'));
    expect(useShortcutStore.getState().clickDragThresholdPx).toBe(30);
    expect(slider.value).toBe('30');
  });
});
