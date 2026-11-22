import type { RasterTransportCodec, ProjectDataV2 } from '@/platform/formats/types';
import { toUint8Array } from '@/platform/formats/types';
import type {
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardRuntimeBoardState,
  SaveDesktopBoardRuntimeOptions,
} from '@/artboard/types';
import { bytesToBase64, dataUrlToBase64Payload, getBase64ByteLength } from '@/artboard/utils';
import { toIpcProjectData, type IpcProjectData } from '@/artboard/content/snapshotCodec';

export type SutuWriteMode = 'none' | 'dirty' | 'all';

export interface SutuPreviewPayload {
  mimeType: string;
  bytes?: number[];
  bytesBase64?: string;
  byteLength?: number;
}

export interface SutuDirtyTileRasterPayloadRequest {
  x: number;
  y: number;
  rgbaBytes?: number[];
  rgbaBase64?: string;
  rgbaByteLength?: number;
  rgbaCodec?: RasterTransportCodec;
}

export type SutuDirtyTilePayloadRequestSnapshot = Record<
  string,
  SutuDirtyTileRasterPayloadRequest[]
>;

export interface SutuBoardSaveRequestV2 {
  path: string;
  board: ArtboardRuntimeBoardState['board'];
  previews?: Record<string, SutuPreviewPayload>;
  /** JSON IPC: byte arrays must be `number[]` (a `Uint8Array` would serialize as an object). */
  managedSnapshots?: Record<string, IpcProjectData>;
  dirtyTilesByItem?: Record<string, ArtboardManagedDirtyTileSnapshot>;
  dirtyTilePayloadsByItem?: Record<string, SutuDirtyTilePayloadRequestSnapshot>;
  sessionId: string | null;
  managedSnapshotWriteMode: SutuWriteMode;
  previewWriteMode: SutuWriteMode;
  dirtyItemIds: string[];
  dirtyPreviewItemIds: string[];
}

export type SutuBoardSaveRequestPayload = SutuBoardSaveRequestV2;

export interface SutuSavePayloadBenchmark {
  totalMs: number;
  previewDecodeMs: number;
  previewCount: number;
  decodedPreviewCount: number;
  decodedPreviewBytes: number;
  managedSnapshotCount: number;
  managedLayerCount: number;
  managedLayerBytes: number;
  thumbnailBytes: number;
  flattenedBytes: number;
  dirtyTilePayloadItemCount: number;
  dirtyTilePayloadLayerCount: number;
  dirtyTilePayloadCount: number;
  dirtyTilePayloadBytes: number;
  requestJsonBytes: number;
}

function collectManagedSnapshotByteStats(
  managedSnapshots: Record<string, ProjectDataV2>
): Pick<
  SutuSavePayloadBenchmark,
  | 'managedSnapshotCount'
  | 'managedLayerCount'
  | 'managedLayerBytes'
  | 'thumbnailBytes'
  | 'flattenedBytes'
> {
  let managedLayerCount = 0;
  let managedLayerBytes = 0;
  let thumbnailBytes = 0;
  let flattenedBytes = 0;

  for (const snapshot of Object.values(managedSnapshots)) {
    managedLayerCount += snapshot.layers.length;
    for (const layer of snapshot.layers) {
      managedLayerBytes += toUint8Array(layer.layerPngBytes)?.length ?? 0;
    }
    thumbnailBytes += toUint8Array(snapshot.thumbnailPngBytes)?.length ?? 0;
    flattenedBytes += toUint8Array(snapshot.flattenedPngBytes)?.length ?? 0;
  }

  return {
    managedSnapshotCount: Object.keys(managedSnapshots).length,
    managedLayerCount,
    managedLayerBytes,
    thumbnailBytes,
    flattenedBytes,
  };
}

function resolveDirtyTilePayloadByteLength(
  tilePayload: ArtboardManagedDirtyTilePayloadSnapshot[string][number]
): number {
  if (
    typeof tilePayload.rgbaByteLength === 'number' &&
    Number.isFinite(tilePayload.rgbaByteLength)
  ) {
    return tilePayload.rgbaByteLength;
  }
  if (tilePayload.rgbaBytes) {
    return tilePayload.rgbaBytes.length;
  }
  if (tilePayload.rgbaBase64) {
    return getBase64ByteLength(tilePayload.rgbaBase64);
  }
  return 0;
}

function collectDirtyTilePayloadStats(
  payloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>
): Pick<
  SutuSavePayloadBenchmark,
  | 'dirtyTilePayloadItemCount'
  | 'dirtyTilePayloadLayerCount'
  | 'dirtyTilePayloadCount'
  | 'dirtyTilePayloadBytes'
