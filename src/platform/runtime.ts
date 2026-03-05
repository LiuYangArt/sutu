export type RuntimeKind = 'web' | 'tauri';

export interface RuntimeCapabilityMap {
  command: boolean;
  event: boolean;
  window: boolean;
  nativeFileSystem: boolean;
  openerPath: boolean;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function getRuntimeKind(): RuntimeKind {
  return isTauriRuntime() ? 'tauri' : 'web';
}

export function getRuntimeCapabilities(
  runtime: RuntimeKind = getRuntimeKind()
): RuntimeCapabilityMap {
  if (runtime === 'tauri') {
    return {
      command: true,
      event: true,
      window: true,
      nativeFileSystem: true,
      openerPath: true,
    };
  }

  return {
    command: false,
    event: false,
    window: false,
    nativeFileSystem: false,
    openerPath: false,
  };
}
