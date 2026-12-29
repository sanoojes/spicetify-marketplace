const DATABASE_NAME = "spicetify-marketplace";
const DATABASE_VERSION = 2;
const STORE_NAME = "settings";
const MARKETPLACE_KEY_PREFIX = "marketplace:";
const LOCAL_STORAGE_MIGRATION_KEY = "internal:local-storage-migrated";
const HYDRATION_RETRY_DELAYS_MS = [150, 400, 1000];

type StoredRecord = {
  key: string;
  value: string;
};

const cache = new Map<string, string>();
const persistedCache = new Map<string, string>();
const cacheRevisions = new Map<string, number>();
let database: IDBDatabase | null = null;
let databasePromise: Promise<IDBDatabase> | null = null;
let databaseUnavailable = false;
let hydrationPromise: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();
let mutationRevision = 0;
let hydrated = false;

function openDatabase(): Promise<IDBDatabase> | null {
  if (databaseUnavailable || !window.indexedDB) return null;
  if (database) return Promise.resolve(database);
  if (databasePromise) return databasePromise;

  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

    request.onupgradeneeded = (event) => {
      const db = request.result;
      const store = db.objectStoreNames.contains(STORE_NAME)
        ? request.transaction?.objectStore(STORE_NAME)
        : db.createObjectStore(STORE_NAME, { keyPath: "key" });

      if (event.oldVersion < 2 && store) {
        store.put({ key: LOCAL_STORAGE_MIGRATION_KEY, value: "1" });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        resetDatabase();
      };
      database = db;
      databasePromise = null;
      resolve(db);
    };

    request.onerror = () => {
      databasePromise = null;
      reject(request.error ?? new Error("Failed to open Marketplace IndexedDB database"));
    };

    request.onblocked = () => {
      databasePromise = null;
      reject(new Error("Marketplace IndexedDB upgrade was blocked"));
    };
  });

  return databasePromise;
}

function readAllRecords(db: IDBDatabase): Promise<StoredRecord[]> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result as StoredRecord[]);
    request.onerror = () => reject(request.error ?? new Error("Failed to read Marketplace IndexedDB records"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Marketplace IndexedDB read aborted"));
  });
}

function writeRecords(db: IDBDatabase, updates: StoredRecord[], removals: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    for (const record of updates) store.put(record);
    for (const key of removals) store.delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Failed to write Marketplace IndexedDB records"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Marketplace IndexedDB write aborted"));
  });
}

function resetDatabase() {
  database?.close();
  database = null;
  databasePromise = null;
}

function disableDatabase() {
  resetDatabase();
  databaseUnavailable = true;
}

function enqueue(operation: () => Promise<void>) {
  const result = mutationQueue.then(operation);
  mutationQueue = result.catch(() => undefined);
  return result;
}

function changedKeys(previous: Map<string, string>, next: Map<string, string>) {
  return new Set([
    ...Array.from(previous.keys()).filter((key) => !next.has(key)),
    ...Array.from(next.entries())
      .filter(([key, value]) => previous.get(key) !== value)
      .map(([key]) => key)
  ]);
}

