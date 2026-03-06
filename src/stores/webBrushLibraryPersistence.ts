import { BaseDirectory, exists, readTextFile, writeTextFile } from '@/platform/adapter';
import type { PatternInfo } from '@/components/BrushPanel/types';
import { coerceBrushLibrarySnapshot, type BrushLibrarySnapshot } from '@/stores/brushLibraryShared';
import { getCachedBrushTexture, registerBrushTextureGray } from '@/utils/brushLoader';
import { patternManager } from '@/utils/patternManager';

const WEB_BRUSH_LIBRARY_DB = 'sutu-web-brush-library';
const WEB_BRUSH_LIBRARY_VERSION = 1;
const LEGACY_WEB_BRUSH_LIBRARY_FILE = 'web-brush-library.json';

const META_STORE = 'meta';
const SNAPSHOT_STORE = 'snapshot';
const TIP_TEXTURE_STORE = 'tipTextures';
const PATTERN_STORE = 'patterns';

const META_KEY = 'library';
const SNAPSHOT_KEY = 'current';

type LoadStage =
  | 'open-db'
  | 'read-meta'
  | 'read-snapshot'
  | 'read-tip-textures'
  | 'read-patterns'
  | 'migrate-legacy';

type SaveStage = 'write-transaction';

export type WebBrushLibraryRepositoryStage = LoadStage | SaveStage;

export type WebBrushLibraryRepositoryErrorCode =
  | 'quota-exceeded'
  | 'open-failed'
  | 'schema-mismatch'
  | 'origin-mismatch'
  | 'corrupt-data';

export interface WebBrushLibraryRepositoryIssue {
  code: WebBrushLibraryRepositoryErrorCode;
  stage: WebBrushLibraryRepositoryStage;
  message: string;
  currentOrigin: string;
  lastSavedOrigin: string | null;
}

export interface WebBrushLibraryStorageInfo {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
  persistRequested: boolean;
  persistGranted: boolean | null;
  currentOrigin: string;
  lastSavedOrigin: string | null;
}

export interface LoadedWebBrushLibraryState {
  snapshot: BrushLibrarySnapshot;
  patterns: PatternInfo[];
  migratedLegacy: boolean;
  storageInfo: WebBrushLibraryStorageInfo;
  warning: WebBrushLibraryRepositoryIssue | null;
}

export type LoadPersistedWebBrushLibraryResult =
  | {
      kind: 'success';
      state: LoadedWebBrushLibraryState;
    }
  | {
      kind: 'empty';
      storageInfo: WebBrushLibraryStorageInfo;
      warning: WebBrushLibraryRepositoryIssue | null;
    }
  | {
      kind: 'origin-mismatch';
      storageInfo: WebBrushLibraryStorageInfo;
      issue: WebBrushLibraryRepositoryIssue;
    }
  | {
      kind: 'error';
      storageInfo: WebBrushLibraryStorageInfo;
      issue: WebBrushLibraryRepositoryIssue;
    };

export type PersistWebBrushLibraryResult =
  | {
      ok: true;
      storageInfo: WebBrushLibraryStorageInfo;
    }
  | {
      ok: false;
      storageInfo: WebBrushLibraryStorageInfo;
      issue: WebBrushLibraryRepositoryIssue;
    };

interface PersistedBrushTipTexture {
  id: string;
  width: number;
  height: number;
  grayBytes: Uint8Array;
}

interface PersistedPatternPayload {
  id: string;
  name: string;
  width: number;
  height: number;
  mode: string;
  rgbaBytes: Uint8Array;
}

interface PersistedBrushLibraryMeta {
  schemaVersion: number;
  lastSavedOrigin: string;
  lastSavedAt: number | null;
  persistRequested: boolean;
  persistGranted: boolean | null;
  lastSaveErrorCode: WebBrushLibraryRepositoryErrorCode | null;
}

interface PersistedBrushLibrarySnapshotRecord {
  id: typeof SNAPSHOT_KEY;
  snapshot: BrushLibrarySnapshot;
  patterns: PatternInfo[];
}

