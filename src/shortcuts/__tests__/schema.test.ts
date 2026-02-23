import { describe, expect, it } from 'vitest';
import {
  SHORTCUTS_SCHEMA_VERSION,
  createShortcutsFile,
  parseShortcutsFile,
} from '@/shortcuts/schema';

const KNOWN_COMMAND_IDS = new Set(['file.save', 'settings.toggle']);

describe('shortcuts schema', () => {
  it('createShortcutsFile always writes unified routingMode', () => {
    const file = createShortcutsFile({
      'file.save': ['Ctrl+S'],
    });

    expect(file.version).toBe(SHORTCUTS_SCHEMA_VERSION);
    expect(file.routingMode).toBe('unified');
    expect(file.bindings['file.save']).toEqual(['Ctrl+S']);
  });

  it('parse keeps unified routingMode and normalizes bindings', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: SHORTCUTS_SCHEMA_VERSION,
        updatedAt: '2026-02-23T00:00:00.000Z',
        routingMode: 'unified',
        bindings: {
          'file.save': ['Ctrl+s', 'Ctrl+S'],
        },
      }),
      KNOWN_COMMAND_IDS
    );

    expect(result.warnings).toEqual([]);
    expect(result.file?.routingMode).toBe('unified');
    expect(result.file?.bindings['file.save']).toEqual(['Ctrl+S']);
  });

  it('parse drops deprecated legacy routingMode with warning', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: SHORTCUTS_SCHEMA_VERSION,
        updatedAt: '2026-02-23T00:00:00.000Z',
        routingMode: 'legacy',
        bindings: {
          'file.save': ['Ctrl+S'],
        },
      }),
      KNOWN_COMMAND_IDS
    );

    expect(result.file).not.toBeNull();
    expect(result.file?.routingMode).toBeUndefined();
    expect(
      result.warnings.some((warning) =>
        warning.includes('Deprecated routingMode dropped and forced to unified')
      )
    ).toBe(true);
  });

  it('parse drops deprecated hybrid routingMode with warning', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: SHORTCUTS_SCHEMA_VERSION,
        updatedAt: '2026-02-23T00:00:00.000Z',
        routingMode: 'hybrid',
        bindings: {
          'file.save': ['Ctrl+S'],
        },
      }),
      KNOWN_COMMAND_IDS
    );

    expect(result.file).not.toBeNull();
    expect(result.file?.routingMode).toBeUndefined();
    expect(
      result.warnings.some((warning) =>
        warning.includes('Deprecated routingMode dropped and forced to unified')
      )
    ).toBe(true);
  });
});
