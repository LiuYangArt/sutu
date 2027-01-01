export type ProjectFormat = 'ora' | 'psd';
export type DocumentKind = 'canvas' | 'skysphere';

export interface ProjectMetadataV2 {
  documentKind?: DocumentKind;
  sourceIccHex?: string;
}

export type BinaryPayload = Uint8Array | number[] | ArrayBuffer;
export type RasterTransportCodec = 'raw_rgba' | 'raw_rgba_lz4';

export interface BackendBenchmark {
  sessionId: string;
  filePath: string;
  format: string;
  fileReadMs: number;
  formatParseMs: number;
  decodeCacheMs: number;
  layerDecodeMs?: number;
  rasterEncodeMs?: number;
  rasterRawBytes?: number;
  rasterPayloadBytes?: number;
  totalMs: number;
  layerCount: number;
}

export interface LayerRasterPayload {
  rgbaBytes: BinaryPayload;
  rgbaWidth: number;
  rgbaHeight: number;
  rgbaCodec: RasterTransportCodec;
  offsetX: number;
  offsetY: number;
}

export interface LayerDataV2 {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  blendMode: string;
  isBackground?: boolean;
  offsetX: number;
  offsetY: number;
  rasterPayload?: LayerRasterPayload;
  layerPngBytes?: BinaryPayload;
  legacyImageDataBase64?: string;
}

export interface ProjectDataV2 {
  width: number;
  height: number;
  dpi: number;
  metadata?: ProjectMetadataV2;
  layers: LayerDataV2[];
  flattenedPngBytes?: BinaryPayload;
  thumbnailPngBytes?: BinaryPayload;
  legacyFlattenedImageBase64?: string;
  legacyThumbnailBase64?: string;
  benchmark?: BackendBenchmark;
}

export interface LayerImageLoadPayload {
  id: string;
  imageData?: string;
  pngBytes?: BinaryPayload;
  rgbaBytes?: BinaryPayload;
  rgbaWidth?: number;
  rgbaHeight?: number;
  rgbaCodec?: RasterTransportCodec;
  offsetX?: number;
  offsetY?: number;
}

export interface FormatWorkerError {
  code?: string;
  message: string;
}

export function toUint8Array(value?: BinaryPayload): Uint8Array | undefined {
  if (!value) return undefined;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return Uint8Array.from(value);
}
