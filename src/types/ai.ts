export const AI_PROVIDER_KINDS = ['gemini', 'openrouter', 'yunwu', 'gptgod'] as const;
export type ProviderKind = (typeof AI_PROVIDER_KINDS)[number];

export const AI_RESOLUTIONS = ['1K', '2K', '4K'] as const;
export type AiResolution = (typeof AI_RESOLUTIONS)[number];

export const AI_GENERATION_MODES = ['text2img', 'img2img'] as const;
export type AiGenerationMode = (typeof AI_GENERATION_MODES)[number];

export interface AiProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface AiPromptPreset {
  id: string;
  name: string;
  prompt: string;
  updatedAt: string;
}

export interface AiImg2ImgExportSettings {
  maxSize: number;
  quality: number;
  payloadSoftLimitBytes: number;
}

export interface AiGenerationDebugSettings {
  enabled: boolean;
}

export interface AiGenerationSettings {
  activeProviderKind: ProviderKind;
  providerConfigs: Record<ProviderKind, AiProviderConfig>;
  presets: AiPromptPreset[];
  lastPrompt: string;
  lastMode: AiGenerationMode;
  selectionMode: boolean;
  resolution: AiResolution;
  img2imgExport: AiImg2ImgExportSettings;
  debug: AiGenerationDebugSettings;
}

export interface AiSelectionRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_GEMINI_IMAGE_PREVIEW_MODEL = 'gemini-3.1-flash-image-preview';
export const DEFAULT_OPENROUTER_IMAGE_PREVIEW_MODEL = 'google/gemini-3.1-flash-image-preview';

export const AI_PROVIDER_TEMPLATE_MAP: Record<ProviderKind, { baseUrl: string; model: string }> = {
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com',
    model: DEFAULT_GEMINI_IMAGE_PREVIEW_MODEL,
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai',
    model: DEFAULT_OPENROUTER_IMAGE_PREVIEW_MODEL,
  },
  yunwu: {
    baseUrl: 'https://yunwu.ai',
    model: DEFAULT_GEMINI_IMAGE_PREVIEW_MODEL,
  },
  gptgod: {
    baseUrl: 'https://api.gptgod.online',
    model: DEFAULT_GEMINI_IMAGE_PREVIEW_MODEL,
  },
};

export const AI_IMG2IMG_MAX_SIZE_RANGE = {
  min: 256,
  max: 4096,
} as const;

export const AI_IMG2IMG_QUALITY_RANGE = {
  min: 40,
  max: 95,
} as const;

export const AI_DEFAULT_IMG2IMG_EXPORT_SETTINGS: AiImg2ImgExportSettings = {
  maxSize: 2048,
  quality: 80,
  payloadSoftLimitBytes: 2_000_000,
};

export const AI_DEFAULT_GENERATION_DEBUG_SETTINGS: AiGenerationDebugSettings = {
  enabled: false,
};

function createDefaultProviderConfig(kind: ProviderKind): AiProviderConfig {
  const template = AI_PROVIDER_TEMPLATE_MAP[kind];
  return {
    apiKey: '',
    baseUrl: template.baseUrl,
    model: template.model,
  };
}

export function createDefaultProviderConfigs(): Record<ProviderKind, AiProviderConfig> {
  return {
    gemini: createDefaultProviderConfig('gemini'),
    openrouter: createDefaultProviderConfig('openrouter'),
    yunwu: createDefaultProviderConfig('yunwu'),
    gptgod: createDefaultProviderConfig('gptgod'),
  };
}

export const DEFAULT_AI_GENERATION_SETTINGS: AiGenerationSettings = {
  activeProviderKind: 'gemini',
  providerConfigs: createDefaultProviderConfigs(),
  presets: [],
  lastPrompt: '',
  lastMode: 'text2img',
  selectionMode: true,
  resolution: '1K',
  img2imgExport: { ...AI_DEFAULT_IMG2IMG_EXPORT_SETTINGS },
  debug: { ...AI_DEFAULT_GENERATION_DEBUG_SETTINGS },
};

export function createAiPresetId(): string {
  return `ai_preset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
