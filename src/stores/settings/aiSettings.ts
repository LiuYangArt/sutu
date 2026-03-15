import {
  AI_DEFAULT_GENERATION_DEBUG_SETTINGS,
  AI_DEFAULT_IMG2IMG_EXPORT_SETTINGS,
  AI_GENERATION_MODES,
  AI_IMG2IMG_MAX_SIZE_RANGE,
  AI_IMG2IMG_QUALITY_RANGE,
  AI_PROVIDER_KINDS,
  AI_PROVIDER_TEMPLATE_MAP,
  AI_RESOLUTIONS,
  createDefaultProviderConfigs,
  type AiGenerationMode,
  type AiGenerationDebugSettings,
  type AiGenerationSettings,
  type AiImg2ImgExportSettings,
  type AiPromptPreset,
  type AiProviderConfig,
  type AiResolution,
  type ProviderKind,
} from '@/types/ai';

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeProviderKind(
  value: unknown,
  fallback: ProviderKind = 'gemini'
): ProviderKind {
  if (typeof value !== 'string') return fallback;
  return AI_PROVIDER_KINDS.includes(value as ProviderKind) ? (value as ProviderKind) : fallback;
}

export function normalizeAiResolution(value: unknown, fallback: AiResolution = '1K'): AiResolution {
  if (typeof value !== 'string') return fallback;
  return AI_RESOLUTIONS.includes(value as AiResolution) ? (value as AiResolution) : fallback;
}

export function normalizeAiGenerationMode(
  value: unknown,
  fallback: AiGenerationMode = 'text2img'
): AiGenerationMode {
  if (typeof value !== 'string') return fallback;
  return AI_GENERATION_MODES.includes(value as AiGenerationMode)
    ? (value as AiGenerationMode)
    : fallback;
}

function clampAiImg2ImgMaxSize(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(
    AI_IMG2IMG_MAX_SIZE_RANGE.min,
    Math.min(AI_IMG2IMG_MAX_SIZE_RANGE.max, Math.round(value))
  );
}

function clampAiImg2ImgQuality(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(
    AI_IMG2IMG_QUALITY_RANGE.min,
    Math.min(AI_IMG2IMG_QUALITY_RANGE.max, Math.round(value))
  );
}

function clampAiPayloadSoftLimit(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(512_000, Math.min(16_000_000, Math.round(value)));
}

export function normalizeAiImg2ImgExport(
  value: unknown,
  fallback: AiImg2ImgExportSettings = AI_DEFAULT_IMG2IMG_EXPORT_SETTINGS
): AiImg2ImgExportSettings {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<AiImg2ImgExportSettings>;
  return {
    maxSize: clampAiImg2ImgMaxSize(partial.maxSize, fallback.maxSize),
    quality: clampAiImg2ImgQuality(partial.quality, fallback.quality),
    payloadSoftLimitBytes: clampAiPayloadSoftLimit(
      partial.payloadSoftLimitBytes,
      fallback.payloadSoftLimitBytes
    ),
  };
}

export function normalizeAiGenerationDebugSettings(
  value: unknown,
  fallback: AiGenerationDebugSettings = AI_DEFAULT_GENERATION_DEBUG_SETTINGS
): AiGenerationDebugSettings {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<AiGenerationDebugSettings>;
  return {
    enabled: normalizeBoolean(partial.enabled, fallback.enabled),
  };
}

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

export function normalizeAiProviderConfig(
  value: unknown,
  kind: ProviderKind,
  fallback: AiProviderConfig
): AiProviderConfig {
  if (!value || typeof value !== 'object') {
    return { ...fallback };
  }
  const partial = value as Partial<AiProviderConfig>;
  return {
    apiKey: typeof partial.apiKey === 'string' ? partial.apiKey : fallback.apiKey,
    baseUrl: hasNonEmptyText(partial.baseUrl)
      ? String(partial.baseUrl).trim()
      : AI_PROVIDER_TEMPLATE_MAP[kind].baseUrl,
    model: hasNonEmptyText(partial.model)
      ? String(partial.model).trim()
      : AI_PROVIDER_TEMPLATE_MAP[kind].model,
  };
}

