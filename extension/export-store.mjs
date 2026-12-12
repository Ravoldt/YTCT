// Chunked IndexedDB export storage shared by background.mjs, sidepanel.mjs, and offscreen.
// Stores finalized exports as lightweight metadata + 5,000-comment compact chunks + a separate
// lazy-loaded avatars map keyed by authorChannelId, avoiding chrome.storage.local freezes and
// Chrome's 64 MiB single-message IPC limit.

import { normalizeCollection } from './export-entry.mjs';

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

// Never overwrite published chunks in place. The pending row owns all data until
// a single transaction swaps the public pointer and removes the previous data.
const stores = ['meta', 'chunks', 'avatars'];

function removeData(tx, owner) {
  const chunks = tx.objectStore('chunks');
  const keys = chunks.index('by_key').getAllKeys(owner);
  keys.onsuccess = () => {
    for (const id of keys.result) chunks.delete(id);
  };
  tx.objectStore('avatars').delete(owner);
}

export async function beginExportWrite(sourceKey, { tabId, pageId = '' } = {}) {
  const db = await openExportDb();
  if (!db) throw new Error('IndexedDB is unavailable.');
  const key = 'pending:' + crypto.randomUUID();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({
    key, sourceKey, pending: true, tabId, pageId, savedAt: Date.now(),
    chunkCount: 0, totalComments: 0, bytes: 0, hasAvatars: false,
  });
  await txDone(tx);
  return key;
}

// Check ownership in the same transaction as each write. A cancelled producer
// cannot recreate chunks after a tab closes or the user clears storage.
async function updatePending(key, tables, update) {
  const db = await openExportDb();
  if (!db) throw new Error('IndexedDB is unavailable.');
  const tx = db.transaction(['meta', ...tables], 'readwrite');
  const meta = tx.objectStore('meta');
  const request = meta.get(key);
  let result;
  let failure;
  request.onsuccess = () => {
    const row = request.result;
    try {
      if (!row?.pending) throw new Error('Export transfer expired or was cancelled.');
      result = update(row, tx);
      if (result !== null) meta.put({ ...row, savedAt: Date.now() });
    } catch (error) {
      failure = error;
      tx.abort();
    }
  };
  try { await txDone(tx); } catch (error) { throw failure || error; }
  if (failure) throw failure;
  return result;
}

export function writeExportChunk(key, index, comments) {
  const record = { id: key + '#' + index, key, index, comments };
  const bytes = byteSizeOf(record);
  return updatePending(key, ['chunks'], (row, tx) => {
    if (row.ready || row.chunkCount !== index || !comments.length) throw new Error('Invalid export chunk sequence.');
    tx.objectStore('chunks').put(record);
    row.chunkCount++;
    row.totalComments += comments.length;
    row.bytes += bytes;
    return { bytes };
  });
}

export function writeExportAvatars(key, map) {
  if (!map || !Object.keys(map).length) return;
  const record = { key, map };
  const bytes = byteSizeOf(record);
  return updatePending(key, ['avatars'], (row, tx) => {
    if (row.ready || row.hasAvatars) throw new Error('Unexpected avatar data.');
    tx.objectStore('avatars').put(record);
    row.hasAvatars = true;
    row.bytes += bytes;
  });
}

export function finalizeChunkedWrite(key, { stem, snapshotMeta, markdown, transcript, chunkSize = CHUNK_SIZE, totalComments, chunkCount }) {
  return updatePending(key, [], (row) => {
    if (row.ready || row.totalComments !== totalComments || row.chunkCount !== chunkCount) {
      throw new Error('Incomplete export transfer. Please collect again.');
    }
    Object.assign(row, {
      ready: true, stem, snapshotMeta, chunkSize,
      ...(snapshotMeta ? {} : { markdown: markdown || '' }),
      ...(transcript ? { transcript } : {}),
    });
    row.bytes += byteSizeOf(row);
    return { generation: key, bytes: row.bytes, chunkCount, totalComments, hasAvatars: row.hasAvatars };
  });
}

export function publishExport(generation, key, ephemeral) {
  return updatePending(generation, ['chunks', 'avatars'], (row, tx) => {
    if (!row.ready) throw new Error('Incomplete export transfer.');
    const { pending, ready, sourceKey, ...data } = row;
    const meta = tx.objectStore('meta');
    const previous = meta.get(key);
    previous.onsuccess = () => {
      if (previous.result) removeData(tx, previous.result.generation || key);
      meta.put({ ...data, key, generation, ephemeral, savedAt: Date.now() });
      meta.delete(generation);
    };
    return null;
  });
}

