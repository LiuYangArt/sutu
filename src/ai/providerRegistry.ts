import { type ProviderKind, AI_PROVIDER_KINDS } from '@/types/ai';
import { geminiAdapter } from './providerAdapters/geminiAdapter';
import { gptgodAdapter } from './providerAdapters/gptgodAdapter';
import { openrouterAdapter } from './providerAdapters/openrouterAdapter';
import type { ProviderAdapter } from './providerAdapters/types';
import { yunwuAdapter } from './providerAdapters/yunwuAdapter';

const ADAPTER_MAP: Record<ProviderKind, ProviderAdapter> = {
  gemini: geminiAdapter,
  openrouter: openrouterAdapter,
  yunwu: yunwuAdapter,
  gptgod: gptgodAdapter,
};

export function getProviderAdapter(kind: ProviderKind): ProviderAdapter {
  return ADAPTER_MAP[kind];
}

export function getSupportedProviderKinds(): ProviderKind[] {
  return [...AI_PROVIDER_KINDS];
}
