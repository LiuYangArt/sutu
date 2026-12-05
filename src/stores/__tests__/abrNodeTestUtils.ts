declare const process: {
  cwd(): string;
};

import init from '@/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm';

let wasmInitialized = false;

export interface NodeChildProcessLike {
  execFileSync(
    file: string,
    args: string[],
    options: {
      cwd: string;
      encoding: 'utf8';
      maxBuffer?: number;
    }
  ): string;
}

interface NodeFsPromisesLike {
  readFile(path: string): Promise<Uint8Array>;
  access(path: string): Promise<void>;
}

interface NodePathLike {
  resolve(...segments: string[]): string;
}

export function importNodeModule<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

export function repoCwd(): string {
  return process.cwd();
}

export async function resolveRepoPath(...segments: string[]): Promise<string> {
  const path = await importNodeModule<NodePathLike>('node:path');
  return path.resolve(repoCwd(), ...segments);
}

export async function readRepoFile(relativePathSegments: string[]): Promise<Uint8Array> {
  const fs = await importNodeModule<NodeFsPromisesLike>('node:fs/promises');
  const absolutePath = await resolveRepoPath(...relativePathSegments);
  return fs.readFile(absolutePath);
}

export async function hasRepoPath(...segments: string[]): Promise<boolean> {
  const fs = await importNodeModule<NodeFsPromisesLike>('node:fs/promises');
  const absolutePath = await resolveRepoPath(...segments);
  try {
    await fs.access(absolutePath);
    return true;
  } catch {
    return false;
  }
}

export async function runCargoBin(
  binName: string,
  args: string[],
  maxBuffer = 16 * 1024 * 1024
): Promise<string> {
  const childProcess = await importNodeModule<NodeChildProcessLike>('node:child_process');
  const manifestPath = await resolveRepoPath('src-tauri', 'Cargo.toml');
  return childProcess.execFileSync(
    'cargo',
    ['run', '--quiet', '--manifest-path', manifestPath, '--bin', binName, '--', ...args],
    {
      cwd: repoCwd(),
      encoding: 'utf8',
      maxBuffer,
    }
  );
}

export async function ensureAbrWasmInitialized(): Promise<void> {
  if (wasmInitialized) {
    return;
  }

  const wasmBytes = await readRepoFile(['src/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm_bg.wasm']);
  await init({ module_or_path: wasmBytes });
  wasmInitialized = true;
}
