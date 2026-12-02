// Chunked IndexedDB export storage shared by background.mjs, sidepanel.mjs, and offscreen.
// Stores finalized exports as lightweight metadata + 5,000-comment compact chunks + a separate
// lazy-loaded avatars map keyed by authorChannelId, avoiding chrome.storage.local freezes and
// Chrome's 64 MiB single-message IPC limit.

export const DB_NAME = 'ytct-exports';
export const DB_VERSION = 1;
export const CHUNK_SIZE = 5000;

let dbPromise = null;
let customIdb = null;

function idbApi() {
  return customIdb || (typeof indexedDB !== 'undefined' ? indexedDB : null);
}

export function setIndexedDbForTests(mock) {
  customIdb = mock || null;
  dbPromise = null;
}

export function hasIndexedDb() {
  const api = idbApi();
  return !!api && typeof api.open === 'function';
}

function reqPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

export function openExportDb() {
  if (!hasIndexedDb()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = idbApi().open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('chunks')) {
        const chunks = db.createObjectStore('chunks', { keyPath: 'id' });
        chunks.createIndex('by_key', 'key', { unique: false });
      }
      if (!db.objectStoreNames.contains('avatars')) {
        db.createObjectStore('avatars', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try { db.close(); } catch {}
        if (dbPromise) dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Could not open IndexedDB export store.'));
    };
  });
  return dbPromise;
}

function yieldTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function byteSizeOf(value) {
  try {
    return new Blob([JSON.stringify(value)]).size;
  } catch {
    return JSON.stringify(value).length;
  }
}

function deleteChunksForKey(db, key, fromIndex = 0) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('chunks', 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
    const store = tx.objectStore('chunks');
    const req = store.index('by_key').getAllKeys(key);
    req.onsuccess = () => {
      const keys = Array.isArray(req.result) ? req.result : [];
      if (fromIndex === 0) {
        for (const k of keys) store.delete(k);
      } else {
        const prefix = key + '#';
        for (const k of keys) {
          const n = Number(String(k).slice(prefix.length));
          if (!Number.isFinite(n) || n >= fromIndex) store.delete(k);
        }
      }
    };
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed.'));
  });
}