interface LegacyProviderCandidate {
  kind: ProviderKind;
  id: string | null;
  config: AiProviderConfig;
  rank: 0 | 1 | 2;
}

function normalizeLegacyProviderCandidate(
  value: unknown,
  index: number
): LegacyProviderCandidate | null {
  if (!value || typeof value !== 'object') return null;
  const partial = value as {
    id?: unknown;
    kind?: unknown;
    apiKey?: unknown;
    baseUrl?: unknown;
    model?: unknown;
  };
  const kind = normalizeProviderKind(partial.kind);
  const template = AI_PROVIDER_TEMPLATE_MAP[kind];
  const apiKey = typeof partial.apiKey === 'string' ? partial.apiKey : '';
  const hasApiKey = hasNonEmptyText(partial.apiKey);
  const hasBaseUrl = hasNonEmptyText(partial.baseUrl);
  const hasModel = hasNonEmptyText(partial.model);
  const rank: 0 | 1 | 2 =
    hasApiKey && hasBaseUrl && hasModel ? 2 : hasApiKey || hasBaseUrl || hasModel ? 1 : 0;
  return {
    kind,
    id:
      typeof partial.id === 'string' && partial.id.trim().length > 0
        ? partial.id.trim()
        : `legacy_provider_${kind}_${index}`,
    config: {
      apiKey,
      baseUrl: hasBaseUrl ? String(partial.baseUrl).trim() : template.baseUrl,
      model: hasModel ? String(partial.model).trim() : template.model,
    },
    rank,
  };
}

function buildMigratedProviderConfigs(
  legacyProviders: unknown[],
  fallback: Record<ProviderKind, AiProviderConfig>
): Record<ProviderKind, AiProviderConfig> {
  const bestByKind = new Map<ProviderKind, LegacyProviderCandidate>();
  legacyProviders.forEach((item, index) => {
    const candidate = normalizeLegacyProviderCandidate(item, index);
    if (!candidate) return;
    const current = bestByKind.get(candidate.kind);
    if (!current || candidate.rank > current.rank) {
      bestByKind.set(candidate.kind, candidate);
    }
  });

  const result = createDefaultProviderConfigs();
  AI_PROVIDER_KINDS.forEach((kind) => {
    const selected = bestByKind.get(kind);
    const fallbackConfig = fallback[kind] ?? result[kind];
    result[kind] = selected ? selected.config : { ...fallbackConfig };
  });
  return result;
}

function resolveLegacyActiveProviderKind(
  activeProviderId: unknown,
  legacyProviders: unknown[],
  fallback: ProviderKind
): ProviderKind {
  if (typeof activeProviderId !== 'string' || activeProviderId.trim().length === 0) {
    return fallback;
  }
  const match = legacyProviders
    .map((item, index) => normalizeLegacyProviderCandidate(item, index))
    .find(
      (provider): provider is LegacyProviderCandidate =>
        provider !== null && provider.id === activeProviderId
    );
  return match?.kind ?? fallback;
}

function normalizeAiPromptPreset(value: unknown, index: number): AiPromptPreset | null {
  if (!value || typeof value !== 'object') return null;
  const partial = value as Partial<AiPromptPreset>;
  const name =
    typeof partial.name === 'string' && partial.name.trim().length > 0 ? partial.name.trim() : null;
  const prompt = typeof partial.prompt === 'string' ? partial.prompt : '';
  if (!name) return null;
  return {
    id:
      typeof partial.id === 'string' && partial.id.trim().length > 0
        ? partial.id.trim()
        : `legacy_ai_preset_${index}`,
    name,
    prompt,
    updatedAt:
      typeof partial.updatedAt === 'string' && partial.updatedAt.trim().length > 0
        ? partial.updatedAt
        : new Date(0).toISOString(),
  };
}

