import type { RuntimeKind } from '@/platform/runtime';

export const BaseDirectory = {
  AppConfig: 'AppConfig',
  Temp: 'Temp',
} as const;

export type PlatformBaseDirectory = (typeof BaseDirectory)[keyof typeof BaseDirectory];
export type UnlistenFn = () => void;

export interface PlatformInvokeChannel<T> {
  onmessage: ((payload: T) => void) | null;
  toInvokePayload(): unknown;
}

export interface PlatformEvent<T> {
  payload: T;
}

export interface PlatformDialogFilter {
  name: string;
  extensions: string[];
}

export interface PlatformDialogOpenOptions {
  title?: string;
  defaultPath?: string;
  filters?: PlatformDialogFilter[];
  multiple?: boolean;
  directory?: boolean;
}

export interface PlatformDialogSaveOptions {
  title?: string;
  defaultPath?: string;
  filters?: PlatformDialogFilter[];
}

export interface PlatformDialogConfirmOptions {
  title?: string;
  kind?: 'info' | 'warning' | 'error';
  okLabel?: string;
  cancelLabel?: string;
}

export interface PlatformFsBaseOptions {
  baseDir?: PlatformBaseDirectory;
}

export interface PlatformFsMkdirOptions extends PlatformFsBaseOptions {
  recursive?: boolean;
}

export interface PlatformFsWriteTextOptions extends PlatformFsBaseOptions {
  append?: boolean;
  create?: boolean;
}

export interface PlatformFsWriteBinaryOptions extends PlatformFsBaseOptions {
  append?: boolean;
  create?: boolean;
}

export interface PlatformFsReadDirOptions extends PlatformFsBaseOptions {
  recursive?: boolean;
}

export interface PlatformFsEntry {
  name?: string;
  isFile?: boolean;
  isDirectory?: boolean;
  children?: PlatformFsEntry[];
}

export interface PlatformWindowCloseRequestedEvent {
  preventDefault(): void;
}

export interface PlatformPhysicalPosition {
  x: number;
  y: number;
}

export interface PlatformWindowHandle {
  hide(): Promise<void>;
  show(): Promise<void>;
  destroy(): Promise<void>;
  onCloseRequested(
    handler: (event: PlatformWindowCloseRequestedEvent) => void | Promise<void>
  ): Promise<UnlistenFn>;
  onMoved(
    handler: (event: PlatformEvent<PlatformPhysicalPosition>) => void | Promise<void>
  ): Promise<UnlistenFn>;
}

export interface DialogAdapter {
  open(options?: PlatformDialogOpenOptions): Promise<string | string[] | null>;
  save(options?: PlatformDialogSaveOptions): Promise<string | null>;
  confirm(message: string, options?: PlatformDialogConfirmOptions): Promise<boolean>;
}

export interface FsAdapter {
  exists(path: string, options?: PlatformFsBaseOptions): Promise<boolean>;
  mkdir(path: string, options?: PlatformFsMkdirOptions): Promise<void>;
  readTextFile(path: string, options?: PlatformFsBaseOptions): Promise<string>;
  writeTextFile(
    path: string,
    contents: string,
    options?: PlatformFsWriteTextOptions
  ): Promise<void>;
  writeFile(
    path: string,
    contents: Uint8Array | number[],
    options?: PlatformFsWriteBinaryOptions
  ): Promise<void>;
  readDir(path: string, options?: PlatformFsReadDirOptions): Promise<PlatformFsEntry[]>;
}

export interface PathAdapter {
  join(...parts: string[]): Promise<string>;
  tempDir(): Promise<string>;
  appConfigDir(): Promise<string>;
}

export interface CommandAdapter {
  invoke<T>(command: string, args?: Record<string, unknown> | Uint8Array): Promise<T>;
  listen<T>(
    eventName: string,
    handler: (event: PlatformEvent<T>) => void | Promise<void>
  ): Promise<UnlistenFn>;
  createChannel<T>(): PlatformInvokeChannel<T>;
}

export interface OpenerAdapter {
  openUrl(url: string): Promise<void>;
  openPath(path: string): Promise<void>;
  revealItemInDir(path: string): Promise<void>;
}

export interface WindowAdapter {
  getCurrentWindow(): PlatformWindowHandle;
}

export interface PlatformAdapter {
  runtime: RuntimeKind;
  command: CommandAdapter;
  dialog: DialogAdapter;
  fs: FsAdapter;
  path: PathAdapter;
  opener: OpenerAdapter;
  window: WindowAdapter;
}
