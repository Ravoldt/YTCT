import './common.js';
import { loadedModel, modelName, unloadModel } from './ollama.mjs';
import { connectLoopback, hasOllamaAccess, relayLoopback, teardownLoopback } from './loopback-worker.mjs';
import {
  connectOffscreen, exportStreamAbort, exportStreamChunk, exportStreamFinish, exportStreamStart, saveDownload,
} from './offscreen-worker.mjs';
import { normalizeCollection, normalizeComment, normalizeEntry, normalizeMetadata, sanitizeAvatars } from './export-entry.mjs';
import {
  CHUNK_SIZE, beginExportWrite, clearAllExports, deleteEphemeralForTab, deleteExport, finalizeChunkedWrite, getExportAvatars,
  getExportChunk, getExportMeta, hasIndexedDb, listExportMetas, putExportChunked, readExportEntry,
  publishExport, sweepUnownedData, writeExportAvatars, writeExportChunk,
} from './export-store.mjs';
import {
  activateLlmProfile, activeLocalProfile, activeOllamaModel, connectLlmChat, deleteLlmProfile,
  getLlmConfig, getLlmModelInfo, listLlmModels, revealLlmKey, saveLlmProfile, saveLlmSystemPrompt,
  testLlmConnection, unloadLocalServerModel,
} from './llm-worker.mjs';
import { lookupPricingInWorker, PRICING_TTL_MS } from './pricing.mjs';
import { DEFAULT_TELEMETRY_PINS } from './telemetry.mjs';
import { createMobileWorker } from './mobile-worker.mjs';

const { settingsDefaults, sourceKey, isMediaSource } = YTCT;
const hour = 3600000;
const entryKey = (key) => 'export:' + key;
const panelPath = (tabId) => 'sidepanel.html?tab=' + tabId;
const youtube = 'https://www.youtube.com';

// API keys and profile data are only available to extension contexts, never to content scripts or pages.
const protectStorage = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
]);
protectStorage.catch(() => {});

let cacheQueue = Promise.resolve();
let modelQueue = Promise.resolve();
let localIdleTimer = null;
const activeChats = new Map();
const tabHandoffs = new Map();
const directStreams = new Map();

function cacheTask(action) {
  const task = cacheQueue.then(action);
  cacheQueue = task.catch(() => {});
  return task;
}

function modelTask(action) {
  const task = modelQueue.then(action);
  modelQueue = task.catch(() => {});
  return task;
}

function tabFromPanel(sender) {
  try {
    if (sender.id !== chrome.runtime.id || sender.tab) return null;
    const url = new URL(sender.url);
    if (url.origin !== new URL(chrome.runtime.getURL('')).origin || url.pathname !== '/sidepanel.html') return null;
    const tabId = Number(url.searchParams.get('tab'));
    return Number.isInteger(tabId) && tabId > 0 ? tabId : null;
  } catch { return null; }
}

async function panelDocument(sender) {
  // Chrome gives side panels a document ID in getContexts even when MessageSender omits it.
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'], documentUrls: [sender.url] });
  return contexts.find((context) => !sender.documentId || context.documentId === sender.documentId)?.documentId;
}

function tabFromContent(sender) {
  try {
    return sender.id === chrome.runtime.id && sender.frameId === 0 && !sender.tab?.incognito
      && new URL(sender.url).origin === youtube && sender.tab?.id > 0 ? sender.tab.id : null;
  } catch { return null; }
}

async function sessionValue(key, fallback) {
  return (await chrome.storage.session.get(key))[key] ?? fallback;
}

function bounded(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.trunc(number))) : fallback;
}

function normalizeSettings(raw = {}) {
  const s = { ...settingsDefaults, ...raw };
  const legacyBefore = raw.highlightBefore === undefined && raw.highlightOffset !== undefined
    ? Math.max(0, -Number(raw.highlightOffset)) : s.highlightBefore;
  const before = bounded(legacyBefore, 3, 0, 120);
  const legacyAfter = raw.highlightAfter === undefined && raw.highlightDuration !== undefined
    ? Math.max(0, Number(raw.highlightDuration) - before) : s.highlightAfter;
  const rawReplyBatch = raw.allReplies === true ? 0 : s.replyBatch;
  return {
    format: s.format === 'json' ? 'json' : 'markdown',
    shareTranscript: s.shareTranscript === true,
    saveChatHistory: s.saveChatHistory === true,
    chatHistoryDays: [1, 7, 30, 90, 365].includes(Number(s.chatHistoryDays)) ? Number(s.chatHistoryDays) : 0,
    autoCollect: s.autoCollect === true,
    cacheEnabled: s.cacheEnabled === true,
    debugOllama: !!s.debugOllama,
    contextWindow: bounded(s.contextWindow, 32768, 1024, 2097152),
    highlightBefore: before,
    highlightAfter: bounded(legacyAfter, 3, 0, 120),
    cacheDays: bounded(s.cacheDays, 7, 1, 3650),
    cacheMB: bounded(s.cacheMB, 100, 1, 1000),
    unusedCacheHours: bounded(s.unusedCacheHours, 24, 1, 8760),
    replyBatch: bounded(rawReplyBatch, 10, 0, 10000),
    fontScale: bounded(s.fontScale, 100, 70, 160),
    stackComments: s.stackComments !== false,
    stackWindow: bounded(s.stackWindow, 3, 0, 60),
    linkTheater: s.linkTheater === true,
    excludeLiveTheater: s.excludeLiveTheater === true,
    defaultViewMode: ['top', 'newest', 'timestamps'].includes(s.defaultViewMode) ? s.defaultViewMode : 'top',
    autoRefreshEnabled: s.autoRefreshEnabled === true,
    autoRefreshMinNew: bounded(s.autoRefreshMinNew, 5, 0, 10000),
    autoRefreshMinutes: bounded(s.autoRefreshMinutes, 5, 0, 1440),
    commentSizeLimitMB: YTCT.normalizeCommentSizeLimitMB(s.commentSizeLimitMB),
    largeLimitWarned: s.largeLimitWarned === true,
    oversizedCollectSort: s.oversizedCollectSort === 'newest' ? 'newest' : 'top',
    autoScrollEnabled: s.autoScrollEnabled === true,
    autoScrollWpm: bounded(s.autoScrollWpm, 200, 60, 600),
    autoScrollDurationMs: bounded(s.autoScrollDurationMs, 500, 100, 2000),
    defaultSearchMode: ['exact', 'fuzzy', 'semantic'].includes(s.defaultSearchMode) ? s.defaultSearchMode : 'fuzzy',
    semanticSearchEnabled: s.semanticSearchEnabled === true,
    semanticModel: ['arctic-xs', 'bge-small', 'e5-multi'].includes(s.semanticModel) ? s.semanticModel : 'arctic-xs',
    semanticDevice: s.semanticDevice === 'wasm' ? 'wasm' : 'auto',
  };
}

function normalizeSearchPreset(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 60);
  if (!name) return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id)
    ? raw.id : 'preset-' + Date.now() + '-' + index;
  const f = raw.filters && typeof raw.filters === 'object' ? raw.filters : {};
  const optNum = (v) => {
    if (v === '' || v === null || v === undefined) return '';
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 ? String(Math.min(1000000000, n)) : '';
  };
  return {
    id,
    name,
    query: String(raw.query || '').slice(0, 1000),
    isRegex: f.isRegex === true || raw.isRegex === true,
    mode: ['exact', 'fuzzy', 'semantic'].includes(raw.mode) ? raw.mode : 'fuzzy',
    filters: {
      hasLikes: f.hasLikes === true,
      hasReplies: f.hasReplies === true,
      hearted: f.hearted === true,
      byCreator: f.byCreator === true,
      creatorReplied: f.creatorReplied === true,
      mentionsCreator: f.mentionsCreator === true,
      edited: f.edited === true,
      minLikes: optNum(f.minLikes),
      maxLikes: optNum(f.maxLikes),
      minReplies: optNum(f.minReplies),
      maxReplies: optNum(f.maxReplies),
      author: String(f.author || '').trim().slice(0, 120),
    },
  };
}

async function telemetryPinsAction(message) {
  const stored = (await chrome.storage.local.get('telemetryPinsByProfile')).telemetryPinsByProfile;
  const map = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  const cleanPins = (arr) => [...new Set(
    (Array.isArray(arr) ? arr : []).filter((k) => typeof k === 'string' && k.length > 0 && k.length <= 80),
  )].slice(0, 60);
  if (message.action === 'getAll') return map;
  const profileId = typeof message.profileId === 'string' ? message.profileId.trim().slice(0, 80) : '';
  if (message.action === 'set' && profileId && Array.isArray(message.pins)) {
    map[profileId] = cleanPins(message.pins);
    const trimmed = Object.fromEntries(Object.entries(map).slice(-50));
    await chrome.storage.local.set({ telemetryPinsByProfile: trimmed });
    return trimmed[profileId];
  }
  if (profileId && Object.hasOwn(map, profileId)) return cleanPins(map[profileId]);
  return [...DEFAULT_TELEMETRY_PINS];
}

