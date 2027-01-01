import { getRuntimeKind, isTauriRuntime } from '@/platform/runtime';
import {
  BaseDirectory,
  type PlatformDialogConfirmOptions,
  type PlatformDialogOpenOptions,
  type PlatformDialogSaveOptions,
  type PlatformFsBaseOptions,
  type PlatformFsMkdirOptions,
  type PlatformFsReadDirOptions,
  type PlatformFsWriteBinaryOptions,
  type PlatformFsWriteTextOptions,
  type PlatformWindowHandle,
  type UnlistenFn,
} from '@/platform/adapter/types';
import { tauriPlatformAdapter } from '@/platform/adapter/tauri';
import { webPlatformAdapter } from '@/platform/adapter/web';

export { BaseDirectory, type UnlistenFn };

let cachedAdapter: typeof tauriPlatformAdapter | typeof webPlatformAdapter | null = null;

export function getPlatformAdapter() {
  // The PoC only replaces native input and movement. Storage and dialogs stay web-managed.
  const runtime = getRuntimeKind() === 'tauri' ? 'tauri' : 'web';
  if (cachedAdapter?.runtime === runtime) return cachedAdapter;
  cachedAdapter = runtime === 'tauri' ? tauriPlatformAdapter : webPlatformAdapter;
  return cachedAdapter;
}

export function getRuntimeAdapterKind(): 'web' | 'tauri' {
  return getPlatformAdapter().runtime === 'tauri' ? 'tauri' : 'web';
}

export async function invoke<T>(
  command: string,
  args?: Record<string, unknown> | Uint8Array
): Promise<T> {
  return getPlatformAdapter().command.invoke<T>(command, args);
}

export async function listen<T>(
  eventName: string,
  handler: (event: { payload: T }) => void | Promise<void>
): Promise<UnlistenFn> {
  return getPlatformAdapter().command.listen(eventName, handler);
}

export function createInvokeChannel<T>() {
  return getPlatformAdapter().command.createChannel<T>();
}

export function getCurrentWindow(): PlatformWindowHandle {
  return getPlatformAdapter().window.getCurrentWindow();
}

export async function open(options?: PlatformDialogOpenOptions): Promise<string | string[] | null> {
  return getPlatformAdapter().dialog.open(options);
}

export async function save(options?: PlatformDialogSaveOptions): Promise<string | null> {
  return getPlatformAdapter().dialog.save(options);
}

export async function confirm(
  message: string,
  options?: PlatformDialogConfirmOptions
): Promise<boolean> {
  return getPlatformAdapter().dialog.confirm(message, options);
}

export async function exists(path: string, options?: PlatformFsBaseOptions): Promise<boolean> {
  return getPlatformAdapter().fs.exists(path, options);
}

export async function mkdir(path: string, options?: PlatformFsMkdirOptions): Promise<void> {
  return getPlatformAdapter().fs.mkdir(path, options);
}

export async function readTextFile(path: string, options?: PlatformFsBaseOptions): Promise<string> {
  return getPlatformAdapter().fs.readTextFile(path, options);
}

export async function writeTextFile(
  path: string,
  contents: string,
  options?: PlatformFsWriteTextOptions
): Promise<void> {
  return getPlatformAdapter().fs.writeTextFile(path, contents, options);
}

export async function writeFile(
  path: string,
  contents: Uint8Array | number[],
  options?: PlatformFsWriteBinaryOptions
): Promise<void> {
  return getPlatformAdapter().fs.writeFile(path, contents, options);
}

export async function readDir(path: string, options?: PlatformFsReadDirOptions) {
  return getPlatformAdapter().fs.readDir(path, options);
}

export async function join(...parts: string[]): Promise<string> {
  return getPlatformAdapter().path.join(...parts);
}

export async function tempDir(): Promise<string> {
  return getPlatformAdapter().path.tempDir();
}

export async function appConfigDir(): Promise<string> {
  return getPlatformAdapter().path.appConfigDir();
}

export async function openUrl(url: string): Promise<void> {
  return getPlatformAdapter().opener.openUrl(url);
}

export async function openPath(path: string): Promise<void> {
  return getPlatformAdapter().opener.openPath(path);
}

export async function revealItemInDir(path: string): Promise<void> {
  return getPlatformAdapter().opener.revealItemInDir(path);
}

export { isTauriRuntime };
