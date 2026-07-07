import { isTauriRuntime, type RuntimeKind } from '@/platform/runtime';

export type WebEntryView = 'landing' | 'app' | 'stroke-lab' | 'stroke-lab-leash';

export interface WebEntryRuntimeHints {
  runtime: RuntimeKind;
  pathname: string;
}

export interface WebEntryRuntimeDetectionHints {
  explicitWebTarget: boolean;
  tauriEnvHint: boolean;
  protocol: string | null;
  tauriInternalsReady: boolean;
}

export const WEB_APP_PATH = '/app';
export const WEB_STROKE_LAB_PATH = '/stroke-lab';
export const WEB_STROKE_LAB_LEASH_PATH = '/stroke-lab-leash';

export function normalizeWebEntryPath(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

export function resolveWebEntryRuntimeFromHints(hints: WebEntryRuntimeDetectionHints): RuntimeKind {
  if (hints.explicitWebTarget) return 'web';
  if (hints.tauriEnvHint) return 'tauri';
  if (hints.protocol === 'tauri:') return 'tauri';
  if (hints.tauriInternalsReady) return 'tauri';
  return 'web';
}

export function resolveWebEntryRuntimeKind(): RuntimeKind {
  const env = import.meta.env;
  return resolveWebEntryRuntimeFromHints({
    explicitWebTarget: env.VITE_RUNTIME_TARGET === 'web',
    tauriEnvHint: Boolean(env.TAURI_DEBUG || env.TAURI_PLATFORM || env.TAURI_ARCH),
    protocol: typeof window === 'undefined' ? null : window.location.protocol,
    tauriInternalsReady: isTauriRuntime(),
  });
}

export function resolveWebEntryView({ runtime, pathname }: WebEntryRuntimeHints): WebEntryView {
  if (runtime === 'tauri') return 'app';
  const normalizedPath = normalizeWebEntryPath(pathname);
  if (
    normalizedPath === WEB_STROKE_LAB_LEASH_PATH ||
    normalizedPath.startsWith(`${WEB_STROKE_LAB_LEASH_PATH}/`)
  ) {
    return 'stroke-lab-leash';
  }
  if (
    normalizedPath === WEB_STROKE_LAB_PATH ||
    normalizedPath.startsWith(`${WEB_STROKE_LAB_PATH}/`)
  ) {
    return 'stroke-lab';
  }
  if (normalizedPath === WEB_APP_PATH || normalizedPath.startsWith(`${WEB_APP_PATH}/`)) {
    return 'app';
  }
  return 'landing';
}

export function getWebEntryPathname(): string {
  if (typeof window === 'undefined') return '/';
  return normalizeWebEntryPath(window.location.pathname);
}

export function navigateToWebApp(): string {
  if (typeof window === 'undefined') return WEB_APP_PATH;
  window.history.pushState({}, '', WEB_APP_PATH);
  return getWebEntryPathname();
}
