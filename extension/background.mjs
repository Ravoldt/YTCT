import './common.js';
import { loadedModel, modelName, unloadModel } from './ollama.mjs';
import { connectLoopback, hasOllamaAccess, relayLoopback, teardownLoopback } from './loopback-worker.mjs';
import { connectOffscreen, saveDownload } from './offscreen-worker.mjs';
import { normalizeEntry } from './export-entry.mjs';
import {
  activateLlmProfile, activeLocalProfile, activeOllamaModel, connectLlmChat, deleteLlmProfile,
  getLlmConfig, getLlmModelInfo, listLlmModels, revealLlmKey, saveLlmProfile, testLlmConnection,
  unloadLocalServerModel,
} from './llm-worker.mjs';
import { lookupPricingInWorker, PRICING_TTL_MS } from './pricing.mjs';
import { DEFAULT_TELEMETRY_PINS } from './telemetry.mjs';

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
    shareTranscript: raw.shareTranscript === true,
    turns,
  };
}

async function askHistoryAction(message) {
  const stored = (await chrome.storage.local.get('askHistory')).askHistory;
  let list = Array.isArray(stored) ? stored.map((c, i) => sanitizeAskConversation(c, i)).filter(Boolean) : [];
  if (message.action === 'save' && message.conversation) {
    const clean = sanitizeAskConversation(message.conversation, list.length);
    if (!clean) return list;
    const idx = list.findIndex((c) => c.id === clean.id);
    if (idx >= 0) list[idx] = clean;
    else list.unshift(clean);
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    list = list.slice(0, 60);
    await chrome.storage.local.set({ askHistory: list });
    return list;
  }
  if (message.action === 'delete' && typeof message.id === 'string') {
    list = list.filter((c) => c.id !== message.id);
    await chrome.storage.local.set({ askHistory: list });
    return list;
  }
  if (message.action === 'clear') {
    if (typeof message.key === 'string' && message.key) {
      list = list.filter((c) => c.key !== message.key);
    } else {
      list = [];
    }
    await chrome.storage.local.set({ askHistory: list });
    return list;
  }
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return list;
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
  if (removed.length) await chrome.storage.local.remove(removed);
}

async function removeOrphanedExports(index) {
  const keys = (await chrome.storage.local.getKeys()).filter((key) =>
    key.startsWith('export:') && !Object.hasOwn(index, key.slice(7)));
  if (keys.length) await chrome.storage.local.remove(keys);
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
  if (prior && (prior.pageId !== pageId || prior.key !== key)) await chrome.storage.session.remove('chat:' + tabId);
  await persistCache(index, removed);
  const hasSaved = settings.cacheEnabled === true && isMediaSource(key) && !!index[key];
  return {
    autoCollect: settings.autoCollect === true && isMediaSource(key) && !hasSaved,
    linkTheater: settings.linkTheater === true,
  };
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
      for (const visitedTabId of Object.keys(visits)) {
        const numericId = Number(visitedTabId);
        if (Number.isInteger(numericId) && numericId > 0) {
          chrome.tabs.sendMessage(numericId, { type: 'ytct-settings', linkTheater: saved.linkTheater }).catch(() => {});
        }
      }
      return { settings: saved, bytes: result.bytes, limit: result.limit };
    }
    if (common.removed.length) await persistCache(index, common.removed);
    return { settings, bytes: common.bytes, limit: common.limit };
  }
  if (message.type === 'clear-cache') {
    await removeOrphanedExports({});
    await persistCache({}, []);
    return;
  }
  if (!isMediaSource(key) || visits[tabId]?.key !== key || visits[tabId].pageId !== message.pageId) {
    throw new Error('The YouTube source changed. Reopen the side panel.');
  }
  if (message.type === 'read-cache') {
    if (common.removed.length) await persistCache(index, common.removed);
    if (!index[key] || (!message.explicit && !settings.cacheEnabled)) return null;
    const entry = (await chrome.storage.local.get(entryKey(key)))[entryKey(key)];
    return entry ? normalizeEntry(key, entry) : null;
  }
  if (message.type === 'mark-used') {
    visits[tabId].used = true;
    if (index[key] && (settings.cacheEnabled || index[key].pageId === message.pageId || message.explicit)) index[key].used = true;
    await chrome.storage.session.set({ visits });
    await persistCache(index, common.removed);
    return;
  }
  if (message.type !== 'write-cache') throw new Error('Unknown extension action.');
  const entry = normalizeEntry(key, message.entry);
  if (!settings.cacheEnabled) {
    if (common.removed.length) await persistCache(index, common.removed);
    return { saved: false };
  }
  const bytes = new Blob([JSON.stringify(entry)]).size;
  if (bytes > common.limit) {
    if (common.removed.length) await persistCache(index, common.removed);
    return { saved: false, reason: 'This export exceeds the cache limit. Increase it in Settings to keep this export.' };
  }
  index[key] = {
    savedAt: Date.now(),
    pageId: message.pageId,
    used: visits[tabId].used,
    bytes,
    status: entry.snapshot?.collection?.status || 'imported',
  };
  const result = prune(index, settings, visits, key);
  await persistCache(index, [...common.removed, ...result.removed].filter((removed) => removed !== entryKey(key)), { [entryKey(key)]: entry });
  return { saved: true };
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
        return await setVisit(tabId, key, message.pageId);
      });
    }
    case 'read-cache':
    case 'mark-used':
    case 'write-cache':
    case 'clear-cache':
      if (!panelTab) throw new Error('Open the side panel to manage exports.');
      return cacheTask(() => cacheAction(message, tabId));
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
      return cacheTask(() => askHistoryAction(message));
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
      const { entry, format } = await cacheTask(async () => {
        const { key, pageId } = message;
        const { visits, settings } = await cacheState();
        const tab = await chrome.tabs.get(tabId);
        if (tab.incognito || sourceKey(tab.url) !== key || visits[tabId]?.key !== key || visits[tabId].pageId !== pageId) {
          throw new Error('The YouTube source changed.');
        }
        const entry = message.type === 'download-cache' ? await cacheAction({ ...message, type: 'read-cache', explicit: false }, tabId)
          : normalizeEntry(key, message.entry);
        return { entry, format: settings.format };
      });
      if (!entry || (message.type === 'download-cache' && format === 'json' && !entry.snapshot)) return false;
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

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  chrome.alarms.create('maintenance', { periodInMinutes: 30 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  chrome.alarms.create('maintenance', { periodInMinutes: 30 });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'local-model-idle') {
    modelTask(() => reconcileModel({ checkIdle: true })).catch(() => {});
    return;
  }
  if (alarm.name !== 'maintenance') return;
  cacheTask(async () => {
    const { index, settings, visits } = await cacheState();
    const { removed } = prune(index, settings, visits);
    if (removed.length) await persistCache(index, removed);
    await removeOrphanedExports(index);
  }).catch(() => {});
  modelTask(() => reconcileModel({ checkIdle: true })).catch(() => {});
});