async function telemetryCacheAction(message) {
  const stored = (await chrome.storage.local.get('telemetryCache')).telemetryCache;
  const cache = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  if (message.action === 'set' && typeof message.key === 'string' && message.key.trim() && message.probe && typeof message.probe === 'object') {
    const key = message.key.trim().slice(0, 600);
    cache[key] = message.probe;
    const entries = Object.entries(cache).sort(([, a], [, b]) => (b?.testedAt || 0) - (a?.testedAt || 0)).slice(0, 50);
    const trimmed = Object.fromEntries(entries);
    await chrome.storage.local.set({ telemetryCache: trimmed });
    return trimmed;
  }
  return cache;
}

async function llmSpendAction(message) {
  const stored = (await chrome.storage.local.get('llmSpend')).llmSpend;
  const spend = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  if (message.action === 'record' && typeof message.key === 'string' && message.key.trim()) {
    const key = message.key.trim().slice(0, 600);
    const cost = Math.max(0, Number(message.cost) || 0);
    if (!Number.isFinite(cost) || cost <= 0) return spend;
    const prev = spend[key] && typeof spend[key] === 'object' ? spend[key] : {};
    const intPos = (v) => Math.max(0, Math.floor(Number(v) || 0));
    spend[key] = {
      profileId: String(message.profileId || prev.profileId || '').slice(0, 80),
      provider: String(message.provider || prev.provider || '').slice(0, 40),
      model: String(message.model || prev.model || '').slice(0, 160),
      label: String(message.label || prev.label || message.model || '').slice(0, 80),
      totalCost: Number(((Number(prev.totalCost) || 0) + cost).toFixed(8)),
      promptCount: (Math.floor(Number(prev.promptCount) || 0)) + 1,
      inputTokens: (Math.floor(Number(prev.inputTokens) || 0)) + intPos(message.inputTokens),
      cachedTokens: (Math.floor(Number(prev.cachedTokens) || 0)) + intPos(message.cachedTokens),
      outputTokens: (Math.floor(Number(prev.outputTokens) || 0)) + intPos(message.outputTokens),
      updatedAt: Date.now(),
    };
    const entries = Object.entries(spend)
      .sort(([, a], [, b]) => (b?.updatedAt || 0) - (a?.updatedAt || 0))
      .slice(0, 100);
    const trimmed = Object.fromEntries(entries);
    await chrome.storage.local.set({ llmSpend: trimmed });
    return trimmed;
  }
  if (message.action === 'reset') {
    if (message.all === true) {
      await chrome.storage.local.set({ llmSpend: {} });
      return {};
    }
    if (typeof message.key === 'string' && Object.hasOwn(spend, message.key)) {
      delete spend[message.key];
      await chrome.storage.local.set({ llmSpend: spend });
    }
    return spend;
  }
  return spend;
}

async function llmApprovalsAction(message) {
  const stored = (await chrome.storage.local.get('approvedLlmDestinations')).approvedLlmDestinations;
  let list = Array.isArray(stored) ? stored.filter((k) => typeof k === 'string' && k.length > 0 && k.length <= 600).slice(0, 100) : [];
  if (message.action === 'approve' && typeof message.key === 'string' && message.key.trim()) {
    const key = message.key.trim().slice(0, 600);
    if (!list.includes(key)) {
      list.push(key);
      list = list.slice(-100);
      await chrome.storage.local.set({ approvedLlmDestinations: list });
    }
  } else if (message.action === 'remove' && typeof message.key === 'string') {
    list = list.filter((k) => k !== message.key);
    await chrome.storage.local.set({ approvedLlmDestinations: list });
  }
  return list;
}

function sanitizeTelemetryItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || '').trim().slice(0, 80);
  if (!key) return null;
  const out = {
    key,
    label: String(raw.label || key).slice(0, 80),
    shortLabel: String(raw.shortLabel || raw.label || key).slice(0, 40),
    value: String(raw.value ?? '').slice(0, 200),
    shortValue: String(raw.shortValue ?? raw.value ?? '').slice(0, 80),
  };
  if (typeof raw.tone === 'string' && ['accent', 'muted'].includes(raw.tone)) out.tone = raw.tone;
  if (typeof raw.detail === 'string' && raw.detail) out.detail = raw.detail.slice(0, 300);
  if (typeof raw.hint === 'string' && raw.hint) out.hint = raw.hint.slice(0, 300);
  if (Array.isArray(raw.queries) && raw.queries.length) {
    out.queries = raw.queries.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim().slice(0, 200)).slice(0, 12);
  }
  if (Array.isArray(raw.sources) && raw.sources.length) {
    out.sources = raw.sources
      .filter((s) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
      .map((s) => ({
        url: s.url.slice(0, 2000),
        title: String(s.title || '').slice(0, 140),
        host: String(s.host || '').slice(0, 120),
      }))
      .slice(0, 20);
  }
  return out;
}

function sanitizeAskTurn(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const question = String(raw.question || '').trim().slice(0, 20000);
  const answer = String(raw.answer || '').slice(0, 200000);
  if (!question && !answer) return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id)
    ? raw.id : 'turn-' + Date.now() + '-' + index;
  const cleanPairs = (arr, maxKey, maxVal) => (Array.isArray(arr) ? arr : [])
    .filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string')
    .slice(0, 300)
    .map(([a, b]) => [a.slice(0, maxKey), b.slice(0, maxVal)]);
  let telemetry = null;
  if (raw.telemetry && typeof raw.telemetry === 'object') {
    const t = raw.telemetry;
    telemetry = {
      model: String(t.model || '').slice(0, 160),
      live: t.live !== false,
      promptTokens: Math.max(0, Math.floor(Number(t.promptTokens) || 0)),
      outputTokens: Math.max(0, Math.floor(Number(t.outputTokens) || 0)),
      responseOutputTokens: Math.max(0, Math.floor(Number(t.responseOutputTokens) || 0)),
      reasoningTokens: Math.max(0, Math.floor(Number(t.reasoningTokens) || 0)),
      totalTokens: Math.max(0, Math.floor(Number(t.totalTokens) || 0)),
      cacheReadTokens: Math.max(0, Math.floor(Number(t.cacheReadTokens) || 0)),
      costInfo: t.costInfo && typeof t.costInfo === 'object'
        ? {
          total: Number(t.costInfo.total) || 0,
          detail: String(t.costInfo.detail || '').slice(0, 300),
        }
        : null,
      items: (Array.isArray(t.items) ? t.items : []).map(sanitizeTelemetryItem).filter(Boolean).slice(0, 48),
    };
  }
  return {
    id,
    timestamp: Math.floor(Number(raw.timestamp) || Date.now()),
    question,
    answer,
    ...(typeof raw.thinkingText === 'string' && raw.thinkingText ? { thinkingText: raw.thinkingText.slice(0, 50000) } : {}),
    provider: String(raw.provider || '').slice(0, 40),
    model: String(raw.model || '').slice(0, 160),
    profileId: String(raw.profileId || '').slice(0, 80),
    profileLabel: String(raw.profileLabel || raw.model || '').slice(0, 80),
    duration: Math.max(0, Number(raw.duration) || 0),
    comments: cleanPairs(raw.comments, 20, 120),
    authors: cleanPairs(raw.authors, 120, 240),
    telemetry,
  };
}

function sanitizeAskConversation(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || '').trim().slice(0, 160);
  if (!isMediaSource(key)) return null;
  const turns = (Array.isArray(raw.turns) ? raw.turns : [])
    .map((t, i) => sanitizeAskTurn(t, i))
    .filter(Boolean)
    .slice(-40);
  if (!turns.length) return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id)
    ? raw.id : 'conv-' + Date.now() + '-' + index;
  const createdAt = Math.floor(Number(raw.createdAt) || turns[0].timestamp || Date.now());
  const updatedAt = Math.floor(Number(raw.updatedAt) || turns.at(-1)?.timestamp || createdAt);
  return {
    id,
    key,
    title: String(raw.title || '').trim().slice(0, 200),
    createdAt,
    updatedAt,
    destination: typeof raw.destination === 'string' && raw.destination.length <= 2048 ? raw.destination : '',
    shareTranscript: raw.shareTranscript === true,
    turns,
  };
}

// Run all changes through cacheTask. Removing a session invalidates any
// outstanding answer so that it cannot recreate the conversation later.
async function dropChatSessions(matches) {
  const entries = Object.entries(await chrome.storage.session.get(null))
    .filter(([k, chat]) => k.startsWith('chat:') && chat && matches(chat));
  if (entries.length) await chrome.storage.session.remove(entries.map(([key]) => key));
}

