type MockStoreState = Map<IDBValidKey, unknown>;

interface MockDatabaseState {
  version: number;
  stores: Map<string, MockStoreState>;
  keyPaths: Map<string, string | null>;
}

interface MockStorageState {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
  persistResult: boolean;
}

function cloneValue<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value) as T;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function createDomStringList(values: string[]): DOMStringList {
  return {
    length: values.length,
    item: (index: number) => values[index] ?? null,
    contains: (name: string) => values.includes(name),
    [Symbol.iterator]: function* iterator() {
      yield* values;
    },
  } as unknown as DOMStringList;
}

class MockRequest<T> {
  public result!: T;
  public error: DOMException | Error | null = null;
  public onsuccess: ((event: Event) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
}

class MockOpenRequest extends MockRequest<IDBDatabase> {
  public onupgradeneeded: ((event: IDBVersionChangeEvent) => void) | null = null;
}

class MockTransaction implements IDBTransaction {
  public db: IDBDatabase;
  public durability: IDBTransactionDurability = 'default';
  public error: DOMException | null = null;
  public mode: IDBTransactionMode;
  public objectStoreNames: DOMStringList;
  public onabort: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  public oncomplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  public onerror: ((this: IDBTransaction, ev: Event) => unknown) | null = null;

  private readonly state: MockDatabaseState;
  private readonly storeNames: string[];
  private readonly draftStores = new Map<string, MockStoreState>();
  private pending = 0;
  private completed = false;
  private failed = false;
  private readonly injectedError: DOMException | null;

  public constructor(
    db: IDBDatabase,
    state: MockDatabaseState,
    storeNames: string[],
    mode: IDBTransactionMode,
    injectedError: DOMException | null
  ) {
    this.db = db;
    this.state = state;
    this.storeNames = storeNames;
    this.mode = mode;
    this.objectStoreNames = createDomStringList(storeNames);
    this.injectedError = injectedError;

    for (const storeName of storeNames) {
      const current = state.stores.get(storeName) ?? new Map();
      const cloned = new Map<IDBValidKey, unknown>();
      for (const [key, value] of current.entries()) {
        cloned.set(key, cloneValue(value));
      }
      this.draftStores.set(storeName, cloned);
    }
  }

  public abort(): void {
    if (this.completed) {
      return;
    }
    this.failed = true;
    this.error = new DOMException('Transaction aborted', 'AbortError');
    queueMicrotask(() => {
      this.onabort?.call(this, new Event('abort'));
      this.onerror?.call(this, new Event('error'));
    });
  }

  public commit(): void {}

  public objectStore(name: string): IDBObjectStore {
    if (!this.storeNames.includes(name)) {
      throw new DOMException(`Missing object store: ${name}`, 'NotFoundError');
    }
    return new MockObjectStore(this, name) as unknown as IDBObjectStore;
  }

  public addEventListener(): void {}

  public removeEventListener(): void {}

  public dispatchEvent(): boolean {
    return true;
  }

  public __enqueue<T>(fn: () => T): MockRequest<T> {
    const request = new MockRequest<T>();
    this.pending += 1;
    queueMicrotask(() => {
      if (this.failed) {
        request.error = this.error ?? new DOMException('Transaction aborted', 'AbortError');
        request.onerror?.(new Event('error'));
        this.finishRequest();
        return;
      }

      try {
        request.result = fn();
        request.onsuccess?.(new Event('success'));
      } catch (error) {
        this.failed = true;
        this.error =
          error instanceof DOMException
            ? error
            : new DOMException(
                error instanceof Error ? error.message : String(error),
                'OperationError'
              );
        request.error = this.error;
        request.onerror?.(new Event('error'));
      } finally {
        this.finishRequest();
      }
    });
    return request;
  }

  public __store(name: string): MockStoreState {
    return this.draftStores.get(name) ?? new Map();
  }

  public __keyPath(name: string): string | null {
    return this.state.keyPaths.get(name) ?? null;
  }

  private finishRequest(): void {
    this.pending -= 1;
    if (this.pending > 0 || this.completed) {
      return;
    }

    queueMicrotask(() => {
      if (this.completed) {
        return;
      }
      this.completed = true;
      if (this.failed || this.injectedError) {
        this.error =
          this.error ?? this.injectedError ?? new DOMException('Transaction failed', 'AbortError');
        this.onabort?.call(this, new Event('abort'));
        this.onerror?.call(this, new Event('error'));
        return;
      }

      if (this.mode === 'readwrite') {
        for (const [storeName, store] of this.draftStores.entries()) {
          const committed = new Map<IDBValidKey, unknown>();
          for (const [key, value] of store.entries()) {
            committed.set(key, cloneValue(value));
          }
          this.state.stores.set(storeName, committed);
        }
      }
      this.oncomplete?.call(this, new Event('complete'));
    });
  }
}

class MockObjectStore {
  private readonly transaction: MockTransaction;
  public readonly name: string;

