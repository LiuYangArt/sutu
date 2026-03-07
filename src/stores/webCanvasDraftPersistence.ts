import type { ProjectDataV2, ProjectFormat } from '@/platform/formats/types';
import { toUint8Array } from '@/platform/formats/types';

const WEB_CANVAS_DRAFT_DB = 'sutu-web-canvas-drafts';
const WEB_CANVAS_DRAFT_VERSION = 1;
const META_STORE = 'meta';
const DRAFT_STORE = 'drafts';
const CURRENT_KEY = 'current';

export type WebCanvasDraftRepositoryErrorCode =
  | 'quota-exceeded'
  | 'open-failed'
  | 'origin-mismatch'
  | 'corrupt-data';

export type WebCanvasDraftRepositoryStage =
  | 'open-db'
  | 'read-meta'
  | 'read-draft'
  | 'write-transaction'
  | 'clear-transaction'
  | 'update-meta';

export interface WebCanvasDraftRepositoryIssue {
  code: WebCanvasDraftRepositoryErrorCode;
  stage: WebCanvasDraftRepositoryStage;
  message: string;
  currentOrigin: string;
  lastSavedOrigin: string | null;
}

export interface WebCanvasDraftStorageInfo {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
  persistRequested: boolean;
  persistGranted: boolean | null;
  currentOrigin: string;
  lastSavedOrigin: string | null;
}

export interface WebCanvasDraftMeta {
  schemaVersion: number;
  lastSavedOrigin: string;
  lastSavedAt: number | null;
  lastRestoredAt: number | null;
  persistRequested: boolean;
  persistGranted: boolean | null;
  lastSaveErrorCode: WebCanvasDraftRepositoryErrorCode | null;
}

export interface PersistedWebCanvasDraftRecord {
  id: 'current';
  snapshot: ProjectDataV2;
  sourceName: string | null;
  fileFormatHint: ProjectFormat | null;
  updatedAt: number;
  width: number;
  height: number;
  dpi: number;
  layerCount: number;
}

export type PersistWebCanvasDraftResult =
  | {
      ok: true;
      storageInfo: WebCanvasDraftStorageInfo;
      meta: WebCanvasDraftMeta;
    }
  | {
      ok: false;
      storageInfo: WebCanvasDraftStorageInfo;
      issue: WebCanvasDraftRepositoryIssue;
      meta: WebCanvasDraftMeta;
    };

export type LoadPersistedWebCanvasDraftResult =
  | {
      kind: 'success';
      draft: PersistedWebCanvasDraftRecord;
      storageInfo: WebCanvasDraftStorageInfo;
    }
  | {
      kind: 'empty';
      storageInfo: WebCanvasDraftStorageInfo;
      warning: WebCanvasDraftRepositoryIssue | null;
    }
  | {
      kind: 'origin-mismatch';
      storageInfo: WebCanvasDraftStorageInfo;
      issue: WebCanvasDraftRepositoryIssue;
    }
  | {
      kind: 'error';
      storageInfo: WebCanvasDraftStorageInfo;
      issue: WebCanvasDraftRepositoryIssue;
    };

interface PersistWebCanvasDraftInput {
  snapshot: ProjectDataV2;
  sourceName: string | null;
  fileFormatHint: ProjectFormat | null;
}

function getCurrentOrigin(): string {
  if (typeof window === 'undefined' || !window.location?.origin) {
    return 'unknown-origin';
  }
  return window.location.origin;
}

function defaultMeta(): WebCanvasDraftMeta {
  return {
    schemaVersion: WEB_CANVAS_DRAFT_VERSION,
    lastSavedOrigin: getCurrentOrigin(),
    lastSavedAt: null,
    lastRestoredAt: null,
    persistRequested: false,
    persistGranted: null,
    lastSaveErrorCode: null,
  };
}

function buildStorageInfo(
  estimate: { usage: number | null; quota: number | null; persisted: boolean | null },
  meta?: Partial<WebCanvasDraftMeta> | null
): WebCanvasDraftStorageInfo {
  return {
    usage: estimate.usage,
    quota: estimate.quota,
    persisted: estimate.persisted,
    persistRequested: meta?.persistRequested ?? false,
    persistGranted: meta?.persistGranted ?? null,
    currentOrigin: getCurrentOrigin(),
    lastSavedOrigin: meta?.lastSavedOrigin ?? null,
  };
}

function createIssue(
  code: WebCanvasDraftRepositoryErrorCode,
  stage: WebCanvasDraftRepositoryStage,
  message: string,
  meta?: Partial<WebCanvasDraftMeta> | null
): WebCanvasDraftRepositoryIssue {
  return {
    code,
    stage,
    message,
    currentOrigin: getCurrentOrigin(),
    lastSavedOrigin: meta?.lastSavedOrigin ?? null,
  };
}

