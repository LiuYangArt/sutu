import type {
  BinaryPayload,
  LayerDataV2,
  LayerRasterPayload,
  ProjectDataV2,
} from '@/platform/formats/types';

/**
 * Content of a raster layer in a canvas snapshot:
 * - `bytes`: the layer has a PNG;
 * - `empty`: the layer is known to be fully transparent (Rust omits PNGs for those);
 * - `failed`: the pixels could not be read. Such a snapshot must never become a version.
 */
export type RasterLayerContent = 'bytes' | 'empty' | 'failed';

/** Where a raw snapshot came from decides what a raster layer without bytes means. */
export type SnapshotSource =
  /** Read back from the GPU canvas: missing bytes are a read failure. */
  | 'capture'
  /** Loaded from the workspace or a `.sutu` file: missing bytes mean an empty layer. */
  | 'stored';

export interface CanvasSnapshotLayer {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly visible: boolean;
  readonly locked: boolean;
  readonly opacity: number;
  readonly blendMode: string;
  readonly isBackground?: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
  /** Set for raster layers only. */
  readonly rasterContent?: Exclude<RasterLayerContent, 'failed'>;
  readonly layerPngBytes?: Uint8Array;
  readonly legacyImageDataBase64?: string;
}

/**
 * Immutable canvas content owned by the content registry. All binary data is `Uint8Array`.
 * Plain objects are frozen in dev builds; `Uint8Array` cannot be frozen, so nobody may
 * write into the byte arrays (ownership convention).
 */
export interface CanvasSnapshot {
  readonly width: number;
  readonly height: number;
  readonly dpi: number;
  readonly metadata?: Readonly<NonNullable<ProjectDataV2['metadata']>>;
  readonly layers: ReadonlyArray<CanvasSnapshotLayer>;
  readonly thumbnailPngBytes?: Uint8Array;
  readonly flattenedPngBytes?: Uint8Array;
  readonly legacyFlattenedImageBase64?: string;
  readonly legacyThumbnailBase64?: string;
  readonly benchmark?: Readonly<NonNullable<ProjectDataV2['benchmark']>>;
}

/** IPC payloads go through JSON: binary data must be `number[]`, never `Uint8Array`. */
export type IpcBinary = number[];

export interface IpcLayerData extends Omit<LayerDataV2, 'layerPngBytes' | 'rasterPayload'> {
  layerPngBytes?: IpcBinary;
  rasterPayload?: Omit<LayerRasterPayload, 'rgbaBytes'> & { rgbaBytes: IpcBinary };
}

export interface IpcProjectData extends Omit<
  ProjectDataV2,
  'layers' | 'thumbnailPngBytes' | 'flattenedPngBytes'
> {
  layers: IpcLayerData[];
  thumbnailPngBytes?: IpcBinary;
  flattenedPngBytes?: IpcBinary;
}

export class SnapshotContentError extends Error {
  readonly failedLayerIds: readonly string[];

  constructor(failedLayerIds: readonly string[]) {
    super(`[artboard] Canvas snapshot has unreadable raster layers: ${failedLayerIds.join(', ')}`);
    this.name = 'SnapshotContentError';
    this.failedLayerIds = failedLayerIds;
  }
}

function toBytes(value: BinaryPayload | undefined): Uint8Array | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return Uint8Array.from(value);
}

function isRasterLayer(layer: Pick<LayerDataV2, 'type'>): boolean {
  return layer.type === 'raster';
}

/** Classify a raw raster layer. Returns null for non-raster layers. */
export function classifyRasterLayer(
  layer: LayerDataV2,
  source: SnapshotSource
): RasterLayerContent | null {
  if (!isRasterLayer(layer)) return null;
  const bytes = toBytes(layer.layerPngBytes);
  if (bytes && bytes.length > 0) return 'bytes';
  if (layer.legacyImageDataBase64) return 'bytes';
  return source === 'stored' ? 'empty' : 'failed';
}

function freezeInDev<T extends object>(value: T): T {
  if (import.meta.env.DEV) Object.freeze(value);
  return value;
}

function normalizeLayer(
  layer: LayerDataV2,
  content: RasterLayerContent | null
): CanvasSnapshotLayer {
  const bytes = toBytes(layer.layerPngBytes);
  return freezeInDev({
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible,
    locked: layer.locked,
    opacity: layer.opacity,
    blendMode: layer.blendMode,
    isBackground: layer.isBackground,
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
    ...(content === 'bytes' || content === 'empty' ? { rasterContent: content } : {}),
    ...(bytes && bytes.length > 0 ? { layerPngBytes: bytes } : {}),
    ...(layer.legacyImageDataBase64 ? { legacyImageDataBase64: layer.legacyImageDataBase64 } : {}),
  });
}

