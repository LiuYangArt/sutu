import type { CanvasAnchor, FileFormat } from '@/stores/document';
import type { ProjectDataV2, RasterTransportCodec } from '@/platform/formats/types';

export type AppMode = 'canvas-edit' | 'artboard-browse' | 'artboard-inline-edit';

export type ArtboardRuntimeStorageKind = 'desktop-file' | 'web-managed';
export type ArtboardItemRuntimeKind = 'desktop-file' | 'web-managed' | 'web-imported-file';
export type ArtboardItemOwnership = 'managed' | 'external';

export interface ArtboardViewportState {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface ArtboardPreviewState {
  cacheKey: string;
  width: number;
  height: number;
  updatedAtMs: number;
  sourceVersion: string | null;
}

export interface ArtboardItemDocumentSize {
  width: number;
  height: number;
  dpi: number;
}

export interface ArtboardItemTransform {
  x: number;
  y: number;
  scale: number;
}

export interface ArtboardItemSource {
  ownership: ArtboardItemOwnership;
  runtime: ArtboardItemRuntimeKind;
  path?: string;
  webObjectId?: string;
  format: Extract<FileFormat, 'ora' | 'psd'>;
}

export interface ArtboardItemV1 {
  id: string;
  kind: 'canvas';
  name: string;
  source: ArtboardItemSource;
  documentSize: ArtboardItemDocumentSize;
  transform: ArtboardItemTransform;
  preview: ArtboardPreviewState;
}

export interface ArtboardDocumentV1 {
  version: 1;
  boardId: string;
  title: string;
  viewport: ArtboardViewportState;
  storageKind: ArtboardRuntimeStorageKind;
  managedCanvasRoot?: string;
  previewRoot?: string;
  items: ArtboardItemV1[];
  lastOpenedItemId: string | null;
  snapEnabled: boolean;
  gridEnabled: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ArtboardLinkedSessionState {
  boardId: string;
  boardPath: string | null;
  itemId: string;
  viewport: ArtboardViewportState;
  selectedItemId: string | null;
  storageKind: ArtboardRuntimeStorageKind;
  sourcePath: string | null;
  sourceWebObjectId: string | null;
  sourceFormat: Extract<FileFormat, 'ora' | 'psd'>;
  isBoardTempPath: boolean;
}

export interface ArtboardResizeSyncState {
  itemId: string;
  previousWidth: number;
  previousHeight: number;
  nextWidth: number;
  nextHeight: number;
  anchor: CanvasAnchor;
}

export interface PersistedArtboardLinkedSessionV1 {
  version: 1;
  boardId: string;
  boardPath: string | null;
  itemId: string;
  viewport: ArtboardViewportState;
  selectedItemId: string | null;
  storageKind: ArtboardRuntimeStorageKind;
  sourcePath: string | null;
  sourceWebObjectId: string | null;
  sourceFormat: Extract<FileFormat, 'ora' | 'psd'>;
  isBoardTempPath: boolean;
}

export interface PersistedArtboardSessionV1 {
  version: 1;
  recentDesktopBoardPath: string | null;
  recentWebBoardId: string | null;
  linkedSession: PersistedArtboardLinkedSessionV1 | null;
}

export interface ArtboardSutuSessionState {
  sessionId: string | null;
  accessMode: 'read-write' | 'read-only';
  conflictSessionIds: string[];
  crashedSessionIds: string[];
  hasRecoveryCandidate: boolean;
  activeCommitId?: string | null;
  recoveryCommitId?: string | null;
  heartbeatIntervalMs: number;
  staleTimeoutMs: number;
}

export type ArtboardItemSyncState = 'saving' | 'retrying' | 'unsynced';

export interface ArtboardItemSyncStatus {
  state: ArtboardItemSyncState;
  error: string | null;
  updatedAtMs: number;
}

export type ArtboardItemSyncStatusMap = Record<string, ArtboardItemSyncStatus>;

export interface ArtboardRuntimePreviewEntry {
  itemId: string;
  dataUrl: string;
}

export interface ArtboardRuntimeBoardState {
  board: ArtboardDocumentV1;
  boardPath: string | null;
  isBoardTempPath: boolean;
  previews: Record<string, ArtboardRuntimePreviewEntry>;
  managedSnapshots: Record<string, ProjectDataV2>;
  sutuSession: ArtboardSutuSessionState | null;
}

export interface ArtboardManagedDirtyTileCoord {
  x: number;
  y: number;
}

export type ArtboardManagedDirtyTileSnapshot = Record<string, ArtboardManagedDirtyTileCoord[]>;

export interface ArtboardManagedDirtyTileRasterPayload {
  x: number;
  y: number;
  rgbaBytes?: number[];
  rgbaBase64?: string;
  rgbaByteLength?: number;
  rgbaCodec?: RasterTransportCodec;
}

export type ArtboardManagedDirtyTilePayloadSnapshot = Record<
  string,
  ArtboardManagedDirtyTileRasterPayload[]
>;

export interface LoadDesktopBoardRuntimeOptions {
  hydrateManagedSnapshots?: boolean;
}

export type ArtboardCanvasEntryState =
  | 'idle'
  | 'persisting-board'
  | 'shell-ready'
  | 'hydrating-layers'
  | 'ready'
  | 'failed';

export type ArtboardReturnCommitState =
  | 'idle'
  | 'building-snapshot'
  | 'writing-project'
  | 'saving-board'
  | 'failed';

export type ArtboardDesktopSnapshotWriteMode = 'none' | 'dirty' | 'all';
export type ArtboardCheckpointReason = 'autosave' | 'manual-save-sync';

export interface SaveDesktopBoardRuntimeOptions {
  managedSnapshotWriteMode?: ArtboardDesktopSnapshotWriteMode;
  previewWriteMode?: ArtboardDesktopSnapshotWriteMode;
  dirtyItemIds?: string[];
  dirtyPreviewItemIds?: string[];
  dirtyTilesByItem?: Record<string, ArtboardManagedDirtyTileSnapshot>;
  dirtyTilePayloadsByItem?: Record<string, ArtboardManagedDirtyTilePayloadSnapshot>;
  checkpointReason?: ArtboardCheckpointReason;
  keepCheckpointCount?: number;
}

export interface ArtboardDesktopPathLayout {
  boardPath: string;
  boardDir: string;
  boardStem: string;
  managedRootRelative: string;
  previewRootRelative: string;
  managedCanvasDir: string;
  previewDir: string;
}