function classifyIssue(
  error: unknown,
  stage: WebCanvasDraftRepositoryStage,
  meta?: Partial<WebCanvasDraftMeta> | null
): WebCanvasDraftRepositoryIssue {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  const name = typeof error === 'object' && error && 'name' in error ? String(error.name) : '';
  const code: WebCanvasDraftRepositoryErrorCode =
    name === 'QuotaExceededError' || normalized.includes('quota')
      ? 'quota-exceeded'
      : stage === 'open-db'
        ? 'open-failed'
        : 'corrupt-data';
  return createIssue(code, stage, message, meta);
}

async function readNavigatorStorageEstimate(): Promise<{
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}> {
  const storage = navigator.storage;
  if (!storage) {
    return { usage: null, quota: null, persisted: null };
  }

  let usage: number | null = null;
  let quota: number | null = null;
  let persisted: boolean | null = null;

  if (typeof storage.estimate === 'function') {
    try {
      const estimate = await storage.estimate();
      usage = typeof estimate.usage === 'number' ? estimate.usage : null;
      quota = typeof estimate.quota === 'number' ? estimate.quota : null;
    } catch {
      usage = null;
      quota = null;
    }
  }

  if (typeof storage.persisted === 'function') {
    try {
      persisted = await storage.persisted();
    } catch {
      persisted = null;
    }
  }

  return { usage, quota, persisted };
}

async function requestPersistentStorage(meta: WebCanvasDraftMeta): Promise<WebCanvasDraftMeta> {
  if (
    meta.persistRequested ||
    !navigator.storage ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return meta;
  }

  try {
    const granted = await navigator.storage.persist();
    return {
      ...meta,
      persistRequested: true,
      persistGranted: granted,
    };
  } catch {
    return {
      ...meta,
      persistRequested: true,
      persistGranted: false,
    };
  }
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  });
}

