import { PlatformCapabilityError } from '@/platform/errors';
import {
  type PlatformAdapter,
  type PlatformBaseDirectory,
  type PlatformDialogFilter,
  type PlatformDialogSaveOptions,
  type PlatformFsEntry,
} from '@/platform/adapter/types';

const STORAGE_PREFIX = 'sutu.runtimefs';
const SAVE_PICKER_STEM_PREFIX = 'save-picker-stem:';

const inMemoryTextStore = new Map<string, string>();
const inMemoryBinaryStore = new Map<string, Uint8Array>();
const inMemoryDirectoryStore = new Set<string>();
const pendingSavePickerHandles = new Map<string, BrowserSaveFileHandle>();

interface BrowserSaveFileSystemWritable {
  write(data: string | BufferSource | Blob): Promise<void>;
  close(): Promise<void>;
}

interface BrowserSaveFileHandle {
  name?: string;
  createWritable(): Promise<BrowserSaveFileSystemWritable>;
}

interface BrowserSavePickerTypeOption {
  description?: string;
  accept: Record<string, string[]>;
}

interface BrowserSavePickerOptions {
  suggestedName?: string;
  types?: BrowserSavePickerTypeOption[];
}

type BrowserShowSaveFilePicker = (
  options?: BrowserSavePickerOptions
) => Promise<BrowserSaveFileHandle>;

function createUnsupportedCapabilityError(capability: string): PlatformCapabilityError {
  return new PlatformCapabilityError({
    runtime: 'web',
    capability,
  });
}

function normalizeRelativePath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').trim();
  if (!normalized) return '';
  return normalized.replace(/^\/+/, '').replace(/\/+$/, '');
}

function makeStoreKey(baseDir: PlatformBaseDirectory, path: string): string {
  return `${baseDir}:${normalizeRelativePath(path)}`;
}

function makeDirectoryKey(baseDir: PlatformBaseDirectory, path: string): string {
  const normalized = normalizeRelativePath(path);
  return `${baseDir}:dir:${normalized}`;
}

function makeStorageKey(baseDir: PlatformBaseDirectory, path: string): string {
  const normalized = normalizeRelativePath(path);
  return `${STORAGE_PREFIX}:${baseDir}:${encodeURIComponent(normalized)}`;
}

function getLocalStorageOrNull(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function listStoragePaths(baseDir: PlatformBaseDirectory): string[] {
  const storage = getLocalStorageOrNull();
  if (!storage) return [];
  const prefix = `${STORAGE_PREFIX}:${baseDir}:`;
  const paths: string[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key || !key.startsWith(prefix)) {
      continue;
    }
    const encodedPath = key.slice(prefix.length);
    try {
      paths.push(decodeURIComponent(encodedPath));
    } catch {
      // Ignore malformed keys.
    }
  }
  return paths;
}

function readPersistedText(baseDir: PlatformBaseDirectory, path: string): string | null {
  const normalized = normalizeRelativePath(path);
  const storeKey = makeStoreKey(baseDir, normalized);
  const inMemory = inMemoryTextStore.get(storeKey);
  if (inMemory !== undefined) {
    return inMemory;
  }

  const storage = getLocalStorageOrNull();
  if (!storage) return null;
  const storageKey = makeStorageKey(baseDir, normalized);
  const value = storage.getItem(storageKey);
  if (value !== null) {
    inMemoryTextStore.set(storeKey, value);
  }
  return value;
}

function persistText(baseDir: PlatformBaseDirectory, path: string, text: string): void {
  const normalized = normalizeRelativePath(path);
  const storeKey = makeStoreKey(baseDir, normalized);
  inMemoryTextStore.set(storeKey, text);

  const storage = getLocalStorageOrNull();
  if (!storage) return;
  try {
    storage.setItem(makeStorageKey(baseDir, normalized), text);
  } catch {
    // Best-effort persistence in browser runtime.
  }
}

function listStoredPaths(baseDir: PlatformBaseDirectory): string[] {
  const result = new Set<string>();

  for (const key of inMemoryTextStore.keys()) {
    if (!key.startsWith(`${baseDir}:`)) continue;
    result.add(key.slice(baseDir.length + 1));
  }

  for (const key of inMemoryBinaryStore.keys()) {
    if (!key.startsWith(`${baseDir}:`)) continue;
    result.add(key.slice(baseDir.length + 1));
  }

  for (const key of listStoragePaths(baseDir)) {
    result.add(normalizeRelativePath(key));
  }

  for (const key of inMemoryDirectoryStore.values()) {
    const prefix = `${baseDir}:dir:`;
    if (!key.startsWith(prefix)) continue;
    result.add(key.slice(prefix.length));
  }

  return [...result].filter((path) => path.length > 0);
}

