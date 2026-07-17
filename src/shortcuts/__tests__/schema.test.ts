import { describe, expect, it } from 'vitest';
import {
  CLICK_DRAG_THRESHOLD_DEFAULT_PX,
  SHORTCUTS_SCHEMA_VERSION,
  createShortcutsFile,
  parseShortcutsFile,
} from '@/shortcuts/schema';

const KNOWN_COMMAND_IDS = new Set([
  'file.save',
  'settings.toggle',
  'color.openQuickPicker',
  'artboard.panViewport',
  'artboard.zoomViewport',
  'canvas.contextMenu',
  'view.skysphereOrbit',
  'brush.adjustParameters',
]);

describe('shortcuts schema V2', () => {
  it('createShortcutsFile writes V2 with unified routingMode and default threshold', () => {
    const file = createShortcutsFile({
      'file.save': [{ kind: 'keyboard', chord: 'Ctrl+S' }],
    });

    expect(file.version).toBe(SHORTCUTS_SCHEMA_VERSION);
    expect(file.version).toBe(2);
    expect(file.routingMode).toBe('unified');
    expect(file.settings.clickDragThresholdPx).toBe(CLICK_DRAG_THRESHOLD_DEFAULT_PX);
    expect(file.bindings['file.save']).toEqual([{ kind: 'keyboard', chord: 'Ctrl+S' }]);
  });

  it('createShortcutsFile carries an explicit threshold', () => {
    const file = createShortcutsFile({}, 12);
    expect(file.settings.clickDragThresholdPx).toBe(12);
  });

  it('parse keeps V2 pointer gestures and threshold across a roundtrip', () => {
    const created = createShortcutsFile(
      {
        'canvas.contextMenu': [{ kind: 'pointer', chord: 'MouseRight', gesture: 'click' }],
        'brush.adjustParameters': [{ kind: 'pointer', chord: 'MouseRight', gesture: 'clickDrag' }],
        'file.save': [{ kind: 'keyboard', chord: 'Ctrl+S' }],
      },
      45
    );

    const result = parseShortcutsFile(JSON.stringify(created), KNOWN_COMMAND_IDS);

    expect(result.warnings).toEqual([]);
    expect(result.file?.settings.clickDragThresholdPx).toBe(45);
    expect(result.file?.bindings['canvas.contextMenu']).toEqual([
      { kind: 'pointer', chord: 'MouseRight', gesture: 'click' },
    ]);
    expect(result.file?.bindings['brush.adjustParameters']).toEqual([
      { kind: 'pointer', chord: 'MouseRight', gesture: 'clickDrag' },
    ]);
    expect(result.file?.bindings['file.save']).toEqual([{ kind: 'keyboard', chord: 'Ctrl+S' }]);
  });

  it('normalizes V2 chords and drops duplicates with a warning', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: 2,
        updatedAt: '2026-07-17T00:00:00.000Z',
        settings: { clickDragThresholdPx: 30 },
        bindings: {
          'canvas.contextMenu': [
            { kind: 'pointer', chord: 'mouseright', gesture: 'click' },
            { kind: 'pointer', chord: 'MouseRight', gesture: 'click' },
          ],
        },
      }),
      KNOWN_COMMAND_IDS
    );

    expect(result.file?.bindings['canvas.contextMenu']).toEqual([
      { kind: 'pointer', chord: 'MouseRight', gesture: 'click' },
    ]);
    expect(result.warnings.some((warning) => warning.includes('Duplicate binding dropped'))).toBe(
      true
    );
  });

  it('drops invalid gestures, keyboard-pointer mismatches, and unknown commands', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: 2,
        updatedAt: '2026-07-17T00:00:00.000Z',
        settings: { clickDragThresholdPx: 30 },
        bindings: {
          'canvas.contextMenu': [
            { kind: 'pointer', chord: 'MouseRight', gesture: 'doubleClick' },
            { kind: 'pointer', chord: 'Ctrl+S', gesture: 'click' },
            { kind: 'keyboard', chord: 'MouseRight' },
          ],
          'unknown.command': [{ kind: 'keyboard', chord: 'Ctrl+U' }],
        },
      }),
      KNOWN_COMMAND_IDS
    );

    expect(result.file?.bindings['canvas.contextMenu']).toEqual([]);
    expect(result.file?.bindings['unknown.command']).toBeUndefined();
    expect(
      result.warnings.filter((warning) => warning.includes('Invalid binding dropped'))
    ).toHaveLength(3);
    expect(result.warnings.some((warning) => warning.includes('Unknown command id dropped'))).toBe(
      true
    );
  });

  it('falls back to the default threshold with a warning on invalid values', () => {
    for (const value of [undefined, null, 'fast', Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = parseShortcutsFile(
        JSON.stringify({
          version: 2,
          updatedAt: '2026-07-17T00:00:00.000Z',
          settings: { clickDragThresholdPx: value },
          bindings: {},
        }),
        KNOWN_COMMAND_IDS
      );
      expect(result.file?.settings.clickDragThresholdPx).toBe(CLICK_DRAG_THRESHOLD_DEFAULT_PX);
      expect(
        result.warnings.some((warning) => warning.includes('Invalid clickDragThresholdPx dropped'))
      ).toBe(true);
    }
  });

  it('warns and restores defaults when the settings object is missing', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: 2,
        updatedAt: '2026-07-17T00:00:00.000Z',
        bindings: {},
      }),
      KNOWN_COMMAND_IDS
    );

    expect(result.file?.settings.clickDragThresholdPx).toBe(CLICK_DRAG_THRESHOLD_DEFAULT_PX);
    expect(result.warnings.some((warning) => warning.includes('shortcuts.settings'))).toBe(true);
  });

  it('clamps out-of-range thresholds with a warning', () => {
    for (const [value, expected] of [
      [-5, 0],
      [0, 0],
      [100, 100],
      [250, 100],
    ] as const) {
      const result = parseShortcutsFile(
        JSON.stringify({
          version: 2,
          updatedAt: '2026-07-17T00:00:00.000Z',
          settings: { clickDragThresholdPx: value },
          bindings: {},
        }),
        KNOWN_COMMAND_IDS
      );
      expect(result.file?.settings.clickDragThresholdPx).toBe(expected);
      if (value < 0 || value > 100) {
        expect(
          result.warnings.some((warning) => warning.includes('clickDragThresholdPx clamped'))
        ).toBe(true);
      }
    }
  });
});

