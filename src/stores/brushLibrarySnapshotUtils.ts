import type { PatternInfo } from '@/components/BrushPanel/types';
import { removeCachedBrushTexture } from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';
import {
  coerceBrushLibrarySnapshot,
  type BrushLibraryGroup,
  type BrushLibraryPreset,
  type BrushLibrarySnapshot,
} from './brushLibraryShared';

export function normalizePreset(preset: BrushLibraryPreset): BrushLibraryPreset {
  return {
    ...preset,
    tipId: preset.tipId ?? (preset.hasTexture ? preset.id : null),
    group: preset.group ?? null,
  };
}

export function createEmptySnapshot(): BrushLibrarySnapshot {
  return {
    presets: [],
    tips: [],
    groups: [],
  };
}

export function normalizeSnapshot(snapshot: BrushLibrarySnapshot): BrushLibrarySnapshot {
  const coerced = coerceBrushLibrarySnapshot(snapshot);
  if (!coerced) {
    return createEmptySnapshot();
  }

  return {
    presets: coerced.presets.map(normalizePreset),
    tips: coerced.tips,
    groups: coerced.groups,
  };
}

export function snapshotState(snapshot: BrushLibrarySnapshot): {
  presets: BrushLibrarySnapshot['presets'];
  tips: BrushLibrarySnapshot['tips'];
  groups: BrushLibrarySnapshot['groups'];
} {
  return {
    presets: snapshot.presets,
    tips: snapshot.tips,
    groups: snapshot.groups,
  };
}

export function buildTexturePrewarmCandidates(snapshot: BrushLibrarySnapshot): Array<{
  id: string;
  width: number;
  height: number;
}> {
  const candidates: Array<{ id: string; width: number; height: number }> = [];

  for (const preset of snapshot.presets) {
    if (!preset.hasTexture) {
      continue;
    }
    const textureId = preset.tipId ?? preset.id;
    const width = preset.textureWidth ?? 0;
    const height = preset.textureHeight ?? 0;
    candidates.push({ id: textureId, width, height });
  }

  for (const tip of snapshot.tips) {
    if (!tip.hasTexture) {
      continue;
    }
    const width = tip.textureWidth ?? 0;
    const height = tip.textureHeight ?? 0;
    candidates.push({ id: tip.id, width, height });
  }

  return candidates;
}

export function reconcileGroups(snapshot: BrushLibrarySnapshot): BrushLibraryGroup[] {
  const presetMap = new Map(snapshot.presets.map((preset) => [preset.id, preset]));
  const grouped = new Map<string, string[]>();
  const groupedIds = new Set<string>();

  const ensureGroup = (name: string): string[] => {
    const existing = grouped.get(name);
    if (existing) {
      return existing;
    }
    const created: string[] = [];
    grouped.set(name, created);
    return created;
  };

  for (const group of snapshot.groups) {
    const ids = ensureGroup(group.name);
    for (const presetId of group.presetIds) {
      if (groupedIds.has(presetId)) {
        continue;
      }
      const preset = presetMap.get(presetId);
      if (!preset || preset.group !== group.name) {
        continue;
      }
      ids.push(presetId);
      groupedIds.add(presetId);
    }
  }

  for (const preset of snapshot.presets) {
    if (!preset.group || groupedIds.has(preset.id)) {
      continue;
    }
    ensureGroup(preset.group).push(preset.id);
    groupedIds.add(preset.id);
  }

  return [...grouped.entries()]
    .filter(([, presetIds]) => presetIds.length > 0)
    .map(([name, presetIds]) => ({
      name,
      presetIds,
    }));
}

function addReferencedTipId(ids: Set<string>, tipId: string | null | undefined): void {
  if (tipId) {
    ids.add(tipId);
  }
}

function getReferencedTipIds(snapshot: BrushLibrarySnapshot): Set<string> {
  const ids = new Set<string>();
  for (const preset of snapshot.presets) {
    if (preset.hasTexture) {
      addReferencedTipId(ids, preset.tipId ?? preset.id);
    }
    addReferencedTipId(ids, preset.dualBrushSettings?.brushId ?? null);
  }
  return ids;
}

function getReferencedPatternIds(snapshot: BrushLibrarySnapshot): Set<string> {
  const ids = new Set<string>();
  for (const preset of snapshot.presets) {
    const patternId = preset.textureSettings?.patternId ?? null;
    if (patternId) {
      ids.add(patternId);
    }
  }
  return ids;
}

export function pruneWebSnapshotResources(
  snapshot: BrushLibrarySnapshot,
  patterns: PatternInfo[]
): {
  snapshot: BrushLibrarySnapshot;
  patterns: PatternInfo[];
  removedTipIds: string[];
  removedPatternIds: string[];
} {
  const referencedTipIds = getReferencedTipIds(snapshot);
  const referencedPatternIds = getReferencedPatternIds(snapshot);

  const nextTips = snapshot.tips.filter((tip) => referencedTipIds.has(tip.id));
  const removedTipIds = snapshot.tips
    .filter((tip) => !referencedTipIds.has(tip.id))
    .map((tip) => tip.id);

  const nextPatterns = patterns.filter((pattern) => referencedPatternIds.has(pattern.id));
  const removedPatternIds = patterns
    .filter((pattern) => !referencedPatternIds.has(pattern.id))
    .map((pattern) => pattern.id);

  const nextSnapshot = normalizeSnapshot({
    presets: snapshot.presets,
    tips: nextTips,
    groups: reconcileGroups(snapshot),
  });

  return {
    snapshot: nextSnapshot,
    patterns: nextPatterns,
    removedTipIds,
    removedPatternIds,
  };
}

export function cleanupWebResources(removedTipIds: string[], removedPatternIds: string[]): void {
  for (const tipId of removedTipIds) {
    removeCachedBrushTexture(tipId);
  }
  for (const patternId of removedPatternIds) {
    patternManager.removePattern(patternId);
  }
}
