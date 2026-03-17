import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCommandDefinitionById } from './registry';

type DuplicateCommandWindow = Window & {
  __canvasDuplicateActiveLayer?: () => void;
};

function getDuplicateCommandWindow(): DuplicateCommandWindow {
  return window as DuplicateCommandWindow;
}

describe('command registry', () => {
  beforeEach(() => {
    delete getDuplicateCommandWindow().__canvasDuplicateActiveLayer;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete getDuplicateCommandWindow().__canvasDuplicateActiveLayer;
  });

  it('routes layer.duplicate through canvas active-layer duplicate bridge', () => {
    const duplicateActiveLayer = vi.fn();
    getDuplicateCommandWindow().__canvasDuplicateActiveLayer = duplicateActiveLayer;

    const command = getCommandDefinitionById('layer.duplicate');
    expect(command).not.toBeNull();

    command!.run({
      trigger: 'shortcut',
      event: null,
      runtimeState: {
        activeContexts: ['tool'],
        isEditableTarget: false,
        isComposing: false,
        panelActive: false,
        modalActive: false,
        paletteActive: false,
        target: null,
        event: null,
      },
      setPaletteOpen: vi.fn(),
    });

    expect(duplicateActiveLayer).toHaveBeenCalledTimes(1);
  });
});
