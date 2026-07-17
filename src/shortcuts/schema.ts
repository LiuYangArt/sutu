import { getDefaultRoutingMode, type ShortcutRoutingMode } from '@/commands/routingMode';
import type { PointerGestureType } from '@/commands/types';
import {
  bindingLookupKey,
  describeShortcutBinding,
  isPointerChord,
  isPointerGestureType,
  normalizeBinding,
  type ShortcutBinding,
} from '@/shortcuts/binding';

export const SHORTCUTS_SCHEMA_VERSION = 2;

export const CLICK_DRAG_THRESHOLD_DEFAULT_PX = 30;
export const CLICK_DRAG_THRESHOLD_MIN_PX = 0;
export const CLICK_DRAG_THRESHOLD_MAX_PX = 100;

export interface ShortcutsFileV1 {
  version: 1;
  updatedAt: string;
  routingMode?: ShortcutRoutingMode;
  bindings: Record<string, string[]>;
}

export interface ShortcutsFileV2 {
  version: 2;
  updatedAt: string;
  routingMode?: ShortcutRoutingMode;
  settings: {
    clickDragThresholdPx: number;
  };
  bindings: Record<string, ShortcutBinding[]>;
}

export interface ParsedShortcutsFileResult {
  file: ShortcutsFileV2 | null;
  warnings: string[];
}

/**
 * V1 migration tables. V1 files carry plain chord strings with no gesture
 * information, so the gesture type of every migrated pointer binding is
 * decided by these explicit, removable tables — never by heuristics over
 * chords or command naming.
 */
const V1_POINTER_DRAG_COMMAND_IDS = new Set(['artboard.panViewport', 'artboard.zoomViewport']);

/**
 * These ids were `visibility: 'dev'` in V1, so their (typically empty) arrays
 * come from dev-command exports, not from user edits. The keys are dropped on
 * V1 load so the new user-visible defaults get injected; if a user really did
 * clear them by hand the file holds no metadata to tell the difference, so the
 * migration restores the defaults and warns once about that tradeoff.
 */
const V1_DEV_POINTER_COMMAND_IDS = new Set(['canvas.contextMenu', 'view.skysphereOrbit']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRoutingMode(value: unknown): value is ShortcutRoutingMode {
  return value === 'unified';
}

export function sanitizeClickDragThresholdPx(value: unknown, warnings: string[]): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    warnings.push(
      `Invalid clickDragThresholdPx dropped: ${String(value)} (using ${CLICK_DRAG_THRESHOLD_DEFAULT_PX})`
    );
    return CLICK_DRAG_THRESHOLD_DEFAULT_PX;
  }
  const rounded = Math.round(value);
  const clamped = Math.min(
    CLICK_DRAG_THRESHOLD_MAX_PX,
    Math.max(CLICK_DRAG_THRESHOLD_MIN_PX, rounded)
  );
  if (clamped !== value) {
    warnings.push(
      `Out-of-range clickDragThresholdPx clamped: ${value} -> ${clamped} ` +
        `(allowed ${CLICK_DRAG_THRESHOLD_MIN_PX}..${CLICK_DRAG_THRESHOLD_MAX_PX})`
    );
  }
  return clamped;
}

function sanitizeSettings(value: unknown, warnings: string[]): { clickDragThresholdPx: number } {
  if (!isRecord(value)) {
    warnings.push('shortcuts.settings is missing or not an object; gesture defaults restored');
    return { clickDragThresholdPx: CLICK_DRAG_THRESHOLD_DEFAULT_PX };
  }
  return {
    clickDragThresholdPx: sanitizeClickDragThresholdPx(value.clickDragThresholdPx, warnings),
  };
}

function sanitizeV2BindingsMap(
  value: unknown,
  knownCommandIds: Set<string>,
  warnings: string[]
): Record<string, ShortcutBinding[]> {
  if (!isRecord(value)) {
    warnings.push('shortcuts.bindings is not an object');
    return {};
  }

  const result: Record<string, ShortcutBinding[]> = {};
  for (const [commandId, rawBindings] of Object.entries(value)) {
    if (!knownCommandIds.has(commandId)) {
      warnings.push(`Unknown command id dropped: ${commandId}`);
      continue;
    }
    if (!Array.isArray(rawBindings)) {
      warnings.push(`Invalid bindings for ${commandId}, expected binding object array`);
      continue;
    }
    const normalized: ShortcutBinding[] = [];
    const seen = new Set<string>();
    for (const rawBinding of rawBindings) {
      const binding = sanitizeV2Binding(rawBinding);
      if (!binding) {
        warnings.push(`Invalid binding dropped for ${commandId}: ${JSON.stringify(rawBinding)}`);
        continue;
      }
      const key = bindingLookupKey(binding);
      if (seen.has(key)) {
        warnings.push(
          `Duplicate binding dropped for ${commandId}: ${describeShortcutBinding(binding)}`
        );
        continue;
      }
      seen.add(key);
      normalized.push(binding);
    }
    result[commandId] = normalized;
  }
  return result;
}

