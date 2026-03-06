import { t } from '@/i18n';
import { getRuntimeAdapterKind, invoke, open } from '@/platform/adapter';
import type { ImportAbrOptions, ImportAbrResult } from '@/components/BrushPanel/types';
import { coerceBrushLibrarySnapshot, type BrushLibrarySnapshot } from '@/stores/brushLibraryShared';
import { patternManager } from '@/utils/patternManager';
import { registerBrushTextureGray } from '@/utils/brushLoader';

export interface AbrImportWarning {
  code: string;
  messageKey: string;
  count: number;
}

export type AbrImportSource =
  | {
      kind: 'path';
      path: string;
    }
  | {
      kind: 'file';
      file: File;
    };

export interface AbrImportExecutionResult {
  runtime: 'web' | 'tauri';
  sourceLabel: string;
  result: ImportAbrResult;
  warnings: AbrImportWarning[];
}

interface WebTipTexturePayload {
  id: string;
  width: number;
  height: number;
  grayBytes: Uint8Array | number[];
}

interface WebPatternPayload {
  id: string;
  width: number;
  height: number;
  rgbaBytes: Uint8Array | number[];
}

interface WebImportAbrResult extends ImportAbrResult {
  tipTextures: WebTipTexturePayload[];
  patternPayloads: WebPatternPayload[];
  warnings?: AbrImportWarning[];
}

export interface WebBrushLibraryImportResult {
  importedPresetCount: number;
  skippedPresetCount: number;
  importedTipCount: number;
  skippedTipCount: number;
  snapshot: BrushLibrarySnapshot;
  patterns: ImportAbrResult['patterns'];
  tipTextures: WebTipTexturePayload[];
  patternPayloads: WebPatternPayload[];
  warnings?: AbrImportWarning[];
  benchmark: ImportAbrResult['benchmark'];
}

type AbrWasmModule = {
  default: (input?: unknown) => Promise<unknown>;
  import_abr_from_bytes: (data: Uint8Array, options: unknown) => unknown;
  import_abr_to_library_from_bytes: (
    data: Uint8Array,
    currentSnapshot: unknown,
    sourceLabel: string,
    options: unknown
  ) => unknown;
};

let abrWasmModulePromise: Promise<AbrWasmModule> | null = null;
const HIDDEN_WARNING_CODES = new Set<string>(['duplicate_brush_id']);

type BinaryPayload = Uint8Array | number[] | ArrayBuffer;

function toUint8Array(value: BinaryPayload): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return Uint8Array.from(value);
}

function buildComputedWarnings(result: ImportAbrResult): AbrImportWarning[] {
  const patternIds = new Set(result.patterns.map((pattern) => pattern.id));
  let unresolvedTexturePatternCount = 0;

  for (const preset of result.presets) {
    const patternId = preset.textureSettings?.patternId ?? null;
    if (!patternId) {
      continue;
    }
    if (!patternIds.has(patternId)) {
      unresolvedTexturePatternCount += 1;
    }
  }

  if (unresolvedTexturePatternCount === 0) {
    return [];
  }

  return [
    {
      code: 'unresolved_texture_link',
      messageKey: 'abrImport.warning.texturePatternUnresolved',
      count: unresolvedTexturePatternCount,
    },
  ];
}

function dedupeWarnings(warnings: AbrImportWarning[]): AbrImportWarning[] {
  const map = new Map<string, AbrImportWarning>();
  for (const warning of warnings) {
    const existing = map.get(warning.code);
    if (!existing) {
      map.set(warning.code, warning);
      continue;
    }
    map.set(warning.code, {
      ...warning,
      count: existing.count + warning.count,
    });
  }
  return [...map.values()];
}

function toImportAbrResult(rawResult: WebImportAbrResult): ImportAbrResult {
  return {
    presets: rawResult.presets,
    tips: rawResult.tips,
    patterns: rawResult.patterns,
    benchmark: rawResult.benchmark,
  };
}

function buildNormalizedWarnings(
  result: ImportAbrResult,
  warnings: AbrImportWarning[] = []
): AbrImportWarning[] {
  return dedupeWarnings([...warnings, ...buildComputedWarnings(result)]);
}

function registerWebPayloadAssets(rawResult: WebImportAbrResult): void {
  for (const texture of rawResult.tipTextures ?? []) {
    registerBrushTextureGray(
      texture.id,
      texture.width,
      texture.height,
      toUint8Array(texture.grayBytes)
    );
  }

  for (const payload of rawResult.patternPayloads ?? []) {
    try {
      patternManager.registerPattern({
        id: payload.id,
        width: payload.width,
        height: payload.height,
        data: toUint8Array(payload.rgbaBytes),
      });
    } catch (error) {
      console.warn('[ABR Import] Failed to register pattern payload:', error);
    }
  }
}