function replaceMap(target: Map<string, string>, source: Map<string, string>) {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

function reconcileCache(previous: Map<string, string>, next: Map<string, string>, revision: number) {
  for (const key of changedKeys(previous, next)) {
    if ((cacheRevisions.get(key) ?? 0) > revision) continue;
    if (next.has(key)) cache.set(key, next.get(key) as string);
    else cache.delete(key);
    cacheRevisions.set(key, revision);
  }
}

async function persistChanges(previous: Map<string, string>, next: Map<string, string>) {
  const updates = Array.from(next.entries())
    .filter(([key, value]) => previous.get(key) !== value)
    .map(([key, value]) => ({ key, value }));
  const removals = Array.from(previous.keys()).filter((key) => !next.has(key));
  if (updates.length === 0 && removals.length === 0) return;

  const dbPromise = openDatabase();
  if (!dbPromise) {
    for (const { key, value } of updates) window.localStorage.setItem(key, value);
    for (const key of removals) window.localStorage.removeItem(key);
    return;
  }

  const db = await dbPromise;
  await writeRecords(db, updates, removals);
}

function mutateStorage(mutate: (draft: Map<string, string>) => void, optimistic = false) {
  const revision = ++mutationRevision;
  let optimisticPrevious: Map<string, string> | null = null;
  let optimisticNext: Map<string, string> | null = null;

  if (optimistic) {
    optimisticPrevious = new Map(cache);
    optimisticNext = new Map(optimisticPrevious);
    mutate(optimisticNext);
    reconcileCache(optimisticPrevious, optimisticNext, revision);
  }

  const operation = enqueue(async () => {
    await hydrateMarketplaceStorage();
    const previous = new Map(persistedCache);
    const next = new Map(previous);
    mutate(next);
    await persistChanges(previous, next);
    replaceMap(persistedCache, next);
    reconcileCache(previous, next, revision);
  });

  if (!optimistic || !optimisticPrevious || !optimisticNext) return operation;

  return operation.catch((error) => {
    reconcileCache(optimisticNext as Map<string, string>, persistedCache, revision);
    throw error;
  });
}

async function loadIndexedDBCache() {
  const dbPromise = openDatabase();
  if (!dbPromise) return false;

  const db = await dbPromise;
  const records = await readAllRecords(db);
  let localStorageMigrationComplete = false;
  for (const { key, value } of records) {
    if (key === LOCAL_STORAGE_MIGRATION_KEY) {
      localStorageMigrationComplete = true;
      continue;
    }

    cache.set(key, value);
    persistedCache.set(key, value);
  }
  return localStorageMigrationComplete;
}

async function migrateLocalStorage(localStorageMigrationComplete: boolean) {
  const records: StoredRecord[] = [];
  const legacyKeys: string[] = [];
  for (let index = 0; index < window.localStorage.length; index++) {
    const key = window.localStorage.key(index);
    if (!key?.startsWith(MARKETPLACE_KEY_PREFIX)) continue;

    legacyKeys.push(key);
    if (localStorageMigrationComplete || cache.has(key)) continue;

    const value = window.localStorage.getItem(key);
    if (value !== null) records.push({ key, value });
  }
  if (legacyKeys.length === 0 && localStorageMigrationComplete) return;

  const dbPromise = openDatabase();
  let migrationPersisted = false;
  if (dbPromise) {
    try {
      if (!localStorageMigrationComplete) {
        const db = await dbPromise;
        await writeRecords(db, [...records, { key: LOCAL_STORAGE_MIGRATION_KEY, value: "1" }], []);
      }
      migrationPersisted = true;
    } catch (error) {
      console.warn("Marketplace localStorage migration could not be persisted", error);
      disableDatabase();
    }
  }

  if (migrationPersisted) {
    for (const key of legacyKeys) {
      try {
        window.localStorage.removeItem(key);
      } catch (error) {
        console.warn(`Marketplace localStorage migration source ${key} could not be removed`, error);
      }
    }
  }

  for (const { key, value } of records) {
    cache.set(key, value);
    persistedCache.set(key, value);
  }
}

export async function hydrateMarketplaceStorage() {
  if (hydrated) return;
  if (hydrationPromise) return hydrationPromise;

  hydrationPromise = (async () => {
    let localStorageMigrationComplete = false;
    for (let attempt = 0; ; attempt++) {
      try {
        localStorageMigrationComplete = await loadIndexedDBCache();
        break;
      } catch (error) {
        if (attempt >= HYDRATION_RETRY_DELAYS_MS.length) throw error;
        console.warn(
          `Marketplace IndexedDB cache could not be read, retrying (${attempt + 1}/${HYDRATION_RETRY_DELAYS_MS.length})`,
          error
        );
        resetDatabase();
        await new Promise((resolve) => setTimeout(resolve, HYDRATION_RETRY_DELAYS_MS[attempt]));
      }
    }

    await migrateLocalStorage(localStorageMigrationComplete);
    hydrated = true;
  })();

  try {
    await hydrationPromise;
  } catch (error) {
    hydrationPromise = null;
    throw error;
  }
}

export const marketplaceStorage = {
  getItem(key: string) {
    return cache.get(key) ?? null;
  },

  setItem(key: string, value: string) {
    void mutateStorage((draft) => draft.set(key, value), true).catch((error) =>
      console.warn("Marketplace item persistence failed", error)
    );
  },

  async setItemAsync(key: string, value: string) {
    await mutateStorage((draft) => draft.set(key, value));
  },

  removeItem(key: string) {
    void mutateStorage((draft) => draft.delete(key), true).catch((error) =>
      console.warn("Marketplace item removal failed", error)
    );
  },

  async removeItemAsync(key: string) {
    await mutateStorage((draft) => draft.delete(key));
  },

  async mutateAsync(mutate: (draft: Map<string, string>) => void) {
    await mutateStorage(mutate);
  },

  keys() {
    return Array.from(cache.keys());
  },

  entries() {
    return Object.fromEntries(cache.entries()) as Record<string, string>;
  }
};
