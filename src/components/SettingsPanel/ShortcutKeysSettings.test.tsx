import { cleanup, fireEvent, render, within } from '@testing-library/react';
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
    (chip) => chip.textContent?.replace('×', '').trim() ?? ''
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

  it('records a pointer binding in append mode and saves it', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));
    fireEvent.click(within(row).getByLabelText('shortcutKeys.appendBinding'));

    const table = container.querySelector('.shortcut-keys-table') as HTMLElement;
    fireEvent(table, createPointerDown({ button: 2, altKey: true, shiftKey: true }));

    expect(chipTexts(row)).toEqual(['B', 'Alt+Shift+MouseRight']);

    fireEvent.click(within(row).getByLabelText('common.apply'));
    expect(useShortcutStore.getState().bindings['tool.brush']).toEqual([
      'B',
      'Alt+Shift+MouseRight',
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

    expect(chipTexts(row)).toEqual(['Alt+Shift+MouseLeft']);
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
    expect(chipTexts(row)).toEqual(['B', 'Shift+MouseRight']);
  });

  it('lets interactive controls work during capture instead of recording them', () => {
    const { container } = render(<ShortcutKeysSettings />);
    const row = getRow(container, 'tool.brush');
    fireEvent.click(within(row).getByText('shortcutKeys.edit'));
    fireEvent.click(within(row).getByLabelText('shortcutKeys.appendBinding'));

    const cancelButton = within(row).getByLabelText('common.cancel');
    fireEvent(cancelButton, createPointerDown({ button: 0 }));
    fireEvent.click(cancelButton);

    expect(useShortcutStore.getState().bindings['tool.brush']).toEqual(['B']);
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
