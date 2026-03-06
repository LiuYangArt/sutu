import { create } from 'zustand';
import { getRuntimeAdapterKind, invoke } from '@/platform/adapter';
import { useToolStore } from '@/stores/tool';
import { prewarmBrushTextures, removeCachedBrushTexture } from '@/utils/brushLoader';
import {
  useSettingsStore,
  type BrushPresetSelectionByTool,
  type BrushPresetSelectionTool,
} from '@/stores/settings';
import type {
  BrushPreset,
  DualBrushSettingsPreset,
  ImportAbrOptions,
  PatternInfo,
} from '@/components/BrushPanel/types';
import { applyPresetToToolStore } from '@/components/BrushPanel/settings/BrushPresets';
import {
  formatAbrImportWarnings,
  getAbrImportSourceLabel,
  importAbrFromSource,
  type AbrImportSource,
  type AbrImportWarning,
} from '@/utils/abrImportService';
import {
  clearPersistedWebBrushLibraryState,
  getWebBrushLibraryStorageInfo,
  loadPersistedWebBrushLibraryState,
  persistWebBrushLibraryState,
  type WebBrushLibraryRepositoryErrorCode,
  type WebBrushLibraryRepositoryIssue,
  type WebBrushLibraryRepositoryStage,
  type WebBrushLibraryStorageInfo,
} from '@/stores/webBrushLibraryPersistence';
import {
  type BrushLibraryGroup,
  type BrushLibraryPreset,
  type BrushLibrarySnapshot,
  type BrushTipResource,
} from '@/stores/brushLibraryShared';
import { patternManager } from '@/utils/patternManager';

export type { BrushPresetSelectionByTool, BrushPresetSelectionTool } from '@/stores/settings';
export type {
  BrushLibraryGroup,
  BrushLibraryPreset,
  BrushLibrarySnapshot,
  BrushTipResource,
} from '@/stores/brushLibraryShared';

export type BrushLibraryPersistenceStatus =
  | 'idle'
  | 'restoring'
  | 'ready'
  | 'persist-warning'
  | 'restore-error'
  | 'origin-mismatch';

export type BrushLibraryPersistenceAction = 'clear-web-cache' | 'reimport';

export interface BrushLibraryPersistenceNotice {
  status: Exclude<BrushLibraryPersistenceStatus, 'idle' | 'ready'>;
  stage: WebBrushLibraryRepositoryStage | null;
  reason:
    | WebBrushLibraryRepositoryErrorCode
    | 'legacy-migration-warning'
    | 'storage-scoped-to-origin'
    | null;
  action: BrushLibraryPersistenceAction | null;
  detail: string;
  storageInfo: WebBrushLibraryStorageInfo | null;
}

export interface BrushLibraryImportResult {
  importedPresetCount: number;
  skippedPresetCount: number;
  importedTipCount: number;
  skippedTipCount: number;
  warnings?: AbrImportWarning[];
  snapshot: BrushLibrarySnapshot;
}

interface BrushLibraryPresetPayload {
  preset: BrushPreset;
  tipId: string | null;
  group: string | null;
}

function findPresetById<T extends { id: string }>(items: T[], id: string | null): T | undefined {
  if (!id) {
    return undefined;
  }
  return items.find((item) => item.id === id);
}

function resolveSelectionTool(tool: string): BrushPresetSelectionTool {
  return tool === 'eraser' ? 'eraser' : 'brush';
}

function getSelectionToolFromToolStore(): BrushPresetSelectionTool {
  return resolveSelectionTool(useToolStore.getState().currentTool);
}

function getSelectedPresetIdForTool(
  selectedPresetByTool: BrushPresetSelectionByTool,
  tool: BrushPresetSelectionTool
): string | null {
  return selectedPresetByTool[tool] ?? null;
}

function setSelectedPresetIdForTool(
  selectedPresetByTool: BrushPresetSelectionByTool,
  tool: BrushPresetSelectionTool,
  id: string | null
): BrushPresetSelectionByTool {
  return {
    ...selectedPresetByTool,
    [tool]: id,
  };
}

function sanitizeSelectionByTool(
  presets: BrushLibraryPreset[],
  selectedPresetByTool: BrushPresetSelectionByTool
): BrushPresetSelectionByTool {
  const hasPreset = (id: string | null): boolean => !!findPresetById(presets, id);
  return {
    brush: hasPreset(selectedPresetByTool.brush) ? selectedPresetByTool.brush : null,
    eraser: hasPreset(selectedPresetByTool.eraser) ? selectedPresetByTool.eraser : null,
  };
}

interface BrushLibraryState {
  presets: BrushLibraryPreset[];
  tips: BrushTipResource[];
  groups: BrushLibraryGroup[];
  selectedPresetByTool: BrushPresetSelectionByTool;
  searchQuery: string;
  hasLoaded: boolean;
  isLoading: boolean;
  error: string | null;
  persistenceStatus: BrushLibraryPersistenceStatus;
  persistenceNotice: BrushLibraryPersistenceNotice | null;
  storageInfo: WebBrushLibraryStorageInfo | null;

