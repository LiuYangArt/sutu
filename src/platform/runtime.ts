export type RuntimeKind = 'web' | 'tauri' | 'electron';

export interface DesktopInput {
  readonly backend: 'macnative' | 'wintab';
  subscribe(consume: (batch: Float64Array | null) => void): () => void;
  onMoved(consume: (generation?: number) => void): () => void;
  ready(): void;
}
declare global {
  interface Window {
    readonly sutuDesktop?: DesktopInput;
  }
}

export function desktopInput() {
  return typeof window === 'undefined' || isTauriRuntime() ? undefined : window.sutuDesktop;
}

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
  return isTauriRuntime() ? 'tauri' : desktopInput() ? 'electron' : 'web';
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
    windowMovement: runtime === 'electron',
    tablet: runtime === 'electron',
    sessionHeartbeat: false,
    command: false,
    event: false,
    window: false,
    nativeFileSystem: false,
    openerPath: false,
  };
}
