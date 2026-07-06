import { afterEach, describe, expect, it } from 'vitest';
import { getRuntimeAdapterKind } from './index';

type TauriRuntimeWindow = Window & { __TAURI_INTERNALS__?: unknown };

function setTauriInternals(value: unknown): void {
  Object.defineProperty(window, '__TAURI_INTERNALS__', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('platform adapter runtime selection', () => {
  afterEach(() => {
    delete (window as TauriRuntimeWindow).__TAURI_INTERNALS__;
  });

  it('switches to tauri after an early web-runtime adapter lookup', () => {
    delete (window as TauriRuntimeWindow).__TAURI_INTERNALS__;
    expect(getRuntimeAdapterKind()).toBe('web');

    setTauriInternals({});

    expect(getRuntimeAdapterKind()).toBe('tauri');
  });
});