async function storedConversations(settings) {
  const { askHistory } = await chrome.storage.local.get('askHistory');
  if (!Array.isArray(askHistory)) return [];
  const cutoff = settings.chatHistoryDays ? Date.now() - settings.chatHistoryDays * 24 * hour : 0;
  const saved = askHistory.map(sanitizeAskConversation).filter(Boolean);
  const list = saved.filter((chat) => chat.updatedAt >= cutoff).sort((a, b) => b.updatedAt - a.updatedAt);
  if (list.length !== askHistory.length) {
    const expired = new Set(saved.filter((chat) => chat.updatedAt < cutoff).map((chat) => chat.id));
    await dropChatSessions((chat) => expired.has(chat.id));
    await chrome.storage.local.set({ askHistory: list });
  }
  return list;
}

async function askHistoryAction(message, tabId) {
  const { action, id, key, destination, pageId } = message;
  const sessionKey = 'chat:' + tabId;
  if (action === 'new') {
    const existing = await sessionValue(sessionKey, null);
    if (existing?.pageId === pageId && existing.id === id) await chrome.storage.session.remove(sessionKey);
    return;
  }
  const settings = normalizeSettings((await chrome.storage.local.get('settings')).settings);
  if (action === 'delete' || action === 'clear' || action === 'list') {
    const list = await storedConversations(settings);
    if (action === 'list') return list;
    const matches = (chat) => action === 'delete' ? chat.id === id : (!key || chat.key === key);
    const remaining = list.filter((chat) => !matches(chat));
    await dropChatSessions(matches);
    await chrome.storage.local.set({ askHistory: remaining });
    return remaining;
  }
  const visit = (await sessionValue('visits', {}))[tabId];
  if (!isMediaSource(key) || visit?.key !== key || visit.pageId !== pageId) {
    throw new Error('The YouTube page changed. Reopen the panel.');
  }
  if (action === 'restore') {
    if (settings.chatHistoryDays) await storedConversations(settings);
    const saved = await sessionValue(sessionKey, null);
    if (!saved || saved.key !== key || saved.pageId !== pageId) return null;
    if (!saved.id || !destination || saved.destination !== destination) {
      await chrome.storage.session.remove(sessionKey);
      return null;
    }
    return saved;
  }
  if (action === 'resume') {
    const list = await storedConversations(settings);
    const source = list.find((chat) => chat.id === id && chat.key === key);
    if (!source || !destination) throw new Error('Select a model and a saved conversation.');
    const copy = !source.destination || source.destination !== destination;
    if (copy && message.copyFrom !== source.destination) throw new Error('Confirm the change of model first.');
    const chat = {
      ...source, destination, pageId, archive: settings.saveChatHistory,
      ...(copy ? { id: crypto.randomUUID(), createdAt: Date.now() } : {}),
    };
    await chrome.storage.session.set({ [sessionKey]: chat });
    return chat;
  }
  if (action === 'begin' && message.fresh && destination && id) {
    const chat = { key, pageId, id, destination, archive: settings.saveChatHistory, turns: [] };
    await chrome.storage.session.set({ [sessionKey]: chat });
    return true;
  }
  if (action === 'begin' && settings.chatHistoryDays) await storedConversations(settings);
  const chat = await sessionValue(sessionKey, null);
  if (!destination || !chat || chat.id !== id || chat.key !== key || chat.pageId !== pageId || chat.destination !== destination) {
    return false;
  }
  if (action === 'begin') return true;
  if (action !== 'save') throw new Error('Unknown chat action.');
  const clean = sanitizeAskConversation(message.conversation);
  if (!clean || clean.id !== id || clean.key !== key || clean.destination !== destination) return false;
  const archive = chat.archive && settings.saveChatHistory;
  if (archive) {
    const list = await storedConversations(settings);
    if (!(await sessionValue(sessionKey, null))) return false;
    const next = [clean, ...list.filter((c) => c.id !== id)];
    if (next.length > 60) {
      const evicted = new Set(next.slice(60).map((c) => c.id));
      await dropChatSessions((c) => evicted.has(c.id));
    }
    await chrome.storage.local.set({ askHistory: next.slice(0, 60) });
  }
  // A single turn list suffices to rebuild the UI and the request history.
  await chrome.storage.session.set({ [sessionKey]: { ...clean, pageId, archive } });
  return true;
}

async function searchPresetsAction(message) {
  const stored = (await chrome.storage.local.get('searchPresets')).searchPresets;
  let presets = Array.isArray(stored) ? stored.map(normalizeSearchPreset).filter(Boolean).slice(0, 50) : [];
  if (message.action === 'save' && message.preset) {
    const clean = normalizeSearchPreset(message.preset, presets.length);
    if (!clean) throw new Error('Enter a preset name.');
    const idx = presets.findIndex((p) => p.id === clean.id);
    if (idx >= 0) presets[idx] = clean;
    else presets.push(clean);
    presets = presets.slice(-50);
    await chrome.storage.local.set({ searchPresets: presets });
  } else if (message.action === 'delete' && typeof message.id === 'string') {
    presets = presets.filter((p) => p.id !== message.id);
    await chrome.storage.local.set({ searchPresets: presets });
  }
  return presets;
}

async function cacheState() {
  const { cacheIndex = {}, settings } = await chrome.storage.local.get(['cacheIndex', 'settings']);
  const visits = await sessionValue('visits', {});
  return { index: cacheIndex, settings: normalizeSettings(settings), visits };
}

function prune(index, settings, visits, protectedKey = '') {
  const open = new Set(Object.values(visits).map((visit) => visit.key));
  const now = Date.now();
  const limit = settings.cacheMB * 1000000;
  const removed = [];
  function remove(key) {
    removed.push(entryKey(key));
    delete index[key];
  }
  for (const [key, row] of Object.entries(index)) {
    if (key === protectedKey) continue;
    if (now - row.savedAt >= settings.cacheDays * 24 * hour ||
      (!row.used && !open.has(key) && now - (row.leftAt || row.savedAt) >= settings.unusedCacheHours * hour)) remove(key);
  }
  let bytes = Object.values(index).reduce((sum, row) => sum + row.bytes, 0);
  for (const [key, row] of Object.entries(index).sort(([, a], [, b]) => a.savedAt - b.savedAt)) {
    if (bytes <= limit) break;
    if (key === protectedKey) continue;
    bytes -= row.bytes;
    remove(key);
  }
  return { bytes, limit, removed };
}

async function persistCache(index, removed, values = {}) {
  await chrome.storage.local.set({ cacheIndex: index, ...values });
  if (removed.length) {
    await chrome.storage.local.remove(removed);
    if (hasIndexedDb()) {
      for (const item of removed) {
        const rawKey = String(item || '').startsWith('export:') ? item.slice(7) : item;
        if (rawKey) await deleteExport(rawKey).catch(() => {});
      }
    }
  }
}

async function removeOrphanedExports(index, visits = null) {
  const keys = (await chrome.storage.local.getKeys()).filter((key) =>
    key.startsWith('export:') && !Object.hasOwn(index, key.slice(7)));
  if (keys.length) await chrome.storage.local.remove(keys);
  if (hasIndexedDb()) {
    const metas = await listExportMetas().catch(() => []);
    for (const meta of metas) {
      if (meta.pending || meta.ephemeral) {
        const visit = visits?.[meta.tabId];
        const stale = meta.pending && Date.now() - meta.savedAt > 10 * 60_000;
        if (!visit || visit.pageId !== meta.pageId || stale) {
          for (const [id, h] of tabHandoffs) if (h.generation === meta.key) tabHandoffs.delete(id);
          await deleteExport(meta.key).catch(() => {});
        }
      } else if (!Object.hasOwn(index, meta.key)) {
        await deleteExport(meta.key).catch(() => {});
      }
    }
  }
}

function temporaryKey(tabId, pageId, key) {
  return 'temporary:' + tabId + ':' + pageId + ':' + key;
}

async function findExport(key, tabId, pageId, allowSaved, explicit) {
  if (!hasIndexedDb()) return null;
  if (!explicit) {
    const storageKey = temporaryKey(tabId, pageId, key);
    const temp = await getExportMeta(storageKey);
    if (temp?.ephemeral && temp.tabId === tabId && temp.pageId === pageId) {
      return {
        location: 'idb', storageKey, ephemeral: true,
        generation: temp.generation || '', savedAt: Number(temp.savedAt) || 0,
      };
    }
  }
  if (allowSaved) {
    const meta = await getExportMeta(key);
    if (meta && !meta.ephemeral) {
      return {
        location: 'idb', storageKey: key, ephemeral: false,
        generation: meta.generation || '', savedAt: Number(meta.savedAt) || 0,
      };
    }
  }
  return null;
}

function exportTimestampMs(raw) {
  if (!raw) return 0;
  const ts = Date.parse(String(raw));
  return Number.isFinite(ts) ? ts : 0;
}