function hasFile(baseDir: PlatformBaseDirectory, path: string): boolean {
  const normalized = normalizeRelativePath(path);
  if (!normalized) return false;
  if (readPersistedText(baseDir, normalized) !== null) return true;
  return inMemoryBinaryStore.has(makeStoreKey(baseDir, normalized));
}

function rememberDirectories(baseDir: PlatformBaseDirectory, filePath: string): void {
  const normalized = normalizeRelativePath(filePath);
  if (!normalized || !normalized.includes('/')) return;
  const segments = normalized.split('/');
  segments.pop();
  let current = '';
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    inMemoryDirectoryStore.add(makeDirectoryKey(baseDir, current));
  }
}

function markDirectory(baseDir: PlatformBaseDirectory, path: string, recursive: boolean): void {
  const normalized = normalizeRelativePath(path);
  if (!normalized) return;
  if (!recursive) {
    inMemoryDirectoryStore.add(makeDirectoryKey(baseDir, normalized));
    return;
  }
  const segments = normalized.split('/');
  let current = '';
  for (const segment of segments) {
    current = current ? `${current}/${segment}` : segment;
    inMemoryDirectoryStore.add(makeDirectoryKey(baseDir, current));
  }
}

function resolveDownloadFileName(path: string, fallback: string): string {
  const normalized = path.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const fromPath = segments.length > 0 ? segments[segments.length - 1] : undefined;
  return fromPath && fromPath.trim().length > 0 ? fromPath : fallback;
}

function resolveSaveStemKey(path: string): string | null {
  const fileName = resolveDownloadFileName(path, '').trim();
  if (!fileName) return null;
  const lastDot = fileName.lastIndexOf('.');
  const baseName = lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
  if (!baseName) return null;
  return `${SAVE_PICKER_STEM_PREFIX}${baseName.toLowerCase()}`;
}

function registerPendingSavePickerHandle(path: string, handle: BrowserSaveFileHandle): void {
  const normalized = normalizeRelativePath(path);
  if (!normalized) return;
  pendingSavePickerHandles.set(normalized, handle);
  const stemKey = resolveSaveStemKey(normalized);
  if (stemKey) {
    pendingSavePickerHandles.set(stemKey, handle);
  }
}

function consumePendingSavePickerHandle(path: string): BrowserSaveFileHandle | null {
  const normalized = normalizeRelativePath(path);
  if (!normalized) return null;
  const stemKey = resolveSaveStemKey(normalized);
  const handle =
    pendingSavePickerHandles.get(normalized) ??
    (stemKey ? pendingSavePickerHandles.get(stemKey) : undefined);
  if (!handle) return null;
  for (const [key, value] of pendingSavePickerHandles.entries()) {
    if (value === handle) {
      pendingSavePickerHandles.delete(key);
    }
  }
  return handle;
}

function createBinaryBlobPayload(bytes: Uint8Array): Blob {
  const copy = Uint8Array.from(bytes);
  return new Blob([copy.buffer as ArrayBuffer], {
    type: 'application/octet-stream',
  });
}

async function writeToSavePickerHandle(
  handle: BrowserSaveFileHandle,
  payload: string | Uint8Array
): Promise<boolean> {
  try {
    const writable = await handle.createWritable();
    const writablePayload =
      typeof payload === 'string' ? payload : createBinaryBlobPayload(payload);
    await writable.write(writablePayload);
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

function getSavePickerOrNull(): BrowserShowSaveFilePicker | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as Window & { showSaveFilePicker?: BrowserShowSaveFilePicker })
    .showSaveFilePicker;
  return typeof candidate === 'function' ? candidate : null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function resolveWebSaveDefaultFileName(defaultPath?: string): string {
  const fallback = `untitled-${new Date().toISOString().slice(0, 10)}`;
  if (!defaultPath) return fallback;
  return resolveDownloadFileName(defaultPath, fallback);
}

function buildSavePickerTypes(filters?: PlatformDialogFilter[]): BrowserSavePickerTypeOption[] {
  if (!filters || filters.length === 0) return [];
  const result: BrowserSavePickerTypeOption[] = [];
  for (const filter of filters) {
    const extensions = (filter.extensions ?? [])
      .map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext.length > 0)
      .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
    if (extensions.length === 0) {
      continue;
    }
    result.push({
      ...(filter.name ? { description: filter.name } : {}),
      accept: {
        'application/octet-stream': [...new Set(extensions)],
      },
    });
  }
  return result;
}