export async function putExportChunked(key, entry, {
  ephemeral = false,
  tabId = null,
  chunkSize = CHUNK_SIZE,
  pageId = '',
  avatarsOverride = null,
  defer = false,
} = {}) {
  const generation = await beginExportWrite(key, { tabId, pageId });
  try {
    const { packComment, compactAvatarUrl } = YTCT;
    const sizePerChunk = Math.max(1, Math.min(20000, Math.floor(Number(chunkSize) || CHUNK_SIZE)));
    const snap = entry.snapshot;
    const allComments = Array.isArray(snap?.comments) ? snap.comments : [];
    const avatars = Object.create(null);
    const incomingAvatars = avatarsOverride || snap?.avatars;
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
      await writeExportChunk(generation, chunkIndex++, packed);
      if (offset + sizePerChunk < allComments.length) await yieldTick();
    }
    await writeExportAvatars(generation, avatars);
    const staged = await finalizeChunkedWrite(generation, {
      stem: entry.stem || '',
      transcript: entry.transcript,
      markdown: entry.markdown,
      snapshotMeta: snap ? {
        source: snap.source,
        metadata: snap.metadata,
        exportedAt: snap.exportedAt,
        startedAt: snap.startedAt || null,
        reportedCount: snap.reportedCount || 0,
        collection: snap.collection,
        stats: snap.stats,
      } : null,
      totalComments: allComments.length,
      chunkCount: chunkIndex,
      chunkSize: sizePerChunk,
    });
    if (!defer) await publishExport(generation, key, ephemeral);
    return staged;
  } catch (error) {
    await deleteExport(generation).catch(() => {});
    throw error;
  }
}

export async function getExportMeta(key) {
  const db = await openExportDb();
  if (!db) return null;
  const tx = db.transaction('meta', 'readonly');
  const rec = await reqPromise(tx.objectStore('meta').get(key));
  if (rec?.snapshotMeta && !rec.generation && !rec.pending) {
    const snap = rec.snapshotMeta;
    snap.collection = normalizeCollection(snap.collection, snap.stats);
  }
  return rec || null;
}

export async function getExportChunk(key, index, meta = null) {
  const owner = (meta || await getExportMeta(key))?.generation || key;
  const db = await openExportDb();
  if (!db) return null;
  const tx = db.transaction('chunks', 'readonly');
  const rec = await reqPromise(tx.objectStore('chunks').get(owner + '#' + index));
  return rec || null;
}

export async function getExportAvatars(key, meta = null) {
  const owner = (meta || await getExportMeta(key))?.generation || key;
  const db = await openExportDb();
  if (!db) return null;
  const tx = db.transaction('avatars', 'readonly');
  const rec = await reqPromise(tx.objectStore('avatars').get(owner));
  return rec?.map && typeof rec.map === 'object' ? rec.map : null;
}

export async function readExportEntry(key, { includeAvatars = false, meta = null } = {}) {
  meta ||= await getExportMeta(key);
  if (!meta || meta.pending) return null;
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
    const chunk = await getExportChunk(key, i, meta);
    if (!Array.isArray(chunk?.comments)) throw new Error('Export changed or is incomplete. Please reload it.');
    for (const raw of chunk.comments) {
      const unpacked = unpackComment(raw);
      if (unpacked) comments.push(unpacked);
    }
    if (i + 1 < (meta.chunkCount || 0)) await yieldTick();
  }
  if (comments.length !== meta.totalComments) throw new Error('Incomplete export. Please collect again.');
  const avatars = includeAvatars && meta.hasAvatars ? await getExportAvatars(key, meta) : null;
  return {
    stem: meta.stem || '',
    // A lazy reader must never fall through to a newer export for the same video.
    ...(meta.hasAvatars && !includeAvatars ? { avatarKey: meta.generation || key } : {}),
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
  const tx = db.transaction(stores, 'readwrite');
  const meta = tx.objectStore('meta');
  const request = meta.get(key);
  request.onsuccess = () => {
    if (!request.result) return;
    removeData(tx, request.result.generation || key);
    meta.delete(key);
  };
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

// Older versions could leave chunks behind without any metadata at all.
export async function sweepUnownedData() {
  const db = await openExportDb();
  if (!db) return;
  const tx = db.transaction(stores, 'readwrite');
  const rows = tx.objectStore('meta').getAll();
  rows.onsuccess = () => {
    const owners = new Set(rows.result.map((row) => row.generation || row.key));
    for (const name of ['chunks', 'avatars']) {
      const store = tx.objectStore(name);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result) {
          const owner = name === 'chunks' ? key.slice(0, key.lastIndexOf('#')) : key;
          if (!owners.has(owner)) store.delete(key);
        }
      };
    }
  };
  await txDone(tx);
}

export async function deleteEphemeralForTab(tabId, keepKey = '') {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  const metas = await listExportMetas();
  for (const meta of metas) {
    if ((meta.ephemeral || meta.pending) && meta.tabId === tabId && meta.key !== keepKey) {
      await deleteExport(meta.key).catch(() => {});
    }
  }
}
