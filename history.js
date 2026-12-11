// Closed-tab history: every tab you close is kept for 90 days, with a small
// thumbnail, so the grid's search can find it again.
//
// Stored in IndexedDB (shared by the service worker and the grid page):
//   closed: { id, url, title, closedAt }   (indexed by closedAt)
//   thumbs: Blob keyed by the closed record's id (loaded only when shown)

const DB_NAME = 'tabgrid';
const DB_VERSION = 1;
export const RETENTION_DAYS = 90;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      const closed = d.createObjectStore('closed', { keyPath: 'id', autoIncrement: true });
      closed.createIndex('closedAt', 'closedAt');
      d.createObjectStore('thumbs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

// Run `fn` in a transaction; resolves when it commits with whatever `fn`
// returned (or the request's result, if it returned an IDBRequest).
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    const out = fn(t);
    t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// entries: [{ url, title, closedAt, thumb?: Blob }]
export function addClosed(entries) {
  return tx(['closed', 'thumbs'], 'readwrite', (t) => {
    const closed = t.objectStore('closed');
    const thumbs = t.objectStore('thumbs');
    for (const { thumb, ...record } of entries) {
      const req = closed.add(record);
      if (thumb) req.onsuccess = () => thumbs.put(thumb, req.result);
    }
  });
}

// All records (no thumbnails), oldest first.
export function allClosed() {
  return tx(['closed'], 'readonly', (t) => t.objectStore('closed').index('closedAt').getAll());
}

export function getThumb(id) {
  return tx(['thumbs'], 'readonly', (t) => t.objectStore('thumbs').get(id));
}

export function count() {
  return tx(['closed'], 'readonly', (t) => t.objectStore('closed').count());
}

// Delete everything older than the retention window. Returns how many went.
export function prune(now = Date.now()) {
  return tx(['closed', 'thumbs'], 'readwrite', (t) => {
    const thumbs = t.objectStore('thumbs');
    const range = IDBKeyRange.upperBound(now - RETENTION_MS, true);
    const result = { deleted: 0 };
    t.objectStore('closed').index('closedAt').openCursor(range).onsuccess = (e) => {
      const cursor = e.target.result;
      if (!cursor) return;
      thumbs.delete(cursor.primaryKey);
      cursor.delete();
      result.deleted++;
      cursor.continue();
    };
    return result;
  });
}
