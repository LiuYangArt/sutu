export type RuntimeKind = 'web' | 'tauri';

export interface RuntimeCapabilityMap {
  windowMovement: boolean;
  tablet: boolean;
  sessionHeartbeat: boolean;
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
      windowMovement: true,
      tablet: true,
      sessionHeartbeat: true,
      command: true,
      event: true,
      window: true,
      nativeFileSystem: true,
      openerPath: true,
    };
  }

  return {
    windowMovement: false,
    tablet: false,
    sessionHeartbeat: false,
    command: false,
    event: false,
    window: false,
    nativeFileSystem: false,
    openerPath: false,
  };
}