export function cloneAiGenerationSettings(base: AiGenerationSettings): AiGenerationSettings {
  const providerConfigs = createDefaultProviderConfigs();
  AI_PROVIDER_KINDS.forEach((kind) => {
    providerConfigs[kind] = {
      ...base.providerConfigs[kind],
    };
  });
  return {
    activeProviderKind: base.activeProviderKind,
    providerConfigs,
    presets: base.presets.map((preset) => ({ ...preset })),
    lastPrompt: base.lastPrompt,
    lastMode: base.lastMode,
    selectionMode: base.selectionMode,
    resolution: base.resolution,
    img2imgExport: { ...base.img2imgExport },
    debug: { ...base.debug },
  };
}

export function mergeLoadedAiGenerationSettings(
  loadedAiGeneration: unknown,
  fallback: AiGenerationSettings
): AiGenerationSettings {
  if (!loadedAiGeneration || typeof loadedAiGeneration !== 'object') {
    return cloneAiGenerationSettings(fallback);
  }
  const partial = loadedAiGeneration as Partial<
    AiGenerationSettings & {
      providers?: unknown[];
      activeProviderId?: unknown;
      lastRatio?: unknown;
      providerConfigs?: Record<string, unknown>;
    }
  >;

  const providerConfigs = createDefaultProviderConfigs();
  if (partial.providerConfigs && typeof partial.providerConfigs === 'object') {
    AI_PROVIDER_KINDS.forEach((kind) => {
      providerConfigs[kind] = normalizeAiProviderConfig(
        partial.providerConfigs?.[kind],
        kind,
        fallback.providerConfigs[kind]
      );
    });
  } else {
    const legacyProviders = Array.isArray(partial.providers) ? partial.providers : [];
    const migrated = buildMigratedProviderConfigs(legacyProviders, fallback.providerConfigs);
    AI_PROVIDER_KINDS.forEach((kind) => {
      providerConfigs[kind] = migrated[kind];
    });
  }

  let activeProviderKind = normalizeProviderKind(
    partial.activeProviderKind,
    fallback.activeProviderKind
  );
  if (!(partial.providerConfigs && typeof partial.providerConfigs === 'object')) {
    activeProviderKind = resolveLegacyActiveProviderKind(
      partial.activeProviderId,
      Array.isArray(partial.providers) ? partial.providers : [],
      activeProviderKind
    );
  }

  const presetsRaw = Array.isArray(partial.presets) ? partial.presets : fallback.presets;
  const presets = presetsRaw
    .map((item, index) => normalizeAiPromptPreset(item, index))
    .filter((preset): preset is AiPromptPreset => preset !== null);

  return {
    activeProviderKind,
    providerConfigs,
    presets,
    lastPrompt: typeof partial.lastPrompt === 'string' ? partial.lastPrompt : fallback.lastPrompt,
    lastMode: normalizeAiGenerationMode(partial.lastMode, fallback.lastMode),
    selectionMode: normalizeBoolean(partial.selectionMode, fallback.selectionMode),
    resolution: normalizeAiResolution(partial.resolution, fallback.resolution),
    img2imgExport: normalizeAiImg2ImgExport(partial.img2imgExport, fallback.img2imgExport),
    debug: normalizeAiGenerationDebugSettings(partial.debug, fallback.debug),
  };
}

export function isLegacyAiGenerationShape(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const partial = value as {
    activeProviderId?: unknown;
    providers?: unknown;
    lastRatio?: unknown;
    providerConfigs?: unknown;
  };
  if (Array.isArray(partial.providers)) return true;
  if (typeof partial.activeProviderId === 'string') return true;
  if (Object.prototype.hasOwnProperty.call(partial, 'lastRatio')) return true;
  return !partial.providerConfigs;
}
