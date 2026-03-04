import type { AiGenerationMode, AiProviderConfig, AiResolution, ProviderKind } from '@/types/ai';
import { getProviderAdapter } from './providerRegistry';
import { ProviderAdapterError, isProviderAdapterError } from './providerAdapters/errors';
import {
  extractProviderErrorMessage,
  isLikelyHttpUrl,
  parseDataUrl,
  toDataUrl,
} from './providerAdapters/shared';

const DEFAULT_TIMEOUT_MS = 240_000;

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
  headers: Record<string, string>;
  url: string;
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
  debugHooks?: AiClientDebugHooks;
}

export interface AiConnectionTestParams {
  providerKind: ProviderKind;
  providerConfig: AiProviderConfig;
  timeoutMs?: number;
}

export interface AiClientDebugEvent {
  stage:
    | 'generate.request'
    | 'generate.response'
    | 'generate.error'
    | 'image-fetch.request'
    | 'image-fetch.response'
    | 'image-fetch.error';
  providerKind: ProviderKind;
  at: string;
  data: Record<string, unknown>;
}

export interface AiClientDebugHooks {
  onEvent?: (event: AiClientDebugEvent) => void | Promise<void>;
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

function getIsoTimestamp(): string {
  return new Date().toISOString();
}

function normalizeResponseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

function isSensitiveHeaderKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return normalized === 'authorization' || normalized === 'x-api-key' || normalized === 'api-key';
}

function normalizeRequestHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  const source = new Headers(headers);
  const result: Record<string, string> = {};
  source.forEach((value, key) => {
    result[key] = isSensitiveHeaderKey(key) ? '[REDACTED]' : value;
  });
  return result;
}

function parseRequestBodyForDebug(body: BodyInit | null | undefined): unknown {
  if (body == null) return null;
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return body;
    }
  }
  if (body instanceof URLSearchParams) {
    return body.toString();
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const result: Record<string, string> = {};
    for (const [key, value] of body.entries()) {
      result[key] = typeof value === 'string' ? value : `[Blob:${value.type || 'unknown'}]`;
    }
    return result;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return `[Blob:${body.type || 'unknown'}:${body.size}]`;
  }
  return '[Non-serializable request body]';
}

async function emitDebugEvent(
  hooks: AiClientDebugHooks | undefined,
  event: AiClientDebugEvent
): Promise<void> {
  if (!hooks?.onEvent) return;
  try {
    await hooks.onEvent(event);
  } catch {
    // Debug logging must never break generation flow.
  }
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
      headers: normalizeResponseHeaders(response.headers),
      url: response.url || url,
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

function sniffImageMime(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  return null;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const maybeBuffer = (
    globalThis as unknown as {
      Buffer?: { from: (value: Uint8Array) => { toString: (encoding: string) => string } };
    }
  ).Buffer;
  if (maybeBuffer) {
    return maybeBuffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  throw new Error('No base64 encoder available.');
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const maybeBuffer = (
    globalThis as unknown as {
      Buffer?: { from: (value: string, encoding: string) => ArrayBufferLike | ArrayLike<number> };
    }
  ).Buffer;
  if (maybeBuffer) {
    return Uint8Array.from(maybeBuffer.from(base64, 'base64') as ArrayLike<number>);
  }
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  throw new Error('No base64 decoder available.');
}

async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image blob bytes.'));
    reader.onload = () => {
      if (!(reader.result instanceof ArrayBuffer)) {
        reject(new Error('Invalid blob byte payload.'));
        return;
      }
      resolve(new Uint8Array(reader.result));
    };
    reader.readAsArrayBuffer(blob);
  });
}

function normalizeGeneratedDataUrl(dataUrl: string, providerKind: ProviderKind): string {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) {
    throw new ProviderAdapterError(
      'E_PROVIDER_RESPONSE_SHAPE',
      providerKind,
      'Provider returned an invalid data URL.'
    );
  }

  const bytes = decodeBase64ToBytes(parsed.base64);
  const sniffedMime = sniffImageMime(bytes);
  const effectiveMime =
    parsed.mimeType.startsWith('image/') && parsed.mimeType !== 'image/*'
      ? parsed.mimeType
      : sniffedMime;

  if (!effectiveMime || !effectiveMime.startsWith('image/')) {
    throw new ProviderAdapterError(
      'E_PROVIDER_RESPONSE_SHAPE',
      providerKind,
      `Provider returned non-image data URL mime: ${parsed.mimeType}.`
    );
  }

  if (effectiveMime === parsed.mimeType) {
    return parsed.original;
  }
  return toDataUrl(encodeBytesToBase64(bytes), effectiveMime);
}

