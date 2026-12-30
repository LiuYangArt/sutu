import { Channel as TauriChannel, invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import {
  appConfigDir as tauriAppConfigDir,
  join as tauriJoin,
  tempDir as tauriTempDir,
} from '@tauri-apps/api/path';
import { getCurrentWindow as tauriGetCurrentWindow } from '@tauri-apps/api/window';
import {
  confirm as tauriConfirm,
  open as tauriOpen,
  save as tauriSave,
} from '@tauri-apps/plugin-dialog';
import {
  BaseDirectory as TauriBaseDirectory,
  exists as tauriExists,
  mkdir as tauriMkdir,
  readDir as tauriReadDir,
  readTextFile as tauriReadTextFile,
  writeFile as tauriWriteFile,
  writeTextFile as tauriWriteTextFile,
} from '@tauri-apps/plugin-fs';
import {
  openPath as tauriOpenPath,
  openUrl as tauriOpenUrl,
  revealItemInDir as tauriRevealItemInDir,
} from '@tauri-apps/plugin-opener';
import {
  BaseDirectory,
  type PlatformAdapter,
  type PlatformBaseDirectory,
  type PlatformFsBaseOptions,
  type PlatformFsMkdirOptions,
  type PlatformFsReadDirOptions,
  type PlatformFsWriteBinaryOptions,
  type PlatformFsWriteTextOptions,
} from '@/platform/adapter/types';

type TauriBaseDir = (typeof TauriBaseDirectory)[keyof typeof TauriBaseDirectory];

function mapBaseDir(baseDir?: PlatformBaseDirectory): TauriBaseDir | undefined {
  if (!baseDir) return undefined;
  if (baseDir === BaseDirectory.AppConfig) {
    return TauriBaseDirectory.AppConfig;
  }
  if (baseDir === BaseDirectory.Temp) {
    return TauriBaseDirectory.Temp;
  }
  return undefined;
}

function mapFsBaseOptions(options?: PlatformFsBaseOptions): { baseDir?: TauriBaseDir } {
  const mapped = mapBaseDir(options?.baseDir);
  return mapped ? { baseDir: mapped } : {};
}

function mapMkdirOptions(options?: PlatformFsMkdirOptions): {
  baseDir?: TauriBaseDir;
  recursive?: boolean;
} {
  return {
    ...mapFsBaseOptions(options),
    recursive: options?.recursive,
  };
}

function mapReadDirOptions(options?: PlatformFsReadDirOptions): {
  baseDir?: TauriBaseDir;
  recursive?: boolean;
} {
  return {
    ...mapFsBaseOptions(options),
    recursive: options?.recursive,
  };
}

function mapWriteTextOptions(options?: PlatformFsWriteTextOptions): {
  baseDir?: TauriBaseDir;
  append?: boolean;
  create?: boolean;
} {
  return {
    ...mapFsBaseOptions(options),
    append: options?.append,
    create: options?.create,
  };
}

function mapWriteBinaryOptions(options?: PlatformFsWriteBinaryOptions): {
  baseDir?: TauriBaseDir;
  append?: boolean;
  create?: boolean;
} {
  return {
    ...mapFsBaseOptions(options),
    append: options?.append,
    create: options?.create,
  };
}

export const tauriPlatformAdapter: PlatformAdapter = {
  runtime: 'tauri',

  command: {
    invoke: async <T>(command: string, args?: Record<string, unknown> | Uint8Array) =>
      tauriInvoke<T>(command, args),
    listen: async <T>(
      eventName: string,
      handler: (event: { payload: T }) => void | Promise<void>
    ) =>
      tauriListen<T>(eventName, (event) => {
        void handler(event);
      }),
    createChannel: <T>() => {
      const channel = new TauriChannel<T>();
      return {
        get onmessage() {
          return channel.onmessage ?? null;
        },
        set onmessage(handler: ((payload: T) => void) | null) {
          channel.onmessage = handler ?? (() => {});
        },
        toInvokePayload: () => channel,
      };
    },
  },

  dialog: {
    open: async (options) => tauriOpen(options),
    save: async (options) => tauriSave(options),
    confirm: async (message, options) => tauriConfirm(message, options),
  },

  fs: {
    exists: async (path, options) => tauriExists(path, mapFsBaseOptions(options)),
    mkdir: async (path, options) => tauriMkdir(path, mapMkdirOptions(options)),
    readTextFile: async (path, options) => tauriReadTextFile(path, mapFsBaseOptions(options)),
    writeTextFile: async (path, contents, options) =>
      tauriWriteTextFile(path, contents, mapWriteTextOptions(options)),
    writeFile: async (path, contents, options) =>
      tauriWriteFile(
        path,
        contents instanceof Uint8Array ? contents : Uint8Array.from(contents),
        mapWriteBinaryOptions(options)
      ),
    readDir: async (path, options) => tauriReadDir(path, mapReadDirOptions(options)),
  },

  path: {
    join: async (...parts) => tauriJoin(...parts),
    tempDir: async () => tauriTempDir(),
    appConfigDir: async () => tauriAppConfigDir(),
  },

  opener: {
    openUrl: async (url) => tauriOpenUrl(url),
    openPath: async (path) => tauriOpenPath(path),
    revealItemInDir: async (path) => tauriRevealItemInDir(path),
  },

  window: {
    getCurrentWindow: () => {
      const window = tauriGetCurrentWindow();
      return {
        hide: () => window.hide(),
        show: () => window.show(),
        destroy: () => window.destroy(),
        onCloseRequested: async (handler) =>
          window.onCloseRequested((event) => {
            return handler(event);
          }),
        onMoved: async (handler) =>
          window.onMoved((event) => {
            void handler(event);
          }),
      };
    },
  },
};