export async function putExportChunked(key, entry, {
  ephemeral = false,
  tabId = null,
  chunkSize = CHUNK_SIZE,
  pageId = '',
  avatarsOverride = null,
} = {}) {
  const db = await openExportDb();
  if (!db) throw new Error('IndexedDB is unavailable.');
  const { packComment, compactAvatarUrl } = YTCT;
  const sizePerChunk = Math.max(1, Math.min(20000, Math.floor(Number(chunkSize) || CHUNK_SIZE)));
  let totalBytes = 0;

  // Markdown-only imported export (no structured snapshot).
  if (!entry.snapshot) {
    const metaRecord = {
      key,
      stem: entry.stem || '',
      markdown: entry.markdown || '',
      ...(entry.transcript ? { transcript: entry.transcript } : {}),
      snapshotMeta: null,
      totalComments: 0,
      chunkCount: 0,
      chunkSize: sizePerChunk,
      hasAvatars: false,
      bytes: 0,
      savedAt: Date.now(),
      pageId: pageId || '',
      ephemeral: !!ephemeral,
      tabId: Number.isInteger(tabId) && tabId > 0 ? tabId : null,
    };
    metaRecord.bytes = byteSizeOf(metaRecord);
    await deleteChunksForKey(db, key, 0);
    const tx = db.transaction(['meta', 'avatars'], 'readwrite');
    tx.objectStore('meta').put(metaRecord);
    tx.objectStore('avatars').delete(key);
    await txDone(tx);
    return { bytes: metaRecord.bytes, chunkCount: 0, totalComments: 0, hasAvatars: false };
  }

  const snap = entry.snapshot;
  const allComments = Array.isArray(snap.comments) ? snap.comments : [];
  const avatars = Object.create(null);
  const incomingAvatars = avatarsOverride || snap.avatars;
  if (incomingAvatars && typeof incomingAvatars === 'object') {
    for (const [cid, val] of Object.entries(incomingAvatars)) {
      if (!cid || cid === '__proto__' || cid === 'constructor' || cid === 'prototype') continue;
      const comp = compactAvatarUrl(val);
      if (comp) avatars[cid] = comp;
    }
  }

  // Write comments in chunks of `sizePerChunk` compact records so no single transaction stalls the UI.
  let chunkIndex = 0;
  for (let offset = 0; offset < allComments.length; offset += sizePerChunk) {
    const slice = allComments.slice(offset, offset + sizePerChunk);
    const packed = [];
    for (const comment of slice) {
      const p = packComment(comment, avatars);
      if (p) packed.push(p);
    }
    const chunkRecord = { id: key + '#' + chunkIndex, key, index: chunkIndex, comments: packed };
    totalBytes += byteSizeOf(chunkRecord);
    const tx = db.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').put(chunkRecord);
    await txDone(tx);
    chunkIndex++;
    if (offset + sizePerChunk < allComments.length) await yieldTick();
  }

  // Remove any leftover trailing chunks from an earlier larger export for this key.
  await deleteChunksForKey(db, key, chunkIndex);

  const avatarMap = { ...avatars };
  const hasAvatars = Object.keys(avatarMap).length > 0;
  if (hasAvatars) {
    const avRecord = { key, map: avatarMap };
    totalBytes += byteSizeOf(avRecord);
    const avTx = db.transaction('avatars', 'readwrite');
    avTx.objectStore('avatars').put(avRecord);
    await txDone(avTx);
  } else {
    const avTx = db.transaction('avatars', 'readwrite');
    avTx.objectStore('avatars').delete(key);
    await txDone(avTx);
  }

  const metaRecord = {
    key,
    stem: entry.stem || '',
    ...(entry.transcript ? { transcript: entry.transcript } : {}),
    snapshotMeta: {
      source: snap.source,
      metadata: snap.metadata,
      exportedAt: snap.exportedAt,
      startedAt: snap.startedAt || null,
      reportedCount: snap.reportedCount || 0,
      collection: snap.collection,
      stats: snap.stats,
    },
    totalComments: allComments.length,
    chunkCount: chunkIndex,
    chunkSize: sizePerChunk,
    hasAvatars,
    bytes: 0,
    savedAt: Date.now(),
    pageId: pageId || '',
    ephemeral: !!ephemeral,
    tabId: Number.isInteger(tabId) && tabId > 0 ? tabId : null,
  };
  totalBytes += byteSizeOf(metaRecord);
  metaRecord.bytes = totalBytes;

  const metaTx = db.transaction('meta', 'readwrite');
  metaTx.objectStore('meta').put(metaRecord);
  await txDone(metaTx);

  return { bytes: totalBytes, chunkCount: chunkIndex, totalComments: allComments.length, hasAvatars };
}

export async function getExportMeta(key) {
  const db = await openExportDb();
  if (!db) return null;
  const tx = db.transaction('meta', 'readonly');
  const rec = await reqPromise(tx.objectStore('meta').get(key));
  return rec || null;
}

export async function getExportChunk(key, index) {
  const db = await openExportDb();
  if (!db) return null;
  const tx = db.transaction('chunks', 'readonly');
  const rec = await reqPromise(tx.objectStore('chunks').get(key + '#' + index));
  return rec || null;
}

export async function getExportAvatars(key) {
  const db = await openExportDb();
  if (!db) return null;
  const tx = db.transaction('avatars', 'readonly');
  const rec = await reqPromise(tx.objectStore('avatars').get(key));
  return rec?.map && typeof rec.map === 'object' ? rec.map : null;
}

export async function readExportEntry(key, { includeAvatars = false } = {}) {
  const meta = await getExportMeta(key);
  if (!meta) return null;
  if (!meta.snapshotMeta) {
    return {
      stem: meta.stem || '',
      markdown: meta.markdown || '',
      ...(meta.transcript ? { transcript: meta.transcript } : {}),
    };
  }
  const { unpackComment } = YTCT;
  const comments = [];
  for (let i = 0; i < (meta.chunkCount || 0); i++) {
    const chunk = await getExportChunk(key, i);
    if (Array.isArray(chunk?.comments)) {
      for (const raw of chunk.comments) {
        const unpacked = unpackComment(raw);
        if (unpacked) comments.push(unpacked);
      }
    }
    if (i + 1 < (meta.chunkCount || 0)) await yieldTick();
  }
  const avatars = includeAvatars && meta.hasAvatars ? await getExportAvatars(key) : null;
  return {
    stem: meta.stem || '',
    snapshot: {
      ...meta.snapshotMeta,
      ...(avatars ? { avatars } : {}),
      hasAvatars: !!meta.hasAvatars,
      comments,
    },
    ...(meta.transcript ? { transcript: meta.transcript } : {}),
  };
}