> {
  let dirtyTilePayloadLayerCount = 0;
  let dirtyTilePayloadCount = 0;
  let dirtyTilePayloadBytes = 0;

  for (const layerPayloads of Object.values(payloadsByItem)) {
    dirtyTilePayloadLayerCount += Object.keys(layerPayloads).length;
    for (const tilePayloads of Object.values(layerPayloads)) {
      dirtyTilePayloadCount += tilePayloads.length;
      for (const tilePayload of tilePayloads) {
        dirtyTilePayloadBytes += resolveDirtyTilePayloadByteLength(tilePayload);
      }
    }
  }

  return {
    dirtyTilePayloadItemCount: Object.keys(payloadsByItem).length,
    dirtyTilePayloadLayerCount,
    dirtyTilePayloadCount,
    dirtyTilePayloadBytes,
  };
}

function buildSutuPreviewPayloads(
  previews: ArtboardRuntimeBoardState['previews']
): Pick<
  SutuSavePayloadBenchmark,
  'previewDecodeMs' | 'previewCount' | 'decodedPreviewCount' | 'decodedPreviewBytes'
> & { payloads: Record<string, SutuPreviewPayload> } {
  const startMs = performance.now();
  const payloads: Record<string, SutuPreviewPayload> = {};
  let decodedPreviewCount = 0;
  let decodedPreviewBytes = 0;

  for (const [itemId, entry] of Object.entries(previews)) {
    const encoded = dataUrlToBase64Payload(entry.dataUrl);
    if (!encoded) {
      continue;
    }
    payloads[itemId] = {
      mimeType: encoded.mimeType,
      bytesBase64: encoded.base64,
      byteLength: encoded.byteLength,
    };
    decodedPreviewCount += 1;
    decodedPreviewBytes += encoded.byteLength;
  }

  return {
    payloads,
    previewDecodeMs: performance.now() - startMs,
    previewCount: Object.keys(previews).length,
    decodedPreviewCount,
    decodedPreviewBytes,
  };
}

function buildDirtyTilePayloadRequestSnapshot(
  payloadsByItem: Record<string, ArtboardManagedDirtyTilePayloadSnapshot> | undefined
): Record<string, SutuDirtyTilePayloadRequestSnapshot> | undefined {
  if (!payloadsByItem || Object.keys(payloadsByItem).length === 0) {
    return undefined;
  }

  const nextByItem: Record<string, SutuDirtyTilePayloadRequestSnapshot> = {};
  for (const [itemId, layerPayloads] of Object.entries(payloadsByItem)) {
    const nextLayers: SutuDirtyTilePayloadRequestSnapshot = {};
    for (const [layerId, payloads] of Object.entries(layerPayloads)) {
      const nextPayloads: SutuDirtyTileRasterPayloadRequest[] = [];
      for (const payload of payloads) {
        const rgbaBase64 =
          payload.rgbaBase64 ??
          (payload.rgbaBytes ? bytesToBase64(Uint8Array.from(payload.rgbaBytes)) : undefined);
        if (!rgbaBase64) {
          continue;
        }
        nextPayloads.push({
          x: payload.x,
          y: payload.y,
          rgbaBase64,
          rgbaByteLength: resolveDirtyTilePayloadByteLength(payload),
          rgbaCodec: payload.rgbaCodec,
        });
      }
      if (nextPayloads.length > 0) {
        nextLayers[layerId] = nextPayloads;
      }
    }
    if (Object.keys(nextLayers).length > 0) {
      nextByItem[itemId] = nextLayers;
    }
  }

  return Object.keys(nextByItem).length > 0 ? nextByItem : undefined;
}

function toOptionalRecord<T>(value: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!value || Object.keys(value).length === 0) {
    return undefined;
  }
  return value;
}

function pickRecord<T>(source: Record<string, T>, itemIds: Set<string>): Record<string, T> {
  if (itemIds.size === 0) {
    return {};
  }
  const next: Record<string, T> = {};
  for (const [itemId, value] of Object.entries(source)) {
    if (itemIds.has(itemId)) {
      next[itemId] = value;
    }
  }
  return next;
}

function resolveManagedSnapshotIds(options?: SaveDesktopBoardRuntimeOptions): Set<string> {
  return new Set([
    ...(options?.dirtyItemIds ?? []),
    ...Object.keys(options?.dirtyTilesByItem ?? {}),
    ...Object.keys(options?.dirtyTilePayloadsByItem ?? {}),
  ]);
}

const BASE64_JSON_EXPANSION_RATIO = 4 / 3;
const INLINE_NUMBER_ARRAY_JSON_BYTES_PER_BYTE = 4;
const REQUEST_JSON_METADATA_ESTIMATE_BYTES = 16 * 1024;

