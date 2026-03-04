import { describe, expect, it, vi } from 'vitest';
import { createAiImageClient } from '@/ai/aiImageClient';
import type { AiProviderConfig, ProviderKind } from '@/types/ai';

function createProviderConfig(overrides?: Partial<AiProviderConfig>): AiProviderConfig {
  return {
    apiKey: 'test-key',
    baseUrl: 'https://example.com',
    model: 'test-model',
    ...overrides,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json',
    },
  });
}

function imageResponse(body = 'PNG'): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'image/png',
    },
  });
}

function buildGenerateParams(kind: ProviderKind) {
  return {
    providerKind: kind,
    providerConfig: createProviderConfig(),
    prompt: 'test',
    mode: 'text2img' as const,
    resolution: '1K' as const,
    ratio: '1:1',
  };
}

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO3ZxGQAAAAASUVORK5CYII=';

function binaryResponse(base64: string, contentType: string): Response {
  const maybeBuffer = (
    globalThis as unknown as {
      Buffer?: { from: (value: string, encoding: string) => ArrayBufferLike | ArrayLike<number> };
    }
  ).Buffer;
  if (!maybeBuffer) {
    throw new Error('Buffer is unavailable in test runtime.');
  }
  const bytes = Uint8Array.from(maybeBuffer.from(base64, 'base64') as ArrayLike<number>);
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': contentType,
    },
  });
}

describe('aiImageClient', () => {
  it('throws E_PROVIDER_CONFIG_INVALID when api key is missing', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    const client = createAiImageClient({ fetchImpl: fetchMock });

    await expect(
      client.generate({
        ...buildGenerateParams('gemini'),
        providerConfig: createProviderConfig({ apiKey: '' }),
      })
    ).rejects.toMatchObject({
      code: 'E_PROVIDER_CONFIG_INVALID',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses OpenRouter choices[0].message.images[0].image_url.url data URL', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              images: [
                {
                  image_url: {
                    url: 'data:image/png;base64,QUJD',
                  },
                },
              ],
            },
          },
        ],
      })
    );
    const client = createAiImageClient({ fetchImpl: fetchMock });

    const result = await client.generate(buildGenerateParams('openrouter'));

    expect(result).toBe('data:image/png;base64,QUJD');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('emits generate request and response debug events when debug hooks are provided', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              images: [
                {
                  image_url: {
                    url: 'data:image/png;base64,QUJD',
                  },
                },
              ],
            },
          },
        ],
      })
    );
    const onEvent = vi.fn();
    const client = createAiImageClient({ fetchImpl: fetchMock });

    await client.generate({
      ...buildGenerateParams('openrouter'),
      debugHooks: { onEvent },
    });

    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'generate.request',
        providerKind: 'openrouter',
      })
    );
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'generate.response',
        providerKind: 'openrouter',
      })
    );
  });

  it('parses GPTGod markdown image URL in choices[0].message.content', async () => {
    const fetchMock = vi
      .fn<[RequestInfo | URL, RequestInit?], Promise<Response>>(async () => jsonResponse({}))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: '![Image](https://cdn.example.com/output.png)',
              },
            },
          ],
        })
      )
      .mockResolvedValueOnce(imageResponse('generated'));
    const client = createAiImageClient({ fetchImpl: fetchMock });

    const result = await client.generate(buildGenerateParams('gptgod'));

    expect(result.startsWith('data:image/png;base64,')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://cdn.example.com/output.png',
      expect.objectContaining({
        signal: expect.any(Object),
      })
    );
  });

  it('normalizes non-image data URL mime by sniffing bytes', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              images: [
                {
                  image_url: {
                    url: `data:application/octet-stream;base64,${ONE_PIXEL_PNG_BASE64}`,
                  },
                },
              ],
            },
          },
        ],
      })
    );
    const client = createAiImageClient({ fetchImpl: fetchMock });

    const result = await client.generate(buildGenerateParams('openrouter'));

    expect(result.startsWith('data:image/png;base64,')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes remote image with octet-stream content type by sniffing bytes', async () => {
    const fetchMock = vi
      .fn<[RequestInfo | URL, RequestInit?], Promise<Response>>(async () => jsonResponse({}))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: '![Image](https://cdn.example.com/output.bin)',
              },
            },
          ],
        })
      )
      .mockResolvedValueOnce(binaryResponse(ONE_PIXEL_PNG_BASE64, 'application/octet-stream'));
    const client = createAiImageClient({ fetchImpl: fetchMock });

    const result = await client.generate(buildGenerateParams('gptgod'));

    expect(result.startsWith('data:image/png;base64,')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws E_PROVIDER_RESPONSE_SHAPE when remote URL returns non-image bytes', async () => {
    const fetchMock = vi
      .fn<[RequestInfo | URL, RequestInit?], Promise<Response>>(async () => jsonResponse({}))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: '![Image](https://cdn.example.com/not-image)',
              },
            },
          ],
        })
      )
      .mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }));
    const client = createAiImageClient({ fetchImpl: fetchMock });

    await expect(client.generate(buildGenerateParams('gptgod'))).rejects.toMatchObject({
      code: 'E_PROVIDER_RESPONSE_SHAPE',
    });
  });

  it('throws E_PROVIDER_RESPONSE_SHAPE and preserves provider message for invalid payload', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        error: {
          message: 'no image in response',
        },
      })
    );
    const client = createAiImageClient({ fetchImpl: fetchMock });

    await expect(client.generate(buildGenerateParams('openrouter'))).rejects.toMatchObject({
      code: 'E_PROVIDER_RESPONSE_SHAPE',
    });
    await expect(client.generate(buildGenerateParams('openrouter'))).rejects.toThrow(
      /no image in response/i
    );
  });

  it('uses lightweight models endpoint for connection tests', async () => {
    const fetchMock = vi.fn<[RequestInfo | URL, RequestInit?], Promise<Response>>(async () =>
      jsonResponse({ data: [] })
    );
    const client = createAiImageClient({ fetchImpl: fetchMock });

    await client.testConnection({
      providerKind: 'openrouter',
      providerConfig: createProviderConfig({
        baseUrl: 'https://openrouter.ai/api/v1/chat/completions',
      }),
      timeoutMs: 12_000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-key',
        }),
        signal: expect.any(Object),
      })
    );

    const [, requestInit] = fetchMock.mock.calls[0] ?? [];
    expect(requestInit?.body).toBeUndefined();
  });
});