interface LegacyPersistedBrushTipTexture {
  id: string;
  width: number;
  height: number;
  grayBytes: number[];
}

interface LegacyPersistedPatternPayload {
  id: string;
  name: string;
  width: number;
  height: number;
  mode: string;
  rgbaBytes: number[];
}

interface LegacyPersistedWebBrushLibraryPayload {
  version: number;
  snapshot: BrushLibrarySnapshot;
  patterns: PatternInfo[];
  tipTextures: LegacyPersistedBrushTipTexture[];
  patternPayloads: LegacyPersistedPatternPayload[];
}

interface LegacyLoadedState {
  snapshot: BrushLibrarySnapshot;
  patterns: PatternInfo[];
  tipTextures: PersistedBrushTipTexture[];
  patternPayloads: PersistedPatternPayload[];
}

interface PendingPersistPayload {
  snapshot: BrushLibrarySnapshot;
  patterns: PatternInfo[];
  tipTextures: PersistedBrushTipTexture[];
  patternPayloads: PersistedPatternPayload[];
}

export type PersistedBrushLibrarySnapshot = BrushLibrarySnapshot;

function getCurrentOrigin(): string {
  if (typeof window === 'undefined' || !window.location?.origin) {
    return 'unknown-origin';
  }
  return window.location.origin;
}

function defaultMeta(): PersistedBrushLibraryMeta {
  return {
    schemaVersion: WEB_BRUSH_LIBRARY_VERSION,
    lastSavedOrigin: getCurrentOrigin(),
    lastSavedAt: null,
    persistRequested: false,
    persistGranted: null,
    lastSaveErrorCode: null,
  };
}

function buildStorageInfo(
  estimate: { usage: number | null; quota: number | null; persisted: boolean | null },
  meta?: Partial<PersistedBrushLibraryMeta> | null
): WebBrushLibraryStorageInfo {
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
  code: WebBrushLibraryRepositoryErrorCode,
  stage: WebBrushLibraryRepositoryStage,
  message: string,
  meta?: Partial<PersistedBrushLibraryMeta> | null
): WebBrushLibraryRepositoryIssue {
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
  stage: WebBrushLibraryRepositoryStage,
  meta?: Partial<PersistedBrushLibraryMeta> | null
): WebBrushLibraryRepositoryIssue {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  const name = typeof error === 'object' && error && 'name' in error ? String(error.name) : '';
  const code =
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

async function requestPersistentStorage(
  meta: PersistedBrushLibraryMeta
): Promise<PersistedBrushLibraryMeta> {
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

function createDomStringList(values: string[]) {
  return {
    length: values.length,
    item: (index: number) => values[index] ?? null,
    contains: (name: string) => values.includes(name),
    [Symbol.iterator]: function* iterator() {
      yield* values;
    },
  } as unknown as DOMStringList;
}

function imageDataToGrayBytes(imageData: ImageData): Uint8Array {
  const gray = new Uint8Array(imageData.width * imageData.height);
  for (let pixelIndex = 0; pixelIndex < gray.length; pixelIndex += 1) {
    gray[pixelIndex] = imageData.data[pixelIndex * 4] ?? 0;
  }
  return gray;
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

function toUint8Array(value: Uint8Array | number[] | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    );
  }
  return Uint8Array.from(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isValidPatternList(value: unknown): value is PatternInfo[] {
  return Array.isArray(value);
}

function isValidMeta(value: unknown): value is PersistedBrushLibraryMeta {
  return (
    isRecord(value) &&
    typeof value.schemaVersion === 'number' &&
    typeof value.lastSavedOrigin === 'string' &&
    typeof value.persistRequested === 'boolean' &&
    ('persistGranted' in value
      ? value.persistGranted === null || typeof value.persistGranted === 'boolean'
      : true) &&
    ('lastSaveErrorCode' in value
      ? value.lastSaveErrorCode === null || typeof value.lastSaveErrorCode === 'string'
      : true)
  );
}

function isValidTipTexture(value: unknown): value is PersistedBrushTipTexture {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.width === 'number' &&
    typeof value.height === 'number' &&
    isBinaryPayload(value.grayBytes)
  );
}

function isValidPatternPayload(value: unknown): value is PersistedPatternPayload {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.width === 'number' &&
    typeof value.height === 'number' &&
    typeof value.mode === 'string' &&
    isBinaryPayload(value.rgbaBytes)
  );
}

function collectTextureRefs(snapshot: BrushLibrarySnapshot): PersistedBrushTipTexture[] {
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
      rgbaBytes: Uint8Array.from(data.data),
    };
  });
}

