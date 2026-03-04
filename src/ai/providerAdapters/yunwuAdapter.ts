import type { AiProviderConfig } from '@/types/ai';
import { ProviderAdapterError } from './errors';
import type { ProviderAdapter, ProviderGenerateInput, ProviderRequestDescriptor } from './types';
import {
  extractBase64FromDataUrl,
  extractMimeTypeFromDataUrl,
  extractProviderErrorMessage,
  joinUrl,
  toDataUrl,
} from './shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseInlineDataPart(part: unknown): { type: 'data-url'; dataUrl: string } | null {
  if (!isRecord(part)) return null;
  const inlineData = isRecord(part.inlineData) ? part.inlineData : null;
  if (!inlineData) return null;
  const rawData = typeof inlineData.data === 'string' ? inlineData.data.trim() : '';
  if (!rawData) return null;
  const mimeType =
    typeof inlineData.mimeType === 'string' && inlineData.mimeType.trim().length > 0
      ? inlineData.mimeType.trim()
      : 'image/png';
  return {
    type: 'data-url',
    dataUrl: toDataUrl(rawData, mimeType),
  };
}

function toProviderShapeError(payload: unknown, fallbackMessage: string): ProviderAdapterError {
  const providerMessage = extractProviderErrorMessage(payload);
  const detail = providerMessage
    ? `${fallbackMessage} Provider message: ${providerMessage}`
    : fallbackMessage;
  return new ProviderAdapterError('E_PROVIDER_RESPONSE_SHAPE', 'yunwu', detail);
}

function buildEndpoint(provider: AiProviderConfig): string {
  const baseUrl = provider.baseUrl.trim();
  const model = provider.model.trim();
  if (/:generateContent(?:\?|$)/.test(baseUrl)) return baseUrl;
  return joinUrl(baseUrl, `v1beta/models/${encodeURIComponent(model)}:generateContent`);
}

function buildConnectionEndpoint(provider: AiProviderConfig): string {
  const baseUrl = provider.baseUrl.trim();
  const sanitizedBase = baseUrl.replace(/\?.*$/, '').replace(/\/+$/, '');
  const root = /\/v1beta\/models/.test(sanitizedBase)
    ? sanitizedBase.replace(/\/v1beta\/models.*$/, '')
    : sanitizedBase;
  return joinUrl(root, 'v1/models');
}

function buildRequestBody(input: ProviderGenerateInput): Record<string, unknown> {
  const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];
  if (input.mode === 'img2img' && input.inputImageDataUrl) {
    parts.unshift({
      inlineData: {
        mimeType: extractMimeTypeFromDataUrl(input.inputImageDataUrl, 'image/webp'),
        data: extractBase64FromDataUrl(input.inputImageDataUrl),
      },
    });
  }
  return {
    contents: [
      {
        role: 'user',
        parts,
      },
    ],
    generationConfig: {
      imageConfig: {
        aspectRatio: input.ratio,
        imageSize: input.resolution,
      },
    },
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

export const yunwuAdapter: ProviderAdapter = {
  kind: 'yunwu',
  buildGenerateRequest,
  parseGenerateResponse: (payload) => {
    if (!isRecord(payload) || !Array.isArray(payload.candidates)) {
      throw toProviderShapeError(
        payload,
        'Yunwu response missing candidates[].content.parts[].inlineData.'
      );
    }
    for (const candidate of payload.candidates) {
      if (!isRecord(candidate)) continue;
      const content = isRecord(candidate.content) ? candidate.content : null;
      const parts = Array.isArray(content?.parts) ? content.parts : null;
      if (!parts) continue;
      for (const part of parts) {
        const image = parseInlineDataPart(part);
        if (image) return image;
      }
    }
    throw toProviderShapeError(payload, 'Yunwu response has no inline image data.');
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