function estimateRequestJsonBytes(args: {
  previewPayloads: Pick<SutuSavePayloadBenchmark, 'decodedPreviewBytes'>;
  managedStats: Pick<
    SutuSavePayloadBenchmark,
    'managedLayerBytes' | 'thumbnailBytes' | 'flattenedBytes'
  >;
  dirtyTilePayloadStats: Pick<SutuSavePayloadBenchmark, 'dirtyTilePayloadBytes'>;
}): number {
  const previewBase64Bytes = Math.ceil(
    args.previewPayloads.decodedPreviewBytes * BASE64_JSON_EXPANSION_RATIO
  );
  const managedInlineBytes =
    (args.managedStats.managedLayerBytes +
      args.managedStats.thumbnailBytes +
      args.managedStats.flattenedBytes) *
    INLINE_NUMBER_ARRAY_JSON_BYTES_PER_BYTE;

  return (
    previewBase64Bytes +
    managedInlineBytes +
    args.dirtyTilePayloadStats.dirtyTilePayloadBytes +
    REQUEST_JSON_METADATA_ESTIMATE_BYTES
  );
}

export function buildSutuBoardSaveRequest(args: {
  state: ArtboardRuntimeBoardState;
  targetPath: string;
  options?: SaveDesktopBoardRuntimeOptions;
}): {
  request: SutuBoardSaveRequestPayload;
  benchmark: SutuSavePayloadBenchmark;
} {
  const startMs = performance.now();
  const managedSnapshotWriteMode = (args.options?.managedSnapshotWriteMode ??
    'all') as SutuWriteMode;
  const previewWriteMode = (args.options?.previewWriteMode ?? 'all') as SutuWriteMode;
  const dirtyManagedIds = resolveManagedSnapshotIds(args.options);
  const dirtyPreviewIds = new Set(args.options?.dirtyPreviewItemIds ?? []);

  const managedSnapshotsForRequest =
    managedSnapshotWriteMode === 'none'
      ? {}
      : managedSnapshotWriteMode === 'dirty'
        ? pickRecord(args.state.managedSnapshots, dirtyManagedIds)
        : args.state.managedSnapshots;
  const previewsForRequest =
    previewWriteMode === 'none'
      ? {}
      : previewWriteMode === 'dirty'
        ? pickRecord(args.state.previews, dirtyPreviewIds)
        : args.state.previews;

  const previewPayloads = buildSutuPreviewPayloads(previewsForRequest);
  const managedStats = collectManagedSnapshotByteStats(managedSnapshotsForRequest);
  const dirtyTilePayloadStats = collectDirtyTilePayloadStats(
    args.options?.dirtyTilePayloadsByItem ?? {}
  );
  const dirtyTilePayloadsByItem = buildDirtyTilePayloadRequestSnapshot(
    args.options?.dirtyTilePayloadsByItem
  );

  const request: SutuBoardSaveRequestPayload = {
    path: args.targetPath,
    board: args.state.board,
    previews: toOptionalRecord(previewPayloads.payloads),
    managedSnapshots: toOptionalRecord(
      Object.fromEntries(
        Object.entries(managedSnapshotsForRequest).map(([itemId, snapshot]) => [
          itemId,
          toIpcProjectData(snapshot),
        ])
      )
    ),
    dirtyTilesByItem: toOptionalRecord(args.options?.dirtyTilesByItem),
    dirtyTilePayloadsByItem: toOptionalRecord(dirtyTilePayloadsByItem),
    sessionId: args.state.sutuSession?.sessionId ?? null,
    managedSnapshotWriteMode,
    previewWriteMode,
    dirtyItemIds: Array.from(dirtyManagedIds),
    dirtyPreviewItemIds: Array.from(dirtyPreviewIds),
  };
  const requestJsonBytes = estimateRequestJsonBytes({
    previewPayloads,
    managedStats,
    dirtyTilePayloadStats,
  });

  return {
    request,
    benchmark: {
      totalMs: performance.now() - startMs,
      previewDecodeMs: previewPayloads.previewDecodeMs,
      previewCount: previewPayloads.previewCount,
      decodedPreviewCount: previewPayloads.decodedPreviewCount,
      decodedPreviewBytes: previewPayloads.decodedPreviewBytes,
      managedSnapshotCount: managedStats.managedSnapshotCount,
      managedLayerCount: managedStats.managedLayerCount,
      managedLayerBytes: managedStats.managedLayerBytes,
      thumbnailBytes: managedStats.thumbnailBytes,
      flattenedBytes: managedStats.flattenedBytes,
      dirtyTilePayloadItemCount: dirtyTilePayloadStats.dirtyTilePayloadItemCount,
      dirtyTilePayloadLayerCount: dirtyTilePayloadStats.dirtyTilePayloadLayerCount,
      dirtyTilePayloadCount: dirtyTilePayloadStats.dirtyTilePayloadCount,
      dirtyTilePayloadBytes: dirtyTilePayloadStats.dirtyTilePayloadBytes,
      // Estimated from component payload sizes to avoid stringifying the full save request.
      requestJsonBytes,
    },
  };
}
