import { toUint8Array, type ProjectDataV2 } from '@/platform/formats/types';
import type {
  ArtboardManagedDirtyTilePayloadSnapshot,
  ArtboardManagedDirtyTileSnapshot,
  ArtboardRuntimeBoardState,
  SaveDesktopBoardRuntimeOptions,
} from '@/artboard/types';
import { dataUrlToBytes } from '@/artboard/utils';

export type SutuWriteMode = 'none' | 'dirty' | 'all';

export interface SutuPreviewPayload {
  mimeType: string;
  bytes: number[];
}

export interface SutuBoardSaveRequestV2 {
  path: string;
  board: ArtboardRuntimeBoardState['board'];
  previews?: Record<string, SutuPreviewPayload>;
  managedSnapshots?: Record<string, ProjectDataV2>;
  dirtyTilesByItem?: Record<string, ArtboardManagedDirtyTileSnapshot>;
  dirtyTilePayloadsByItem?: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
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
        dirtyTilePayloadBytes += tilePayload.rgbaBytes.length;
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
  let decodedPreviewCount = 0;
  let decodedPreviewBytes = 0;

  const entries = Object.entries(previews)
    .map(([itemId, entry]) => {
      const decoded = dataUrlToBytes(entry.dataUrl);
      if (!decoded) {
        return null;
      }
      decodedPreviewCount += 1;
      decodedPreviewBytes += decoded.bytes.length;
      return [
        itemId,
        {
          mimeType: decoded.mimeType,
          bytes: Array.from(decoded.bytes),
        },
      ] as const;
    })
    .filter((entry): entry is readonly [string, SutuPreviewPayload] => entry !== null);

  return {
    payloads: Object.fromEntries(entries),
    previewDecodeMs: performance.now() - startMs,
    previewCount: Object.keys(previews).length,
    decodedPreviewCount,
    decodedPreviewBytes,
  };
}

function toOptionalRecord<T extends object>(
  value: Record<string, T> | undefined
): Record<string, T> | undefined {
  if (!value || Object.keys(value).length === 0) {
    return undefined;
  }
  return value;
}

function pickRecord<T>(source: Record<string, T>, itemIds: Set<string>): Record<string, T> {
  if (itemIds.size === 0) {
    return {};
  }
  return Object.fromEntries(Object.entries(source).filter(([itemId]) => itemIds.has(itemId)));
}

function resolveManagedSnapshotIds(options?: SaveDesktopBoardRuntimeOptions): Set<string> {
  return new Set([
    ...(options?.dirtyItemIds ?? []),
    ...Object.keys(options?.dirtyTilesByItem ?? {}),
    ...Object.keys(options?.dirtyTilePayloadsByItem ?? {}),
  ]);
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
  const dirtyTilePayloadsByItem = toOptionalRecord(args.options?.dirtyTilePayloadsByItem);
  const dirtyTilePayloadStats = collectDirtyTilePayloadStats(dirtyTilePayloadsByItem ?? {});

  const request: SutuBoardSaveRequestPayload = {
    path: args.targetPath,
    board: args.state.board,
    previews: toOptionalRecord(previewPayloads.payloads),
    managedSnapshots: toOptionalRecord(managedSnapshotsForRequest),
    dirtyTilesByItem: toOptionalRecord(args.options?.dirtyTilesByItem),
    dirtyTilePayloadsByItem,
    sessionId: args.state.sutuSession?.sessionId ?? null,
    managedSnapshotWriteMode,
    previewWriteMode,
    dirtyItemIds: Array.from(dirtyManagedIds),
    dirtyPreviewItemIds: Array.from(dirtyPreviewIds),
  };
  const requestJsonBytes = new TextEncoder().encode(JSON.stringify(request)).length;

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
      requestJsonBytes,
    },
  };
}
