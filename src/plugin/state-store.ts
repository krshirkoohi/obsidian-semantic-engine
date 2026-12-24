/**
 * Browser/iOS-compatible IndexedDB key-value store for large Obsidian sync state
 * (avoids the ~5-10 MB localStorage quota on macOS/iOS WebViews).
 * Reuses a single IndexedDB connection, bounds open/transaction waits with a timeout
 * so iOS WKWebView can never stall startup, and falls back cleanly to legacy storage.
 */

const DB_NAME = 'obsidian-semantic-engine';
const STORE_NAME = 'kv';
const DB_VERSION = 1;
const IDB_TIMEOUT_MS = 1500;

export interface LegacyStorage {
  load(key: string): unknown;
  save(key: string, value: unknown): void;
}

let cachedDbPromise: Promise<IDBDatabase | null> | null = null;

/** Reset cached DB handle (used in tests or after connection close). */
export function resetPersistedStateConnection(): void {
  cachedDbPromise = null;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (cachedDbPromise) return cachedDbPromise;
  cachedDbPromise = new Promise(resolve => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!db) cachedDbPromise = null;
      resolve(db);
    };
    const timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try { db.close(); } catch {}
          cachedDbPromise = null;
        };
        db.onclose = () => { cachedDbPromise = null; };
        finish(db);
      };
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
  return cachedDbPromise;
}

export async function loadPersistedState<T>(key: string, legacy: LegacyStorage): Promise<T | null> {
  const db = await openDb();
  if (db) {
    try {
      const val = await new Promise<T | undefined>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('IndexedDB read timeout')), IDB_TIMEOUT_MS);
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => { clearTimeout(timer); resolve(req.result as T | undefined); };
        req.onerror = () => { clearTimeout(timer); reject(req.error); };
      });
      if (val !== undefined) return val;
    } catch {
      cachedDbPromise = null;
      // Fall through to legacy localStorage.
    }
  }
  const fallback = legacy.load(key);
  if (fallback && typeof fallback === 'object') {
    // Migrate legacy state into IndexedDB transparently in the background.
    if (db) void savePersistedState(key, fallback, legacy);
    return fallback as T;
  }
  return null;
}

export async function savePersistedState(key: string, value: unknown, legacy: LegacyStorage): Promise<void> {
  const db = await openDb();
  if (db) {
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('IndexedDB write timeout')), IDB_TIMEOUT_MS);
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(value, key);
        tx.oncomplete = () => { clearTimeout(timer); resolve(); };
        tx.onerror = () => { clearTimeout(timer); reject(tx.error); };
        tx.onabort = () => { clearTimeout(timer); reject(tx.error || new Error('IndexedDB write aborted')); };
      });
      return;
    } catch {
      cachedDbPromise = null;
      // Fall through to legacy localStorage if IndexedDB write fails.
    }
  }
  try {
    legacy.save(key, value);
  } catch {
    // Ignore quota errors on legacy fallback.
  }
}