async function showBrowserSaveDialog(options?: PlatformDialogSaveOptions): Promise<string | null> {
  const fallbackName = resolveWebSaveDefaultFileName(options?.defaultPath);
  const picker = getSavePickerOrNull();
  if (!picker) return fallbackName;

  const pickerTypes = buildSavePickerTypes(options?.filters);
  try {
    const handle = await picker({
      suggestedName: fallbackName,
      ...(pickerTypes.length > 0 ? { types: pickerTypes } : {}),
    });
    const selectedName = (handle.name ?? fallbackName).trim() || fallbackName;
    registerPendingSavePickerHandle(selectedName, handle);
    return selectedName;
  } catch (error) {
    if (isAbortError(error)) {
      return null;
    }
    return fallbackName;
  }
}

function downloadBlob(payload: Blob, fileName: string): void {
  if (typeof document === 'undefined') {
    throw createUnsupportedCapabilityError('browser.download');
  }
  const url = URL.createObjectURL(payload);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function buildFileAcceptValue(filters?: PlatformDialogFilter[]): string {
  if (!filters || filters.length === 0) return '';
  const accept = filters
    .flatMap((filter) => filter.extensions ?? [])
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0)
    .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
  return [...new Set(accept)].join(',');
}

async function showBrowserOpenDialog(
  options?: Parameters<PlatformAdapter['dialog']['open']>[0]
): Promise<string | string[] | null> {
  if (typeof document === 'undefined') {
    throw createUnsupportedCapabilityError('dialog.open');
  }

  return new Promise<string | string[] | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = !!options?.multiple;

    if (options?.directory) {
      (input as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true;
    }

    const accept = buildFileAcceptValue(options?.filters);
    if (accept) {
      input.accept = accept;
    }

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener('change', () => {
      const fileList = input.files ? [...input.files] : [];
      cleanup();
      if (fileList.length === 0) {
        resolve(null);
        return;
      }

      if (options?.multiple) {
        resolve(fileList.map((file) => file.name));
        return;
      }

      resolve(fileList[0]?.name ?? null);
    });

    document.body.appendChild(input);
    input.click();
  });
}

function resolveJoin(parts: string[]): string {
  if (parts.length === 0) return '';
  const normalized = parts
    .map((part) => String(part))
    .filter((part) => part.length > 0)
    .map((part, index) => {
      if (index === 0) return part.replace(/[\\/]+$/, '');
      return part.replace(/^[\\/]+/, '').replace(/[\\/]+$/, '');
    });

  if (normalized.length === 0) return '';
  return normalized.join('/');
}

function assertBaseDir(
  baseDir: PlatformBaseDirectory | undefined,
  capability: string
): PlatformBaseDirectory {
  if (!baseDir) {
    throw createUnsupportedCapabilityError(capability);
  }
  return baseDir;
}

function hasAnyChildPath(baseDir: PlatformBaseDirectory, path: string): boolean {
  const normalized = normalizeRelativePath(path);
  const prefix = normalized ? `${normalized}/` : '';
  return listStoredPaths(baseDir).some((candidate) => candidate.startsWith(prefix));
}

function createReadDirEntries(
  baseDir: PlatformBaseDirectory,
  normalizedDirPath: string
): PlatformFsEntry[] {
  const prefix = normalizedDirPath ? `${normalizedDirPath}/` : '';
  const entries = new Map<string, PlatformFsEntry>();

  const storedPaths = listStoredPaths(baseDir);
  for (const storedPath of storedPaths) {
    if (normalizedDirPath && !storedPath.startsWith(prefix)) {
      continue;
    }

    const remainder = normalizedDirPath ? storedPath.slice(prefix.length) : storedPath;
    if (!remainder) continue;

    const slashIndex = remainder.indexOf('/');
    if (slashIndex < 0) {
      const fullPath = normalizedDirPath ? `${normalizedDirPath}/${remainder}` : remainder;
      entries.set(remainder, {
        name: remainder,
        isFile: hasFile(baseDir, fullPath),
        isDirectory: hasAnyChildPath(baseDir, fullPath),
      });
      continue;
    }

    const childDirName = remainder.slice(0, slashIndex);
    entries.set(childDirName, {
      name: childDirName,
      isFile: false,
      isDirectory: true,
    });
  }

  return [...entries.values()].sort((left, right) =>
    (left.name ?? '').localeCompare(right.name ?? '')
  );
}

