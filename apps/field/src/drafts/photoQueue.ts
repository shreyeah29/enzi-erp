/**
 * Photos waiting to be uploaded (spec §3.1 "Draft capture works on poor connections"). A captured photo is stored
 * on the device first, in IndexedDB (images are too large for localStorage), then uploaded; it leaves the queue only
 * when the upload and the attach call succeed. Each entry keeps the Idempotency-Key of its upload so a retry, even
 * after the app restarts, reuses it. Where IndexedDB is missing (old browsers, tests) the queue lives in memory.
 */
export interface PendingPhoto {
  id: string;
  /** Owner record, for example `qa:<inspectionId>` or `prd:<poId>`. */
  owner: string;
  blob: Blob;
  name: string;
  type: string;
  capturedAt: string;
  key: string;
}

const DB = 'enzi-field';
const STORE = 'pending-photos';
const memory = new Map<string, PendingPhoto>();

function openDb(): Promise<IDBDatabase | null> {
  const idb = globalThis.indexedDB;
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = idb.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: 'id' });
        s.createIndex('owner', 'owner');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function addPending(p: PendingPhoto): Promise<void> {
  memory.set(p.id, p);
  const db = await openDb();
  if (!db) return;
  try {
    await done(db.transaction(STORE, 'readwrite').objectStore(STORE).put(p));
  } catch {
    // Storage full: the photo stays in memory for this session.
  } finally {
    db.close();
  }
}

export async function listPending(owner: string): Promise<PendingPhoto[]> {
  const db = await openDb();
  const fromMemory = [...memory.values()].filter((p) => p.owner === owner);
  if (!db) return fromMemory;
  try {
    const rows = await done(
      db.transaction(STORE, 'readonly').objectStore(STORE).index('owner').getAll(owner) as IDBRequest<
        PendingPhoto[]
      >,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const p of fromMemory) byId.set(p.id, p);
    return [...byId.values()].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  } catch {
    return fromMemory;
  } finally {
    db.close();
  }
}

export async function removePending(id: string): Promise<void> {
  memory.delete(id);
  const db = await openDb();
  if (!db) return;
  try {
    await done(db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id));
  } catch {
    // ignore
  } finally {
    db.close();
  }
}

/** Test helper. */
export function clearMemoryQueue(): void {
  memory.clear();
}
