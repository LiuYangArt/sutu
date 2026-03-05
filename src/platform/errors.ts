import type { RuntimeKind } from './runtime';

export const PLATFORM_CAPABILITY_UNSUPPORTED = 'PLATFORM_CAPABILITY_UNSUPPORTED' as const;

export interface PlatformCapabilityErrorParams {
  runtime: RuntimeKind;
  capability: string;
  messageKey?: string;
  message?: string;
}

export class PlatformCapabilityError extends Error {
  readonly code = PLATFORM_CAPABILITY_UNSUPPORTED;
  readonly runtime: RuntimeKind;
  readonly capability: string;
  readonly messageKey: string;

  constructor(params: PlatformCapabilityErrorParams) {
    super(
      params.message ??
        `Capability "${params.capability}" is unavailable in ${params.runtime} runtime.`
    );
    this.name = 'PlatformCapabilityError';
    this.runtime = params.runtime;
    this.capability = params.capability;
    this.messageKey = params.messageKey ?? `platform.capability.${params.capability}.unsupported`;
  }
}

export function isPlatformCapabilityError(error: unknown): error is PlatformCapabilityError {
  return error instanceof PlatformCapabilityError;
}
