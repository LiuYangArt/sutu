import { describe, expect, it } from 'vitest';
import type { CommandDefinition } from '@/commands/types';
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

function permuteRecord(record: Record<string, string[]>): Record<string, string[]> {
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
      'layer.mergeSelected': ['Ctrl+E'],
      'layer.mergeAll': ['Ctrl+Alt+E', 'Ctrl+Alt+Shift+E'],
      'tool.brush': ['B'],
    };
    // File written before layer.mergeAll existed: stale mergeSelected keeps the
    // old Ctrl+Alt+E alias, no mergeAll key, plus an unrelated user custom binding.
    const loaded = {
      'layer.mergeSelected': ['Ctrl+E', 'Ctrl+Alt+E'],
      'tool.brush': ['U'],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['layer.mergeAll']).toEqual(['Ctrl+Alt+E', 'Ctrl+Alt+Shift+E']);
    expect(result.bindings['layer.mergeSelected']).toEqual(['Ctrl+E']);
    expect(result.bindings['tool.brush']).toEqual(['U']);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toContain('Ctrl+Alt+E');
    expect(result.diagnostics[0]).toContain('layer.mergeAll');
    expect(result.diagnostics[0]).toContain('layer.mergeSelected');
    expect(detectAllShortcutConflicts(result.bindings, definitions)).toEqual([]);
  });

  it('keeps user custom bindings of the loser command untouched', () => {
    const definitions = [defineCommand('alpha.cmd', ['tool']), defineCommand('beta.cmd', ['tool'])];
    const defaults = { 'alpha.cmd': ['F5'], 'beta.cmd': ['F6'] };
    const loaded = {
      'alpha.cmd': ['F5', 'Ctrl+F9'],
      'beta.cmd': ['Ctrl+F9', 'F7'],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['alpha.cmd']).toEqual(['F5', 'Ctrl+F9']);
    expect(result.bindings['beta.cmd']).toEqual(['F7']);
    expect(result.diagnostics).toHaveLength(1);
  });

  it('assigns a user-cross-bound binding to the lexicographically smaller command id', () => {
    const definitions = [defineCommand('zeta.cmd', ['tool']), defineCommand('alpha.cmd', ['tool'])];
    const defaults = { 'zeta.cmd': ['F5'], 'alpha.cmd': ['F6'] };
    const loaded = {
      'zeta.cmd': ['Ctrl+F9'],
      'alpha.cmd': ['Ctrl+F9'],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['alpha.cmd']).toEqual(['Ctrl+F9']);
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
    const defaults = { 'gamma.cmd': ['F5'], 'alpha.cmd': ['F6'], 'beta.cmd': ['F7'] };
    const loaded = {
      'gamma.cmd': ['Ctrl+F9'],
      'alpha.cmd': ['Ctrl+F9'],
      'beta.cmd': ['Ctrl+F9'],
    };

    const first = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);
    const second = mergeShortcutBindingsWithDiagnostics(
      permuteRecord(defaults),
      permuteRecord(loaded),
      [...definitions].reverse()
    );

    expect(first.bindings).toEqual(second.bindings);
    expect(first.diagnostics).toEqual(second.diagnostics);
    expect(first.bindings['alpha.cmd']).toEqual(['Ctrl+F9']);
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
      'panel.only': ['Ctrl+F11'],
      'tool.only': ['Ctrl+F11'],
    };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['panel.only']).toEqual(['Ctrl+F11']);
    expect(result.bindings['tool.only']).toEqual(['Ctrl+F11']);
    expect(result.diagnostics).toEqual([]);
  });

  it('fills defaults for commands missing from the loaded file', () => {
    const definitions = [
      defineCommand('tool.brush', ['tool']),
      defineCommand('tool.move', ['tool']),
    ];
    const defaults = { 'tool.brush': ['B'], 'tool.move': ['V'] };
    const loaded = { 'tool.brush': ['U'] };

    const result = mergeShortcutBindingsWithDiagnostics(defaults, loaded, definitions);

    expect(result.bindings['tool.brush']).toEqual(['U']);
    expect(result.bindings['tool.move']).toEqual(['V']);
    expect(result.diagnostics).toEqual([]);
  });

  it('throws when two registry defaults own the same binding in intersecting contexts', () => {
    const definitions = [defineCommand('alpha.cmd', ['tool']), defineCommand('beta.cmd', ['tool'])];
    const defaults = { 'alpha.cmd': ['Ctrl+F12'], 'beta.cmd': ['Ctrl+F12'] };

    expect(() => mergeShortcutBindingsWithDiagnostics(defaults, {}, definitions)).toThrowError(
      /registry default binding conflict.*Ctrl\+F12/
    );
  });
});
