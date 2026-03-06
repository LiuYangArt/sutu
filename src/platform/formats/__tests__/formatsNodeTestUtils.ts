declare const process: {
  cwd(): string;
};

import init from '@/wasm/sutu-formats-wasm/pkg/sutu_formats_wasm';

let wasmInitialized = false;

interface NodeFsPromisesLike {
  readFile(path: string): Promise<Uint8Array>;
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

export async function ensureFormatsWasmInitialized(): Promise<void> {
  if (wasmInitialized) {
    return;
  }

  const wasmBytes = await readRepoFile([
    'src',
    'wasm',
    'sutu-formats-wasm',
    'pkg',
    'sutu_formats_wasm_bg.wasm',
  ]);
  await init({ module_or_path: wasmBytes });
  wasmInitialized = true;
}