export async function deleteExport(key) {
  const db = await openExportDb();
  if (!db) return;
  await deleteChunksForKey(db, key, 0);
  const tx = db.transaction(['meta', 'avatars'], 'readwrite');
  tx.objectStore('meta').delete(key);
  tx.objectStore('avatars').delete(key);
  await txDone(tx);
}

export async function clearAllExports() {
  const db = await openExportDb();
  if (!db) return;
  const tx = db.transaction(['meta', 'chunks', 'avatars'], 'readwrite');
  tx.objectStore('meta').clear();
  tx.objectStore('chunks').clear();
  tx.objectStore('avatars').clear();
  await txDone(tx);
}

export async function listExportMetas() {
  const db = await openExportDb();
  if (!db) return [];
  const tx = db.transaction('meta', 'readonly');
  const rows = await reqPromise(tx.objectStore('meta').getAll());
  return Array.isArray(rows) ? rows : [];
}

export async function writeExportChunk(key, index, compactComments) {
  const db = await openExportDb();
  if (!db) throw new Error('IndexedDB is unavailable.');
  const chunkRecord = { id: key + '#' + index, key, index, comments: compactComments };
  const bytes = byteSizeOf(chunkRecord);
  const tx = db.transaction('chunks', 'readwrite');
  tx.objectStore('chunks').put(chunkRecord);
  await txDone(tx);
  return { bytes };
}

export async function writeExportAvatars(key, avatarMap) {
  const db = await openExportDb();
  if (!db) throw new Error('IndexedDB is unavailable.');
  const entries = avatarMap && typeof avatarMap === 'object' ? Object.keys(avatarMap) : [];
  if (!entries.length) {
    const tx = db.transaction('avatars', 'readwrite');
    tx.objectStore('avatars').delete(key);
    await txDone(tx);
    return { bytes: 0, hasAvatars: false };
  }
  const avRecord = { key, map: avatarMap };
  const bytes = byteSizeOf(avRecord);
  const tx = db.transaction('avatars', 'readwrite');
  tx.objectStore('avatars').put(avRecord);
  await txDone(tx);
  return { bytes, hasAvatars: true };
}

export async function finalizeChunkedWrite(key, {
  stem = '',
  transcript = null,
  snapshotMeta = null,
  totalComments = 0,
  chunkCount = 0,
  chunkSize = CHUNK_SIZE,
  hasAvatars = false,
  bytes = 0,
  pageId = '',
  ephemeral = false,
  tabId = null,
} = {}) {
  const db = await openExportDb();
  if (!db) throw new Error('IndexedDB is unavailable.');
  await deleteChunksForKey(db, key, chunkCount);
  const metaRecord = {
    key,
    stem,
    ...(transcript ? { transcript } : {}),
    snapshotMeta,
    totalComments,
    chunkCount,
    chunkSize,
    hasAvatars: !!hasAvatars,
    bytes: 0,
    savedAt: Date.now(),
    pageId: pageId || '',
    ephemeral: !!ephemeral,
    tabId: Number.isInteger(tabId) && tabId > 0 ? tabId : null,
  };
  const totalBytes = bytes + byteSizeOf(metaRecord);
  metaRecord.bytes = totalBytes;
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put(metaRecord);
  await txDone(tx);
  return { bytes: totalBytes, chunkCount, totalComments, hasAvatars: !!hasAvatars };
}

export async function deleteEphemeralForTab(tabId, keepKey = '') {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  const metas = await listExportMetas();
  for (const meta of metas) {
    if (meta.ephemeral && meta.tabId === tabId && meta.key !== keepKey) {
      await deleteExport(meta.key).catch(() => {});
    }
  }
}