describe('shortcuts schema V1 migration', () => {
  function parseV1(bindings: Record<string, string[]>) {
    return parseShortcutsFile(
      JSON.stringify({
        version: 1,
        updatedAt: '2026-02-23T00:00:00.000Z',
        routingMode: 'unified',
        bindings,
      }),
      KNOWN_COMMAND_IDS
    );
  }

  it('migrates keyboard strings to keyboard bindings', () => {
    const result = parseV1({ 'file.save': ['Ctrl+s', 'Ctrl+S'] });

    expect(result.file?.version).toBe(2);
    expect(result.file?.bindings['file.save']).toEqual([{ kind: 'keyboard', chord: 'Ctrl+S' }]);
  });

  it('migrates pointer strings to click bindings by default', () => {
    const result = parseV1({ 'color.openQuickPicker': ['Shift+MouseRight'] });

    expect(result.file?.bindings['color.openQuickPicker']).toEqual([
      { kind: 'pointer', chord: 'Shift+MouseRight', gesture: 'click' },
    ]);
  });

  it('migrates known drag commands to click drag regardless of their chord', () => {
    const result = parseV1({
      'artboard.panViewport': ['Shift+MouseRight'],
      'artboard.zoomViewport': ['Ctrl+Alt+MouseLeft'],
    });

    expect(result.file?.bindings['artboard.panViewport']).toEqual([
      { kind: 'pointer', chord: 'Shift+MouseRight', gesture: 'clickDrag' },
    ]);
    expect(result.file?.bindings['artboard.zoomViewport']).toEqual([
      { kind: 'pointer', chord: 'Ctrl+Alt+MouseLeft', gesture: 'clickDrag' },
    ]);
  });

  it('drops V1 dev pointer command entries so new defaults get injected, with one warning', () => {
    const result = parseV1({
      'canvas.contextMenu': [],
      'view.skysphereOrbit': [],
      'file.save': ['Ctrl+S'],
    });

    expect(result.file?.bindings['canvas.contextMenu']).toBeUndefined();
    expect(result.file?.bindings['view.skysphereOrbit']).toBeUndefined();
    expect(result.file?.bindings['file.save']).toEqual([{ kind: 'keyboard', chord: 'Ctrl+S' }]);
    const devWarnings = result.warnings.filter((warning) =>
      warning.includes('V1 dev pointer bindings dropped')
    );
    expect(devWarnings).toHaveLength(1);
  });

  it('uses the default threshold for V1 files without warning', () => {
    const result = parseV1({ 'file.save': ['Ctrl+S'] });

    expect(result.file?.settings.clickDragThresholdPx).toBe(CLICK_DRAG_THRESHOLD_DEFAULT_PX);
    expect(result.warnings).toEqual([]);
  });

  it('drops deprecated routingMode with warning during migration', () => {
    const result = parseShortcutsFile(
      JSON.stringify({
        version: 1,
        updatedAt: '2026-02-23T00:00:00.000Z',
        routingMode: 'legacy',
        bindings: { 'file.save': ['Ctrl+S'] },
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

  it('rejects unsupported schema versions', () => {
    const result = parseShortcutsFile(
      JSON.stringify({ version: 3, updatedAt: '2026-07-17T00:00:00.000Z', bindings: {} }),
      KNOWN_COMMAND_IDS
    );

    expect(result.file).toBeNull();
    expect(
      result.warnings.some((warning) => warning.includes('Unsupported shortcuts schema'))
    ).toBe(true);
  });
});
