import type { AiProviderConfig } from '@/types/ai';
import { ProviderAdapterError } from './errors';
import type { ProviderAdapter, ProviderGenerateInput, ProviderRequestDescriptor } from './types';
import { extractProviderErrorMessage, isLikelyHttpUrl, joinUrl, parseDataUrl } from './shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toProviderShapeError(payload: unknown, fallbackMessage: string): ProviderAdapterError {
  const providerMessage = extractProviderErrorMessage(payload);
  const detail = providerMessage
    ? `${fallbackMessage} Provider message: ${providerMessage}`
    : fallbackMessage;
  return new ProviderAdapterError('E_PROVIDER_RESPONSE_SHAPE', 'openrouter', detail);
}

function parseOpenRouterImageUrl(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    throw toProviderShapeError(
      payload,
      'OpenRouter response missing choices[0].message.images[0].image_url.url.'
    );
  }
  const choice = payload.choices[0];
  if (!isRecord(choice)) {
    throw toProviderShapeError(payload, 'OpenRouter response choices[0] is invalid.');
  }
  const message = isRecord(choice.message) ? choice.message : null;
  const images = Array.isArray(message?.images) ? message.images : null;
  const firstImage = images?.[0];
  if (!isRecord(firstImage)) {
    throw toProviderShapeError(payload, 'OpenRouter response message.images[0] is missing.');
  }
  const imageUrl = isRecord(firstImage.image_url) ? firstImage.image_url : null;
  const url = typeof imageUrl?.url === 'string' ? imageUrl.url.trim() : '';
  if (!url) {
    throw toProviderShapeError(payload, 'OpenRouter response image_url.url is missing.');
  }
  return url;
}

function buildEndpoint(provider: AiProviderConfig): string {
  const baseUrl = provider.baseUrl.trim();
  if (/\/chat\/completions(?:\?|$)/.test(baseUrl)) return baseUrl;
  return joinUrl(baseUrl, 'api/v1/chat/completions');
}

function buildConnectionEndpoint(provider: AiProviderConfig): string {
  const baseUrl = provider.baseUrl.trim().replace(/\?.*$/, '').replace(/\/+$/, '');
  const root = /\/api\/v1\/chat\/completions$/.test(baseUrl)
    ? baseUrl.replace(/\/api\/v1\/chat\/completions$/, '')
    : baseUrl;
  return joinUrl(root, 'api/v1/models');
}

function buildRequestBody(input: ProviderGenerateInput): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: input.prompt }];
  if (input.mode === 'img2img' && input.inputImageDataUrl) {
    content.push({
      type: 'image_url',
      image_url: {
        url: input.inputImageDataUrl,
      },
    });
  }

  return {
    model: input.provider.model,
    messages: [
      {
        role: 'user',
        content,
      },
    ],
    image_config: {
      aspect_ratio: input.ratio,
      image_size: input.resolution,
    },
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

export const openrouterAdapter: ProviderAdapter = {
  kind: 'openrouter',
  buildGenerateRequest,
  parseGenerateResponse: (payload) => {
    const url = parseOpenRouterImageUrl(payload);
    const dataUrl = parseDataUrl(url);
    if (dataUrl) {
      return {
        type: 'data-url',
        dataUrl: dataUrl.original,
      };
    }
    if (!isLikelyHttpUrl(url)) {
      throw toProviderShapeError(
        payload,
        'OpenRouter image_url.url must be a data URL or HTTP URL.'
      );
    }
    return {
      type: 'remote-url',
      url,
    };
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
