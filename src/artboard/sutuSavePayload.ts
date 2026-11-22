import type { ProjectDataV2 } from '@/platform/formats/types';
import { toUint8Array } from '@/platform/formats/types';
import type { ArtboardRuntimeBoardState, SaveDesktopBoardRuntimeOptions } from '@/artboard/types';
import { dataUrlToBase64Payload } from '@/artboard/utils';
import { toIpcProjectData, type IpcProjectData } from '@/artboard/content/snapshotCodec';

export type SutuWriteMode = 'none' | 'dirty' | 'all';

export interface SutuPreviewPayload {
  mimeType: string;
  bytes?: number[];
  bytesBase64?: string;
  byteLength?: number;
}

export interface SutuBoardSaveRequestV2 {
  path: string;
  board: ArtboardRuntimeBoardState['board'];
  previews?: Record<string, SutuPreviewPayload>;
  /** JSON IPC: byte arrays must be `number[]` (a `Uint8Array` would serialize as an object). */
  managedSnapshots?: Record<string, IpcProjectData>;
  sessionId: string | null;
  managedSnapshotWriteMode: SutuWriteMode;
  previewWriteMode: SutuWriteMode;
  dirtyItemIds: string[];
  dirtyPreviewItemIds: string[];
  /**
   * Every raster layer carries its full pixels, so Rust treats a raster layer without PNG
   * bytes as empty and drops that layer's older tile heads. Always true: the frontend
   * sends no dirty tiles, and registry snapshots never hold unreadable layers.
   */
  layerPixelsComplete: true;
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

const BASE64_JSON_EXPANSION_RATIO = 4 / 3;
const INLINE_NUMBER_ARRAY_JSON_BYTES_PER_BYTE = 4;
const REQUEST_JSON_METADATA_ESTIMATE_BYTES = 16 * 1024;

function estimateRequestJsonBytes(args: {
  previewPayloads: Pick<SutuSavePayloadBenchmark, 'decodedPreviewBytes'>;
  managedStats: Pick<
    SutuSavePayloadBenchmark,
    'managedLayerBytes' | 'thumbnailBytes' | 'flattenedBytes'
  >;
}): number {
  const previewBase64Bytes = Math.ceil(
    args.previewPayloads.decodedPreviewBytes * BASE64_JSON_EXPANSION_RATIO
  );
  const managedInlineBytes =
    (args.managedStats.managedLayerBytes +
      args.managedStats.thumbnailBytes +
      args.managedStats.flattenedBytes) *
    INLINE_NUMBER_ARRAY_JSON_BYTES_PER_BYTE;

  return previewBase64Bytes + managedInlineBytes + REQUEST_JSON_METADATA_ESTIMATE_BYTES;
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
  const dirtyManagedIds = new Set(args.options?.dirtyItemIds ?? []);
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
    sessionId: args.state.sutuSession?.sessionId ?? null,
    managedSnapshotWriteMode,
    previewWriteMode,
    dirtyItemIds: Array.from(dirtyManagedIds),
    dirtyPreviewItemIds: Array.from(dirtyPreviewIds),
    layerPixelsComplete: true,
  };
  const requestJsonBytes = estimateRequestJsonBytes({
    previewPayloads,
    managedStats,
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
      // Estimated from component payload sizes to avoid stringifying the full save request.
      requestJsonBytes,
    },
  };
}
