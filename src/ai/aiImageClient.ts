import type { AiGenerationMode, AiProviderConfig, AiResolution, ProviderKind } from '@/types/ai';
import { getProviderAdapter } from './providerRegistry';
import { ProviderAdapterError, isProviderAdapterError } from './providerAdapters/errors';
import { extractProviderErrorMessage, isLikelyHttpUrl } from './providerAdapters/shared';

const DEFAULT_TIMEOUT_MS = 45_000;

export type AiClientErrorCode =
  | 'E_PROVIDER_CONFIG_INVALID'
  | 'E_HTTP_NON_2XX'
  | 'E_PROVIDER_RESPONSE_SHAPE'
  | 'E_RESPONSE_NO_IMAGE'
  | 'E_TIMEOUT';

export class AiImageClientError extends Error {
  readonly code: AiClientErrorCode;
  readonly status?: number;

  constructor(code: AiClientErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'AiImageClientError';
    this.code = code;
    this.status = status;
  }
}

interface AiClientResponse {
  ok: boolean;
  status: number;
  statusText: string;
  payload: unknown;
}

export interface AiGenerateParams {
  providerKind: ProviderKind;
  providerConfig: AiProviderConfig;
  prompt: string;
  mode: AiGenerationMode;
  resolution: AiResolution;
  ratio: string;
  inputImageDataUrl?: string;
  timeoutMs?: number;
}

export interface AiConnectionTestParams {
  providerKind: ProviderKind;
  providerConfig: AiProviderConfig;
  timeoutMs?: number;
}

export interface AiImageClient {
  generate: (params: AiGenerateParams) => Promise<string>;
  testConnection: (params: AiConnectionTestParams) => Promise<void>;
}

type FetchImpl = typeof fetch;

function buildProviderIdentifier(providerKind: ProviderKind): string {
  return providerKind;
}

function ensureProviderConfig(providerKind: ProviderKind, providerConfig: AiProviderConfig): void {
  if (!providerConfig) {
    throw new AiImageClientError('E_PROVIDER_CONFIG_INVALID', 'Provider config is missing.');
  }
  if (!providerConfig.apiKey || providerConfig.apiKey.trim().length === 0) {
    throw new AiImageClientError(
      'E_PROVIDER_CONFIG_INVALID',
      `Missing API key for provider: ${buildProviderIdentifier(providerKind)}.`
    );
  }
  if (!providerConfig.baseUrl || providerConfig.baseUrl.trim().length === 0) {
    throw new AiImageClientError(
      'E_PROVIDER_CONFIG_INVALID',
      `Missing base URL for provider: ${buildProviderIdentifier(providerKind)}.`
    );
  }
  if (!providerConfig.model || providerConfig.model.trim().length === 0) {
    throw new AiImageClientError(
      'E_PROVIDER_CONFIG_INVALID',
      `Missing model for provider: ${buildProviderIdentifier(providerKind)}.`
    );
  }
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof Error && /aborted|timeout/i.test(error.message)) return true;
  return false;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readResponsePayload(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('application/json')) {
    try {
      return await response.json();
    } catch {
      return { message: 'Invalid JSON response payload.' };
    }
  }
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: text };
  }
}

async function fetchWithTimeout(
  fetchImpl: FetchImpl,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<AiClientResponse> {
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    const payload = await readResponsePayload(response);
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      payload,
    };
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

function createHttpError(status: number, statusText: string, payload: unknown): AiImageClientError {
  const providerError = extractProviderErrorMessage(payload);
  const detail = providerError || statusText || `HTTP ${status}`;
  return new AiImageClientError('E_HTTP_NON_2XX', detail, status);
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image blob.'));
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
        return;
      }
      reject(new Error('Invalid image blob response.'));
    };
    reader.readAsDataURL(blob);
  });
}

async function fetchRemoteImageAsDataUrl(
  fetchImpl: FetchImpl,
  imageUrl: string,
  timeoutMs: number
): Promise<string> {
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(imageUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new AiImageClientError(
        'E_HTTP_NON_2XX',
        `Failed to fetch generated image URL: HTTP ${response.status}`,
        response.status
      );
    }
    const blob = await response.blob();
    return blobToDataUrl(blob);
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

function normalizeUnexpectedError(error: unknown): AiImageClientError {
  if (error instanceof AiImageClientError) return error;
  if (isProviderAdapterError(error)) {
    return new AiImageClientError(error.code, error.message);
  }
  if (isTimeoutError(error)) {
    return new AiImageClientError('E_TIMEOUT', 'Request timeout.');
  }
  return new AiImageClientError('E_RESPONSE_NO_IMAGE', toErrorMessage(error));
}

async function executeGenerateRequest(
  fetchImpl: FetchImpl,
  params: AiGenerateParams,
  providerKind: ProviderKind
): Promise<string> {
  const adapter = getProviderAdapter(providerKind);
  const descriptor = adapter.buildGenerateRequest({
    provider: params.providerConfig,
    prompt: params.prompt,
    mode: params.mode,
    resolution: params.resolution,
    ratio: params.ratio,
    inputImageDataUrl: params.inputImageDataUrl,
  });
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const response = await fetchWithTimeout(fetchImpl, descriptor.url, descriptor.init, timeoutMs);
  if (!response.ok) {
    throw createHttpError(response.status, response.statusText, response.payload);
  }
  const parsedImage = adapter.parseGenerateResponse(response.payload);
  if (parsedImage.type === 'data-url') {
    return parsedImage.dataUrl;
  }
  if (parsedImage.type === 'remote-url' && isLikelyHttpUrl(parsedImage.url)) {
    return fetchRemoteImageAsDataUrl(fetchImpl, parsedImage.url, timeoutMs);
  }
  throw new ProviderAdapterError(
    'E_PROVIDER_RESPONSE_SHAPE',
    providerKind,
    'Provider returned an invalid image URL.'
  );
}

export function createAiImageClient(options?: { fetchImpl?: FetchImpl }): AiImageClient {
  const fetchImpl = options?.fetchImpl ?? fetch;

  return {
    generate: async (params) => {
      ensureProviderConfig(params.providerKind, params.providerConfig);
      try {
        return await executeGenerateRequest(fetchImpl, params, params.providerKind);
      } catch (error) {
        throw normalizeUnexpectedError(error);
      }
    },

    testConnection: async (params) => {
      ensureProviderConfig(params.providerKind, params.providerConfig);
      const adapter = getProviderAdapter(params.providerKind);
      const descriptor = adapter.buildConnectionTestRequest(params.providerConfig);
      try {
        const timeoutMs = params.timeoutMs ?? Math.min(DEFAULT_TIMEOUT_MS, 30_000);
        const response = await fetchWithTimeout(
          fetchImpl,
          descriptor.url,
          descriptor.init,
          timeoutMs
        );
        if (!response.ok) {
          throw createHttpError(response.status, response.statusText, response.payload);
        }
        if (adapter.parseConnectionTestResponse) {
          adapter.parseConnectionTestResponse(response.payload);
          return;
        }
        const providerError = extractProviderErrorMessage(response.payload);
        if (providerError) {
          throw new AiImageClientError('E_HTTP_NON_2XX', providerError);
        }
      } catch (error) {
        throw normalizeUnexpectedError(error);
      }
    },
  };
}

export const aiImageClient = createAiImageClient();
