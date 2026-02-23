import type { ShortcutRoutingMode } from '@/commands/routingMode';
import { uniqueNormalizedBindings } from '@/shortcuts/binding';

export const SHORTCUTS_SCHEMA_VERSION = 1;

export interface ShortcutsFileV1 {
  version: 1;
  updatedAt: string;
  routingMode?: ShortcutRoutingMode;
  bindings: Record<string, string[]>;
}

export interface ParsedShortcutsFileResult {
  file: ShortcutsFileV1 | null;
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRoutingMode(value: unknown): value is ShortcutRoutingMode {
  return value === 'legacy' || value === 'hybrid' || value === 'unified';
}

function sanitizeBindingsMap(
  value: unknown,
  knownCommandIds: Set<string>,
  warnings: string[]
): Record<string, string[]> {
  if (!isRecord(value)) {
    warnings.push('shortcuts.bindings is not an object');
    return {};
  }

  const result: Record<string, string[]> = {};
  for (const [commandId, rawBindings] of Object.entries(value)) {
    if (!knownCommandIds.has(commandId)) {
      warnings.push(`Unknown command id dropped: ${commandId}`);
      continue;
    }
    if (!Array.isArray(rawBindings)) {
      warnings.push(`Invalid bindings for ${commandId}, expected string[]`);
      continue;
    }
    const normalized = uniqueNormalizedBindings(
      rawBindings.filter((item): item is string => typeof item === 'string')
    );
    result[commandId] = normalized;
  }
  return result;
}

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
  if (version !== SHORTCUTS_SCHEMA_VERSION) {
    warnings.push(`Unsupported shortcuts schema version: ${String(version)}`);
    return { file: null, warnings };
  }

  const updatedAtRaw = parsed.updatedAt;
  const updatedAt =
    typeof updatedAtRaw === 'string' && updatedAtRaw.trim().length > 0
      ? updatedAtRaw
      : new Date().toISOString();

  const routingModeRaw = parsed.routingMode;
  const routingMode = isRoutingMode(routingModeRaw) ? routingModeRaw : undefined;
  if (routingModeRaw !== undefined && !routingMode) {
    warnings.push(`Invalid routingMode value dropped: ${String(routingModeRaw)}`);
  }

  const bindings = sanitizeBindingsMap(parsed.bindings, knownCommandIds, warnings);

  return {
    file: {
      version: SHORTCUTS_SCHEMA_VERSION,
      updatedAt,
      routingMode,
      bindings,
    },
    warnings,
  };
}

export function createShortcutsFile(
  bindings: Record<string, string[]>,
  routingMode: ShortcutRoutingMode
): ShortcutsFileV1 {
  return {
    version: SHORTCUTS_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    routingMode,
    bindings,
  };
}