async function fetchRemoteImageAsDataUrl(
  fetchImpl: FetchImpl,
  imageUrl: string,
  timeoutMs: number,
  providerKind: ProviderKind,
  debugHooks?: AiClientDebugHooks
): Promise<string> {
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    await emitDebugEvent(debugHooks, {
      stage: 'image-fetch.request',
      providerKind,
      at: getIsoTimestamp(),
      data: {
        url: imageUrl,
        method: 'GET',
        timeoutMs,
      },
    });

    const response = await fetchImpl(imageUrl, { signal: controller.signal });
    const responseHeaders = normalizeResponseHeaders(response.headers);
    if (!response.ok) {
      await emitDebugEvent(debugHooks, {
        stage: 'image-fetch.response',
        providerKind,
        at: getIsoTimestamp(),
        data: {
          url: response.url || imageUrl,
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        },
      });
      throw new AiImageClientError(
        'E_HTTP_NON_2XX',
        `Failed to fetch generated image URL: HTTP ${response.status}`,
        response.status
      );
    }
    const blob = await response.blob();
    const bytes = await blobToBytes(blob);
    const sniffedMime = sniffImageMime(bytes);
    const blobMime = blob.type?.trim().toLowerCase() ?? '';
    const effectiveMime = blobMime.startsWith('image/') ? blobMime : sniffedMime;
    await emitDebugEvent(debugHooks, {
      stage: 'image-fetch.response',
      providerKind,
      at: getIsoTimestamp(),
      data: {
        url: response.url || imageUrl,
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        blobMime,
        sniffedMime,
        byteLength: bytes.length,
      },
    });
    if (!effectiveMime || !effectiveMime.startsWith('image/')) {
      throw new ProviderAdapterError(
        'E_PROVIDER_RESPONSE_SHAPE',
        providerKind,
        `Downloaded URL is not an image. mime=${blobMime || 'unknown'}`
      );
    }
    return `data:${effectiveMime};base64,${encodeBytesToBase64(bytes)}`;
  } catch (error) {
    await emitDebugEvent(debugHooks, {
      stage: 'image-fetch.error',
      providerKind,
      at: getIsoTimestamp(),
      data: {
        url: imageUrl,
        message: toErrorMessage(error),
      },
    });
    throw error;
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
  await emitDebugEvent(params.debugHooks, {
    stage: 'generate.request',
    providerKind,
    at: getIsoTimestamp(),
    data: {
      url: descriptor.url,
      method: descriptor.init.method ?? 'GET',
      headers: normalizeRequestHeaders(descriptor.init.headers),
      body: parseRequestBodyForDebug(descriptor.init.body),
      timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    },
  });

  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const response = await fetchWithTimeout(fetchImpl, descriptor.url, descriptor.init, timeoutMs);
  await emitDebugEvent(params.debugHooks, {
    stage: 'generate.response',
    providerKind,
    at: getIsoTimestamp(),
    data: {
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      payload: response.payload,
    },
  });
  if (!response.ok) {
    throw createHttpError(response.status, response.statusText, response.payload);
  }
  const parsedImage = adapter.parseGenerateResponse(response.payload);
  if (parsedImage.type === 'data-url') {
    return normalizeGeneratedDataUrl(parsedImage.dataUrl, providerKind);
  }
  if (parsedImage.type === 'remote-url' && isLikelyHttpUrl(parsedImage.url)) {
    return fetchRemoteImageAsDataUrl(
      fetchImpl,
      parsedImage.url,
      timeoutMs,
      providerKind,
      params.debugHooks
    );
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
        const normalized = normalizeUnexpectedError(error);
        await emitDebugEvent(params.debugHooks, {
          stage: 'generate.error',
          providerKind: params.providerKind,
          at: getIsoTimestamp(),
          data: {
            code: normalized.code,
            message: normalized.message,
            status: normalized.status ?? null,
          },
        });
        throw normalized;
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