async function openWebCanvasDraftDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is not available');
  }

  return await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(WEB_CANVAS_DRAFT_DB, WEB_CANVAS_DRAFT_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
      if (!db.objectStoreNames.contains(DRAFT_STORE)) {
        db.createObjectStore(DRAFT_STORE, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isBinaryPayload(
  value: unknown
): value is Uint8Array | number[] | ArrayBuffer | ArrayBufferView {
  return (
    value instanceof Uint8Array ||
    Array.isArray(value) ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value)
  );
}

function normalizeBinaryPayload(value: unknown): Uint8Array | undefined {
  if (value == null) return undefined;
  if (!isBinaryPayload(value)) {
    throw new Error('Invalid binary payload in draft snapshot');
  }
  return toUint8Array(value as Uint8Array | number[] | ArrayBuffer);
}

function normalizeLayer(layer: unknown) {
  if (!isRecord(layer)) {
    throw new Error('Invalid layer payload in draft snapshot');
  }
  if (
    typeof layer.id !== 'string' ||
    typeof layer.name !== 'string' ||
    typeof layer.type !== 'string' ||
    typeof layer.visible !== 'boolean' ||
    typeof layer.locked !== 'boolean' ||
    typeof layer.opacity !== 'number' ||
    typeof layer.blendMode !== 'string' ||
    typeof layer.offsetX !== 'number' ||
    typeof layer.offsetY !== 'number'
  ) {
    throw new Error('Invalid layer payload in draft snapshot');
  }

  return {
    id: layer.id,
    name: layer.name,
    type: layer.type,
    visible: layer.visible,
    locked: layer.locked,
    opacity: layer.opacity,
    blendMode: layer.blendMode,
    isBackground: layer.isBackground === true,
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
    layerPngBytes: normalizeBinaryPayload(layer.layerPngBytes),
    legacyImageDataBase64:
      typeof layer.legacyImageDataBase64 === 'string' ? layer.legacyImageDataBase64 : undefined,
  };
}

function normalizeProjectSnapshot(snapshot: unknown): ProjectDataV2 {
  if (!isRecord(snapshot)) {
    throw new Error('Invalid draft snapshot payload');
  }
  if (
    typeof snapshot.width !== 'number' ||
    typeof snapshot.height !== 'number' ||
    typeof snapshot.dpi !== 'number' ||
    !Array.isArray(snapshot.layers)
  ) {
    throw new Error('Invalid draft snapshot payload');
  }

  return {
    width: snapshot.width,
    height: snapshot.height,
    dpi: snapshot.dpi,
    layers: snapshot.layers.map((layer) => normalizeLayer(layer)),
    flattenedPngBytes: normalizeBinaryPayload(snapshot.flattenedPngBytes),
    thumbnailPngBytes: normalizeBinaryPayload(snapshot.thumbnailPngBytes),
    legacyFlattenedImageBase64:
      typeof snapshot.legacyFlattenedImageBase64 === 'string'
        ? snapshot.legacyFlattenedImageBase64
        : undefined,
    legacyThumbnailBase64:
      typeof snapshot.legacyThumbnailBase64 === 'string'
        ? snapshot.legacyThumbnailBase64
        : undefined,
    benchmark: isRecord(snapshot.benchmark)
      ? {
          sessionId:
            typeof snapshot.benchmark.sessionId === 'string' ? snapshot.benchmark.sessionId : '',
          filePath:
            typeof snapshot.benchmark.filePath === 'string' ? snapshot.benchmark.filePath : '',
          format: typeof snapshot.benchmark.format === 'string' ? snapshot.benchmark.format : '',
          fileReadMs:
            typeof snapshot.benchmark.fileReadMs === 'number' ? snapshot.benchmark.fileReadMs : 0,
          formatParseMs:
            typeof snapshot.benchmark.formatParseMs === 'number'
              ? snapshot.benchmark.formatParseMs
              : 0,
          decodeCacheMs:
            typeof snapshot.benchmark.decodeCacheMs === 'number'
              ? snapshot.benchmark.decodeCacheMs
              : 0,
          totalMs: typeof snapshot.benchmark.totalMs === 'number' ? snapshot.benchmark.totalMs : 0,
          layerCount:
            typeof snapshot.benchmark.layerCount === 'number' ? snapshot.benchmark.layerCount : 0,
        }
      : undefined,
  };
}

function isValidMeta(value: unknown): value is WebCanvasDraftMeta {
  return (
    isRecord(value) &&
    typeof value.schemaVersion === 'number' &&
    typeof value.lastSavedOrigin === 'string' &&
    (typeof value.lastSavedAt === 'number' || value.lastSavedAt === null) &&
    (typeof value.lastRestoredAt === 'number' || value.lastRestoredAt === null) &&
    typeof value.persistRequested === 'boolean' &&
    (typeof value.persistGranted === 'boolean' || value.persistGranted === null) &&
    (typeof value.lastSaveErrorCode === 'string' || value.lastSaveErrorCode === null)
  );
}

function normalizeDraftRecord(record: unknown): PersistedWebCanvasDraftRecord {
  if (!isRecord(record)) {
    throw new Error('Invalid draft record payload');
  }
  if (
    record.id !== CURRENT_KEY ||
    typeof record.updatedAt !== 'number' ||
    typeof record.width !== 'number' ||
    typeof record.height !== 'number' ||
    typeof record.dpi !== 'number' ||
    typeof record.layerCount !== 'number'
  ) {
    throw new Error('Invalid draft record payload');
  }

  return {
    id: CURRENT_KEY,
    snapshot: normalizeProjectSnapshot(record.snapshot),
    sourceName: typeof record.sourceName === 'string' ? record.sourceName : null,
    fileFormatHint:
      record.fileFormatHint === 'ora' || record.fileFormatHint === 'psd'
        ? record.fileFormatHint
        : null,
    updatedAt: record.updatedAt,
    width: record.width,
    height: record.height,
    dpi: record.dpi,
    layerCount: record.layerCount,
  };
}

async function readMeta(db: IDBDatabase): Promise<WebCanvasDraftMeta | null> {
  const transaction = db.transaction([META_STORE], 'readonly');
  const result = await requestToPromise(transaction.objectStore(META_STORE).get(CURRENT_KEY));
  await transactionDone(transaction);
  if (result == null) {
    return null;
  }
  if (!isValidMeta(result)) {
    throw new Error('Persisted draft meta is invalid');
  }
  return result;
}

function makePersistedRecord(input: PersistWebCanvasDraftInput): PersistedWebCanvasDraftRecord {
  const normalizedSnapshot = normalizeProjectSnapshot(input.snapshot);
  return {
    id: CURRENT_KEY,
    snapshot: normalizedSnapshot,
    sourceName: input.sourceName,
    fileFormatHint: input.fileFormatHint,
    updatedAt: Date.now(),
    width: normalizedSnapshot.width,
    height: normalizedSnapshot.height,
    dpi: normalizedSnapshot.dpi,
    layerCount: normalizedSnapshot.layers.length,
  };
}

async function writeDraftState(
  db: IDBDatabase,
  record: PersistedWebCanvasDraftRecord,
  meta: WebCanvasDraftMeta
): Promise<void> {
  const transaction = db.transaction([META_STORE, DRAFT_STORE], 'readwrite');
  transaction.objectStore(META_STORE).put(meta, CURRENT_KEY);
  transaction.objectStore(DRAFT_STORE).put(record);
  await transactionDone(transaction);
}

async function updateMetaRecord(db: IDBDatabase, meta: WebCanvasDraftMeta): Promise<void> {
  const transaction = db.transaction([META_STORE], 'readwrite');
  transaction.objectStore(META_STORE).put(meta, CURRENT_KEY);
  await transactionDone(transaction);
}

export async function persistWebCanvasDraft(
  input: PersistWebCanvasDraftInput
): Promise<PersistWebCanvasDraftResult> {
  let db: IDBDatabase | null = null;
  let meta = defaultMeta();
  let record: PersistedWebCanvasDraftRecord;

  try {
    record = makePersistedRecord(input);
  } catch (error) {
    const issue = classifyIssue(error, 'write-transaction', meta);
    meta = { ...meta, lastSaveErrorCode: issue.code };
    return {
      ok: false,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue,
      meta,
    };
  }

  try {
    db = await openWebCanvasDraftDb();
  } catch (error) {
    const issue = classifyIssue(error, 'open-db', meta);
    meta = { ...meta, lastSaveErrorCode: issue.code };
    return {
      ok: false,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue,
      meta,
    };
  }

  try {
    meta = (await readMeta(db)) ?? defaultMeta();
    meta = await requestPersistentStorage(meta);
    const nextMeta: WebCanvasDraftMeta = {
      ...meta,
      schemaVersion: WEB_CANVAS_DRAFT_VERSION,
      lastSavedOrigin: getCurrentOrigin(),
      lastSavedAt: record.updatedAt,
      lastSaveErrorCode: null,
    };
    await writeDraftState(db, record, nextMeta);
    return {
      ok: true,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), nextMeta),
      meta: nextMeta,
    };
  } catch (error) {
    const issue = classifyIssue(error, 'write-transaction', meta);
    const nextMeta = { ...meta, lastSaveErrorCode: issue.code };
    return {
      ok: false,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), nextMeta),
      issue,
      meta: nextMeta,
    };
  } finally {
    db?.close();
  }
}

