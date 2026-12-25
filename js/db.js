const DB_NAME = 'StageFlowConcertDB';
const DB_VERSION = 3;
const STORE_PROJECTS = 'projects';
const STORE_AUDIO = 'audioFiles';
const STORE_AUDIO_META = 'audioMeta';
const STORE_SETTINGS = 'settings';

let _dbPromise = null;

function openDB() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_AUDIO)) {
        db.createObjectStore(STORE_AUDIO, { keyPath: 'songId' });
      }
      if (!db.objectStoreNames.contains(STORE_AUDIO_META)) {
        db.createObjectStore(STORE_AUDIO_META, { keyPath: 'songId' });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        _dbPromise = null;
      };
      db.onclose = () => {
        _dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      _dbPromise = null;
      reject(req.error);
    };
  });
  return _dbPromise;
}

// ---- Projects ----

export async function dbListProjects() {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readonly');
      const req = tx.objectStore(STORE_PROJECTS).getAll();
      req.onsuccess = () => {
        const list = (req.result || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function dbGetProject(id) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readonly');
      const req = tx.objectStore(STORE_PROJECTS).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function dbPutProject(record) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      const req = tx.objectStore(STORE_PROJECTS).put(record);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return false;
  }
}

export async function dbDeleteProject(id) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      const req = tx.objectStore(STORE_PROJECTS).delete(id);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return false;
  }
}

// ---- Single-File Audio Blobs (Memory-safe separated metadata + binary store) ----

export async function dbPutAudioBlob(songId, file) {
  try {
    const db = await openDB();
    const now = Date.now();
    const metaRecord = {
      songId,
      fileName: file.name || 'audio',
      mimeType: file.type || 'audio/mpeg',
      size: file.size || 0,
      updatedAt: now,
    };
    const blobRecord = {
      ...metaRecord,
      blob: file,
    };
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_AUDIO, STORE_AUDIO_META], 'readwrite');
      tx.objectStore(STORE_AUDIO).put(blobRecord);
      tx.objectStore(STORE_AUDIO_META).put(metaRecord);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return false;
  }
}

export async function dbGetAudioBlob(songId) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIO, 'readonly');
      const req = tx.objectStore(STORE_AUDIO).get(songId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function dbCopyAudioBlob(fromSongId, toSongId) {
  try {
    const existing = await dbGetAudioBlob(fromSongId);
    if (!existing || !existing.blob) return false;
    const db = await openDB();
    const now = Date.now();
    const metaRecord = {
      songId: toSongId,
      fileName: existing.fileName,
      mimeType: existing.mimeType,
      size: existing.size,
      updatedAt: now,
    };
    const blobRecord = {
      ...metaRecord,
      blob: existing.blob,
    };
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_AUDIO, STORE_AUDIO_META], 'readwrite');
      tx.objectStore(STORE_AUDIO).put(blobRecord);
      tx.objectStore(STORE_AUDIO_META).put(metaRecord);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return false;
  }
}

// Reads ONLY lightweight metadata store (never loads audio binary blobs into RAM!)
// Automatically migrates legacy v2 audioFiles records one-by-one via cursor if needed.
export async function dbListAudioBlobMeta() {
  try {
    const db = await openDB();
    const metaList = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIO_META, 'readonly');
      const req = tx.objectStore(STORE_AUDIO_META).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    if (metaList.length > 0) {
      return metaList;
    }

    // Check if legacy v2 blobs exist using key-only check first (zero blob RAM)
    const blobKeys = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIO, 'readonly');
      const req = tx.objectStore(STORE_AUDIO).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    if (blobKeys.length === 0) return [];

    // Migrate one record at a time via cursor so we never hold all blobs in memory at once
    const migrated = [];
    await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_AUDIO, STORE_AUDIO_META], 'readwrite');
      const audioStore = tx.objectStore(STORE_AUDIO);
      const metaStore = tx.objectStore(STORE_AUDIO_META);
      const cursorReq = audioStore.openCursor();
      cursorReq.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        const val = cursor.value;
        const meta = {
          songId: val.songId,
          fileName: val.fileName || 'audio',
          mimeType: val.mimeType || 'audio/mpeg',
          size: val.size || 0,
          updatedAt: val.updatedAt || Date.now(),
        };
        metaStore.put(meta);
        migrated.push(meta);
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return migrated;
  } catch {
    return [];
  }
}

export async function dbDeleteAudioBlob(songId) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_AUDIO, STORE_AUDIO_META], 'readwrite');
      tx.objectStore(STORE_AUDIO).delete(songId);
      tx.objectStore(STORE_AUDIO_META).delete(songId);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return false;
  }
}

export async function dbCleanupOrphanAudioBlobs(validSongIdSet) {
  try {
    const db = await openDB();
    const keys = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_AUDIO, 'readonly');
      const req = tx.objectStore(STORE_AUDIO).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    const orphans = keys.filter((k) => !validSongIdSet.has(k));
    if (orphans.length === 0) return 0;
    await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_AUDIO, STORE_AUDIO_META], 'readwrite');
      const audioStore = tx.objectStore(STORE_AUDIO);
      const metaStore = tx.objectStore(STORE_AUDIO_META);
      for (const k of orphans) {
        audioStore.delete(k);
        metaStore.delete(k);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return orphans.length;
  } catch {
    return 0;
  }
}

// ---- Settings / FileSystemDirectoryHandle Persistence ----

export async function dbPutSetting(key, value) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SETTINGS, 'readwrite');
      const req = tx.objectStore(STORE_SETTINGS).put({ key, value, updatedAt: Date.now() });
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return false;
  }
}

export async function dbGetSetting(key) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const req = tx.objectStore(STORE_SETTINGS).get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function dbDeleteSetting(key) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_SETTINGS, 'readwrite');
      const req = tx.objectStore(STORE_SETTINGS).delete(key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return false;
  }
}
