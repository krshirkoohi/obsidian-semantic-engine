/**
 * Browser/iOS-compatible IndexedDB key-value store for large Obsidian sync state
 * (avoids the ~5-10 MB localStorage quota on macOS/iOS WebViews).
 * Falls back cleanly to a sync storage adapter (e.g. app.loadLocalStorage) in
 * environments without IndexedDB and migrates legacy localStorage state once.
 */

const DB_NAME = 'obsidian-semantic-engine';
const STORE_NAME = 'kv';
const DB_VERSION = 1;

export interface LegacyStorage {
  load(key: string): unknown;
  save(key: string, value: unknown): void;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadPersistedState<T>(key: string, legacy: LegacyStorage): Promise<T | null> {
  const db = await openDb();
  if (db) {
    try {
      const val = await new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error);
      });
      if (val !== undefined) return val;
    } catch {
      // Fall through to legacy localStorage.
    }
  }
  const fallback = legacy.load(key);
  if (fallback && typeof fallback === 'object') {
    // Migrate legacy state into IndexedDB transparently.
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
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return;
    } catch {
      // Fall through to legacy localStorage if IndexedDB write fails.
    }
  }
  try {
    legacy.save(key, value);
  } catch {
    // Ignore quota errors on legacy fallback.
  }
}