function shouldPreserveSavedExport(existingMeta, incomingMeta, {
  pageId = '',
  refresh = false,
  fromPanel = false,
  baseGeneration = '',
  baseSavedAt = 0,
  baseExportedAt = '',
} = {}) {
  if (!existingMeta || existingMeta.ephemeral || existingMeta.pending) return { preserve: false, kind: '' };
  if (!existingMeta.snapshotMeta || !incomingMeta?.snapshotMeta) return { preserve: false, kind: '' };
  const existingCol = normalizeCollection(existingMeta.snapshotMeta.collection, existingMeta.snapshotMeta.stats);
  const incomingCol = normalizeCollection(incomingMeta.snapshotMeta.collection, incomingMeta.snapshotMeta.stats);
  const existingComplete = existingCol.status === 'complete' && !existingCol.limitReached;
  const incomingComplete = incomingCol.status === 'complete' && !incomingCol.limitReached;

  // Never downgrade a complete saved export to a partial or size-limited one.
  if (existingComplete && !incomingComplete) return { preserve: true, kind: 'downgrade' };

  const existingCount = Math.max(0, Number(existingMeta.totalComments) || 0);
  const incomingCount = Math.max(0, Number(incomingMeta.totalComments) || 0);
  const existingExportedTs = exportTimestampMs(existingMeta.snapshotMeta.exportedAt);
  const incomingExportedTs = exportTimestampMs(incomingMeta.snapshotMeta.exportedAt);
  const baseExportedTs = exportTimestampMs(baseExportedAt);
  const existingSavedAt = Math.max(0, Number(existingMeta.savedAt) || 0);
  const otherTab = Boolean(existingMeta.pageId && pageId && existingMeta.pageId !== pageId);

  if (existingExportedTs > 0 && incomingExportedTs > 0 && incomingExportedTs < existingExportedTs) {
    return { preserve: true, kind: 'stale' };
  }

  if (refresh) {
    if (baseGeneration && existingMeta.generation && existingMeta.generation !== baseGeneration) {
      return { preserve: true, kind: 'stale' };
    }
    if (baseSavedAt > 0 && existingSavedAt > baseSavedAt) {
      return { preserve: true, kind: 'stale' };
    }
    if (baseExportedTs > 0 && existingExportedTs > baseExportedTs) {
      return { preserve: true, kind: 'stale' };
    }
    if (incomingCount < existingCount) {
      return { preserve: true, kind: 'stale' };
    }
    if (otherTab && !baseGeneration && !baseSavedAt && !baseExportedTs && incomingCount <= existingCount) {
      return { preserve: true, kind: 'stale' };
    }
  } else if (fromPanel) {
    if (otherTab && existingComplete && incomingCount < existingCount) {
      return { preserve: true, kind: 'stale' };
    }
    if (baseGeneration && existingMeta.generation && existingMeta.generation !== baseGeneration && incomingCount <= existingCount) {
      return { preserve: true, kind: 'stale' };
    }
  }

  return { preserve: false, kind: '' };
}

async function registerExport(generation, key, tabId, pageId, { settings, visits, index }, common, options = {}) {
  const row = await getExportMeta(generation);
  if (!row?.pending || !row.ready || row.sourceKey !== key || row.tabId !== tabId || row.pageId !== pageId) {
    throw new Error('No completed export for this page.');
  }
  const { bytes } = row;
  const withinBudget = settings.cacheEnabled && bytes <= common.limit;
  const existingMeta = withinBudget ? await getExportMeta(key) : null;
  const guard = withinBudget
    ? shouldPreserveSavedExport(existingMeta, row, { ...options, pageId })
    : { preserve: false, kind: '' };
  const saved = withinBudget && !guard.preserve;
  const temp = temporaryKey(tabId, pageId, key);
  const storageKey = saved ? key : temp;
  await publishExport(generation, storageKey, !saved);
  if (!saved) {
    if (common.removed.length) await persistCache(index, common.removed);
    return {
      saved, storageKey, ephemeral: true, bytes,
      ...(guard.preserve ? {
        preservedSaved: true,
        stale: guard.kind === 'stale',
        downgraded: guard.kind === 'downgrade',
      } : {}),
      ...(settings.cacheEnabled && !withinBudget ? { reason: 'This export exceeds the cache limit. Increase it in Settings to keep this export.' } : {}),
    };
  }
  const savedAt = Date.now();
  index[key] = {
    savedAt, pageId, used: visits[tabId].used, bytes,
    status: row.snapshotMeta?.collection?.status || 'imported',
    limitReached: !!row.snapshotMeta?.collection?.limitReached,
    totalComments: Number(row.totalComments) || 0,
    exportedAt: row.snapshotMeta?.exportedAt || '',
    generation,
  };
  const result = prune(index, settings, visits, key);
  await persistCache(index, [...common.removed, ...result.removed].filter((item) => item !== entryKey(key)));
  await deleteExport(temp);
  return { saved, storageKey, bytes, generation, savedAt };
}

async function setVisit(tabId, key, pageId = '') {
  const { index, settings, visits } = await cacheState();
  const prior = visits[tabId];
  const { removed } = prune(index, settings, visits);
  if (isMediaSource(key)) visits[tabId] = { key, pageId, used: prior?.key === key && !!prior.used };
  else delete visits[tabId];
  if (prior?.key && prior.key !== key && index[prior.key] && !Object.values(visits).some((visit) => visit.key === prior.key)) {
    index[prior.key].leftAt = Date.now();
  }
  await chrome.storage.session.set({ visits });
  if (!isMediaSource(key) || (prior && (prior.pageId !== pageId || prior.key !== key))) {
    await chrome.storage.session.remove('chat:' + tabId);
    for (const [id, h] of tabHandoffs) if (h.tabId === tabId) tabHandoffs.delete(id);
    if (hasIndexedDb()) await deleteEphemeralForTab(tabId);
  }
  await persistCache(index, removed);
  const hasSaved = settings.cacheEnabled === true && isMediaSource(key) && !!index[key];
  return {
    autoCollect: settings.autoCollect === true && isMediaSource(key) && !hasSaved,
    linkTheater: settings.linkTheater === true,
    excludeLiveTheater: settings.excludeLiveTheater === true,
    defaultViewMode: settings.defaultViewMode,
    commentSizeLimitMB: settings.commentSizeLimitMB,
    oversizedCollectSort: settings.oversizedCollectSort,
  };
}

async function streamCachedDownload(key, format) {
  const meta = hasIndexedDb() ? await getExportMeta(key) : null;
  if (!meta) return false;
  if (meta.snapshotMeta) {
    const col = meta.snapshotMeta.collection;
    if (col?.status !== 'complete' || col?.limitReached) return false;
  } else if (format === 'json') {
    return false;
  }
  const stem = YTCT.sanitizeName(meta.stem || 'youtube-comments', 180) || 'youtube-comments';
  const ext = format === 'json' ? '.json' : '.md';
  const mimeType = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
  const streamId = crypto.randomUUID();
  await exportStreamStart({ streamId, filename: stem + ext, mimeType });
  try {
    if (!meta.snapshotMeta) {
      const md = String(meta.markdown || '');
      const sliceSize = 512 * 1024;
      for (let i = 0; i < md.length; i += sliceSize) {
        await exportStreamChunk({ streamId, text: md.slice(i, i + sliceSize) });
      }
      await exportStreamFinish({ streamId });
      return true;
    }
    if (format === 'json') {
      const avatarsRaw = meta.hasAvatars ? await getExportAvatars(key, meta) : null;
      const expandedAvatars = avatarsRaw ? Object.fromEntries(
        Object.entries(avatarsRaw).map(([cid, comp]) => [cid, YTCT.expandAvatarUrl(comp)]).filter(([, u]) => !!u),
      ) : null;
      const prefixObj = {
        source: meta.snapshotMeta.source,
        metadata: meta.snapshotMeta.metadata,
        exportedAt: meta.snapshotMeta.exportedAt,
        startedAt: meta.snapshotMeta.startedAt || null,
        reportedCount: meta.snapshotMeta.reportedCount || 0,
        collection: meta.snapshotMeta.collection,
        stats: meta.snapshotMeta.stats,
        ...(expandedAvatars && Object.keys(expandedAvatars).length ? { avatars: expandedAvatars } : {}),
      };
      const openJson = JSON.stringify(prefixObj, null, 2);
      await exportStreamChunk({ streamId, text: openJson.slice(0, -2) + ',\n  "comments": [\n' });
      let written = 0;
      for (let i = 0; i < (meta.chunkCount || 0); i++) {
        const chunk = await getExportChunk(key, i, meta);
        if (!Array.isArray(chunk?.comments)) throw new Error('Export changed or is incomplete. Please reload it.');
        const rows = chunk.comments;
        let buf = '';
        for (const raw of rows) {
          const c = YTCT.unpackComment(raw);
          if (!c) continue;
          buf += (written ? ',\n' : '') + '    ' + JSON.stringify(c);
          written++;
          if (buf.length >= 256 * 1024) {
            await exportStreamChunk({ streamId, text: buf });
            buf = '';
          }
        }
        if (buf) await exportStreamChunk({ streamId, text: buf });
      }
      if (written !== meta.totalComments) throw new Error('Incomplete export. Please collect again.');
      await exportStreamChunk({ streamId, text: '\n  ]\n}\n' });
      await exportStreamFinish({ streamId });
      return true;
    }
    // Markdown from IndexedDB: read unpacked comments without avatars, format threads in small text chunks.
    const entry = await readExportEntry(key, { includeAvatars: false, meta });
    if (!entry?.snapshot) {
      await exportStreamAbort({ streamId });
      return false;
    }
    const all = entry.snapshot.comments;
    const tops = all.filter((c) => !c.parent).sort((a, b) => YTCT.parseLikes(b.likes) - YTCT.parseLikes(a.likes));
    const replies = all.filter((c) => c.parent);
    const byParent = new Map();
    for (const r of replies) {
      if (!byParent.has(r.parent)) byParent.set(r.parent, []);
      byParent.get(r.parent).push(r);
    }
    await exportStreamChunk({
      streamId,
      text: YTCT.formatMarkdownHeader(entry.snapshot, { tops: tops.length, replies: replies.length }) + '\n',
    });
    let buf = '';
    for (const c of tops) {
      buf += YTCT.formatMarkdownThread(c, byParent.get(c.id) || []) + '\n';
      if (buf.length >= 256 * 1024) {
        await exportStreamChunk({ streamId, text: buf });
        buf = '';
      }
    }
    const known = new Set(tops.map((t) => t.id));
    const orphans = replies.filter((r) => !known.has(r.parent));
    if (orphans.length) {
      buf += '---\n\n## Replies whose parent was not captured (' + orphans.length + ')\n\n';
      for (const r of orphans) {
        buf += `- **@${r.author || 'unknown'}**${r.published ? ' · ' + r.published : ''}: ${String(r.text || '').replace(/\n/g, ' ')}\n`;
      }
      buf += '\n';
    }
    if (buf) await exportStreamChunk({ streamId, text: buf });
    await exportStreamFinish({ streamId });
    return true;
  } catch (error) {
    await exportStreamAbort({ streamId });
    throw error;
  }
}

