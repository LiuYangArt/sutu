import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseDirectory } from '@/platform/adapter/types';
import { webPlatformAdapter } from './index';

function setShowSaveFilePicker(
  value:
    | ((options?: unknown) => Promise<{ name: string; createWritable: () => Promise<unknown> }>)
    | undefined
): void {
  Object.defineProperty(window, 'showSaveFilePicker', {
    value,
    configurable: true,
    writable: true,
  });
}

describe('webPlatformAdapter save and fs fallback behavior', () => {
  const createObjectURLMock = vi.fn(() => 'blob:mock-url');
  const revokeObjectURLMock = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    setShowSaveFilePicker(undefined);
    createObjectURLMock.mockClear();
    revokeObjectURLMock.mockClear();

    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLMock,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURLMock,
      configurable: true,
      writable: true,
    });

    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  it('uses save picker handle for binary writeFile in web runtime', async () => {
    const writable = {
      write: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const handle = {
      name: 'picked-image.png',
      createWritable: vi.fn(async () => writable),
    };
    const savePickerMock = vi.fn(async () => handle);
    setShowSaveFilePicker(savePickerMock);

    const selected = await webPlatformAdapter.dialog.save({
      defaultPath: 'exports/sample.png',
      filters: [{ name: 'PNG', extensions: ['png'] }],
    });
    expect(selected).toBe('picked-image.png');

    await webPlatformAdapter.fs.writeFile(selected ?? '', Uint8Array.from([1, 2, 3]));

    expect(savePickerMock).toHaveBeenCalledTimes(1);
    expect(handle.createWritable).toHaveBeenCalledTimes(1);
    expect(writable.write).toHaveBeenCalledTimes(1);
    expect(writable.write).toHaveBeenCalledWith(expect.any(Blob));
    expect(createObjectURLMock).not.toHaveBeenCalled();
  });

  it('uses save picker handle for text writeTextFile in web runtime', async () => {
    const writable = {
      write: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const handle = {
      name: 'shortcuts.json',
      createWritable: vi.fn(async () => writable),
    };
    setShowSaveFilePicker(vi.fn(async () => handle));

    const selected = await webPlatformAdapter.dialog.save({
      defaultPath: 'shortcuts.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    expect(selected).toBe('shortcuts.json');

    await webPlatformAdapter.fs.writeTextFile(selected ?? '', '{"ok":true}');

    expect(handle.createWritable).toHaveBeenCalledTimes(1);
    expect(writable.write).toHaveBeenCalledWith('{"ok":true}');
    expect(createObjectURLMock).not.toHaveBeenCalled();
  });

  it('returns null when user cancels save picker', async () => {
    setShowSaveFilePicker(
      vi.fn(async () => {
        throw new DOMException('The user aborted a request.', 'AbortError');
      })
    );

    const selected = await webPlatformAdapter.dialog.save({ defaultPath: 'sample.png' });
    expect(selected).toBeNull();
  });

  it('falls back to blob download when no picker handle is available', async () => {
    await webPlatformAdapter.fs.writeFile('fallback.png', Uint8Array.from([1, 2, 3]));

    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLMock).toHaveBeenCalledTimes(1);
  });

  it('persists app config text content in localStorage namespace', async () => {
    await webPlatformAdapter.fs.writeTextFile('settings.json', '{"language":"en-US"}', {
      baseDir: BaseDirectory.AppConfig,
    });

    const persisted = localStorage.getItem('sutu.runtimefs:AppConfig:settings.json');
    expect(persisted).toBe('{"language":"en-US"}');

    const loaded = await webPlatformAdapter.fs.readTextFile('settings.json', {
      baseDir: BaseDirectory.AppConfig,
    });
    expect(loaded).toBe('{"language":"en-US"}');
  });
});
