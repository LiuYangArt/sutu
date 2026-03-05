import type { AiGenerationMode, AiProviderConfig, AiResolution, ProviderKind } from '@/types/ai';

export interface ProviderGenerateInput {
  provider: AiProviderConfig;
  prompt: string;
  mode: AiGenerationMode;
  resolution: AiResolution;
  ratio: string;
  inputImageDataUrl?: string;
}

export interface ProviderRequestDescriptor {
  url: string;
  init: RequestInit;
}

export interface ProviderRemoteImageResult {
  type: 'remote-url';
  url: string;
}

export interface ProviderDataUrlImageResult {
  type: 'data-url';
  dataUrl: string;
}

export type ProviderImageResult = ProviderRemoteImageResult | ProviderDataUrlImageResult;

export interface ProviderAdapter {
  kind: ProviderKind;
  buildGenerateRequest: (input: ProviderGenerateInput) => ProviderRequestDescriptor;
  parseGenerateResponse: (payload: unknown) => ProviderImageResult;
  buildConnectionTestRequest: (provider: AiProviderConfig) => ProviderRequestDescriptor;
  parseConnectionTestResponse?: (payload: unknown) => void;
}