function makePendingPersistPayload(
  snapshot: BrushLibrarySnapshot,
  patterns: PatternInfo[]
): PendingPersistPayload {
  return {
    snapshot,
    patterns,
    tipTextures: collectTextureRefs(snapshot),
    patternPayloads: collectPatternPayloads(patterns),
  };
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

async function openWebBrushLibraryDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is not available');
  }

  return await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(WEB_BRUSH_LIBRARY_DB, WEB_BRUSH_LIBRARY_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
      if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
        db.createObjectStore(SNAPSHOT_STORE);
      }
      if (!db.objectStoreNames.contains(TIP_TEXTURE_STORE)) {
        db.createObjectStore(TIP_TEXTURE_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(PATTERN_STORE)) {
        db.createObjectStore(PATTERN_STORE, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

async function readMeta(db: IDBDatabase): Promise<PersistedBrushLibraryMeta | null> {
  const transaction = db.transaction([META_STORE], 'readonly');
  const store = transaction.objectStore(META_STORE);
  const result = await requestToPromise(store.get(META_KEY));
  await transactionDone(transaction);
  if (result == null) {
    return null;
  }
  if (!isValidMeta(result)) {
    throw new Error('Persisted meta is invalid');
  }
  return result;
}

async function loadFromIndexedDb(db: IDBDatabase): Promise<
  | { kind: 'empty'; meta: PersistedBrushLibraryMeta | null }
  | {
      kind: 'success';
      snapshot: BrushLibrarySnapshot;
      patterns: PatternInfo[];
      meta: PersistedBrushLibraryMeta;
    }
> {
  let meta: PersistedBrushLibraryMeta | null = null;
  try {
    meta = await readMeta(db);
  } catch (error) {
    throw classifyIssue(error, 'read-meta');
  }
  if (!meta) {
    return { kind: 'empty', meta: null };
  }
  if (meta.schemaVersion !== WEB_BRUSH_LIBRARY_VERSION) {
    throw createIssue(
      'schema-mismatch',
      'read-meta',
      'Brush library schema version is incompatible',
      meta
    );
  }
  if (meta.lastSavedOrigin && meta.lastSavedOrigin !== getCurrentOrigin()) {
    throw createIssue(
      'origin-mismatch',
      'read-meta',
      'Brush library cache was saved for another origin',
      meta
    );
  }

  const snapshotTx = db.transaction([SNAPSHOT_STORE], 'readonly');
  const snapshotResult = await requestToPromise(
    snapshotTx.objectStore(SNAPSHOT_STORE).get(SNAPSHOT_KEY)
  );
  await transactionDone(snapshotTx);
  if (!isRecord(snapshotResult) || !isValidPatternList(snapshotResult.patterns)) {
    throw createIssue('corrupt-data', 'read-snapshot', 'Brush library snapshot is invalid', meta);
  }

  const normalizedSnapshot = coerceBrushLibrarySnapshot(snapshotResult.snapshot);
  if (!normalizedSnapshot) {
    throw createIssue('corrupt-data', 'read-snapshot', 'Brush library snapshot is invalid', meta);
  }

  const tipTx = db.transaction([TIP_TEXTURE_STORE], 'readonly');
  const textures = await requestToPromise(tipTx.objectStore(TIP_TEXTURE_STORE).getAll());
  await transactionDone(tipTx);
  for (const texture of textures) {
    if (!isValidTipTexture(texture)) {
      throw createIssue(
        'corrupt-data',
        'read-tip-textures',
        'Brush tip texture payload is invalid',
        meta
      );
    }
    registerBrushTextureGray(
      texture.id,
      texture.width,
      texture.height,
      toUint8Array(texture.grayBytes)
    );
  }

  const patternTx = db.transaction([PATTERN_STORE], 'readonly');
  const patternPayloads = await requestToPromise(patternTx.objectStore(PATTERN_STORE).getAll());
  await transactionDone(patternTx);
  for (const payload of patternPayloads) {
    if (!isValidPatternPayload(payload)) {
      throw createIssue('corrupt-data', 'read-patterns', 'Brush pattern payload is invalid', meta);
    }
    patternManager.registerPattern({
      id: payload.id,
      width: payload.width,
      height: payload.height,
      data: toUint8Array(payload.rgbaBytes),
    });
  }

  return {
    kind: 'success',
    snapshot: normalizedSnapshot,
    patterns: snapshotResult.patterns,
    meta,
  };
}

async function writeIndexedDbState(
  db: IDBDatabase,
  payload: PendingPersistPayload,
  meta: PersistedBrushLibraryMeta
): Promise<void> {
  const transaction = db.transaction(
    [META_STORE, SNAPSHOT_STORE, TIP_TEXTURE_STORE, PATTERN_STORE],
    'readwrite'
  );
  const metaStore = transaction.objectStore(META_STORE);
  const snapshotStore = transaction.objectStore(SNAPSHOT_STORE);
  const tipStore = transaction.objectStore(TIP_TEXTURE_STORE);
  const patternStore = transaction.objectStore(PATTERN_STORE);

  metaStore.put(meta, META_KEY);
  snapshotStore.put(
    {
      id: SNAPSHOT_KEY,
      snapshot: payload.snapshot,
      patterns: payload.patterns,
    } satisfies PersistedBrushLibrarySnapshotRecord,
    SNAPSHOT_KEY
  );

  tipStore.clear();
  patternStore.clear();

  for (const texture of payload.tipTextures) {
    tipStore.put(texture);
  }
  for (const pattern of payload.patternPayloads) {
    patternStore.put(pattern);
  }

  await transactionDone(transaction);
}

async function clearIndexedDbState(db: IDBDatabase): Promise<void> {
  const transaction = db.transaction(
    [META_STORE, SNAPSHOT_STORE, TIP_TEXTURE_STORE, PATTERN_STORE],
    'readwrite'
  );
  transaction.objectStore(META_STORE).clear();
  transaction.objectStore(SNAPSHOT_STORE).clear();
  transaction.objectStore(TIP_TEXTURE_STORE).clear();
  transaction.objectStore(PATTERN_STORE).clear();
  await transactionDone(transaction);
}

async function loadLegacyPayload(): Promise<
  | { kind: 'none' }
  | { kind: 'success'; state: LegacyLoadedState }
  | { kind: 'warning'; issue: WebBrushLibraryRepositoryIssue }
> {
  const hasPersisted = await exists(LEGACY_WEB_BRUSH_LIBRARY_FILE, {
    baseDir: BaseDirectory.AppConfig,
  });
  if (!hasPersisted) {
    return { kind: 'none' };
  }

  try {
    const raw = await readTextFile(LEGACY_WEB_BRUSH_LIBRARY_FILE, {
      baseDir: BaseDirectory.AppConfig,
    });
    const parsed = JSON.parse(raw) as Partial<LegacyPersistedWebBrushLibraryPayload>;
    const normalizedSnapshot = coerceBrushLibrarySnapshot(parsed.snapshot);
    if (parsed.version === 0) {
      return { kind: 'none' };
    }
    if (
      parsed.version !== 1 ||
      !normalizedSnapshot ||
      !Array.isArray(parsed.tipTextures) ||
      !Array.isArray(parsed.patternPayloads) ||
      !isValidPatternList(parsed.patterns)
    ) {
      return {
        kind: 'warning',
        issue: createIssue(
          'corrupt-data',
          'migrate-legacy',
          'Legacy brush library payload is invalid'
        ),
      };
    }

    return {
      kind: 'success',
      state: {
        snapshot: normalizedSnapshot,
        patterns: parsed.patterns,
        tipTextures: parsed.tipTextures.map((texture) => ({
          id: texture.id,
          width: texture.width,
          height: texture.height,
          grayBytes: Uint8Array.from(texture.grayBytes),
        })),
        patternPayloads: parsed.patternPayloads.map((pattern) => ({
          id: pattern.id,
          name: pattern.name,
          width: pattern.width,
          height: pattern.height,
          mode: pattern.mode,
          rgbaBytes: Uint8Array.from(pattern.rgbaBytes),
        })),
      },
    };
  } catch (error) {
    return {
      kind: 'warning',
      issue: classifyIssue(error, 'migrate-legacy'),
    };
  }
}

async function markLegacyPayloadMigrated(): Promise<void> {
  await writeTextFile(
    LEGACY_WEB_BRUSH_LIBRARY_FILE,
    JSON.stringify({ version: 0, migratedTo: 'indexeddb' }),
    {
      baseDir: BaseDirectory.AppConfig,
    }
  );
}

async function migrateLegacyPayload(db: IDBDatabase): Promise<
  | { kind: 'none' }
  | {
      kind: 'success';
      snapshot: BrushLibrarySnapshot;
      patterns: PatternInfo[];
      meta: PersistedBrushLibraryMeta;
    }
  | { kind: 'warning'; issue: WebBrushLibraryRepositoryIssue }
> {
  const legacy = await loadLegacyPayload();
  if (legacy.kind !== 'success') {
    return legacy;
  }

  const nextMeta = await requestPersistentStorage({
    ...defaultMeta(),
    lastSavedAt: Date.now(),
  });

  try {
    await writeIndexedDbState(
      db,
      {
        snapshot: legacy.state.snapshot,
        patterns: legacy.state.patterns,
        tipTextures: legacy.state.tipTextures,
        patternPayloads: legacy.state.patternPayloads,
      },
      nextMeta
    );
    await markLegacyPayloadMigrated();
    return {
      kind: 'success',
      snapshot: legacy.state.snapshot,
      patterns: legacy.state.patterns,
      meta: nextMeta,
    };
  } catch (error) {
    return {
      kind: 'warning',
      issue: classifyIssue(error, 'migrate-legacy', nextMeta),
    };
  }
}

export async function getWebBrushLibraryStorageInfo(): Promise<WebBrushLibraryStorageInfo> {
  let meta: PersistedBrushLibraryMeta | null = null;
  try {
    const db = await openWebBrushLibraryDb();
    try {
      meta = await readMeta(db);
    } finally {
      db.close();
    }
  } catch {
    meta = null;
  }
  return buildStorageInfo(await readNavigatorStorageEstimate(), meta);
}

export async function persistWebBrushLibraryState(
  snapshot: BrushLibrarySnapshot,
  patterns: PatternInfo[]
): Promise<PersistWebBrushLibraryResult> {
  const normalizedSnapshot = coerceBrushLibrarySnapshot(snapshot);
  if (!normalizedSnapshot) {
    const meta = defaultMeta();
    return {
      ok: false,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue: createIssue(
        'corrupt-data',
        'write-transaction',
        'Brush library snapshot is invalid',
        meta
      ),
    };
  }

  const payload = makePendingPersistPayload(normalizedSnapshot, patterns);

  let db: IDBDatabase | null = null;
  let meta = defaultMeta();
  try {
    db = await openWebBrushLibraryDb();
  } catch (error) {
    const issue = classifyIssue(error, 'open-db');
    return {
      ok: false,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue,
    };
  }

  try {
    meta = (await readMeta(db)) ?? defaultMeta();
    meta = await requestPersistentStorage(meta);
    const nextMeta: PersistedBrushLibraryMeta = {
      ...meta,
      schemaVersion: WEB_BRUSH_LIBRARY_VERSION,
      lastSavedOrigin: getCurrentOrigin(),
      lastSavedAt: Date.now(),
      lastSaveErrorCode: null,
    };

    await writeIndexedDbState(db, payload, nextMeta);
    return {
      ok: true,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), nextMeta),
    };
  } catch (error) {
    const issue =
      error && typeof error === 'object' && 'code' in error && 'stage' in error
        ? (error as WebBrushLibraryRepositoryIssue)
        : classifyIssue(error, 'write-transaction', meta);
    return {
      ok: false,
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue,
    };
  } finally {
    db.close();
  }
}

export async function loadPersistedWebBrushLibraryState(): Promise<LoadPersistedWebBrushLibraryResult> {
  let db: IDBDatabase | null = null;
  let meta: PersistedBrushLibraryMeta | null = null;

  try {
    db = await openWebBrushLibraryDb();
  } catch (error) {
    const issue = classifyIssue(error, 'open-db');
    return {
      kind: 'error',
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate()),
      issue,
    };
  }

  try {
    const loaded = await loadFromIndexedDb(db);
    if (loaded.kind === 'success') {
      return {
        kind: 'success',
        state: {
          snapshot: loaded.snapshot,
          patterns: loaded.patterns,
          migratedLegacy: false,
          storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), loaded.meta),
          warning: null,
        },
      };
    }

    meta = loaded.meta;
    const migrated = await migrateLegacyPayload(db);
    if (migrated.kind === 'success') {
      for (const pattern of migrated.patterns) {
        const cached = patternManager.getPattern(pattern.id);
        if (!cached) {
          const payloadTx = db.transaction([PATTERN_STORE], 'readonly');
          const raw = await requestToPromise(payloadTx.objectStore(PATTERN_STORE).get(pattern.id));
          await transactionDone(payloadTx);
          if (isValidPatternPayload(raw)) {
            patternManager.registerPattern({
              id: raw.id,
              width: raw.width,
              height: raw.height,
              data: toUint8Array(raw.rgbaBytes),
            });
          }
        }
      }

      const tipTx = db.transaction([TIP_TEXTURE_STORE], 'readonly');
      const textures = await requestToPromise(tipTx.objectStore(TIP_TEXTURE_STORE).getAll());
      await transactionDone(tipTx);
      for (const texture of textures) {
        if (isValidTipTexture(texture)) {
          registerBrushTextureGray(
            texture.id,
            texture.width,
            texture.height,
            toUint8Array(texture.grayBytes)
          );
        }
      }

      return {
        kind: 'success',
        state: {
          snapshot: migrated.snapshot,
          patterns: migrated.patterns,
          migratedLegacy: true,
          storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), migrated.meta),
          warning: null,
        },
      };
    }

    return {
      kind: 'empty',
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      warning: migrated.kind === 'warning' ? migrated.issue : null,
    };
  } catch (error) {
    const issue =
      error && typeof error === 'object' && 'code' in error && 'stage' in error
        ? (error as WebBrushLibraryRepositoryIssue)
        : classifyIssue(error, 'read-snapshot', meta);
    return {
      kind: issue.code === 'origin-mismatch' ? 'origin-mismatch' : 'error',
      storageInfo: buildStorageInfo(await readNavigatorStorageEstimate(), meta),
      issue,
    };
  } finally {
    db.close();
  }
}

export async function clearPersistedWebBrushLibraryState(): Promise<void> {
  const db = await openWebBrushLibraryDb();
  try {
    await clearIndexedDbState(db);
  } finally {
    db.close();
  }
  await markLegacyPayloadMigrated();
}

export function __createObjectStoreNamesForTests(names: string[]): DOMStringList {
  return createDomStringList(names);
}