async function handleHandoff(message, tabId) {
  const { key, pageId, transferId, index: chunkIdx, comments, stem, meta } = message;
  if (!transferId || typeof transferId !== 'string' || transferId.length > 80) throw new Error('Invalid transfer ID.');
  const id = tabId + ':' + transferId;
  let handoff = tabHandoffs.get(id);
  if (handoff && (handoff.key !== key || handoff.pageId !== pageId)) throw new Error('The YouTube source changed.');
  if (message.type === 'tab-handoff-abort') {
    tabHandoffs.delete(id);
    if (handoff) await deleteExport(handoff.generation);
    return;
  }
  try {
    const cache = await cacheState();
    const { index, visits, settings } = cache;
    const tab = await chrome.tabs.get(tabId);
    if (tab.incognito || sourceKey(tab.url) !== key || visits[tabId]?.key !== key || visits[tabId].pageId !== pageId) {
      throw new Error('The YouTube source changed.');
    }
    if (!handoff) {
      if (message.type !== 'tab-handoff-chunk' || chunkIdx !== 0) throw new Error('Missing export transfer. Please collect again.');
      const generation = await beginExportWrite(key, { tabId, pageId });
      handoff = { tabId, key, pageId, generation, totalComments: 0, avatars: Object.create(null) };
      tabHandoffs.set(id, handoff);
    }
    const maxComments = YTCT.maxCommentsForLimitMB(settings.commentSizeLimitMB);
    if (message.type === 'tab-handoff-chunk') {
      if (!Array.isArray(comments) || !comments.length || comments.length > CHUNK_SIZE ||
          handoff.totalComments + comments.length > maxComments) throw new Error('Invalid comment chunk.');
      const packed = comments.map((raw) => {
        const clean = normalizeComment(raw, handoff.avatars);
        const item = clean && YTCT.packComment(clean, handoff.avatars);
        if (!item) throw new Error('Invalid comment in export.');
        return item;
      });
      await writeExportChunk(handoff.generation, chunkIdx, packed);
      handoff.totalComments += packed.length;
      return { stored: packed.length };
    }
    if (message.type === 'tab-handoff-avatars') {
      const clean = sanitizeAvatars(message.avatars, maxComments);
      if (clean) Object.assign(handoff.avatars, clean);
      return { count: Object.keys(handoff.avatars).length };
    }
    if (!meta || !meta.totalComments) throw new Error('Missing export metadata.');
    await writeExportAvatars(handoff.generation, sanitizeAvatars(handoff.avatars, maxComments));
    const snapshotMeta = {
      source: YTCT.sourceLink(key).href,
      metadata: normalizeMetadata(meta.metadata || {}, key),
      exportedAt: String(meta.exportedAt || new Date().toISOString()).slice(0, 64),
      startedAt: meta.startedAt ? String(meta.startedAt).slice(0, 64) : null,
      reportedCount: Math.max(0, Math.floor(Number(meta.reportedCount) || 0)),
      collection: normalizeCollection(meta.collection, meta.stats),
      stats: {
        requests: Math.max(0, Math.floor(Number(meta.stats?.requests) || 0)),
        attempts: Math.max(0, Math.floor(Number(meta.stats?.attempts) || 0)),
        sort: String(meta.stats?.sort || '').slice(0, 128),
        errors: Array.isArray(meta.stats?.errors) ? meta.stats.errors.slice(0, 20).map((e) => String(e).slice(0, 512)) : [],
      },
    };
    await finalizeChunkedWrite(handoff.generation, {
      stem: YTCT.sanitizeName(String(stem || ''), 180), snapshotMeta,
      totalComments: meta.totalComments, chunkCount: meta.totalChunks,
    });
    // A remote question must never overwrite a manually saved desktop collection.
    if (mobile.owns(tabId, key)) settings.cacheEnabled = false;
    const result = await registerExport(handoff.generation, key, tabId, pageId, cache, prune(index, settings, visits), {
      fromPanel: false,
      refresh: false,
    });
    tabHandoffs.delete(id);
    return result;
  } catch (error) {
    tabHandoffs.delete(id);
    if (handoff) await deleteExport(handoff.generation).catch(() => {});
    throw error;
  }
}

