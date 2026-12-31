import type { Layer, FileFormat } from './document';
import type {
  BinaryPayload,
  LayerDataV2,
  LayerImageLoadPayload,
  ProjectFormat,
} from '@/platform/formats/types';
import type { WebCanvasDraftRepositoryErrorCode } from './webCanvasDraftPersistence';

export function detectFileFormatFromPath(path: string): FileFormat | null {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith('.psd')) return 'psd';
  if (lowerPath.endsWith('.ora')) return 'ora';
  return null;
}

export function toProjectFormatHint(format: FileFormat | null | undefined): ProjectFormat | null {
  if (format === 'ora' || format === 'psd') {
    return format;
  }
  return null;
}

export function getDisplayNameFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const normalized = path.replace(/\\/g, '/').trim();
  if (!normalized) return null;
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

export function resolveWebDraftFormatHint(
  filePath: string | null,
  fileFormat: FileFormat | null
): ProjectFormat | null {
  if (fileFormat) {
    return toProjectFormatHint(fileFormat);
  }
  if (!filePath) {
    return null;
  }
  return toProjectFormatHint(detectFileFormatFromPath(filePath));
}

export function projectFormatHintToFileFormat(
  format: ProjectFormat | null | undefined
): FileFormat | null {
  if (format === 'ora' || format === 'psd') {
    return format;
  }
  return null;
}

export function getWebDraftSaveIssueMessageKey(code: WebCanvasDraftRepositoryErrorCode): string {
  if (code === 'quota-exceeded') {
    return 'fileStore.webDraft.toast.saveQuotaExceeded';
  }
  return 'fileStore.webDraft.toast.saveFailed';
}

export function getWebDraftRestoreIssueMessageKey(code: WebCanvasDraftRepositoryErrorCode): string {
  if (code === 'origin-mismatch') {
    return 'fileStore.webDraft.toast.originMismatch';
  }
  if (code === 'corrupt-data') {
    return 'fileStore.webDraft.toast.corruptData';
  }
  if (code === 'quota-exceeded') {
    return 'fileStore.webDraft.toast.saveQuotaExceeded';
  }
  return 'fileStore.webDraft.toast.restoreFailed';
}

export function resolveSaveTarget(path: string): { path: string; format: FileFormat } {
  const detectedFormat = detectFileFormatFromPath(path);
  if (detectedFormat) {
    return { path, format: detectedFormat };
  }
  return { path: `${path}.psd`, format: 'psd' };
}

export function normalizeImageDataToDataUrl(imageData?: string): string | undefined {
  if (!imageData) return undefined;
  if (imageData.startsWith('data:')) return imageData;
  return `data:image/png;base64,${imageData}`;
}

export function normalizeOpenPathOptions(options?: {
  asUntitled?: boolean;
  rememberAsLastSaved?: boolean;
  clearUnsavedTemp?: boolean;
  suppressErrorLog?: boolean;
  trackRecent?: boolean;
  markDocumentDirty?: boolean;
  filePathOverride?: string | null;
  fileFormatOverride?: FileFormat | null;
}): {
  asUntitled: boolean;
  rememberAsLastSaved: boolean;
  clearUnsavedTemp: boolean;
  suppressErrorLog: boolean;
  trackRecent: boolean;
  markDocumentDirty: boolean;
  filePathOverride?: string | null;
  fileFormatOverride?: FileFormat | null;
} {
  return {
    asUntitled: false,
    rememberAsLastSaved: false,
    clearUnsavedTemp: false,
    suppressErrorLog: false,
    trackRecent: true,
    markDocumentDirty: false,
    ...options,
  };
}

export function hasSamePathOrder(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}

export function layerToLayerDataV2(layer: Layer, layerPngBytes?: BinaryPayload): LayerDataV2 {
  return {
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible,
    locked: layer.locked,
    opacity: layer.opacity / 100,
    blendMode: layer.blendMode,
    isBackground: layer.isBackground,
    offsetX: 0,
    offsetY: 0,
    layerPngBytes,
  };
}

export function layerDataV2ToLayer(data: LayerDataV2): Layer {
  return {
    id: data.id,
    name: data.name,
    type: data.type as 'raster' | 'group' | 'adjustment',
    visible: data.visible,
    locked: data.locked,
    opacity: Math.round(data.opacity * 100),
    blendMode: data.blendMode as Layer['blendMode'],
    isBackground: data.isBackground,
    thumbnail: normalizeImageDataToDataUrl(data.legacyImageDataBase64),
  };
}

export function layerV2ToLoadImagePayload(layer: LayerDataV2): LayerImageLoadPayload {
  if (layer.rasterPayload) {
    return {
      id: layer.id,
      rgbaBytes: layer.rasterPayload.rgbaBytes,
      rgbaWidth: layer.rasterPayload.rgbaWidth,
      rgbaHeight: layer.rasterPayload.rgbaHeight,
      rgbaCodec: layer.rasterPayload.rgbaCodec,
      offsetX: layer.rasterPayload.offsetX,
      offsetY: layer.rasterPayload.offsetY,
    };
  }

  return {
    id: layer.id,
    imageData: normalizeImageDataToDataUrl(layer.legacyImageDataBase64),
    pngBytes: layer.layerPngBytes,
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
  };
}
function getBinaryPayloadLength(bytes: LayerDataV2['layerPngBytes']): number {
  if (!bytes) return 0;
  return bytes instanceof ArrayBuffer ? bytes.byteLength : bytes.length;
}

export function hasLayerImagePayload(layers: LayerDataV2[]): boolean {
  return layers.some(
    (layer) =>
      !!layer.legacyImageDataBase64 ||
      getBinaryPayloadLength(layer.layerPngBytes) > 0 ||
      getBinaryPayloadLength(layer.rasterPayload?.rgbaBytes) > 0
  );
}

export function ensureRequiredBytes(
  bytes: number[] | undefined,
  message: string
): asserts bytes is number[] {
  if (!bytes) {
    throw new Error(message);
  }
}

export function getReusableWebDraftRasterBytes(args: {
  forceRasterLayerExport?: boolean;
  bitmapRevision: number | null;
  cachedEntry?: {
    bitmapRevision: number;
    pngBytes: number[];
  };
}): number[] | null {
  const { forceRasterLayerExport, bitmapRevision, cachedEntry } = args;
  if (
    forceRasterLayerExport !== true &&
    bitmapRevision !== null &&
    cachedEntry &&
    cachedEntry.bitmapRevision === bitmapRevision &&
    cachedEntry.pngBytes.length > 0
  ) {
    return cachedEntry.pngBytes;
  }
  return null;
}

export interface OpenPathOptions {
  asUntitled?: boolean;
  rememberAsLastSaved?: boolean;
  clearUnsavedTemp?: boolean;
  suppressErrorLog?: boolean;
  trackRecent?: boolean;
  markDocumentDirty?: boolean;
  filePathOverride?: string | null;
  fileFormatOverride?: FileFormat | null;
}
export function resolveLoadedDocumentFilePath(
  filePath: string,
  options: OpenPathOptions
): string | null {
  if (options.filePathOverride !== undefined) {
    return options.filePathOverride;
  }
  if (options.asUntitled) {
    return null;
  }
  return filePath;
}

export function resolveLoadedDocumentFileFormat(
  filePath: string,
  options: OpenPathOptions
): FileFormat | null {
  if (options.fileFormatOverride !== undefined) {
    return options.fileFormatOverride;
  }
  if (options.asUntitled) {
    return null;
  }
  return detectFileFormatFromPath(filePath) ?? 'ora';
}
