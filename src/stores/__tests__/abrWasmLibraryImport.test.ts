// @vitest-environment node

import { beforeAll, describe, expect, it } from 'vitest';
import { import_abr_to_library_from_bytes } from '@/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm';
import { ensureAbrWasmInitialized, readRepoFile } from './abrNodeTestUtils';

interface FlatLibraryImportResult {
  snapshot: {
    presets: Array<Record<string, unknown>>;
    tips: Array<Record<string, unknown>>;
  };
}

beforeAll(async () => {
  await ensureAbrWasmInitialized();
});

describe('abr wasm library import bridge', () => {
  it('returns flat preset and tip objects for liuyang_paintbrushes.abr', async () => {
    const bytes = new Uint8Array(await readRepoFile(['abr', 'liuyang_paintbrushes.abr']));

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