export const webPlatformAdapter: PlatformAdapter = {
  runtime: 'web',

  command: {
    invoke: async () => {
      throw createUnsupportedCapabilityError('command.invoke');
    },
    listen: async () => {
      throw createUnsupportedCapabilityError('command.listen');
    },
    createChannel: () => {
      throw createUnsupportedCapabilityError('command.channel');
    },
  },

  dialog: {
    open: async (options) => showBrowserOpenDialog(options),
    save: async (options) => showBrowserSaveDialog(options),
    confirm: async (message) => {
      if (typeof window === 'undefined' || typeof window.confirm !== 'function') return false;
      return window.confirm(message);
    },
  },

  fs: {
    exists: async (path, options) => {
      const baseDir = assertBaseDir(options?.baseDir, 'fs.exists.absolutePath');
      const normalized = normalizeRelativePath(path);
      if (!normalized) return true;
      if (hasFile(baseDir, normalized)) return true;
      if (inMemoryDirectoryStore.has(makeDirectoryKey(baseDir, normalized))) return true;
      return hasAnyChildPath(baseDir, normalized);
    },

    mkdir: async (path, options) => {
      const baseDir = assertBaseDir(options?.baseDir, 'fs.mkdir.absolutePath');
      markDirectory(baseDir, path, options?.recursive ?? false);
    },

    readTextFile: async (path, options) => {
      const baseDir = assertBaseDir(options?.baseDir, 'fs.readTextFile.absolutePath');
      const normalized = normalizeRelativePath(path);
      const value = readPersistedText(baseDir, normalized);
      if (value !== null) return value;
      throw new Error(`File not found: ${normalized}`);
    },

    writeTextFile: async (path, contents, options) => {
      const normalized = normalizeRelativePath(path);
      if (!options?.baseDir) {
        const savePickerHandle = consumePendingSavePickerHandle(normalized);
        if (savePickerHandle) {
          const wroteByPicker = await writeToSavePickerHandle(savePickerHandle, contents);
          if (wroteByPicker) {
            return;
          }
        }
        const fileName = resolveDownloadFileName(normalized, 'download.txt');
        const payload = new Blob([contents], { type: 'text/plain;charset=utf-8' });
        downloadBlob(payload, fileName);
        return;
      }

      const baseDir = options.baseDir;
      const previous =
        options.append === true ? (readPersistedText(baseDir, normalized) ?? '') : '';
      persistText(baseDir, normalized, `${previous}${contents}`);
      rememberDirectories(baseDir, normalized);
    },

    writeFile: async (path, contents, options) => {
      const normalized = normalizeRelativePath(path);
      const bytes = contents instanceof Uint8Array ? contents : Uint8Array.from(contents);
      if (!options?.baseDir) {
        const savePickerHandle = consumePendingSavePickerHandle(normalized);
        if (savePickerHandle) {
          const wroteByPicker = await writeToSavePickerHandle(savePickerHandle, bytes);
          if (wroteByPicker) {
            return;
          }
        }
        const fileName = resolveDownloadFileName(normalized, 'download.bin');
        const copy = Uint8Array.from(bytes);
        const payload = new Blob([copy.buffer as ArrayBuffer], {
          type: 'application/octet-stream',
        });
        downloadBlob(payload, fileName);
        return;
      }

      const baseDir = options.baseDir;
      inMemoryBinaryStore.set(makeStoreKey(baseDir, normalized), Uint8Array.from(bytes));
      rememberDirectories(baseDir, normalized);
    },

    readDir: async (path, options) => {
      const baseDir = assertBaseDir(options?.baseDir, 'fs.readDir.absolutePath');
      const normalized = normalizeRelativePath(path);
      return createReadDirEntries(baseDir, normalized);
    },
  },

  path: {
    join: async (...parts) => resolveJoin(parts),
    tempDir: async () => 'web-temp://',
    appConfigDir: async () => 'web-appconfig://',
  },

  opener: {
    openUrl: async (url) => {
      if (typeof window === 'undefined') {
        throw createUnsupportedCapabilityError('opener.openUrl');
      }
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (!opened && typeof window.location?.assign === 'function') {
        window.location.assign(url);
      }
    },
    openPath: async () => {
      throw createUnsupportedCapabilityError('opener.openPath');
    },
    revealItemInDir: async () => {
      throw createUnsupportedCapabilityError('opener.revealItemInDir');
    },
  },

  window: {
    getCurrentWindow: () => {
      throw createUnsupportedCapabilityError('window.getCurrentWindow');
    },
  },
};