  public constructor(transaction: MockTransaction, name: string) {
    this.transaction = transaction;
    this.name = name;
  }

  public clear(): IDBRequest<undefined> {
    return this.transaction.__enqueue(() => {
      if (this.transaction.mode !== 'readwrite') {
        throw new DOMException('Transaction is readonly', 'ReadOnlyError');
      }
      this.transaction.__store(this.name).clear();
      return undefined;
    }) as unknown as IDBRequest<undefined>;
  }

  public get(key: IDBValidKey): IDBRequest<unknown> {
    return this.transaction.__enqueue(() =>
      cloneValue(this.transaction.__store(this.name).get(key))
    ) as unknown as IDBRequest<unknown>;
  }

  public getAll(): IDBRequest<unknown[]> {
    return this.transaction.__enqueue(() =>
      [...this.transaction.__store(this.name).values()].map((value) => cloneValue(value))
    ) as unknown as IDBRequest<unknown[]>;
  }

  public put(value: unknown, key?: IDBValidKey): IDBRequest<IDBValidKey> {
    return this.transaction.__enqueue(() => {
      if (this.transaction.mode !== 'readwrite') {
        throw new DOMException('Transaction is readonly', 'ReadOnlyError');
      }
      const keyPath = this.transaction.__keyPath(this.name);
      const resolvedKey =
        key !== undefined
          ? key
          : keyPath && typeof value === 'object' && value && keyPath in value
            ? (value as Record<string, IDBValidKey>)[keyPath]
            : undefined;
      if (resolvedKey === undefined) {
        throw new DOMException('Missing key', 'DataError');
      }
      this.transaction.__store(this.name).set(resolvedKey, cloneValue(value));
      return resolvedKey;
    }) as unknown as IDBRequest<IDBValidKey>;
  }

  public delete(key: IDBValidKey): IDBRequest<undefined> {
    return this.transaction.__enqueue(() => {
      if (this.transaction.mode !== 'readwrite') {
        throw new DOMException('Transaction is readonly', 'ReadOnlyError');
      }
      this.transaction.__store(this.name).delete(key);
      return undefined;
    }) as unknown as IDBRequest<undefined>;
  }
}

class MockDatabase implements IDBDatabase {
  public name: string;
  public onabort: ((this: IDBDatabase, ev: Event) => unknown) | null = null;
  public onclose: ((this: IDBDatabase, ev: Event) => unknown) | null = null;
  public onerror: ((this: IDBDatabase, ev: Event) => unknown) | null = null;
  public onversionchange: ((this: IDBDatabase, ev: IDBVersionChangeEvent) => unknown) | null = null;

  private readonly state: MockDatabaseState;
  private readonly consumeTransactionError: () => DOMException | null;

  public constructor(
    name: string,
    state: MockDatabaseState,
    consumeTransactionError: () => DOMException | null
  ) {
    this.name = name;
    this.state = state;
    this.consumeTransactionError = consumeTransactionError;
  }

  public get objectStoreNames(): DOMStringList {
    return createDomStringList([...this.state.stores.keys()]);
  }

  public get version(): number {
    return this.state.version;
  }

  public close(): void {}

  public createObjectStore(name: string, options?: IDBObjectStoreParameters): IDBObjectStore {
    if (!this.state.stores.has(name)) {
      this.state.stores.set(name, new Map());
      this.state.keyPaths.set(name, typeof options?.keyPath === 'string' ? options.keyPath : null);
    }
    return {
      name,
    } as IDBObjectStore;
  }

  public deleteObjectStore(name: string): void {
    this.state.stores.delete(name);
    this.state.keyPaths.delete(name);
  }

  public transaction(storeNames: string | string[], mode?: IDBTransactionMode): IDBTransaction {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return new MockTransaction(
      this as unknown as IDBDatabase,
      this.state,
      names,
      mode ?? 'readonly',
      this.consumeTransactionError()
    ) as unknown as IDBTransaction;
  }

  public addEventListener(): void {}

  public removeEventListener(): void {}

  public dispatchEvent(): boolean {
    return true;
  }
}

class MockIndexedDbFactory implements IDBFactory {
  private readonly databaseStates = new Map<string, MockDatabaseState>();
  private failNextOpenError: DOMException | null = null;
  private failNextTransactionError: DOMException | null = null;