function sanitizeV2Binding(value: unknown): ShortcutBinding | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'keyboard') {
    if (typeof value.chord !== 'string') return null;
    const chord = normalizeBinding(value.chord);
    if (!chord || isPointerChord(chord)) return null;
    return { kind: 'keyboard', chord };
  }
  if (value.kind === 'pointer') {
    if (typeof value.chord !== 'string' || !isPointerGestureType(value.gesture)) return null;
    const chord = normalizeBinding(value.chord);
    if (!chord || !isPointerChord(chord)) return null;
    return { kind: 'pointer', chord, gesture: value.gesture };
  }
  return null;
}

function migrateV1BindingsMap(
  value: unknown,
  knownCommandIds: Set<string>,
  warnings: string[]
): Record<string, ShortcutBinding[]> {
  if (!isRecord(value)) {
    warnings.push('shortcuts.bindings is not an object');
    return {};
  }

  const result: Record<string, ShortcutBinding[]> = {};
  let droppedDevPointerIds = false;
  for (const [commandId, rawBindings] of Object.entries(value)) {
    if (V1_DEV_POINTER_COMMAND_IDS.has(commandId)) {
      droppedDevPointerIds = true;
      continue;
    }
    if (!knownCommandIds.has(commandId)) {
      warnings.push(`Unknown command id dropped: ${commandId}`);
      continue;
    }
    if (!Array.isArray(rawBindings)) {
      warnings.push(`Invalid bindings for ${commandId}, expected string[]`);
      continue;
    }
    const defaultGesture: PointerGestureType = V1_POINTER_DRAG_COMMAND_IDS.has(commandId)
      ? 'clickDrag'
      : 'click';
    const normalized: ShortcutBinding[] = [];
    const seen = new Set<string>();
    for (const rawBinding of rawBindings) {
      if (typeof rawBinding !== 'string') continue;
      const chord = normalizeBinding(rawBinding);
      if (!chord) {
        if (rawBinding.trim().length > 0) {
          warnings.push(`Invalid binding dropped for ${commandId}: ${rawBinding}`);
        }
        continue;
      }
      const binding: ShortcutBinding = isPointerChord(chord)
        ? { kind: 'pointer', chord, gesture: defaultGesture }
        : { kind: 'keyboard', chord };
      const key = bindingLookupKey(binding);
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(binding);
    }
    result[commandId] = normalized;
  }
  if (droppedDevPointerIds) {
    warnings.push(
      'V1 dev pointer bindings dropped for canvas.contextMenu / view.skysphereOrbit; ' +
        'their new defaults are restored (a hand-cleared V1 entry cannot be told apart ' +
        'from a dev export)'
    );
  }
  return result;
}

function sanitizeRoutingMode(value: unknown, warnings: string[]): ShortcutRoutingMode | undefined {
  if (value === undefined) return undefined;
  if (isRoutingMode(value)) return value;
  warnings.push(`Deprecated routingMode dropped and forced to unified: ${String(value)}`);
  return undefined;
}

function sanitizeUpdatedAt(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : new Date().toISOString();
}

/**
 * Parse shortcuts.json. Accepts V1 (string chords) and V2 (structured
 * bindings); V1 is migrated in memory only — the file is never rewritten at
 * load time, and the next save/export writes V2.
 */
export function parseShortcutsFile(
  rawText: string,
  knownCommandIds: Set<string>
): ParsedShortcutsFileResult {
  const warnings: string[] = [];
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`shortcuts.json parse failed: ${message}`);
    return { file: null, warnings };
  }

  if (!isRecord(parsed)) {
    warnings.push('shortcuts.json root must be an object');
    return { file: null, warnings };
  }

  const version = parsed.version;
  if (version !== 1 && version !== SHORTCUTS_SCHEMA_VERSION) {
    warnings.push(`Unsupported shortcuts schema version: ${String(version)}`);
    return { file: null, warnings };
  }

  const updatedAt = sanitizeUpdatedAt(parsed.updatedAt);
  const routingMode = sanitizeRoutingMode(parsed.routingMode, warnings);

  if (version === 1) {
    return {
      file: {
        version: SHORTCUTS_SCHEMA_VERSION,
        updatedAt,
        routingMode,
        settings: { clickDragThresholdPx: CLICK_DRAG_THRESHOLD_DEFAULT_PX },
        bindings: migrateV1BindingsMap(parsed.bindings, knownCommandIds, warnings),
      },
      warnings,
    };
  }

  return {
    file: {
      version: SHORTCUTS_SCHEMA_VERSION,
      updatedAt,
      routingMode,
      settings: sanitizeSettings(parsed.settings, warnings),
      bindings: sanitizeV2BindingsMap(parsed.bindings, knownCommandIds, warnings),
    },
    warnings,
  };
}

export function createShortcutsFile(
  bindings: Record<string, ShortcutBinding[]>,
  clickDragThresholdPx: number = CLICK_DRAG_THRESHOLD_DEFAULT_PX
): ShortcutsFileV2 {
  return {
    version: SHORTCUTS_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    routingMode: getDefaultRoutingMode(),
    settings: {
      clickDragThresholdPx,
    },
    bindings,
  };
}
