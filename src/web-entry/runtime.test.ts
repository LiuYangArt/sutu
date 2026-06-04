import { describe, expect, it } from 'vitest';
import {
  normalizeWebEntryPath,
  resolveWebEntryRuntimeFromHints,
  resolveWebEntryView,
} from '@/web-entry/runtime';

describe('web-entry runtime helpers', () => {
  it('prefers explicit web target over tauri hints', () => {
    expect(
      resolveWebEntryRuntimeFromHints({
        explicitWebTarget: true,
        tauriEnvHint: true,
        protocol: 'tauri:',
        tauriInternalsReady: true,
      })
    ).toBe('web');
  });

  it('treats tauri env hints as tauri runtime', () => {
    expect(
      resolveWebEntryRuntimeFromHints({
        explicitWebTarget: false,
        tauriEnvHint: true,
        protocol: 'http:',
        tauriInternalsReady: false,
      })
    ).toBe('tauri');
  });

  it('normalizes trailing slashes without changing root', () => {
    expect(normalizeWebEntryPath('/')).toBe('/');
    expect(normalizeWebEntryPath('/app/')).toBe('/app');
    expect(normalizeWebEntryPath('/nested/path/')).toBe('/nested/path');
  });

  it('routes web root to landing and app paths to app', () => {
    expect(resolveWebEntryView({ runtime: 'web', pathname: '/' })).toBe('landing');
    expect(resolveWebEntryView({ runtime: 'web', pathname: '/app' })).toBe('app');
    expect(resolveWebEntryView({ runtime: 'web', pathname: '/app/tools' })).toBe('app');
  });

  it('routes stroke lab paths to stroke lab', () => {
    expect(resolveWebEntryView({ runtime: 'web', pathname: '/stroke-lab' })).toBe('stroke-lab');
    expect(resolveWebEntryView({ runtime: 'web', pathname: '/stroke-lab/' })).toBe('stroke-lab');
  });

  it('falls back unknown web paths to landing', () => {
    expect(resolveWebEntryView({ runtime: 'web', pathname: '/unknown' })).toBe('landing');
  });

  it('always keeps tauri runtime on app view', () => {
    expect(resolveWebEntryView({ runtime: 'tauri', pathname: '/' })).toBe('app');
    expect(resolveWebEntryView({ runtime: 'tauri', pathname: '/app' })).toBe('app');
  });
});
