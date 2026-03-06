// @vitest-environment node

declare const process: {
  cwd(): string;
};

import { beforeAll, describe, expect, it } from 'vitest';
import init, { import_abr_to_library_from_bytes } from '@/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm';

let wasmInitialized = false;

interface FlatLibraryImportResult {
  snapshot: {
    presets: Array<Record<string, unknown>>;
    tips: Array<Record<string, unknown>>;
  };
}

interface NodeFsPromisesLike {
  readFile(path: string): Promise<Uint8Array>;
}

interface NodePathLike {
  resolve(...segments: string[]): string;
}

function importNodeModule<T>(specifier: string): Promise<T> {
  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    value: string
  ) => Promise<T>;
  return dynamicImport(specifier);
}

beforeAll(async () => {
  if (wasmInitialized) {
    return;
  }

  const fs = await importNodeModule<NodeFsPromisesLike>('node:fs/promises');
  const path = await importNodeModule<NodePathLike>('node:path');
  const wasmPath = path.resolve(process.cwd(), 'src/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm_bg.wasm');
  await init({ module_or_path: await fs.readFile(wasmPath) });
  wasmInitialized = true;
});

describe('abr wasm library import bridge', () => {
  it('returns flat preset and tip objects for liuyang_paintbrushes.abr', async () => {
    const fs = await importNodeModule<NodeFsPromisesLike>('node:fs/promises');
    const path = await importNodeModule<NodePathLike>('node:path');
    const abrPath = path.resolve(process.cwd(), 'abr/liuyang_paintbrushes.abr');
    const bytes = new Uint8Array(await fs.readFile(abrPath));

    const result = import_abr_to_library_from_bytes(
      bytes,
      { presets: [], tips: [], groups: [] },
      'liuyang_paintbrushes.abr',
      null
    ) as FlatLibraryImportResult;

    expect(result.snapshot.presets.length).toBeGreaterThan(0);
    expect(result.snapshot.tips.length).toBeGreaterThan(0);
    expect(Object.keys(result.snapshot.presets[0] ?? {})).toContain('id');
    expect(Object.keys(result.snapshot.presets[0] ?? {})).toContain('tipId');
    expect(Object.keys(result.snapshot.tips[0] ?? {})).toContain('id');
    expect(result.snapshot.presets[0]?.id).toEqual(expect.any(String));
    expect(result.snapshot.tips[0]?.id).toEqual(expect.any(String));
  });
});