async function cacheAction(message, tabId) {
  const { index, visits, settings } = await cacheState();
  const key = message.key;
  const common = prune(index, settings, visits);
  if (message.type === 'settings') {
    if (message.values) {
      const saved = normalizeSettings(message.values);
      const result = prune(index, saved, visits);
      await persistCache(index, [...common.removed, ...result.removed], { settings: saved });
      if (saved.chatHistoryDays !== settings.chatHistoryDays) await storedConversations(saved);
      if (settings.saveChatHistory && !saved.saveChatHistory) {
        const entries = Object.entries(await chrome.storage.session.get(null))
          .filter(([k, chat]) => k.startsWith('chat:') && chat?.archive);
        if (entries.length) await chrome.storage.session.set(Object.fromEntries(
          entries.map(([k, chat]) => [k, { ...chat, archive: false }])));
      }
      for (const visitedTabId of Object.keys(visits)) {
        const numericId = Number(visitedTabId);
        if (Number.isInteger(numericId) && numericId > 0) {
          chrome.tabs.sendMessage(numericId, {
            type: 'ytct-settings',
            linkTheater: saved.linkTheater,
            excludeLiveTheater: saved.excludeLiveTheater,
            defaultViewMode: saved.defaultViewMode,
            commentSizeLimitMB: saved.commentSizeLimitMB,
            oversizedCollectSort: saved.oversizedCollectSort,
          }).catch(() => {});
        }
      }
      return { settings: saved, bytes: result.bytes, limit: result.limit };
    }
    if (common.removed.length) await persistCache(index, common.removed);
    return { settings, bytes: common.bytes, limit: common.limit };
  }
  if (message.type === 'clear-cache') {
    await removeOrphanedExports({}, visits);
    tabHandoffs.clear();
    if (hasIndexedDb()) await clearAllExports();
    await persistCache({}, []);
    return;
  }
  if (!isMediaSource(key) || visits[tabId]?.key !== key || visits[tabId].pageId !== message.pageId) {
    throw new Error('The YouTube source changed. Reopen the side panel.');
  }
  if (message.type === 'cache-check' || message.type === 'read-cache') {
    if (common.removed.length) await persistCache(index, common.removed);
    const check = message.type === 'cache-check';
    const hasPersistent = !!index[key] && (message.explicit || settings.cacheEnabled);
    const found = await findExport(key, tabId, message.pageId, hasPersistent, message.explicit);
    if (found) return check ? found : readExportEntry(found.storageKey, { includeAvatars: false });
    const legacy = hasPersistent && (await chrome.storage.local.get(entryKey(key)))[entryKey(key)];
    if (!legacy) return check ? { location: 'none', ephemeral: false } : null;
    const clean = normalizeEntry(key, legacy, { maxLimitMB: settings.commentSizeLimitMB, skipSizeCheck: true });
    if (!check) return clean;
    if (hasIndexedDb()) {
      await putExportChunked(key, clean, { tabId, pageId: message.pageId });
      await chrome.storage.local.remove(entryKey(key));
      return { location: 'idb', storageKey: key, ephemeral: false };
    }
    return { location: 'legacy', entry: clean };
  }
  const registerOptions = {
    fromPanel: true,
    refresh: message.refresh === true,
    baseGeneration: typeof message.baseGeneration === 'string' ? message.baseGeneration : '',
    baseSavedAt: Number(message.baseSavedAt) || 0,
    baseExportedAt: typeof message.baseExportedAt === 'string' ? message.baseExportedAt : '',
  };
  if (message.type === 'cache-register') {
    return registerExport(message.generation, key, tabId, message.pageId, { settings, visits, index }, common, registerOptions);
  }
  if (message.type === 'mark-used') {
    visits[tabId].used = true;
    if (index[key] && (settings.cacheEnabled || index[key].pageId === message.pageId || message.explicit)) index[key].used = true;
    await chrome.storage.session.set({ visits });
    await persistCache(index, common.removed);
    return;
  }
  if (message.type !== 'write-cache') throw new Error('Unknown extension action.');
  const entry = normalizeEntry(key, message.entry, { maxLimitMB: settings.commentSizeLimitMB });
  if (hasIndexedDb()) {
    const { generation } = await putExportChunked(key, entry, { defer: true, tabId, pageId: message.pageId });
    try {
      return await registerExport(generation, key, tabId, message.pageId, { settings, visits, index }, common, registerOptions);
    } catch (error) {
      await deleteExport(generation).catch(() => {});
      throw error;
    }
  }
  if (!settings.cacheEnabled) {
    if (common.removed.length) await persistCache(index, common.removed);
    return { saved: false };
  }
  const existingLegacy = index[key] ? (await chrome.storage.local.get(entryKey(key)))[entryKey(key)] : null;
  if (existingLegacy?.snapshot && entry.snapshot) {
    const legacyExistingMeta = {
      ephemeral: false,
      pending: false,
      pageId: index[key]?.pageId || '',
      savedAt: index[key]?.savedAt || 0,
      generation: index[key]?.generation || '',
      totalComments: Array.isArray(existingLegacy.snapshot.comments) ? existingLegacy.snapshot.comments.length : 0,
      snapshotMeta: existingLegacy.snapshot,
    };
    const legacyIncomingMeta = {
      totalComments: Array.isArray(entry.snapshot.comments) ? entry.snapshot.comments.length : 0,
      snapshotMeta: entry.snapshot,
    };
    const guard = shouldPreserveSavedExport(legacyExistingMeta, legacyIncomingMeta, { ...registerOptions, pageId: message.pageId });
    if (guard.preserve) {
      if (common.removed.length) await persistCache(index, common.removed);
      return {
        saved: false,
        preservedSaved: true,
        stale: guard.kind === 'stale',
        downgraded: guard.kind === 'downgrade',
      };
    }
  }
  const bytes = new Blob([JSON.stringify(entry)]).size;
  if (bytes > common.limit) {
    if (common.removed.length) await persistCache(index, common.removed);
    return { saved: false, reason: 'This export exceeds the cache limit. Increase it in Settings to keep this export.' };
  }
  const savedAt = Date.now();
  index[key] = {
    savedAt,
    pageId: message.pageId,
    used: visits[tabId].used,
    bytes,
    status: entry.snapshot?.collection?.status || 'imported',
    limitReached: !!entry.snapshot?.collection?.limitReached,
    totalComments: Array.isArray(entry.snapshot?.comments) ? entry.snapshot.comments.length : 0,
    exportedAt: entry.snapshot?.exportedAt || '',
  };
  const result = prune(index, settings, visits, key);
  await persistCache(index, [...common.removed, ...result.removed].filter((removed) => removed !== entryKey(key)), { [entryKey(key)]: entry });
  return { saved: true, savedAt };
}

function localModelKey(provider, endpoint, model) {
  const normModel = provider === 'ollama' ? modelName(model) : String(model || '').trim();
  return JSON.stringify([provider || '', endpoint || '', normModel]);
}

function scheduleLocalIdleCheck(leases) {
  clearTimeout(localIdleTimer);
  localIdleTimer = null;
  let earliest = Infinity;
  for (const lease of Object.values(leases || {})) {
    const idleSec = Math.floor(Number(lease?.idleUnloadSeconds) || 0);
    if (!lease || lease.busy || idleSec <= 0) continue;
    const last = Number(lease.lastActivityAt) || Date.now();
    const deadline = last + idleSec * 1000;
    if (deadline < earliest) earliest = deadline;
  }
  if (!Number.isFinite(earliest)) {
    chrome.alarms.clear('local-model-idle').catch(() => {});
    return;
  }
  const delay = Math.max(250, earliest - Date.now());
  if (delay <= 65000) {
    localIdleTimer = setTimeout(() => {
      modelTask(() => reconcileModel({ checkIdle: true })).catch(() => {});
    }, delay);
  }
  chrome.alarms.create('local-model-idle', { when: Math.max(Date.now() + 1000, earliest) });
}

async function reconcileModel({ acquire, markIdle, release, tabId, checkIdle = false } = {}) {
  const state = await sessionValue('model', { leases: {}, ownedModels: [], ownedLocal: {} });
  state.ownedModels ??= state.owned && state.model ? [modelName(state.model)] : [];
  state.ownedLocal ??= {};
  const now = Date.now();
  for (const lease of Object.values(state.leases)) {
    if (!lease.provider) lease.provider = 'ollama';
    if (lease.provider === 'ollama') lease.model = modelName(lease.model || state.model || '');
    lease.key ||= localModelKey(lease.provider, lease.endpoint || '', lease.model);
  }
  const live = new Set((await chrome.runtime.getContexts({})).map((context) => context.documentId));
  if (mobile.lease) live.add(mobile.lease);
  for (const [document, lease] of Object.entries(state.leases)) {
    const idleSec = Math.floor(Number(lease.idleUnloadSeconds) || 0);
    const expired = checkIdle && !lease.busy && idleSec > 0
      && (now - (Number(lease.lastActivityAt) || 0)) >= idleSec * 1000 - 200;
    if (document === release || (tabId && lease.tabId === tabId) || !live.has(document) || expired
      || (document === acquire?.document && lease.key !== acquire.key)) {
      activeChats.get(document)?.();
      delete state.leases[document];
    }
  }
  if (markIdle && state.leases[markIdle]) {
    if (Math.floor(Number(state.leases[markIdle].idleUnloadSeconds) || 0) === -1) {
      activeChats.get(markIdle)?.();
      delete state.leases[markIdle];
    } else {
      state.leases[markIdle].busy = false;
      state.leases[markIdle].lastActivityAt = Date.now();
    }
  }
  let result;
  if (acquire) {
    if (!live.has(acquire.document)) throw new Error('The side panel has closed.');
    const provider = acquire.provider || 'ollama';
    const rawIdle = Math.floor(Number(acquire.idleUnloadSeconds));
    const idleUnloadSeconds = Number.isFinite(rawIdle)
      ? (rawIdle < 0 ? -1 : Math.min(86400, rawIdle))
      : 0;
    if (provider === 'ollama') {
      if (!await hasOllamaAccess()) {
        const error = new Error('Host access is missing for http://127.0.0.1:11434. Open “Grant network access” in Settings → LLM, then try again.');
        error.code = 'HOST_ACCESS';
        throw error;
      }
      const model = modelName(acquire.model);
      const resident = await loadedModel(model);
      if (!resident && !state.ownedModels.includes(model)) state.ownedModels.push(model);
      const key = localModelKey('ollama', 'http://127.0.0.1:11434', model);
      state.leases[acquire.document] = {
        tabId: acquire.tabId,
        key,
        provider: 'ollama',
        endpoint: 'http://127.0.0.1:11434',
        model,
        profileId: acquire.profileId || '',
        idleUnloadSeconds,
        busy: true,
        lastActivityAt: Date.now(),
      };
      result = { resident, model };
    } else {
      const key = localModelKey(provider, acquire.endpoint || '', acquire.model);
      if (provider === 'llamacpp' || provider === 'lmstudio' || provider === 'openwebui') {
        state.ownedLocal[key] = {
          provider,
          endpoint: acquire.endpoint || '',
          model: acquire.model,
          profileId: acquire.profileId || '',
        };
      }
      state.leases[acquire.document] = {
        tabId: acquire.tabId,
        key,
        provider,
        endpoint: acquire.endpoint || '',
        model: acquire.model,
        profileId: acquire.profileId || '',
        idleUnloadSeconds,
        busy: true,
        lastActivityAt: Date.now(),
      };
      result = { resident: null, model: acquire.model };
    }
  }
  delete state.owned;
  delete state.model;
  await chrome.storage.session.set({ model: state });

  // Unload Ollama models that no longer have any active lease.
  if (state.ownedModels.length && await hasOllamaAccess()) {
    for (const model of [...state.ownedModels]) {
      if (Object.values(state.leases).some((lease) => lease.provider === 'ollama' && lease.model === model)) continue;
      try {
        if (await loadedModel(model)) await unloadModel(model, relayLoopback);
        state.ownedModels = state.ownedModels.filter((name) => name !== model);
      } catch {
        // Maintenance will retry a failed unload.
      }
    }
  }

  // Unload llama.cpp / LM Studio / Open WebUI models that no longer have any active lease.
  const localKeys = Object.keys(state.ownedLocal);
  if (localKeys.length) {
    for (const key of localKeys) {
      if (Object.values(state.leases).some((lease) => lease.key === key)) continue;
      const target = state.ownedLocal[key];
      try {
        await unloadLocalServerModel(target);
      } catch {}
      delete state.ownedLocal[key];
    }
  }

  await chrome.storage.session.set({ model: state });
  scheduleLocalIdleCheck(state.leases);
  return result;
}

