import type { Parked } from './parkedDocument';

type Summary = { id: string; name: string; time: number; bytes: number };
const queues = new Map<string, Promise<unknown>>();
export function queueDraft<T>(id: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(id) ?? Promise.resolve();
  const result = previous.then(work, work);
  queues.set(id, result);
  const release = () => {
    if (queues.get(id) === result) queues.delete(id);
  };
  void result.then(release, release);
  return result;
}

async function run<T>(
  mode: IDBTransactionMode,
  work: (meta: IDBObjectStore, data: IDBObjectStore, done: (value: T) => void) => void
) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('sutu-switch-drafts-v1', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('meta');
      request.result.createObjectStore('data');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['meta', 'data'], mode, { durability: 'strict' });
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? Error('DRAFT_LIMIT'));
      try {
        work(tx.objectStore('meta'), tx.objectStore('data'), (value) => {
          result = value;
        });
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}
export function listDrafts() {
  return run<Summary[]>('readonly', (meta, _data, done) => {
    const read = meta.getAll();
    read.onsuccess = () => done(read.result.sort((a, b) => b.time - a.time));
  });
}
export function storeDraft(docId: string, snapshot: Parked) {
  return queueDraft(docId, () =>
    run<void>('readwrite', (meta, data, done) => {
      const read = meta.getAll();
      read.onsuccess = () => {
        const rows: Summary[] = read.result;
        if (
          rows.length >= 8 ||
          rows.reduce((n, r) => n + r.bytes, snapshot.bytes) > 128 * 1024 * 1024
        ) {
          meta.transaction.abort();
          return;
        }
        const id = crypto.randomUUID();
        meta.add(
          {
            id,
            name: snapshot.path?.split(/[\\/]/).pop() ?? '',
            time: Date.now(),
            bytes: snapshot.bytes,
          },
          id
        );
        data.add(snapshot, id);
        done();
      };
    })
  );
}
export function readDraft(id: string) {
  return queueDraft(id, () =>
    run<Parked | undefined>('readonly', (_meta, data, done) => {
      const read = data.get(id);
      read.onsuccess = () => done(read.result);
    })
  );
}
export function deleteDraft(id: string) {
  return queueDraft(id, () =>
    run<void>('readwrite', (meta, data, done) => {
      meta.delete(id);
      data.delete(id);
      done();
    })
  );
}
