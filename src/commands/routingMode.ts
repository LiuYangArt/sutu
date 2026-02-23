export type ShortcutRoutingMode = 'legacy' | 'hybrid' | 'unified';

const ROUTING_MODE_STORAGE_KEY = 'paintboard.shortcutRoutingMode.v1';
const DEFAULT_ROUTING_MODE: ShortcutRoutingMode = 'hybrid';

function isRoutingMode(value: string | null): value is ShortcutRoutingMode {
  return value === 'legacy' || value === 'hybrid' || value === 'unified';
}

export function getDefaultRoutingMode(): ShortcutRoutingMode {
  return DEFAULT_ROUTING_MODE;
}

export function loadRoutingModeOverride(): ShortcutRoutingMode {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_ROUTING_MODE;
    const value = localStorage.getItem(ROUTING_MODE_STORAGE_KEY);
    return isRoutingMode(value) ? value : DEFAULT_ROUTING_MODE;
  } catch {
    return DEFAULT_ROUTING_MODE;
  }
}

export function persistRoutingModeOverride(mode: ShortcutRoutingMode): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ROUTING_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore persistence failures in restricted runtimes.
  }
}
