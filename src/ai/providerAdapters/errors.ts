import type { ProviderKind } from '@/types/ai';

export type ProviderAdapterErrorCode = 'E_PROVIDER_RESPONSE_SHAPE';

export class ProviderAdapterError extends Error {
  readonly code: ProviderAdapterErrorCode;
  readonly providerKind: ProviderKind;

  constructor(code: ProviderAdapterErrorCode, providerKind: ProviderKind, message: string) {
    super(message);
    this.name = 'ProviderAdapterError';
    this.code = code;
    this.providerKind = providerKind;
  }
}

export function isProviderAdapterError(value: unknown): value is ProviderAdapterError {
  return value instanceof ProviderAdapterError;
}