function registerWebBrushLibraryAssets(rawResult: WebBrushLibraryImportResult): void {
  for (const texture of rawResult.tipTextures ?? []) {
    registerBrushTextureGray(
      texture.id,
      texture.width,
      texture.height,
      toUint8Array(texture.grayBytes)
    );
  }

  for (const payload of rawResult.patternPayloads ?? []) {
    try {
      patternManager.registerPattern({
        id: payload.id,
        width: payload.width,
        height: payload.height,
        data: toUint8Array(payload.rgbaBytes),
      });
    } catch (error) {
      console.warn('[ABR Import] Failed to register brush library pattern payload:', error);
    }
  }
}

async function loadAbrWasmModule(): Promise<AbrWasmModule> {
  if (!abrWasmModulePromise) {
    abrWasmModulePromise = (async () => {
      const mod =
        (await import('@/wasm/sutu-abr-wasm/pkg/sutu_abr_wasm')) as unknown as AbrWasmModule;
      await mod.default();
      return mod;
    })();
  }
  return abrWasmModulePromise;
}

async function openWebAbrFiles(multiple: boolean): Promise<File[]> {
  if (typeof document === 'undefined') {
    return [];
  }

  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.abr';
    input.multiple = multiple;
    input.style.display = 'none';

    const cleanup = () => {
      input.remove();
    };

    input.addEventListener('change', () => {
      const files = input.files ? [...input.files] : [];
      cleanup();
      resolve(files);
    });

    document.body.appendChild(input);
    input.click();
  });
}

function normalizeTauriPaths(value: string | string[] | null): string[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  return [value];
}

export async function pickAbrImportSources(
  options: {
    multiple?: boolean;
  } = {}
): Promise<AbrImportSource[]> {
  const multiple = options.multiple ?? false;
  const runtime = getRuntimeAdapterKind();

  if (runtime === 'tauri') {
    const selected = await open({
      multiple,
      filters: [{ name: 'Photoshop Brushes', extensions: ['abr'] }],
    });
    return normalizeTauriPaths(selected).map((path) => ({
      kind: 'path',
      path,
    }));
  }

  const files = await openWebAbrFiles(multiple);
  return files.map((file) => ({
    kind: 'file',
    file,
  }));
}

export function getAbrImportSourceLabel(source: AbrImportSource): string {
  return source.kind === 'path' ? source.path : source.file.name;
}

function isVisibleWarning(warning: AbrImportWarning): boolean {
  return !HIDDEN_WARNING_CODES.has(warning.code);
}

export function formatAbrImportWarnings(warnings: AbrImportWarning[]): string[] {
  return warnings.filter(isVisibleWarning).map((warning) =>
    t(warning.messageKey, {
      count: warning.count,
    })
  );
}

export async function importAbrFromSource(
  source: AbrImportSource,
  options?: ImportAbrOptions
): Promise<AbrImportExecutionResult> {
  const sourceLabel = getAbrImportSourceLabel(source);

  if (source.kind === 'path') {
    const payload = options ? { path: source.path, options } : { path: source.path };
    const result = await invoke<ImportAbrResult>('import_abr_file', payload);
    const warnings = buildNormalizedWarnings(result);
    return {
      runtime: 'tauri',
      sourceLabel,
      result,
      warnings,
    };
  }

  const data = new Uint8Array(await source.file.arrayBuffer());
  const wasm = await loadAbrWasmModule();
  const rawResult = wasm.import_abr_from_bytes(data, options ?? null) as WebImportAbrResult;
  registerWebPayloadAssets(rawResult);

  const result = toImportAbrResult(rawResult);
  const warnings = buildNormalizedWarnings(result, rawResult.warnings ?? []);

  return {
    runtime: 'web',
    sourceLabel,
    result,
    warnings,
  };
}

export async function importAbrToBrushLibraryFromSource(
  source: Extract<AbrImportSource, { kind: 'file' }>,
  currentSnapshot: BrushLibrarySnapshot,
  options?: ImportAbrOptions
): Promise<WebBrushLibraryImportResult> {
  const data = new Uint8Array(await source.file.arrayBuffer());
  const wasm = await loadAbrWasmModule();
  const sourceLabel = getAbrImportSourceLabel(source);
  const normalizedCurrentSnapshot = coerceBrushLibrarySnapshot(currentSnapshot);
  if (!normalizedCurrentSnapshot) {
    throw new Error('Current web brush library snapshot is invalid');
  }
  const rawResult = wasm.import_abr_to_library_from_bytes(
    data,
    normalizedCurrentSnapshot,
    sourceLabel,
    options ?? null
  ) as WebBrushLibraryImportResult;
  const normalizedSnapshot = coerceBrushLibrarySnapshot(rawResult.snapshot);
  if (!normalizedSnapshot) {
    throw new Error('Web ABR import returned an invalid brush library snapshot');
  }
  rawResult.snapshot = normalizedSnapshot;

  registerWebBrushLibraryAssets(rawResult);
  rawResult.warnings = buildNormalizedWarnings(
    {
      presets: rawResult.snapshot.presets,
      tips: rawResult.snapshot.tips,
      patterns: rawResult.patterns,
      benchmark: rawResult.benchmark,
    },
    rawResult.warnings ?? []
  );
  return rawResult;
}
