export type ShortcutRoutingMode = 'unified';

const ROUTING_MODE_STORAGE_KEY = 'sutu.shortcutRoutingMode.v1';
const ROUTING_MODE_STORAGE_KEY_LEGACY = 'paintboard.shortcutRoutingMode.v1';
const UNIFIED_ROUTING_MODE: ShortcutRoutingMode = 'unified';

export function getDefaultRoutingMode(): ShortcutRoutingMode {
  return UNIFIED_ROUTING_MODE;
}

export function persistRoutingModeOverride(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ROUTING_MODE_STORAGE_KEY, UNIFIED_ROUTING_MODE);
    localStorage.setItem(ROUTING_MODE_STORAGE_KEY_LEGACY, UNIFIED_ROUTING_MODE);
  } catch {
    // Ignore persistence failures in restricted runtimes.
  }
}
