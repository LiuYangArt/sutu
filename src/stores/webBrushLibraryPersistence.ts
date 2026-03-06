import { BaseDirectory, exists, readTextFile, writeTextFile } from '@/platform/adapter';
import type { BrushPreset, PatternInfo } from '@/components/BrushPanel/types';
import { getCachedBrushTexture, registerBrushTextureGray } from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';

const WEB_BRUSH_LIBRARY_FILE = 'web-brush-library.json';
const WEB_BRUSH_LIBRARY_VERSION = 1;

interface PersistedBrushTipTexture {
  id: string;
  width: number;
  height: number;
  grayBytes: number[];
}

interface PersistedPatternPayload {
  id: string;
  name: string;
  width: number;
  height: number;
  mode: string;
  rgbaBytes: number[];
}

export interface PersistedBrushTipResource extends BrushPreset {
  source: string;
  contentHash: string;
}

export interface PersistedBrushLibraryPreset extends BrushPreset {
  tipId: string | null;
  group: string | null;
  source: string;
  contentHash: string;
}

export interface PersistedBrushLibraryGroup {
  name: string;
  presetIds: string[];
}

export interface PersistedBrushLibrarySnapshot {
  presets: PersistedBrushLibraryPreset[];
  tips: PersistedBrushTipResource[];
  groups: PersistedBrushLibraryGroup[];
}

interface PersistedWebBrushLibraryPayload {
  version: number;
  snapshot: PersistedBrushLibrarySnapshot;
  patterns: PatternInfo[];
  tipTextures: PersistedBrushTipTexture[];
  patternPayloads: PersistedPatternPayload[];
}

export interface LoadedWebBrushLibraryState {
  snapshot: PersistedBrushLibrarySnapshot;
  patterns: PatternInfo[];
}

function imageDataToGrayBytes(imageData: ImageData): number[] {
  const gray = new Array<number>(imageData.width * imageData.height);
  for (let pixelIndex = 0; pixelIndex < gray.length; pixelIndex += 1) {
    gray[pixelIndex] = imageData.data[pixelIndex * 4] ?? 0;
  }
  return gray;
}

function collectTextureRefs(snapshot: PersistedBrushLibrarySnapshot): PersistedBrushTipTexture[] {
  const textureMap = new Map<string, PersistedBrushTipTexture>();

  const registerTextureRef = (id: string | null | undefined, width: number, height: number) => {
    if (!id || width <= 0 || height <= 0 || textureMap.has(id)) {
      return;
    }
    const cached = getCachedBrushTexture(id);
    if (!cached) {
      throw new Error(`Missing cached brush texture for persisted tip "${id}"`);
    }
    textureMap.set(id, {
      id,
      width,
      height,
      grayBytes: imageDataToGrayBytes(cached),
    });
  };

  for (const tip of snapshot.tips) {
    registerTextureRef(tip.id, tip.textureWidth ?? 0, tip.textureHeight ?? 0);
  }

  for (const preset of snapshot.presets) {
    if (!preset.hasTexture) {
      continue;
    }
    registerTextureRef(
      preset.tipId ?? preset.id,
      preset.textureWidth ?? 0,
      preset.textureHeight ?? 0
    );
  }

  return [...textureMap.values()];
}

function collectPatternPayloads(patterns: PatternInfo[]): PersistedPatternPayload[] {
  return patterns.map((pattern) => {
    const data = patternManager.getPattern(pattern.id);
    if (!data) {
      throw new Error(`Missing cached pattern payload for "${pattern.id}"`);
    }
    return {
      id: pattern.id,
      name: pattern.name,
      width: pattern.width,
      height: pattern.height,
      mode: pattern.mode,
      rgbaBytes: Array.from(data.data),
    };
  });
}

export async function persistWebBrushLibraryState(
  snapshot: PersistedBrushLibrarySnapshot,
  patterns: PatternInfo[]
): Promise<void> {
  const payload: PersistedWebBrushLibraryPayload = {
    version: WEB_BRUSH_LIBRARY_VERSION,
    snapshot,
    patterns,
    tipTextures: collectTextureRefs(snapshot),
    patternPayloads: collectPatternPayloads(patterns),
  };

  await writeTextFile(WEB_BRUSH_LIBRARY_FILE, JSON.stringify(payload), {
    baseDir: BaseDirectory.AppConfig,
  });
}

export async function loadPersistedWebBrushLibraryState(): Promise<LoadedWebBrushLibraryState | null> {
  const hasPersisted = await exists(WEB_BRUSH_LIBRARY_FILE, {
    baseDir: BaseDirectory.AppConfig,
  });
  if (!hasPersisted) {
    return null;
  }

  const raw = await readTextFile(WEB_BRUSH_LIBRARY_FILE, {
    baseDir: BaseDirectory.AppConfig,
  });
  const parsed = JSON.parse(raw) as Partial<PersistedWebBrushLibraryPayload>;

  if (
    parsed.version !== WEB_BRUSH_LIBRARY_VERSION ||
    !parsed.snapshot ||
    !Array.isArray(parsed.snapshot.presets) ||
    !Array.isArray(parsed.snapshot.tips) ||
    !Array.isArray(parsed.snapshot.groups)
  ) {
    return null;
  }

  for (const texture of parsed.tipTextures ?? []) {
    registerBrushTextureGray(texture.id, texture.width, texture.height, texture.grayBytes);
  }

  for (const pattern of parsed.patternPayloads ?? []) {
    patternManager.registerPattern({
      id: pattern.id,
      width: pattern.width,
      height: pattern.height,
      data: Uint8Array.from(pattern.rgbaBytes),
    });
  }

  return {
    snapshot: parsed.snapshot,
    patterns: Array.isArray(parsed.patterns) ? parsed.patterns : [],
  };
}

export async function clearPersistedWebBrushLibraryState(): Promise<void> {
  await writeTextFile(WEB_BRUSH_LIBRARY_FILE, JSON.stringify({ version: 0 }), {
    baseDir: BaseDirectory.AppConfig,
  });
}