export async function loadPersistedWebCanvasDraft(): Promise<LoadPersistedWebCanvasDraftResult> {
  let db: IDBDatabase | null = null;
  let meta: WebCanvasDraftMeta | null = null;

  try {
    db = await openWebCanvasDraftDb();
  } catch (error) {
    const issue = classifyIssue(error, 'open-db');
    return {
      kind: 'error',
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate()),
      issue,
    };
  }

  try {
    meta = await readMeta(db);
    if (!meta) {
      return {
        kind: 'empty',
        storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), null),
        warning: null,
      };
    }
    if (meta.schemaVersion !== WEB_CANVAS_DRAFT_VERSION) {
      throw createIssue('corrupt-data', 'read-meta', 'Draft schema version is incompatible', meta);
    }
    if (meta.lastSavedOrigin && meta.lastSavedOrigin !== getCurrentOrigin()) {
      throw createIssue(
        'origin-mismatch',
        'read-meta',
        'Web canvas draft belongs to another origin',
        meta
      );
    }

    const draftTx = db.transaction([DRAFT_STORE], 'readonly');
    const rawDraft = await requestToPromise(draftTx.objectStore(DRAFT_STORE).get(CURRENT_KEY));
    await transactionDone(draftTx);
    if (rawDraft == null) {
      return {
        kind: 'empty',
        storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
        warning: null,
      };
    }

    const draft = normalizeDraftRecord(rawDraft);
    const nextMeta: WebCanvasDraftMeta = {
      ...meta,
      lastRestoredAt: Date.now(),
    };
    await updateMetaRecord(db, nextMeta);
    return {
      kind: 'success',
      draft,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), nextMeta),
    };
  } catch (error) {
    const issue =
      error && typeof error === 'object' && 'code' in error && 'stage' in error
        ? (error as WebCanvasDraftRepositoryIssue)
        : classifyIssue(error, 'read-draft', meta);
    return {
      kind: issue.code === 'origin-mismatch' ? 'origin-mismatch' : 'error',
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue,
    };
  } finally {
    db?.close();
  }
}

export async function clearPersistedWebCanvasDraft(): Promise<void> {
  const db = await openWebCanvasDraftDb();
  try {
    const transaction = db.transaction([META_STORE, DRAFT_STORE], 'readwrite');
    transaction.objectStore(META_STORE).delete(CURRENT_KEY);
    transaction.objectStore(DRAFT_STORE).delete(CURRENT_KEY);
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

export const __webCanvasDraftPersistenceTestIds = {
  database: WEB_CANVAS_DRAFT_DB,
  metaStore: META_STORE,
  draftStore: DRAFT_STORE,
  currentKey: CURRENT_KEY,
};
