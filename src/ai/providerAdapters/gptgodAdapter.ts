import type { AiProviderConfig, AiResolution } from '@/types/ai';
import { ProviderAdapterError } from './errors';
import type { ProviderAdapter, ProviderGenerateInput, ProviderRequestDescriptor } from './types';
import {
  extractProviderErrorMessage,
  isLikelyHttpUrl,
  joinUrl,
  parseDataUrl,
  toDataUrl,
} from './shared';

const GPTGOD_DEFAULT_MODELS: Record<AiResolution, string> = {
  '1K': 'gpt-image-1',
  '2K': 'gpt-image-1-2k',
  '4K': 'gpt-image-1-4k',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isLikelyBase64Payload(value: string): boolean {
  const normalized = value.replace(/\s+/g, '').replace(/^data:[^;,]+;base64,/i, '');
  if (normalized.length < 32) return false;
  return /^[A-Za-z0-9+/=]+$/.test(normalized);
}

function toProviderShapeError(payload: unknown, fallbackMessage: string): ProviderAdapterError {
  const providerMessage = extractProviderErrorMessage(payload);
  const detail = providerMessage
    ? `${fallbackMessage} Provider message: ${providerMessage}`
    : fallbackMessage;
  return new ProviderAdapterError('E_PROVIDER_RESPONSE_SHAPE', 'gptgod', detail);
}

function parseImageValue(
  value: unknown
): { type: 'data-url'; dataUrl: string } | { type: 'remote-url'; url: string } | null {
  if (typeof value !== 'string') {
    if (isRecord(value) && typeof value.url === 'string') {
      return parseImageValue(value.url);
    }
    return null;
  }
  const text = value.trim();
  if (!text) return null;
  const dataUrl = parseDataUrl(text);
  if (dataUrl) {
    return {
      type: 'data-url',
      dataUrl: dataUrl.original,
    };
  }
  if (isLikelyHttpUrl(text)) {
    return {
      type: 'remote-url',
      url: text,
    };
  }
  if (isLikelyBase64Payload(text)) {
    return {
      type: 'data-url',
      dataUrl: toDataUrl(text, 'image/png'),
    };
  }
  return null;
}

function parseMarkdownImageUrl(text: string): string | null {
  const markdownMatch = text.match(/!\[[^\]]*]\(([^)]+)\)/);
  if (markdownMatch && typeof markdownMatch[1] === 'string') {
    return markdownMatch[1].trim();
  }
  return null;
}

function parseChoicesContentImage(
  payload: unknown
): { type: 'data-url'; dataUrl: string } | { type: 'remote-url'; url: string } | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return null;
  const firstChoice = payload.choices[0];
  if (!isRecord(firstChoice)) return null;
  const message = isRecord(firstChoice.message) ? firstChoice.message : null;
  const content = typeof message?.content === 'string' ? message.content.trim() : '';
  if (!content) return null;

  const markdownUrl = parseMarkdownImageUrl(content);
  if (markdownUrl) {
    return parseImageValue(markdownUrl);
  }
  return parseImageValue(content);
}

function buildEndpoint(provider: AiProviderConfig): string {
  const baseUrl = provider.baseUrl.trim();
  if (/\/chat\/completions(?:\?|$)/.test(baseUrl)) return baseUrl;
  return joinUrl(baseUrl, 'v1/chat/completions');
}

function buildConnectionEndpoint(provider: AiProviderConfig): string {
  const baseUrl = provider.baseUrl.trim().replace(/\?.*$/, '').replace(/\/+$/, '');
  const root = /\/v1\/chat\/completions$/.test(baseUrl)
    ? baseUrl.replace(/\/v1\/chat\/completions$/, '')
    : baseUrl;
  return joinUrl(root, 'v1/models');
}

function resolveModel(model: string, resolution: AiResolution): string {
  const normalized = model.trim();
  if (!normalized) return GPTGOD_DEFAULT_MODELS[resolution];
  const lower = normalized.toLowerCase();
  if (lower === 'gpt-image-1' || lower === 'gpt-image-default') {
    return GPTGOD_DEFAULT_MODELS[resolution];
  }
  return normalized;
}

function buildPromptWithRatio(prompt: string, ratio: string): string {
  const trimmed = prompt.trim();
  return `${trimmed}\n\nAspect Ratio: ${ratio}`;
}

function buildRequestBody(input: ProviderGenerateInput): Record<string, unknown> {
  const model = resolveModel(input.provider.model, input.resolution);
  const content: Array<Record<string, unknown>> = [
    { type: 'text', text: buildPromptWithRatio(input.prompt, input.ratio) },
  ];
  if (input.mode === 'img2img' && input.inputImageDataUrl) {
    content.push({
      type: 'image_url',
      image_url: {
        url: input.inputImageDataUrl,
      },
    });
  }
  return {
    model,
    messages: [
      {
        role: 'user',
        content,
      },
    ],
    image_size: input.resolution,
    stream: false,
  };
}

function buildGenerateRequest(input: ProviderGenerateInput): ProviderRequestDescriptor {
  return {
    url: buildEndpoint(input.provider),
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.provider.apiKey}`,
      },
      body: JSON.stringify(buildRequestBody(input)),
    },
  };
}

export const gptgodAdapter: ProviderAdapter = {
  kind: 'gptgod',
  buildGenerateRequest,
  parseGenerateResponse: (payload) => {
    if (!isRecord(payload)) {
      throw toProviderShapeError(payload, 'GPTGod response is not an object.');
    }

    const fromImageField = parseImageValue(payload.image);
    if (fromImageField) return fromImageField;

    const firstImageEntry =
      Array.isArray(payload.images) && payload.images.length > 0 ? payload.images[0] : null;
    const fromImagesField = parseImageValue(firstImageEntry);
    if (fromImagesField) return fromImagesField;

    const fromChoicesContent = parseChoicesContentImage(payload);
    if (fromChoicesContent) return fromChoicesContent;

    throw toProviderShapeError(
      payload,
      'GPTGod response has no supported image field (image / images[0] / choices[0].message.content URL).'
    );
  },
  buildConnectionTestRequest: (provider) => ({
    url: buildConnectionEndpoint(provider),
    init: {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
    },
  }),
  parseConnectionTestResponse: (payload) => {
    const errorMessage = extractProviderErrorMessage(payload);
    if (errorMessage) {
      throw new Error(errorMessage);
    }
  },
};
