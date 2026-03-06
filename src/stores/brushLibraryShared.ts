import type { BrushPreset } from '@/components/BrushPanel/types';

export interface BrushTipResource extends BrushPreset {
  source: string;
  contentHash: string;
}

export interface BrushLibraryPreset extends BrushPreset {
  tipId: string | null;
  group: string | null;
  source: string;
  contentHash: string;
}

export interface BrushLibraryGroup {
  name: string;
  presetIds: string[];
}

export interface BrushLibrarySnapshot {
  presets: BrushLibraryPreset[];
  tips: BrushTipResource[];
  groups: BrushLibraryGroup[];
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareNullableStrings(left: string | null, right: string | null): number {
  return compareStrings(left ?? '', right ?? '');
}

function canonicalizeBrushLibrarySnapshot(snapshot: BrushLibrarySnapshot): BrushLibrarySnapshot {
  return {
    presets: [...snapshot.presets].sort((left, right) => {
      return (
        compareNullableStrings(left.group, right.group) ||
        compareStrings(left.name, right.name) ||
        compareStrings(left.id, right.id)
      );
    }),
    tips: [...snapshot.tips].sort((left, right) => {
      return compareStrings(left.name, right.name) || compareStrings(left.id, right.id);
    }),
    groups: snapshot.groups
      .filter((group) => group.presetIds.length > 0)
      .map((group) => ({
        name: group.name,
        presetIds: [...group.presetIds],
      }))
      .sort((left, right) => compareStrings(left.name, right.name)),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function flattenNestedBrushRecord(
  value: Record<string, unknown>,
  nestedKey: 'preset' | 'tip'
): Record<string, unknown> {
  const nested = value[nestedKey];
  if (!isRecord(nested)) {
    return value;
  }

  const { [nestedKey]: _discarded, ...rest } = value;
  return {
    ...nested,
    ...rest,
  };
}

function hasBrushPresetCore(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.diameter === 'number' &&
    typeof value.spacing === 'number' &&
    typeof value.hardness === 'number' &&
    typeof value.angle === 'number' &&
    typeof value.roundness === 'number' &&
    typeof value.hasTexture === 'boolean' &&
    (value.isComputed === undefined || typeof value.isComputed === 'boolean') &&
    typeof value.sizePressure === 'boolean' &&
    typeof value.opacityPressure === 'boolean'
  );
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function coerceBrushLibraryPreset(value: unknown): BrushLibraryPreset | null {
  if (!isRecord(value)) {
    return null;
  }

  const flattened = flattenNestedBrushRecord(value, 'preset');
  if (!hasBrushPresetCore(flattened)) {
    return null;
  }

  return {
    ...(flattened as unknown as BrushLibraryPreset),
    tipId: normalizeOptionalString(flattened.tipId),
    group: normalizeOptionalString(flattened.group),
    source: typeof flattened.source === 'string' ? flattened.source : '',
    contentHash: typeof flattened.contentHash === 'string' ? flattened.contentHash : '',
  };
}

function coerceBrushTipResource(value: unknown): BrushTipResource | null {
  if (!isRecord(value)) {
    return null;
  }

  const flattened = flattenNestedBrushRecord(value, 'tip');
  if (!hasBrushPresetCore(flattened)) {
    return null;
  }

  return {
    ...(flattened as unknown as BrushTipResource),
    source: typeof flattened.source === 'string' ? flattened.source : '',
    contentHash: typeof flattened.contentHash === 'string' ? flattened.contentHash : '',
  };
}

function coerceBrushLibraryGroup(value: unknown): BrushLibraryGroup | null {
  if (!isRecord(value) || typeof value.name !== 'string') {
    return null;
  }

  const rawPresetIds = Array.isArray(value.presetIds)
    ? value.presetIds
    : Array.isArray(value.preset_ids)
      ? value.preset_ids
      : null;
  if (!rawPresetIds || rawPresetIds.some((presetId) => typeof presetId !== 'string')) {
    return null;
  }

  return {
    name: value.name,
    presetIds: [...rawPresetIds],
  };
}

export function coerceBrushLibrarySnapshot(value: unknown): BrushLibrarySnapshot | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.presets) ||
    !Array.isArray(value.tips) ||
    !Array.isArray(value.groups)
  ) {
    return null;
  }

  const presets: BrushLibraryPreset[] = [];
  for (const preset of value.presets) {
    const normalized = coerceBrushLibraryPreset(preset);
    if (!normalized) {
      return null;
    }
    presets.push(normalized);
  }

  const tips: BrushTipResource[] = [];
  for (const tip of value.tips) {
    const normalized = coerceBrushTipResource(tip);
    if (!normalized) {
      return null;
    }
    tips.push(normalized);
  }

  const groups: BrushLibraryGroup[] = [];
  for (const group of value.groups) {
    const normalized = coerceBrushLibraryGroup(group);
    if (!normalized) {
      return null;
    }
    groups.push(normalized);
  }

  return canonicalizeBrushLibrarySnapshot({
    presets,
    tips,
    groups,
  });
}
