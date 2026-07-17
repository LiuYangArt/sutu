import { describe, expect, it } from 'vitest';
import type { CommandDefinition } from '@/commands/types';
import type { ShortcutBinding } from '@/shortcuts/binding';
import { detectAllShortcutConflicts } from '@/shortcuts/conflict';
import { mergeShortcutBindingsWithDiagnostics } from '@/shortcuts/mergeBindings';

function defineCommand(id: string, contexts: CommandDefinition['contexts']): CommandDefinition {
  return {
    id,
    titleKey: `test.${id}`,
    category: 'tool',
    contexts,
    visibility: 'user',
    defaultBindings: { windows: [], mac: [] },
    run: () => undefined,
  };
}

function keyboard(chord: string): ShortcutBinding {
  return { kind: 'keyboard', chord };
}

function click(chord: string): ShortcutBinding {
  return { kind: 'pointer', chord, gesture: 'click' };
}

function clickDrag(chord: string): ShortcutBinding {
  return { kind: 'pointer', chord, gesture: 'clickDrag' };
}

function permuteRecord(
  record: Record<string, ShortcutBinding[]>
): Record<string, ShortcutBinding[]> {
  const entries = Object.entries(record).reverse();
  return Object.fromEntries(entries);
}

describe('mergeShortcutBindingsWithDiagnostics', () => {
  it('adjudicates stale defaults per binding instead of falling back the whole file', () => {
    const definitions = [
      defineCommand('layer.mergeSelected', ['tool', 'panel']),
      defineCommand('layer.mergeAll', ['tool', 'panel']),
      defineCommand('tool.brush', ['tool']),
    ];
    const defaults = {
      'layer.mergeSelected': [keyboard('Ctrl+E')],
      'layer.mergeAll': [keyboard('Ctrl+Alt+E'), keyboard('Ctrl+Alt+Shift+E')],
      'tool.brush': [keyboard('B')],
    };
    // File written before layer.mergeAll existed: stale mergeSelected keeps the
    // old Ctrl+Alt+E alias, no mergeAll key, plus an unrelated user custom binding.
    const loaded = {
      'layer.mergeSelected': [keyboard('Ctrl+E'), keyboard('Ctrl+Alt+E')],
      'tool.brush': [keyboard('U')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['layer.mergeAll']).toEqual([
      keyboard('Ctrl+Alt+E'),
      keyboard('Ctrl+Alt+Shift+E'),
    ]);
    expect(result.bindings['layer.mergeSelected']).toEqual([keyboard('Ctrl+E')]);
    expect(result.bindings['tool.brush']).toEqual([keyboard('U')]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toContain('Ctrl+Alt+E');
    expect(result.diagnostics[0]).toContain('layer.mergeAll');
    expect(result.diagnostics[0]).toContain('layer.mergeSelected');
    expect(detectAllShortcutConflicts(result.bindings, definitions)).toEqual([]);
  });

  it('keeps user custom bindings of the loser command untouched', () => {
    const definitions = [defineCommand('alpha.cmd', ['tool']), defineCommand('beta.cmd', ['tool'])];
    const defaults = { 'alpha.cmd': [keyboard('F5')], 'beta.cmd': [keyboard('F6')] };
    const loaded = {
      'alpha.cmd': [keyboard('F5'), keyboard('Ctrl+F9')],
      'beta.cmd': [keyboard('Ctrl+F9'), keyboard('F7')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['alpha.cmd']).toEqual([keyboard('F5'), keyboard('Ctrl+F9')]);
    expect(result.bindings['beta.cmd']).toEqual([keyboard('F7')]);
    expect(result.diagnostics).toHaveLength(1);
  });

  it('assigns a user-cross-bound binding to the lexicographically smaller command id', () => {
    const definitions = [defineCommand('zeta.cmd', ['tool']), defineCommand('alpha.cmd', ['tool'])];
    const defaults = { 'zeta.cmd': [keyboard('F5')], 'alpha.cmd': [keyboard('F6')] };
    const loaded = {
      'zeta.cmd': [keyboard('Ctrl+F9')],
      'alpha.cmd': [keyboard('Ctrl+F9')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['alpha.cmd']).toEqual([keyboard('Ctrl+F9')]);
    expect(result.bindings['zeta.cmd']).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toContain('command id order');
  });

  it('resolves three-way conflicts deterministically regardless of input order', () => {
    const definitions = [
      defineCommand('gamma.cmd', ['tool']),
      defineCommand('alpha.cmd', ['tool']),
      defineCommand('beta.cmd', ['tool']),
    ];
    const defaults = {
      'gamma.cmd': [keyboard('F5')],
      'alpha.cmd': [keyboard('F6')],
      'beta.cmd': [keyboard('F7')],
    };
    const loaded = {
      'gamma.cmd': [keyboard('Ctrl+F9')],
      'alpha.cmd': [keyboard('Ctrl+F9')],
      'beta.cmd': [keyboard('Ctrl+F9')],
    };

    const first = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);
    const second = mergeShortcutBindingsWithDiagnostics(
      permuteRecord(defaults),
      permuteRecord(loaded),
      [...definitions].reverse()
    );

    expect(first.bindings).toEqual(second.bindings);
    expect(first.diagnostics).toEqual(second.diagnostics);
    expect(first.bindings['alpha.cmd']).toEqual([keyboard('Ctrl+F9')]);
    expect(first.bindings['beta.cmd']).toEqual([]);
    expect(first.bindings['gamma.cmd']).toEqual([]);
    expect(first.diagnostics).toHaveLength(1);
  });

  it('keeps the same binding on commands whose contexts do not intersect', () => {
    const definitions = [
      defineCommand('panel.only', ['panel']),
      defineCommand('tool.only', ['tool']),
    ];
    const defaults = { 'panel.only': [], 'tool.only': [] };
    const loaded = {
      'panel.only': [keyboard('Ctrl+F11')],
      'tool.only': [keyboard('Ctrl+F11')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['panel.only']).toEqual([keyboard('Ctrl+F11')]);
    expect(result.bindings['tool.only']).toEqual([keyboard('Ctrl+F11')]);
    expect(result.diagnostics).toEqual([]);
  });

  it('lets click and click drag share one chord on overlapping contexts', () => {
    const definitions = [
      defineCommand('menu.open', ['tool']),
      defineCommand('brush.adjust', ['tool']),
    ];
    const defaults = {
      'menu.open': [click('MouseRight')],
      'brush.adjust': [clickDrag('MouseRight')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, {}, definitions);

    expect(result.bindings['menu.open']).toEqual([click('MouseRight')]);
    expect(result.bindings['brush.adjust']).toEqual([clickDrag('MouseRight')]);
    expect(result.diagnostics).toEqual([]);
    expect(detectAllShortcutConflicts(result.bindings, definitions)).toEqual([]);
  });

  it('adjudicates identical pointer gestures in overlapping contexts', () => {
    const definitions = [
      defineCommand('alpha.drag', ['tool']),
      defineCommand('beta.drag', ['tool', 'panel']),
    ];
    const defaults = { 'alpha.drag': [clickDrag('MouseRight')], 'beta.drag': [] };
    const loaded = {
      'alpha.drag': [clickDrag('MouseRight')],
      'beta.drag': [clickDrag('MouseRight')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['alpha.drag']).toEqual([clickDrag('MouseRight')]);
    expect(result.bindings['beta.drag']).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toContain('MouseRight (clickDrag)');
  });

  it('keeps identical pointer gestures in disjoint contexts', () => {
    const definitions = [
      defineCommand('canvas2d.drag', ['canvas2d']),
      defineCommand('skysphere.drag', ['skysphere']),
    ];
    const defaults = {
      'canvas2d.drag': [clickDrag('MouseRight')],
      'skysphere.drag': [clickDrag('MouseRight')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, {}, definitions);

    expect(result.bindings['canvas2d.drag']).toEqual([clickDrag('MouseRight')]);
    expect(result.bindings['skysphere.drag']).toEqual([clickDrag('MouseRight')]);
    expect(result.diagnostics).toEqual([]);
  });

  it('never conflicts a keyboard binding with a pointer binding on the same chord', () => {
    const definitions = [
      defineCommand('keyboard.cmd', ['tool']),
      defineCommand('pointer.cmd', ['tool']),
    ];
    const defaults = { 'keyboard.cmd': [], 'pointer.cmd': [] };
    // Both render with a "Mouse Left" key token but live in different kinds.
    const loaded = {
      'keyboard.cmd': [keyboard('MouseLeft')],
      'pointer.cmd': [click('MouseLeft')],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['keyboard.cmd']).toEqual([keyboard('MouseLeft')]);
    expect(result.bindings['pointer.cmd']).toEqual([click('MouseLeft')]);
    expect(result.diagnostics).toEqual([]);
  });

  it('fills defaults for commands missing from the loaded file', () => {
    const definitions = [
      defineCommand('tool.brush', ['tool']),
      defineCommand('tool.move', ['tool']),
    ];
    const defaults = { 'tool.brush': [keyboard('B')], 'tool.move': [keyboard('V')] };
    const loaded = { 'tool.brush': [keyboard('U')] };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['tool.brush']).toEqual([keyboard('U')]);
    expect(result.bindings['tool.move']).toEqual([keyboard('V')]);
    expect(result.diagnostics).toEqual([]);
  });

  it('throws when two registry defaults own the same binding in intersecting contexts', () => {
    const definitions = [defineCommand('alpha.cmd', ['tool']), defineCommand('beta.cmd', ['tool'])];
    const defaults = {
      'alpha.cmd': [keyboard('Ctrl+F12')],
      'beta.cmd': [keyboard('Ctrl+F12')],
    };

    expect(() => mergeShortcutBindingsWithDiagnostics(defaults, {}, definitions)).toThrowError(
      /registry default binding conflict.*Ctrl\+F12/
    );
  });

  it('throws when two registry defaults own the same pointer gesture in intersecting contexts', () => {
    const definitions = [
      defineCommand('alpha.cmd', ['tool']),
      defineCommand('beta.cmd', ['tool', 'panel']),
    ];
    const defaults = {
      'alpha.cmd': [clickDrag('MouseRight')],
      'beta.cmd': [clickDrag('MouseRight')],
    };

    expect(() => mergeShortcutBindingsWithDiagnostics(defaults, {}, definitions)).toThrowError(
      /registry default binding conflict.*MouseRight \(clickDrag\)/
    );
  });
});