  loadLibrary: () => Promise<void>;
  importAbrFile: (source: AbrImportSource) => Promise<BrushLibraryImportResult>;
  renamePreset: (id: string, newName: string) => Promise<void>;
  deletePreset: (id: string) => Promise<void>;
  deleteGroup: (groupName: string) => Promise<void>;
  movePresetToGroup: (id: string, group: string) => Promise<void>;
  renameGroup: (oldName: string, newName: string) => Promise<void>;
  saveActivePreset: () => Promise<BrushLibraryPreset | null>;
  saveActivePresetAs: (
    newName: string,
    targetGroup?: string | null
  ) => Promise<BrushLibraryPreset | null>;
  applyPresetById: (id: string) => void;
  applyMainTip: (tipId: string | null) => void;
  setSelectedPresetId: (id: string | null) => void;
  hydrateSelectionFromSettings: () => void;
  setSearchQuery: (query: string) => void;
  clearError: () => void;
  clearPersistenceNotice: () => void;
  clearWebBrushCache: () => Promise<void>;
}

const BRUSH_TEXTURE_PREWARM_LIMIT = 24;

function normalizePreset(preset: BrushLibraryPreset): BrushLibraryPreset {
  return {
    ...preset,
    tipId: preset.tipId ?? (preset.hasTexture ? preset.id : null),
    group: preset.group ?? null,
  };
}

function normalizeSnapshot(snapshot: BrushLibrarySnapshot): BrushLibrarySnapshot {
  return {
    presets: snapshot.presets.map(normalizePreset),
    tips: snapshot.tips,
    groups: snapshot.groups,
  };
}

function snapshotState(snapshot: BrushLibrarySnapshot) {
  return {
    presets: snapshot.presets,
    tips: snapshot.tips,
    groups: snapshot.groups,
  };
}

function buildTexturePrewarmCandidates(snapshot: BrushLibrarySnapshot): Array<{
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

function normalizePresetId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function readSelectionFromSettings(): BrushPresetSelectionByTool {
  const selection = useSettingsStore.getState().brushLibrary.selectedPresetByTool;
  return {
    brush: normalizePresetId(selection?.brush),
    eraser: normalizePresetId(selection?.eraser),
  };
}

function isSameSelection(
  left: BrushPresetSelectionByTool,
  right: BrushPresetSelectionByTool
): boolean {
  return left.brush === right.brush && left.eraser === right.eraser;
}

function buildImportAbrOptions(): ImportAbrOptions {
  const cursorLodDebug = useSettingsStore.getState().brush.cursorLodDebug;
  return {
    cursorLod: {
      lod0PathLenSoftLimit: cursorLodDebug.lod0PathLenSoftLimit,
      lod1PathLenLimit: cursorLodDebug.lod1PathLenLimit,
      lod2PathLenLimit: cursorLodDebug.lod2PathLenLimit,
    },
  };
}

function hashStringFNV1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `web-${(hash >>> 0).toString(16)}`;
}

function buildTipContentHash(tip: BrushTipResource): string {
  return hashStringFNV1a(
    JSON.stringify({
      id: tip.id,
      sourceUuid: tip.sourceUuid ?? null,
      name: tip.name,
      diameter: tip.diameter,
      spacing: tip.spacing,
      hardness: tip.hardness,
      angle: tip.angle,
      roundness: tip.roundness,
      hasTexture: tip.hasTexture,
      textureWidth: tip.textureWidth ?? null,
      textureHeight: tip.textureHeight ?? null,
    })
  );
}

function buildPresetContentHash(preset: BrushLibraryPreset): string {
  return hashStringFNV1a(
    JSON.stringify({
      id: preset.id,
      sourceUuid: preset.sourceUuid ?? null,
      name: preset.name,
      diameter: preset.diameter,
      spacing: preset.spacing,
      hardness: preset.hardness,
      angle: preset.angle,
      roundness: preset.roundness,
      hasTexture: preset.hasTexture,
      tipId: preset.tipId ?? null,
      textureSettings: preset.textureSettings ?? null,
      dualBrushSettings: preset.dualBrushSettings ?? null,
    })
  );
}

function deriveImportGroupName(sourceLabel: string): string {
  const normalized = sourceLabel.replace(/\\/g, '/');
  const filename = normalized.split('/').pop() ?? '';
  const fileStem = filename.replace(/\.[^.]+$/, '').trim();
  return fileStem.length > 0 ? fileStem : 'Imported';
}