/**
 * Convert a raw project snapshot into an immutable {@link CanvasSnapshot}.
 * Throws {@link SnapshotContentError} when a raster layer cannot be accounted for.
 * Byte arrays already given as `Uint8Array` are taken over, not copied.
 */
export function normalizeSnapshot(raw: ProjectDataV2, source: SnapshotSource): CanvasSnapshot {
  const contents = raw.layers.map((layer) => classifyRasterLayer(layer, source));
  const failedLayerIds = raw.layers
    .filter((_, index) => contents[index] === 'failed')
    .map((layer) => layer.id);
  if (failedLayerIds.length > 0) throw new SnapshotContentError(failedLayerIds);

  return freezeInDev({
    width: raw.width,
    height: raw.height,
    dpi: raw.dpi,
    ...(raw.metadata ? { metadata: freezeInDev({ ...raw.metadata }) } : {}),
    layers: freezeInDev(
      raw.layers.map((layer, index) => normalizeLayer(layer, contents[index] ?? null))
    ),
    ...(raw.thumbnailPngBytes ? { thumbnailPngBytes: toBytes(raw.thumbnailPngBytes) } : {}),
    ...(raw.flattenedPngBytes ? { flattenedPngBytes: toBytes(raw.flattenedPngBytes) } : {}),
    ...(raw.legacyFlattenedImageBase64
      ? { legacyFlattenedImageBase64: raw.legacyFlattenedImageBase64 }
      : {}),
    ...(raw.legacyThumbnailBase64 ? { legacyThumbnailBase64: raw.legacyThumbnailBase64 } : {}),
    ...(raw.benchmark ? { benchmark: freezeInDev({ ...raw.benchmark }) } : {}),
  });
}

/**
 * View a snapshot as `ProjectDataV2` for code that reads project data (mounting, previews,
 * IndexedDB). No bytes are copied; callers must not mutate the result.
 */
export function toProjectData(snapshot: CanvasSnapshot): ProjectDataV2 {
  return {
    width: snapshot.width,
    height: snapshot.height,
    dpi: snapshot.dpi,
    metadata: snapshot.metadata ? { ...snapshot.metadata } : undefined,
    layers: snapshot.layers.map((layer) => ({
      id: layer.id,
      name: layer.name,
      type: layer.type,
      visible: layer.visible,
      locked: layer.locked,
      opacity: layer.opacity,
      blendMode: layer.blendMode,
      isBackground: layer.isBackground,
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
      layerPngBytes: layer.layerPngBytes,
      legacyImageDataBase64: layer.legacyImageDataBase64,
    })),
    thumbnailPngBytes: snapshot.thumbnailPngBytes,
    flattenedPngBytes: snapshot.flattenedPngBytes,
    legacyFlattenedImageBase64: snapshot.legacyFlattenedImageBase64,
    legacyThumbnailBase64: snapshot.legacyThumbnailBase64,
    benchmark: snapshot.benchmark ? { ...snapshot.benchmark } : undefined,
  };
}

function toIpcBinary(value: BinaryPayload | undefined): IpcBinary | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value;
  return Array.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
}

/** Convert project data for a Tauri `invoke` call (JSON): every byte array becomes `number[]`. */
export function toIpcProjectData(snapshot: CanvasSnapshot | ProjectDataV2): IpcProjectData {
  return {
    width: snapshot.width,
    height: snapshot.height,
    dpi: snapshot.dpi,
    metadata: snapshot.metadata ? { ...snapshot.metadata } : undefined,
    layers: snapshot.layers.map((layer) => {
      const rasterPayload = 'rasterPayload' in layer ? layer.rasterPayload : undefined;
      return {
        id: layer.id,
        name: layer.name,
        type: layer.type,
        visible: layer.visible,
        locked: layer.locked,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        isBackground: layer.isBackground,
        offsetX: layer.offsetX,
        offsetY: layer.offsetY,
        layerPngBytes: toIpcBinary(layer.layerPngBytes),
        legacyImageDataBase64: layer.legacyImageDataBase64,
        ...(rasterPayload
          ? {
              rasterPayload: {
                ...rasterPayload,
                rgbaBytes: toIpcBinary(rasterPayload.rgbaBytes) ?? [],
              },
            }
          : {}),
      };
    }),
    thumbnailPngBytes: toIpcBinary(snapshot.thumbnailPngBytes),
    flattenedPngBytes: toIpcBinary(snapshot.flattenedPngBytes),
    legacyFlattenedImageBase64: snapshot.legacyFlattenedImageBase64,
    legacyThumbnailBase64: snapshot.legacyThumbnailBase64,
    benchmark: snapshot.benchmark ? { ...snapshot.benchmark } : undefined,
  };
}
