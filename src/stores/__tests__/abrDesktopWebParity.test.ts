// @vitest-environment node

declare const process: {
  env: Record<string, string | undefined>;
};

import { beforeAll, describe, expect, it } from 'vitest';
import { coerceBrushLibrarySnapshot, type BrushLibrarySnapshot } from '@/stores/brushLibraryShared';
import { import_abr_to_library_from_bytes } from '@/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm';
import {
  ensureAbrWasmInitialized,
  hasRepoPath,
  readRepoFile,
  resolveRepoPath,
  runCargoBin,
} from './abrNodeTestUtils';

const hasFrontendDist = await hasRepoPath('dist');
const skippedForMissingDist =
  process.env.SKIP_DESKTOP_WEB_PARITY !== '1' &&
  !hasFrontendDist &&
  process.env.FORCE_DESKTOP_WEB_PARITY !== '1';
if (skippedForMissingDist) {
  console.warn(
    '[abrDesktopWebParity] Skipping desktop/web parity test because dist/ is missing (required by tauri::generate_context!()); build dist/ or set FORCE_DESKTOP_WEB_PARITY=1 to force.'
  );
}
const shouldSkipDesktopWebParity =
  process.env.SKIP_DESKTOP_WEB_PARITY === '1' || skippedForMissingDist;

const describeDesktopWebParity = shouldSkipDesktopWebParity ? describe.skip : describe;

interface RawLibraryImportResult {
  snapshot: unknown;
}

interface BrushLibraryParitySnapshot {
  groups: Array<{
    name: string;
    presetIds: string[];
  }>;
  presets: Array<{
    id: string;
    name: string;
    sourceUuid: string | null;
    tipId: string | null;
    group: string | null;
    hasTexture: boolean;
    contentHash: string;
    dualBrushId: string | null;
    dualBrushName: string | null;
  }>;
  tips: Array<{
    id: string;
    name: string;
    sourceUuid: string | null;
    hasTexture: boolean;
    contentHash: string;
  }>;
}

function toParitySnapshot(snapshot: BrushLibrarySnapshot): BrushLibraryParitySnapshot {
  return {
    groups: snapshot.groups.map((group) => ({
      name: group.name,
      presetIds: [...group.presetIds],
    })),
    presets: snapshot.presets.map((preset) => ({
      id: preset.id,
      name: preset.name,
      sourceUuid: preset.sourceUuid ?? null,
      tipId: preset.tipId ?? null,
      group: preset.group ?? null,
      hasTexture: preset.hasTexture,
      contentHash: preset.contentHash,
      dualBrushId: preset.dualBrushSettings?.brushId ?? null,
      dualBrushName: preset.dualBrushSettings?.brushName ?? null,
    })),
    tips: snapshot.tips.map((tip) => ({
      id: tip.id,
      name: tip.name,
      sourceUuid: tip.sourceUuid ?? null,
      hasTexture: tip.hasTexture,
      contentHash: tip.contentHash,
    })),
  };
}

async function loadDesktopParitySnapshot(): Promise<BrushLibraryParitySnapshot> {
  const abrPath = await resolveRepoPath('abr', 'liuyang_paintbrushes.abr');
  const parity = JSON.parse(
    await runCargoBin('abr_library_snapshot_dump', [abrPath])
  ) as BrushLibraryParitySnapshot;
  if (
    !Array.isArray(parity.groups) ||
    !Array.isArray(parity.presets) ||
    !Array.isArray(parity.tips)
  ) {
    throw new Error('Desktop snapshot dump returned an invalid parity snapshot');
  }
  return parity;
}

beforeAll(async () => {
  await ensureAbrWasmInitialized();
});

describeDesktopWebParity('abr desktop/web parity', () => {
  // This integration test can compile a Rust binary. Match scripts/v2/abr-parity.mjs.
  it('matches desktop canonical snapshot for liuyang_paintbrushes.abr', async () => {
    const bytes = new Uint8Array(await readRepoFile(['abr', 'liuyang_paintbrushes.abr']));
    const webResult = import_abr_to_library_from_bytes(
      bytes,
      { presets: [], tips: [], groups: [] },
      'liuyang_paintbrushes.abr',
      null
    ) as RawLibraryImportResult;
    const webSnapshot = coerceBrushLibrarySnapshot(webResult.snapshot);
    if (!webSnapshot) {
      throw new Error('Web ABR import returned an invalid brush library snapshot');
    }

    const desktopSnapshot = await loadDesktopParitySnapshot();

    expect(toParitySnapshot(webSnapshot)).toEqual(desktopSnapshot);
  }, 900_000);
});