function buildGroupsFromPresets(presets: BrushLibraryPreset[]): BrushLibraryGroup[] {
  const grouped = new Map<string, string[]>();
  for (const preset of presets) {
    if (!preset.group) {
      continue;
    }
    const ids = grouped.get(preset.group) ?? [];
    ids.push(preset.id);
    grouped.set(preset.group, ids);
  }

  return [...grouped.entries()]
    .map(([name, presetIds]) => ({
      name,
      presetIds,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function createEmptySnapshot(): BrushLibrarySnapshot {
  return {
    presets: [],
    tips: [],
    groups: [],
  };
}

function getReferencedTipIds(snapshot: BrushLibrarySnapshot): Set<string> {
  const ids = new Set<string>();
  for (const preset of snapshot.presets) {
    if (!preset.hasTexture) {
      continue;
    }
    ids.add(preset.tipId ?? preset.id);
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

function pruneWebSnapshotResources(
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
    groups: buildGroupsFromPresets(snapshot.presets),
  });

  return {
    snapshot: nextSnapshot,
    patterns: nextPatterns,
    removedTipIds,
    removedPatternIds,
  };
}

function cleanupWebResources(removedTipIds: string[], removedPatternIds: string[]): void {
  for (const tipId of removedTipIds) {
    removeCachedBrushTexture(tipId);
  }
  for (const patternId of removedPatternIds) {
    patternManager.removePattern(patternId);
  }
}

function createPersistenceNotice(
  notice: Omit<BrushLibraryPersistenceNotice, 'storageInfo'> & {
    storageInfo?: WebBrushLibraryStorageInfo | null;
  }
): BrushLibraryPersistenceNotice {
  return {
    ...notice,
    storageInfo: notice.storageInfo ?? null,
  };
}

function issueToPersistenceNotice(
  status: Extract<
    BrushLibraryPersistenceStatus,
    'persist-warning' | 'restore-error' | 'origin-mismatch'
  >,
  issue: WebBrushLibraryRepositoryIssue,
  storageInfo: WebBrushLibraryStorageInfo | null
): BrushLibraryPersistenceNotice {
  return createPersistenceNotice({
    status,
    stage: issue.stage,
    reason: issue.code,
    action: issue.code === 'quota-exceeded' ? 'reimport' : 'clear-web-cache',
    detail: issue.message,
    storageInfo,
  });
}

function mergeStorageInfo(
  current: WebBrushLibraryStorageInfo | null,
  next?: WebBrushLibraryStorageInfo | null
): WebBrushLibraryStorageInfo | null {
  return next ?? current;
}

function buildWebImportResult(
  currentSnapshot: BrushLibrarySnapshot,
  sourceLabel: string,
  importedPresets: BrushPreset[],
  importedTips: BrushPreset[],
  warnings: AbrImportWarning[]
): BrushLibraryImportResult {
  const tipsById = new Map(currentSnapshot.tips.map((tip) => [tip.id, tip]));
  const presetsById = new Map(currentSnapshot.presets.map((preset) => [preset.id, preset]));

  let importedTipCount = 0;
  let skippedTipCount = 0;
  for (const tip of importedTips) {
    if (tipsById.has(tip.id)) {
      skippedTipCount += 1;
      continue;
    }

    const nextTip: BrushTipResource = {
      ...tip,
      source: sourceLabel,
      contentHash: '',
    };
    nextTip.contentHash = buildTipContentHash(nextTip);
    tipsById.set(nextTip.id, nextTip);
    importedTipCount += 1;
  }

  const groupName = deriveImportGroupName(sourceLabel);
  let importedPresetCount = 0;
  let skippedPresetCount = 0;
  for (const preset of importedPresets) {
    if (presetsById.has(preset.id)) {
      skippedPresetCount += 1;
      continue;
    }

    const nextPreset: BrushLibraryPreset = normalizePreset({
      ...preset,
      tipId: preset.tipId ?? (preset.hasTexture ? preset.id : null),
      group: groupName,
      source: sourceLabel,
      contentHash: '',
    });
    nextPreset.contentHash = buildPresetContentHash(nextPreset);
    presetsById.set(nextPreset.id, nextPreset);
    importedPresetCount += 1;
  }

  const nextSnapshot = normalizeSnapshot({
    presets: [...presetsById.values()].sort(
      (left, right) =>
        (left.group ?? '').localeCompare(right.group ?? '') || left.name.localeCompare(right.name)
    ),
    tips: [...tipsById.values()].sort((left, right) => left.name.localeCompare(right.name)),
    groups: buildGroupsFromPresets([...presetsById.values()]),
  });

  return {
    importedPresetCount,
    skippedPresetCount,
    importedTipCount,
    skippedTipCount,
    warnings,
    snapshot: nextSnapshot,
  };
}

function persistSelectionToSettings(selection: BrushPresetSelectionByTool): void {
  const current = useSettingsStore.getState().brushLibrary.selectedPresetByTool;
  if (isSameSelection(selection, current)) {
    return;
  }
  useSettingsStore.getState().setBrushLibrarySelection(selection);
}

function buildDualBrushSettings(): DualBrushSettingsPreset | null {
  const state = useToolStore.getState();
  if (!state.dualBrushEnabled) {
    return null;
  }

  return {
    enabled: true,
    brushId: state.dualBrush.brushId,
    brushName: state.dualBrush.brushName,
    mode: state.dualBrush.mode,
    flip: state.dualBrush.flip,
    size: state.dualBrush.size,
    roundness: state.dualBrush.roundness ?? 100,
    sizeRatio: state.dualBrush.sizeRatio,
    spacing: state.dualBrush.spacing,
    scatter: state.dualBrush.scatter,
    bothAxes: state.dualBrush.bothAxes,
    count: state.dualBrush.count,
  };
}

function buildPresetFromToolState(
  currentPreset: BrushLibraryPreset | undefined,
  tips: BrushTipResource[]
): BrushLibraryPresetPayload {
  const tool = useToolStore.getState();
  const activeTipId = tool.brushTexture?.id ?? null;
  const activeTip = activeTipId ? tips.find((tip) => tip.id === activeTipId) : undefined;

  const name = currentPreset?.name ?? 'Custom Brush';
  const diameter = Math.round(tool.brushSize);
  const spacing = Math.round(tool.brushSpacing * 100);
  const hardness = Math.round(tool.brushHardness);
  const angle = Math.round(tool.brushAngle);
  const roundness = Math.round(tool.brushRoundness);

  const hasTexture = !!activeTipId;
  const textureWidth = activeTip?.textureWidth ?? tool.brushTexture?.width ?? null;
  const textureHeight = activeTip?.textureHeight ?? tool.brushTexture?.height ?? null;

  const preset: BrushPreset = {
    id: currentPreset?.id ?? `temp-${Date.now()}`,
    tipId: activeTipId,
    sourceUuid: currentPreset?.sourceUuid ?? activeTip?.sourceUuid ?? null,
    name,
    diameter,
    spacing,
    hardness,
    angle,
    roundness,
    hasTexture,
    isComputed: activeTip?.isComputed ?? currentPreset?.isComputed,
    textureWidth,
    textureHeight,
    sizePressure: tool.pressureSizeEnabled,
    opacityPressure: tool.pressureOpacityEnabled,
    cursorPath:
      activeTip?.cursorPath ?? currentPreset?.cursorPath ?? tool.brushTexture?.cursorPath ?? null,
    cursorBounds:
      activeTip?.cursorBounds ??
      currentPreset?.cursorBounds ??
      tool.brushTexture?.cursorBounds ??
      null,
    cursorPathLod0:
      activeTip?.cursorPathLod0 ??
      currentPreset?.cursorPathLod0 ??
      tool.brushTexture?.cursorPathLod0 ??
      null,
    cursorPathLod1:
      activeTip?.cursorPathLod1 ??
      currentPreset?.cursorPathLod1 ??
      tool.brushTexture?.cursorPathLod1 ??
      null,
    cursorPathLod2:
      activeTip?.cursorPathLod2 ??
      currentPreset?.cursorPathLod2 ??
      tool.brushTexture?.cursorPathLod2 ??
      null,
    cursorComplexityLod0:
      activeTip?.cursorComplexityLod0 ??
      currentPreset?.cursorComplexityLod0 ??
      tool.brushTexture?.cursorComplexityLod0 ??
      null,
    cursorComplexityLod1:
      activeTip?.cursorComplexityLod1 ??
      currentPreset?.cursorComplexityLod1 ??
      tool.brushTexture?.cursorComplexityLod1 ??
      null,
    cursorComplexityLod2:
      activeTip?.cursorComplexityLod2 ??
      currentPreset?.cursorComplexityLod2 ??
      tool.brushTexture?.cursorComplexityLod2 ??
      null,
    textureSettings: tool.textureSettings,
    dualBrushSettings: buildDualBrushSettings(),
    shapeDynamicsEnabled: tool.shapeDynamicsEnabled,
    shapeDynamics: tool.shapeDynamics,
    scatterEnabled: tool.scatterEnabled,
    scatter: tool.scatter,
    colorDynamicsEnabled: tool.colorDynamicsEnabled,
    colorDynamics: tool.colorDynamics,
    transferEnabled: tool.transferEnabled,
    transfer: tool.transfer,
    wetEdgeEnabled: tool.wetEdgeEnabled,
    buildupEnabled: tool.buildupEnabled,
    noiseEnabled: tool.noiseEnabled,
    noiseSettings: {
      size: tool.noiseSettings.size,
      sizeJitter: tool.noiseSettings.sizeJitter,
      densityJitter: tool.noiseSettings.densityJitter,
    },
    baseOpacity: tool.brushOpacity,
    baseFlow: tool.brushFlow,
  };

  return {
    preset,
    tipId: activeTipId,
    group: currentPreset?.group ?? null,
  };
}

async function fetchLibrarySnapshot(): Promise<BrushLibrarySnapshot> {
  const snapshot = await invoke<BrushLibrarySnapshot>('get_brush_library');
  return normalizeSnapshot(snapshot);
}

export const useBrushLibraryStore = create<BrushLibraryState>((set, get) => {
  function commitSelection(selection: BrushPresetSelectionByTool): void {
    set({ selectedPresetByTool: selection });
    persistSelectionToSettings(selection);
  }

  function commitSnapshot(
    snapshot: BrushLibrarySnapshot,
    selection: BrushPresetSelectionByTool,
    options: {
      isLoading?: boolean;
      persistenceStatus?: BrushLibraryPersistenceStatus;
      persistenceNotice?: BrushLibraryPersistenceNotice | null;
      storageInfo?: WebBrushLibraryStorageInfo | null;
      error?: string | null;
    } = {}
  ): void {
    const sanitizedSelection = sanitizeSelectionByTool(snapshot.presets, selection);
    const nextState: Partial<BrushLibraryState> = {
      ...snapshotState(snapshot),
      selectedPresetByTool: sanitizedSelection,
      hasLoaded: true,
    };
    if (options.isLoading !== undefined) {
      nextState.isLoading = options.isLoading;
    }
    if (options.persistenceStatus !== undefined) {
      nextState.persistenceStatus = options.persistenceStatus;
    }
    if (options.persistenceNotice !== undefined) {
      nextState.persistenceNotice = options.persistenceNotice;
    }
    if (options.storageInfo !== undefined) {
      nextState.storageInfo = options.storageInfo;
    }
    if (options.error !== undefined) {
      nextState.error = options.error;
    }
    set(nextState);
    persistSelectionToSettings(sanitizedSelection);
    const prewarmCandidates = buildTexturePrewarmCandidates(snapshot);
    prewarmBrushTextures(prewarmCandidates, BRUSH_TEXTURE_PREWARM_LIMIT);
  }

  async function reloadSnapshot(selection: BrushPresetSelectionByTool): Promise<void> {
    const snapshot = await fetchLibrarySnapshot();
    commitSnapshot(snapshot, selection);
  }

  function setPersistenceState(
    status: BrushLibraryPersistenceStatus,
    notice?: BrushLibraryPersistenceNotice | null,
    storageInfo?: WebBrushLibraryStorageInfo | null
  ): void {
    set({
      persistenceStatus: status,
      persistenceNotice: notice ?? null,
      storageInfo: mergeStorageInfo(get().storageInfo, storageInfo),
    });
  }

  async function applyWebPersistenceResult(
    result: Awaited<ReturnType<typeof persistWebBrushLibraryState>>
  ): Promise<void> {
    if (result.ok) {
      setPersistenceState('ready', null, result.storageInfo);
      return;
    }

    setPersistenceState(
      'persist-warning',
      issueToPersistenceNotice('persist-warning', result.issue, result.storageInfo),
      result.storageInfo
    );
  }

  async function commitWebSnapshotAndPersist(
    nextSnapshot: BrushLibrarySnapshot,
    nextSelection: BrushPresetSelectionByTool,
    nextPatterns: PatternInfo[],
    error: string | null = null
  ): Promise<void> {
    const previousSnapshot: BrushLibrarySnapshot = {
      presets: get().presets,
      tips: get().tips,
      groups: get().groups,
    };
    const previousPatternIds = new Set(
      useToolStore.getState().patterns.map((pattern) => pattern.id)
    );
    const nextState = pruneWebSnapshotResources(nextSnapshot, nextPatterns);
    const removedTipIds = nextState.removedTipIds.filter((id) =>
      previousSnapshot.tips.some((tip) => tip.id === id)
    );
    const removedPatternIds = nextState.removedPatternIds.filter((id) =>
      previousPatternIds.has(id)
    );

    cleanupWebResources(removedTipIds, removedPatternIds);
    useToolStore.getState().setPatterns(nextState.patterns);
    commitSnapshot(nextState.snapshot, nextSelection, {
      isLoading: false,
      persistenceStatus: 'ready',
      persistenceNotice: null,
      error,
    });

    const persistResult = await persistWebBrushLibraryState(nextState.snapshot, nextState.patterns);
    await applyWebPersistenceResult(persistResult);
  }

  return {
    presets: [],
    tips: [],
    groups: [],
    selectedPresetByTool: readSelectionFromSettings(),
    searchQuery: '',
    hasLoaded: false,
    isLoading: false,
    error: null,
    persistenceStatus: 'idle',
    persistenceNotice: null,
    storageInfo: null,

    loadLibrary: async () => {
      const { hasLoaded, isLoading } = get();
      if (hasLoaded || isLoading) {
        return;
      }

      set({ isLoading: true, error: null });
      try {
        if (getRuntimeAdapterKind() === 'web') {
          setPersistenceState(
            'restoring',
            createPersistenceNotice({
              status: 'restoring',
              stage: null,
              reason: null,
              action: null,
              detail: '',
            })
          );
          const restored = await loadPersistedWebBrushLibraryState();
          if (restored.kind === 'success') {
            useToolStore.getState().setPatterns(restored.state.patterns);
            commitSnapshot(normalizeSnapshot(restored.state.snapshot), get().selectedPresetByTool, {
              isLoading: false,
              persistenceStatus: 'ready',
              persistenceNotice: restored.state.warning
                ? createPersistenceNotice({
                    status: 'persist-warning',
                    stage: restored.state.warning.stage,
                    reason: restored.state.warning.code,
                    action:
                      restored.state.warning.code === 'quota-exceeded'
                        ? 'reimport'
                        : 'clear-web-cache',
                    detail: restored.state.warning.message,
                    storageInfo: restored.state.storageInfo,
                  })
                : null,
              storageInfo: restored.state.storageInfo,
            });
            return;
          }

          if (restored.kind === 'empty') {
            useToolStore.getState().setPatterns([]);
            commitSnapshot(createEmptySnapshot(), get().selectedPresetByTool, {
              isLoading: false,
              persistenceStatus: restored.warning ? 'persist-warning' : 'ready',
              persistenceNotice: restored.warning
                ? createPersistenceNotice({
                    status: 'persist-warning',
                    stage: restored.warning.stage,
                    reason:
                      restored.warning.stage === 'migrate-legacy'
                        ? 'legacy-migration-warning'
                        : restored.warning.code,
                    action: 'clear-web-cache',
                    detail: restored.warning.message,
                    storageInfo: restored.storageInfo,
                  })
                : null,
              storageInfo: restored.storageInfo,
            });
            return;
          }

          if (restored.kind === 'origin-mismatch') {
            useToolStore.getState().setPatterns([]);
            commitSnapshot(createEmptySnapshot(), get().selectedPresetByTool, {
              isLoading: false,
              persistenceStatus: 'origin-mismatch',
              persistenceNotice: issueToPersistenceNotice(
                'origin-mismatch',
                restored.issue,
                restored.storageInfo
              ),
              storageInfo: restored.storageInfo,
            });
            return;
          }

          useToolStore.getState().setPatterns([]);
          commitSnapshot(createEmptySnapshot(), get().selectedPresetByTool, {
            isLoading: false,
            persistenceStatus: 'restore-error',
            persistenceNotice: issueToPersistenceNotice(
              'restore-error',
              restored.issue,
              restored.storageInfo
            ),
            storageInfo: restored.storageInfo,
          });
          return;
        }

        const snapshot = await fetchLibrarySnapshot();
        commitSnapshot(snapshot, get().selectedPresetByTool, { isLoading: false });
      } catch (err) {
        set({ isLoading: false, error: String(err) });
      }
    },

    importAbrFile: async (source: AbrImportSource) => {
      set({ isLoading: true, error: null });
      try {
        const options = buildImportAbrOptions();

        if (source.kind === 'path') {
          const result = await invoke<BrushLibraryImportResult>('import_abr_to_brush_library', {
            path: source.path,
            options,
          });
          const normalized = {
            ...result,
            snapshot: normalizeSnapshot(result.snapshot),
          };
          commitSnapshot(normalized.snapshot, get().selectedPresetByTool, { isLoading: false });
          return normalized;
        }

        const execution = await importAbrFromSource(source, options);
        const currentSnapshot: BrushLibrarySnapshot = {
          presets: get().presets,
          tips: get().tips,
          groups: get().groups,
        };
        const webResult = buildWebImportResult(
          currentSnapshot,
          getAbrImportSourceLabel(source),
          execution.result.presets,
          execution.result.tips,
          execution.warnings
        );

        const warningMessages = formatAbrImportWarnings(webResult.warnings ?? []);
        const existingPatterns = useToolStore.getState().patterns;
        const nextPatterns = [...existingPatterns];
        const existingPatternIds = new Set(existingPatterns.map((pattern) => pattern.id));
        for (const pattern of execution.result.patterns) {
          if (existingPatternIds.has(pattern.id)) {
            continue;
          }
          existingPatternIds.add(pattern.id);
          nextPatterns.push(pattern);
        }

        await commitWebSnapshotAndPersist(
          webResult.snapshot,
          get().selectedPresetByTool,
          nextPatterns,
          warningMessages.length > 0 ? warningMessages.join(' ') : null
        );
        return webResult;
      } catch (err) {
        set({ isLoading: false, error: String(err) });
        throw err;
      }
    },

    renamePreset: async (id: string, newName: string) => {
      try {
        if (getRuntimeAdapterKind() === 'web') {
          const snapshot: BrushLibrarySnapshot = {
            presets: get().presets.map((preset) =>
              preset.id === id ? normalizePreset({ ...preset, name: newName }) : preset
            ),
            tips: get().tips,
            groups: get().groups,
          };
          await commitWebSnapshotAndPersist(
            normalizeSnapshot(snapshot),
            get().selectedPresetByTool,
            useToolStore.getState().patterns
          );
          return;
        }
        await invoke('rename_brush_preset', { id, newName });
        await reloadSnapshot(get().selectedPresetByTool);
      } catch (err) {
        set({ error: String(err) });
        throw err;
      }
    },

    deletePreset: async (id: string) => {
      try {
        if (getRuntimeAdapterKind() === 'web') {
          const selection = get().selectedPresetByTool;
          const nextSelection = {
            brush: selection.brush === id ? null : selection.brush,
            eraser: selection.eraser === id ? null : selection.eraser,
          };
          const snapshot: BrushLibrarySnapshot = {
            presets: get().presets.filter((preset) => preset.id !== id),
            tips: get().tips,
            groups: get().groups,
          };
          await commitWebSnapshotAndPersist(
            normalizeSnapshot(snapshot),
            nextSelection,
            useToolStore.getState().patterns
          );
          return;
        }
        await invoke('delete_brush_preset', { id });
        const selection = get().selectedPresetByTool;
        const nextSelection = {
          brush: selection.brush === id ? null : selection.brush,
          eraser: selection.eraser === id ? null : selection.eraser,
        };
        await reloadSnapshot(nextSelection);
      } catch (err) {
        set({ error: String(err) });
        throw err;
      }
    },

    deleteGroup: async (groupName: string) => {
      try {
        if (getRuntimeAdapterKind() === 'web') {
          const removedIds = new Set(
            get()
              .presets.filter((preset) => preset.group === groupName)
              .map((preset) => preset.id)
          );
          const selection = get().selectedPresetByTool;
          const nextSelection = {
            brush: selection.brush && removedIds.has(selection.brush) ? null : selection.brush,
            eraser: selection.eraser && removedIds.has(selection.eraser) ? null : selection.eraser,
          };
          const snapshot: BrushLibrarySnapshot = {
            presets: get().presets.filter((preset) => preset.group !== groupName),
            tips: get().tips,
            groups: get().groups,
          };
          await commitWebSnapshotAndPersist(
            normalizeSnapshot(snapshot),
            nextSelection,
            useToolStore.getState().patterns
          );
          return;
        }
        await invoke('delete_brush_group', { groupName });
        await reloadSnapshot(get().selectedPresetByTool);
      } catch (err) {
        set({ error: String(err) });
        throw err;
      }
    },

    movePresetToGroup: async (id: string, group: string) => {
      try {
        if (getRuntimeAdapterKind() === 'web') {
          const snapshot: BrushLibrarySnapshot = {
            presets: get().presets.map((preset) =>
              preset.id === id ? normalizePreset({ ...preset, group }) : preset
            ),
            tips: get().tips,
            groups: get().groups,
          };
          await commitWebSnapshotAndPersist(
            normalizeSnapshot(snapshot),
            get().selectedPresetByTool,
            useToolStore.getState().patterns
          );
          return;
        }
        await invoke('move_brush_preset_to_group', { id, group });
        await reloadSnapshot(get().selectedPresetByTool);
      } catch (err) {
        set({ error: String(err) });
        throw err;
      }
    },

    renameGroup: async (oldName: string, newName: string) => {
      try {
        if (getRuntimeAdapterKind() === 'web') {
          const snapshot: BrushLibrarySnapshot = {
            presets: get().presets.map((preset) =>
              preset.group === oldName ? normalizePreset({ ...preset, group: newName }) : preset
            ),
            tips: get().tips,
            groups: get().groups,
          };
          await commitWebSnapshotAndPersist(
            normalizeSnapshot(snapshot),
            get().selectedPresetByTool,
            useToolStore.getState().patterns
          );
          return;
        }
        await invoke('rename_brush_group', { oldName, newName });
        await reloadSnapshot(get().selectedPresetByTool);
      } catch (err) {
        set({ error: String(err) });
        throw err;
      }
    },

    saveActivePreset: async () => {
      const tool = getSelectionToolFromToolStore();
      const { selectedPresetByTool, presets, tips } = get();
      const selectedPresetId = getSelectedPresetIdForTool(selectedPresetByTool, tool);
      const currentPreset = findPresetById(presets, selectedPresetId);

      if (!currentPreset) {
        return null;
      }

      const payload = buildPresetFromToolState(currentPreset, tips);
      const updated = normalizePreset(
        await invoke<BrushLibraryPreset>('save_brush_preset', { payload })
      );
      const snapshot = await fetchLibrarySnapshot();
      const nextSelection = setSelectedPresetIdForTool(selectedPresetByTool, tool, updated.id);
      commitSnapshot(snapshot, nextSelection);
      return updated;
    },

    saveActivePresetAs: async (newName: string, targetGroup?: string | null) => {
      const tool = getSelectionToolFromToolStore();
      const { selectedPresetByTool, presets, tips } = get();
      const selectedPresetId = getSelectedPresetIdForTool(selectedPresetByTool, tool);
      const currentPreset = findPresetById(presets, selectedPresetId);

      const payload = buildPresetFromToolState(currentPreset, tips);
      const created = normalizePreset(
        await invoke<BrushLibraryPreset>('save_brush_preset_as', {
          payload,
          newName,
          targetGroup: targetGroup ?? null,
        })
      );

      const snapshot = await fetchLibrarySnapshot();
      const nextSelection = setSelectedPresetIdForTool(selectedPresetByTool, tool, created.id);
      commitSnapshot(snapshot, nextSelection);

      get().applyPresetById(created.id);
      return created;
    },

    applyPresetById: (id: string) => {
      const tool = getSelectionToolFromToolStore();
      const { presets, tips } = get();
      const preset = findPresetById(presets, id);
      if (!preset) {
        return;
      }

      applyPresetToToolStore(preset, tips);
      const nextSelection = setSelectedPresetIdForTool(get().selectedPresetByTool, tool, id);
      commitSelection(nextSelection);
    },

    applyMainTip: (tipId: string | null) => {
      const tip = findPresetById(get().tips, tipId);
      const tool = useToolStore.getState();

      if (!tip) {
        tool.clearBrushTexture();
        return;
      }

      tool.setBrushSize(Math.max(1, Math.round(tip.diameter)));
      tool.setBrushHardness(Math.max(0, Math.round(tip.hardness)));
      tool.setBrushRoundness(Math.max(1, Math.round(tip.roundness)));
      tool.setBrushAngle(Math.round(tip.angle));
      tool.setBrushSpacing(Math.max(0.01, tip.spacing / 100));

      if (tip.hasTexture && tip.textureWidth && tip.textureHeight) {
        tool.setBrushTexture({
          id: tip.id,
          data: '',
          width: tip.textureWidth,
          height: tip.textureHeight,
          cursorPath: tip.cursorPath ?? undefined,
          cursorBounds: tip.cursorBounds ?? undefined,
          cursorPathLod0: tip.cursorPathLod0 ?? undefined,
          cursorPathLod1: tip.cursorPathLod1 ?? undefined,
          cursorPathLod2: tip.cursorPathLod2 ?? undefined,
          cursorComplexityLod0: tip.cursorComplexityLod0 ?? undefined,
          cursorComplexityLod1: tip.cursorComplexityLod1 ?? undefined,
          cursorComplexityLod2: tip.cursorComplexityLod2 ?? undefined,
        });
        return;
      }

      tool.clearBrushTexture();
    },

    setSelectedPresetId: (id: string | null) => {
      const tool = getSelectionToolFromToolStore();
      const nextSelection = setSelectedPresetIdForTool(get().selectedPresetByTool, tool, id);
      commitSelection(nextSelection);
    },

    hydrateSelectionFromSettings: () => {
      const fromSettings = readSelectionFromSettings();
      if (isSameSelection(get().selectedPresetByTool, fromSettings)) {
        return;
      }
      set({ selectedPresetByTool: fromSettings });
    },

    setSearchQuery: (query: string) => set({ searchQuery: query }),

    clearError: () => set({ error: null }),

    clearPersistenceNotice: () =>
      set({
        persistenceStatus: get().hasLoaded ? 'ready' : 'idle',
        persistenceNotice: null,
      }),

    clearWebBrushCache: async () => {
      if (getRuntimeAdapterKind() !== 'web') {
        return;
      }

      const currentSnapshot: BrushLibrarySnapshot = {
        presets: get().presets,
        tips: get().tips,
        groups: get().groups,
      };
      const currentPatterns = useToolStore.getState().patterns;

      try {
        await clearPersistedWebBrushLibraryState();
        cleanupWebResources(
          currentSnapshot.tips.map((tip) => tip.id),
          currentPatterns.map((pattern) => pattern.id)
        );
        useToolStore.getState().setPatterns([]);
        commitSnapshot(
          createEmptySnapshot(),
          { brush: null, eraser: null },
          {
            isLoading: false,
            persistenceStatus: 'ready',
            persistenceNotice: null,
            storageInfo: await getWebBrushLibraryStorageInfo(),
            error: null,
          }
        );
      } catch (error) {
        const issue = issueToPersistenceNotice(
          'restore-error',
          {
            code: 'corrupt-data',
            stage: 'write-transaction',
            message: error instanceof Error ? error.message : String(error),
            currentOrigin: get().storageInfo?.currentOrigin ?? 'unknown-origin',
            lastSavedOrigin: get().storageInfo?.lastSavedOrigin ?? null,
          },
          get().storageInfo
        );
        set({
          persistenceStatus: 'restore-error',
          persistenceNotice: issue,
        });
      }
    },
  };
});

export function useSelectedPresetIdForCurrentTool(): string | null {
  const selectionTool = useToolStore((state) => resolveSelectionTool(state.currentTool));
  return useBrushLibraryStore((state) => state.selectedPresetByTool[selectionTool]);
}

export function useFilteredBrushPresets(): BrushLibraryPreset[] {
  const presets = useBrushLibraryStore((state) => state.presets);
  const searchQuery = useBrushLibraryStore((state) => state.searchQuery);

  const query = searchQuery.trim().toLowerCase();
  if (!query) {
    return presets;
  }

  return presets.filter((preset) => {
    const nameMatch = preset.name.toLowerCase().includes(query);
    const groupMatch = (preset.group ?? '').toLowerCase().includes(query);
    return nameMatch || groupMatch;
  });
}

export interface GroupedBrushPresets {
  name: string;
  presets: BrushLibraryPreset[];
}

export function useGroupedBrushPresets(): GroupedBrushPresets[] {
  const groups = useBrushLibraryStore((state) => state.groups);
  const filtered = useFilteredBrushPresets();

  const presetMap = new Map(filtered.map((preset) => [preset.id, preset]));
  const grouped: GroupedBrushPresets[] = [];
  const groupedIds = new Set<string>();

  for (const group of groups) {
    const presets = group.presetIds
      .map((id) => presetMap.get(id))
      .filter((preset): preset is BrushLibraryPreset => !!preset);

    if (presets.length > 0) {
      grouped.push({ name: group.name, presets });
      presets.forEach((preset) => groupedIds.add(preset.id));
    }
  }

  const ungrouped = filtered.filter((preset) => !groupedIds.has(preset.id));
  if (ungrouped.length > 0) {
    grouped.push({ name: 'Ungrouped', presets: ungrouped });
  }

  return grouped;
}
