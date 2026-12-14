// Minimal promise wrapper around IndexedDB.
// Stores:
//   maps      { id, name, created, pageIndex, pageWidth, pageHeight, rotate, geo, bounds, size, thumb(Blob) }
//   files     { id, pdf(Blob), base(Blob), baseWidth, baseHeight }   (large binary data kept apart from metadata)
//   tracks    { id, name, created, color, points:[[lat,lon,ele,time,acc]...], distance }
//   waypoints { id, name, note, lat, lon, ele, time, color }

const DB_NAME = 'openmap';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ['maps', 'files', 'tracks', 'waypoints']) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export const db = {
  async get(name, id) { return wrap((await store(name)).get(id)); },
  async all(name) { return wrap((await store(name)).getAll()); },
  async put(name, value) { return wrap((await store(name, 'readwrite')).put(value)); },
  async del(name, id) { return wrap((await store(name, 'readwrite')).delete(id)); },
};

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Ask the browser not to evict our data under storage pressure.
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
    return true;
  } catch { return false; }
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch { return null; }
}
