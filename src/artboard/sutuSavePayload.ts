import { toUint8Array, type ProjectDataV2 } from '@/platform/formats/types';
import type {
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

export interface SutuBoardSaveRequestPayload {
  path: string;
  board: ArtboardRuntimeBoardState['board'];
  previews: Record<string, SutuPreviewPayload>;
  managedSnapshots: Record<string, ProjectDataV2>;
  dirtyTilesByItem: Record<string, ArtboardManagedDirtyTileSnapshot>;
  sessionId: string | null;
  managedSnapshotWriteMode: SutuWriteMode;
  previewWriteMode: SutuWriteMode;
  dirtyItemIds: string[];
  dirtyPreviewItemIds: string[];
}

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
}

function collectManagedSnapshotByteStats(
  managedSnapshots: Record<string, ProjectDataV2>
): Omit<
  SutuSavePayloadBenchmark,
  'totalMs' | 'previewDecodeMs' | 'previewCount' | 'decodedPreviewCount' | 'decodedPreviewBytes'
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

export function buildSutuBoardSaveRequest(args: {
  state: ArtboardRuntimeBoardState;
  targetPath: string;
  options?: SaveDesktopBoardRuntimeOptions;
}): {
  request: SutuBoardSaveRequestPayload;
  benchmark: SutuSavePayloadBenchmark;
} {
  const startMs = performance.now();
  const previewPayloads = buildSutuPreviewPayloads(args.state.previews);
  const managedStats = collectManagedSnapshotByteStats(args.state.managedSnapshots);

  return {
    request: {
      path: args.targetPath,
      board: args.state.board,
      previews: previewPayloads.payloads,
      managedSnapshots: args.state.managedSnapshots,
      dirtyTilesByItem: args.options?.dirtyTilesByItem ?? {},
      sessionId: args.state.sutuSession?.sessionId ?? null,
      managedSnapshotWriteMode: (args.options?.managedSnapshotWriteMode ?? 'all') as SutuWriteMode,
      previewWriteMode: (args.options?.previewWriteMode ?? 'all') as SutuWriteMode,
      dirtyItemIds: args.options?.dirtyItemIds ?? [],
      dirtyPreviewItemIds: args.options?.dirtyPreviewItemIds ?? [],
    },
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
    },
  };
}
