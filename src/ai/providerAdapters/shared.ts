function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export function joinUrl(baseUrl: string, path: string): string {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const normalizedPath = path.trim();
  if (!normalizedPath) return normalizedBase;
  if (/^https?:\/\//i.test(normalizedPath)) {
    return normalizedPath;
  }
  const suffix = normalizedPath.replace(/^\/+/, '');
  return `${normalizedBase}/${suffix}`;
}

export function isLikelyHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

export function parseDataUrl(
  value: string
): { mimeType: string; base64: string; original: string } | null {
  const normalized = value.trim();
  const match = normalized.match(/^data:([^;,]+);base64,(.+)$/i);
  if (!match) return null;
  const mimeType = match[1]?.trim().toLowerCase() ?? 'image/png';
  const base64 = match[2]?.replace(/\s+/g, '') ?? '';
  if (!base64) return null;
  return {
    mimeType,
    base64,
    original: normalized,
  };
}

export function extractBase64FromDataUrl(value: string): string {
  const parsed = parseDataUrl(value);
  return parsed ? parsed.base64 : value;
}

export function extractMimeTypeFromDataUrl(value: string, fallback: string): string {
  const parsed = parseDataUrl(value);
  return parsed?.mimeType ?? fallback;
}

function normalizeBase64Payload(value: string): string {
  return value.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
}

export function toDataUrl(base64OrDataUrl: string, mimeType: string): string {
  const parsed = parseDataUrl(base64OrDataUrl);
  if (parsed) return parsed.original;
  const normalized = normalizeBase64Payload(base64OrDataUrl);
  return `data:${mimeType};base64,${normalized}`;
}

function pickErrorText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (!isRecord(value)) return null;
  const candidates = [value.message, value.error, value.details, value.code];
  for (const candidate of candidates) {
    const text = pickErrorText(candidate);
    if (text) return text;
  }
  return null;
}

export function extractProviderErrorMessage(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  return pickErrorText(payload.error) ?? pickErrorText(payload.message);
}