function releaseTab(tabId) {
  return modelTask(() => reconcileModel({ tabId })).catch(() => {});
}

async function handle(message, sender) {
  const contentTab = tabFromContent(sender);
  const panelTab = tabFromPanel(sender);
  const tabId = contentTab || panelTab;
  if (!tabId) throw new Error('Unsupported extension context.');
  await protectStorage;
  switch (message.type) {
    case 'visit': {
      if (!contentTab || typeof message.pageId !== 'string' || message.pageId.length > 80) throw new Error('Unsupported visit.');
      return cacheTask(async () => {
        const tab = await chrome.tabs.get(tabId);
        const key = sourceKey(tab.url || sender.url);
        if (!key || tab.incognito || message.key !== key) throw new Error('The page changed.');
        const allowed = isMediaSource(key);
        const targetPath = panelPath(tabId);
        const current = typeof chrome.sidePanel.getOptions === 'function'
          ? await chrome.sidePanel.getOptions({ tabId }).catch(() => null)
          : null;
        if (!current || current.enabled !== allowed || (allowed && current.path !== targetPath)) {
          await chrome.sidePanel.setOptions({ tabId, ...(allowed ? { path: targetPath } : {}), enabled: allowed });
        }
        const binding = await setVisit(tabId, key, message.pageId);
        if (mobile.owns(tabId, key)) return { ...binding, mobile: true, autoCollect: false, linkTheater: false };
        return binding;
      });
    }
    case 'cache-check':
    case 'cache-register':
    case 'read-cache':
    case 'mark-used':
    case 'write-cache':
    case 'clear-cache':
      if (!panelTab) throw new Error('Open the side panel to manage exports.');
      return cacheTask(() => cacheAction(message, tabId));
    case 'tab-handoff-chunk':
    case 'tab-handoff-avatars':
    case 'tab-handoff-finish':
    case 'tab-handoff-abort':
      if (!contentTab) throw new Error('Unsupported handoff.');
      return cacheTask(() => handleHandoff(message, tabId));
    case 'direct-export-start': {
      const { key, pageId, stem } = message;
      const { visits, settings } = await cacheState();
      const tab = await chrome.tabs.get(tabId);
      if (tab.incognito || sourceKey(tab.url) !== key || visits[tabId]?.key !== key || visits[tabId].pageId !== pageId) {
        throw new Error('The YouTube source changed.');
      }
      const format = settings.format === 'json' ? 'json' : 'markdown';
      const cleanStem = YTCT.sanitizeName(String(stem || 'youtube-comments'), 180) || 'youtube-comments';
      const filename = cleanStem + (format === 'json' ? '.json' : '.md');
      const mimeType = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8';
      const streamId = crypto.randomUUID();
      await exportStreamStart({ streamId, filename, mimeType });
      directStreams.set(streamId, { tabId, key, format });
      return { streamId, format };
    }
    case 'direct-export-chunk': {
      const streamId = String(message.streamId || '');
      const info = directStreams.get(streamId);
      if (!info || info.tabId !== tabId) throw new Error('Export stream is not active.');
      const chunkText = typeof message.text === 'string' ? message.text : '';
      if (chunkText.length > 4 * 1024 * 1024) throw new Error('Export chunk exceeded size limit.');
      await exportStreamChunk({ streamId, text: chunkText });
      return true;
    }
    case 'direct-export-finish': {
      const streamId = String(message.streamId || '');
      const info = directStreams.get(streamId);
      if (!info || info.tabId !== tabId) throw new Error('Export stream is not active.');
      directStreams.delete(streamId);
      const header = info.format === 'markdown' && typeof message.header === 'string' ? message.header : '';
      await exportStreamFinish({ streamId, header });
      return true;
    }
    case 'direct-export-abort': {
      const streamId = String(message.streamId || '');
      const info = directStreams.get(streamId);
      if (info && info.tabId === tabId) {
        directStreams.delete(streamId);
        await exportStreamAbort({ streamId });
      }
      return true;
    }
    case 'settings':
      if (!panelTab) throw new Error('Open the side panel to manage settings.');
      return cacheTask(() => cacheAction(message, tabId));
    case 'search-presets':
      if (!panelTab) throw new Error('Open the side panel to manage search presets.');
      return cacheTask(() => searchPresetsAction(message));
    case 'telemetry-pins':
      if (!panelTab) throw new Error('Open the side panel to manage telemetry settings.');
      return cacheTask(() => telemetryPinsAction(message));
    case 'telemetry-cache':
      if (!panelTab) throw new Error('Open the side panel to manage cached telemetry.');
      return cacheTask(() => telemetryCacheAction(message));
    case 'llm-spend':
      if (!panelTab) throw new Error('Open the side panel to manage API spend.');
      return cacheTask(() => llmSpendAction(message));
    case 'llm-approvals':
      if (!panelTab) throw new Error('Open the side panel to manage assistant approvals.');
      return cacheTask(() => llmApprovalsAction(message));
    case 'ask-history':
      if (!panelTab) throw new Error('Open the side panel to view Ask history.');
      return cacheTask(() => askHistoryAction(message, tabId));
    case 'pricing-lookup':
      if (!panelTab) throw new Error('Open the side panel to check model pricing.');
      return lookupPricingInWorker({
        provider: String(message.provider || ''),
        model: String(message.model || ''),
        force: message.force === true,
        maxAgeMs: Number.isFinite(Number(message.maxAgeMs)) && Number(message.maxAgeMs) >= 0
          ? Number(message.maxAgeMs) : PRICING_TTL_MS,
      });
    case 'download-cache':
    case 'download-export': {
      if (!contentTab) throw new Error('Use the download button on YouTube to save a file.');
      const info = await cacheTask(async () => {
        const { key, pageId } = message;
        const { index, visits, settings } = await cacheState();
        const tab = await chrome.tabs.get(tabId);
        if (tab.incognito || sourceKey(tab.url) !== key || visits[tabId]?.key !== key || visits[tabId].pageId !== pageId) {
          throw new Error('The YouTube source changed.');
        }
        if (message.type === 'download-cache') {
          const found = await findExport(key, tabId, pageId, settings.cacheEnabled && !!index[key], false);
          if (found) return { mode: 'idb', key: found.storageKey, format: settings.format };
          const entry = await cacheAction({ ...message, type: 'read-cache', explicit: false }, tabId);
          return { mode: 'entry', entry, format: settings.format };
        }
        const entry = normalizeEntry(key, message.entry, { maxLimitMB: settings.commentSizeLimitMB });
        return { mode: 'entry', entry, format: settings.format };
      });
      if (info.mode === 'idb') {
        return streamCachedDownload(info.key, info.format);
      }
      const { entry, format } = info;
      if (!entry || (message.type === 'download-cache' && (
        (format === 'json' && !entry.snapshot)
        || (entry.snapshot && (entry.snapshot.collection?.status !== 'complete' || entry.snapshot.collection?.limitReached))
      ))) return false;
      return saveDownload(entry, format);
    }
    case 'close-panel':
      if (!panelTab) throw new Error('Open the side panel first.');
      if (typeof chrome.sidePanel.close === 'function') {
        await chrome.sidePanel.close({ tabId });
        return true;
      }
      // Older Chrome releases have no close API; disabling closes the panel, then make it available again.
      await chrome.sidePanel.setOptions({ tabId, enabled: false });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await chrome.sidePanel.setOptions({ tabId, path: panelPath(tabId), enabled: true });
      return true;
    case 'llm-config':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return getLlmConfig();
    case 'llm-save-profile':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return saveLlmProfile(message);
    case 'llm-save-system-prompt':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return saveLlmSystemPrompt(message.systemPrompt);
    case 'llm-activate':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return activateLlmProfile(message.id);
    case 'llm-delete':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return deleteLlmProfile(message.id);
    case 'llm-reveal-key':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return revealLlmKey(message.id);
    case 'llm-models':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return listLlmModels(message);
    case 'llm-model-info':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return getLlmModelInfo(message);
    case 'llm-test':
      if (!panelTab) throw new Error('Open the side panel to configure the LLM.');
      return testLlmConnection(message);
    case 'model-acquire':
    case 'model-idle':
    case 'model-release':
      if (!panelTab) throw new Error('Open the assistant panel in the side panel.');
      return modelTask(async () => {
        const document = await panelDocument(sender);
        if (!document) throw new Error('Open the assistant panel in the side panel.');
        if (message.type === 'model-release') return reconcileModel({ release: document });
        if (message.type === 'model-idle') return reconcileModel({ markIdle: document });
        const profile = await activeLocalProfile(message.profileId, message.destination);
        const key = localModelKey(profile.provider, profile.endpoint, profile.model);
        return reconcileModel({
          acquire: {
            document,
            tabId,
            key,
            provider: profile.provider,
            endpoint: profile.endpoint,
            model: profile.provider === 'ollama' ? modelName(profile.model) : profile.model,
            profileId: profile.id,
            idleUnloadSeconds: profile.idleUnloadSeconds,
          },
        });
      });
    default:
      throw new Error('Unknown extension action.');
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // Preserve the page button's user gesture. The visit registered tab options before it became clickable.
  if (message?.type === 'open-panel' && tabFromContent(sender)) {
    chrome.sidePanel.open({ tabId: sender.tab.id }).then(() => reply({ ok: true }),
      (error) => reply({ ok: false, error: error.message }));
    return true;
  }
  if (!message?.type || ['ytct-loopback-wake', 'ytct-loopback-close', 'ytct-offscreen-wake'].includes(message.type)) return false;
  handle(message, sender).then((value) => reply({ ok: true, value }),
    (error) => reply({ ok: false, error: error.message || String(error), code: error.code, status: error.status }));
  return true;
});