  public open(name: string, version?: number): IDBOpenDBRequest {
    const request = new MockOpenRequest();
    queueMicrotask(() => {
      if (this.failNextOpenError) {
        request.error = this.failNextOpenError;
        this.failNextOpenError = null;
        request.onerror?.(new Event('error'));
        return;
      }

      const requestedVersion = version ?? 1;
      const existing = this.databaseStates.get(name);
      const needsUpgrade = !existing || requestedVersion > existing.version;
      const state = existing ?? {
        version: requestedVersion,
        stores: new Map<string, MockStoreState>(),
        keyPaths: new Map<string, string | null>(),
      };

      if (needsUpgrade) {
        state.version = requestedVersion;
        this.databaseStates.set(name, state);
      }

      const db = new MockDatabase(name, state, () => {
        const error = this.failNextTransactionError;
        this.failNextTransactionError = null;
        return error;
      });

      request.result = db as unknown as IDBDatabase;
      if (needsUpgrade) {
        request.onupgradeneeded?.(new Event('upgradeneeded') as IDBVersionChangeEvent);
      }
      request.onsuccess?.(new Event('success'));
    });
    return request as unknown as IDBOpenDBRequest;
  }

  public deleteDatabase(name: string): IDBOpenDBRequest {
    const request = new MockOpenRequest();
    queueMicrotask(() => {
      this.databaseStates.delete(name);
      request.result = undefined as unknown as IDBDatabase;
      request.onsuccess?.(new Event('success'));
    });
    return request as unknown as IDBOpenDBRequest;
  }

  public cmp(first: IDBValidKey, second: IDBValidKey): number {
    return first === second ? 0 : String(first).localeCompare(String(second));
  }

  public databases(): Promise<IDBDatabaseInfo[]> {
    return Promise.resolve([]);
  }

  public addEventListener(): void {}

  public removeEventListener(): void {}

  public dispatchEvent(): boolean {
    return true;
  }

  public reset(): void {
    this.databaseStates.clear();
    this.failNextOpenError = null;
    this.failNextTransactionError = null;
  }

  public failNextOpen(error: DOMException): void {
    this.failNextOpenError = error;
  }

  public failNextTransaction(error: DOMException): void {
    this.failNextTransactionError = error;
  }

  public setRecord(database: string, store: string, key: IDBValidKey, value: unknown): void {
    const db = this.databaseStates.get(database);
    if (!db) {
      throw new Error(`Database not found: ${database}`);
    }
    if (!db.stores.has(store)) {
      db.stores.set(store, new Map());
    }
    db.stores.get(store)!.set(key, cloneValue(value));
  }

  public getRecord(database: string, store: string, key: IDBValidKey): unknown {
    return cloneValue(this.databaseStates.get(database)?.stores.get(store)?.get(key));
  }
}

const indexedDbFactory = new MockIndexedDbFactory();
const storageState: MockStorageState = {
  usage: 1024,
  quota: 1024 * 1024 * 64,
  persisted: false,
  persistResult: false,
};

function createStorageManagerMock(): StorageManager {
  return {
    estimate: async () => ({
      usage: storageState.usage ?? undefined,
      quota: storageState.quota ?? undefined,
    }),
    persist: async () => {
      storageState.persisted = storageState.persistResult;
      return storageState.persistResult;
    },
    persisted: async () => storageState.persisted ?? false,
    getDirectory: async () => {
      throw new DOMException('Storage buckets are not supported in tests', 'NotSupportedError');
    },
  } as StorageManager;
}

export function installBrowserStorageMocks(): void {
  Object.defineProperty(globalThis, 'indexedDB', {
    value: indexedDbFactory,
    writable: true,
  });

  Object.defineProperty(globalThis.navigator, 'storage', {
    value: createStorageManagerMock(),
    writable: true,
  });
}

export function resetBrowserStorageMocks(): void {
  indexedDbFactory.reset();
  storageState.usage = 1024;
  storageState.quota = 1024 * 1024 * 64;
  storageState.persisted = false;
  storageState.persistResult = false;
}

export function setMockStorageEstimate(usage: number | null, quota: number | null): void {
  storageState.usage = usage;
  storageState.quota = quota;
}

export function setMockPersistResult(result: boolean): void {
  storageState.persistResult = result;
}

export function setMockPersistedResult(result: boolean | null): void {
  storageState.persisted = result;
}

export function failNextIndexedDbOpen(name: string = 'OpenError'): void {
  indexedDbFactory.failNextOpen(new DOMException(name, name));
}

export function failNextIndexedDbTransaction(name: string = 'AbortError'): void {
  indexedDbFactory.failNextTransaction(new DOMException(name, name));
}

export function setIndexedDbRecord(
  database: string,
  store: string,
  key: IDBValidKey,
  value: unknown
): void {
  indexedDbFactory.setRecord(database, store, key, value);
}

export function getIndexedDbRecord(database: string, store: string, key: IDBValidKey): unknown {
  return indexedDbFactory.getRecord(database, store, key);
}