function sanitizeOllamaPayload(payload, leasedModel) {
  if (!payload || typeof payload !== 'object' || typeof payload.model !== 'string' || modelName(payload.model) !== leasedModel
    || !Array.isArray(payload.messages) || !payload.messages.length || payload.messages.length > 200) {
    return null;
  }
  const messages = [];
  for (const item of payload.messages) {
    if (!item || !['system', 'user', 'assistant'].includes(item.role) || typeof item.content !== 'string') return null;
    const clean = { role: item.role, content: item.content };
    if (item.images !== undefined) {
      if (!Array.isArray(item.images) || item.images.length > 4
        || item.images.some((img) => typeof img !== 'string' || img.length > 7 * 1024 * 1024)) return null;
      clean.images = item.images;
    }
    messages.push(clean);
  }
  const result = {
    model: payload.model,
    messages,
    stream: true,
    truncate: false,
    shift: false,
  };
  if (typeof payload.keep_alive === 'number' && Number.isFinite(payload.keep_alive) && payload.keep_alive >= 0) {
    result.keep_alive = Math.min(86400, Math.floor(payload.keep_alive));
  } else if (payload.keep_alive !== undefined) {
    result.keep_alive = '5m';
  }
  if (typeof payload.think === 'boolean' || ['low', 'medium', 'high'].includes(payload.think)) {
    result.think = payload.think;
  }
  if (payload.options && typeof payload.options === 'object') {
    const rawPredict = Number(payload.options.num_predict);
    result.options = {
      num_ctx: bounded(payload.options.num_ctx, 32768, 1024, 2097152),
      num_predict: rawPredict === -1 ? -1 : bounded(rawPredict, -1, 1, 2097152),
    };
  }
  return new Blob([JSON.stringify(result)]).size <= 18 * 1024 * 1024 ? result : null;
}

function connectChat(port) {
  if (!tabFromPanel(port.sender)) {
    try { port.disconnect(); } catch {}
    return;
  }
  const document = panelDocument(port.sender).catch(() => null);
  let documentId;
  let connected = true;
  let started = false;
  let cancel;
  function finish() {
    cancel?.();
    if (activeChats.get(documentId) === finish) activeChats.delete(documentId);
  }
  function receive(message) {
    if (connected) port.postMessage(message);
    if (message.type === 'end' || message.type === 'error') finish();
  }
  port.onDisconnect.addListener(() => {
    connected = false;
    finish();
  });
  port.onMessage.addListener((payload) => {
    if (started) return;
    started = true;
    modelTask(async () => {
      documentId = await document;
      const state = await sessionValue('model', { leases: {} });
      if (!connected) return;
      const lease = state.leases[documentId];
      const leasedModel = lease?.provider === 'ollama' ? lease.model : '';
      const cleanPayload = leasedModel ? sanitizeOllamaPayload(payload, leasedModel) : null;
      if (!cleanPayload) {
        throw new Error('Start a question from the side panel to connect to Ollama.');
      }
      activeChats.get(documentId)?.();
      activeChats.set(documentId, finish);
      cancel = relayLoopback('/api/chat', cleanPayload, receive);
    }).catch((error) => receive({ type: 'error', error: error.message }));
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'ytct-offscreen') { connectOffscreen(port); return; }
  if (port.name === 'ytct-loopback') { connectLoopback(port); return; }
  if (port.name === 'ytct-ollama-chat') { connectChat(port); return; }
  if (port.name === 'ytct-llm-chat') {
    if (tabFromPanel(port.sender)) connectLlmChat(port);
    else try { port.disconnect(); } catch {}
    return;
  }
  if (port.name !== 'ytct-model' || !tabFromPanel(port.sender)) {
    try { port.disconnect(); } catch {}
    return;
  }
  const document = panelDocument(port.sender).catch(() => null);
  port.onDisconnect.addListener(() => {
    document.then((release) => release && modelTask(() => reconcileModel({ release }))).catch(() => {});
  });
});

chrome.permissions.onRemoved.addListener(() => {
  teardownLoopback().catch(() => {});
});

async function syncTabSidePanel(tabId, tab = null) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  try {
    const info = tab || await chrome.tabs.get(tabId);
    const allowed = !!info && !info.incognito && isMediaSource(sourceKey(info.url));
    const current = typeof chrome.sidePanel.getOptions === 'function'
      ? await chrome.sidePanel.getOptions({ tabId }).catch(() => null)
      : null;
    if (allowed) {
      const targetPath = panelPath(tabId);
      if (!current?.enabled || current.path !== targetPath) {
        await chrome.sidePanel.setOptions({ tabId, path: targetPath, enabled: true });
      }
    } else {
      if (current?.enabled !== false) {
        await chrome.sidePanel.setOptions({ tabId, enabled: false });
        if (typeof chrome.sidePanel.close === 'function') {
          await chrome.sidePanel.close({ tabId }).catch(() => {});
        }
      }
    }
  } catch {}
}

chrome.sidePanel.onClosed.addListener(({ tabId }) => { if (tabId) releaseTab(tabId); });
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id || tab.incognito || !isMediaSource(sourceKey(tab.url))) return;
  // Keep open() synchronous inside the click handler to preserve the user gesture.
  chrome.sidePanel.setOptions({ tabId: tab.id, path: panelPath(tab.id), enabled: true }).catch(() => {});
  chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  syncTabSidePanel(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [sid, s] of directStreams) {
    if (s.tabId === tabId) {
      directStreams.delete(sid);
      exportStreamAbort({ streamId: sid }).catch(() => {});
    }
  }
  cacheTask(() => setVisit(tabId, '')).catch(() => {});
  releaseTab(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url === undefined && change.status !== 'complete') return;
  const media = !tab.incognito && isMediaSource(sourceKey(tab.url));
  syncTabSidePanel(tabId, tab);
  if (media) return;
  cacheTask(async () => {
    const visits = await sessionValue('visits', {});
    if (visits[tabId]) await setVisit(tabId, '');
  }).catch(() => {});
  releaseTab(tabId);
});

async function maintainStorage() {
  const { index, settings, visits } = await cacheState();
  const { removed } = prune(index, settings, visits);
  if (removed.length) await persistCache(index, removed);
  await removeOrphanedExports(index, visits);
  await storedConversations(settings);
}

function recoverStorage() {
  cacheTask(async () => {
    await maintainStorage();
    if (hasIndexedDb()) await sweepUnownedData();
  }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  recoverStorage();
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  chrome.alarms.create('maintenance', { periodInMinutes: 30 });
});
chrome.runtime.onStartup.addListener(() => {
  recoverStorage();
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  chrome.alarms.create('maintenance', { periodInMinutes: 30 });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'mobile-reconnect') { mobile.start(); return; }
  if (alarm.name === 'local-model-idle') {
    modelTask(() => reconcileModel({ checkIdle: true })).catch(() => {});
    return;
  }
  if (alarm.name !== 'maintenance') return;
  cacheTask(maintainStorage).catch(() => {});
  modelTask(() => reconcileModel({ checkIdle: true })).catch(() => {});
});

const mobile = createMobileWorker({
  async acquire(document, profile) {
    const { provider, endpoint, model, id: profileId, idleUnloadSeconds } = profile;
    await modelTask(() => reconcileModel({ acquire: {
      document, provider, endpoint, profileId, idleUnloadSeconds,
      key: localModelKey(provider, endpoint, model),
      model: provider === 'ollama' ? modelName(model) : model,
    } }));
  },
  release: document => modelTask(() => reconcileModel({ release: document })),
});
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area === 'local' && (changes.mobileAccess || changes.llmConfig)) mobile.start();
});
mobile.start();
