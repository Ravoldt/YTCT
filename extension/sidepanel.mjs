import { CommentsView, computeExpandedCommentPauseMs } from './comments-view.mjs';
import { extractCitedCommentIds, extractCitedCommentPairs, renderAnswer } from './answer-view.mjs';
import { askOllama, loadedModel } from './ollama.mjs';
import { askRemote, messageTokens } from './remote.mjs';
import { normalizeEntry, normalizeTranscript } from './export-entry.mjs';
import { deleteExport, getExportAvatars, hasIndexedDb, putExportChunked, readExportEntry } from './export-store.mjs';
import {
  activeFilterList, countActiveFilters, defaultFilters, semanticModelSpec, validateRegex,
} from './search-engine.mjs';
// Provider presets and model discovery adapted from Cline (Apache-2.0).
// See licenses/LICENSE-CLINE.txt and THIRD_PARTY_NOTICES.md for attribution and changes.
import {
  DEFAULT_LOCAL_IDLE_SECONDS, IMMEDIATE_LOCAL_UNLOAD, MAX_LOCAL_IDLE_SECONDS, PROVIDER_GROUPS, PROVIDERS,
  activeProfile, assistantLabel, defaultLlmConfig, defaultProfile, canonicalEndpoint, contextSteps,
  effectiveContextWindow, effectiveSystemPrompt, endpointUrl, formatContextLabel, isCloudManagedProvider,
  isLoopback, maskKey, modelApprovalKey, normalizeIdleUnloadSeconds, normalizeSystemPrompt, originPattern,
  profileDestination, providerOrigin, providerSpec, rankModelChoices, resolveModelCapabilities,
} from './llm-config.mjs';
import {
  PRICING_TTL_MS, formatMoney, formatRatePerMillion, formatRatePerThousand, formatRefreshAge,
  spendRecordKey, timeOfDayPricingFor,
} from './pricing.mjs';
import {
  DEFAULT_TELEMETRY_PINS, buildPinnedPreviewItems, buildPrePromptTelemetry, buildTelemetryReport,
} from './telemetry.mjs';

const byId = (id) => document.getElementById(id);
const tabId = Number(new URLSearchParams(location.search).get('tab'));
const query = byId('query');
const searchField = byId('search-field');
const regexToggleBtn = byId('regex-toggle');
const filterToggleBtn = byId('filter-toggle');
const filterDrawer = byId('filter-drawer');
const telemetryToggleBtn = byId('telemetry-toggle');
const telemetryDrawer = byId('telemetry-drawer');
const searchStrengthEl = byId('search-strength');
const askField = byId('ask-field');
const askInput = byId('ask-input');
const expandAskBtn = byId('expand-ask');
const expandAskPath = byId('expand-ask-path');
const footerEl = document.querySelector('footer');
const chat = byId('chat');
const askHistoryBtn = byId('ask-history-btn');
const askHistoryPanel = byId('ask-history-panel');
const config = byId('settings-form');
const dialog = byId('settings');
const pending = new Map();
let port;
let modelPort;
let state;
let job;
let leaseRequested = false;
let leasedDestination = '';
let releasePending = Promise.resolve();
let mode = 'search';
let askExpanded = false;
let hasUnreadAskAnswer = false;
let searchDraft = '';
let questionDraft = '';
let searchTimer;
let regexHintTimer = null;
let semanticQueryTimer = null;
let searchMode = 'fuzzy';
let searchIsRegex = false;
let searchFilters = defaultFilters();
let searchSort = 'likes';
let searchSortPinned = false;
let filterDrawerOpen = false;
let savedPresets = [];
let regexTimeoutError = '';
let semanticError = '';
let semanticIndexedKey = '';
let semanticIndexing = false;
let semanticStage = '';
let semanticIndexRunSeq = 0;
let semanticCancelledKey = '';
let semanticCancelNote = '';
let semanticLastDone = 0;
let semanticLastTotal = 0;
let semanticBackend = '';
let lastFilterSummary = null;
let searchWorker = null;
let workerReqSeq = 0;
let activeRegexReqId = 0;
let activeSemanticReqId = 0;
const workerPending = new Map();
let settings = YTCT.settingsDefaults;
let llm = defaultLlmConfig();
let llmEditingId = null;
let llmNewDraft = null;
let llmDirty = false;
let llmSavedSnapshot = '';
let llmLabelCustom = false;
let llmRenaming = false;
let llmKeyClear = false;
let llmProviderChanged = false;
let llmTesting = false;
let llmGrantOrigin = '';
let llmRevealTimer;
const llmModelsByProvider = new Map();
const llmModelMetaByProvider = new Map();
let llmCurrentSteps = contextSteps(1048576, 7);
let llmGlobalPromptDraft = '';
let llmProfilePromptDraft = '';
let llmProfilePromptTouched = false;
let llmModelMenuOpen = false;
let llmModelActiveIdx = -1;
let llmModelRanked = [];
let llmCurrentCaps = resolveModelCapabilities('cloud', '');
let llmCapSeq = 0;
let llmLocalFetchSeq = 0;
let llmModelDebounce = null;
let llmPricingSeq = 0;
let llmPricingInfo = null;
let llmSpend = {};
let telemetryDrawerOpen = false;
let telemetryPinsByProfile = {};
let telemetryCache = {};
let telemetryTesting = false;
let telemetryTestError = '';
let activePricingCache = { key: '', entry: null };
let videoCost = { key: '', total: 0, prompts: 0 };
let confirmedPartialKey = '';
let lastTelemetry = { model: '', items: [], live: false, tested: false };
let newCommentsCount = 0;
let countPollTimer = null;
let collectedTimeTimer = null;
let countCheckInFlight = false;
let lastCountCheckAt = 0;
let toastTimer = null;
let toastExitTimer = null;
let semanticQueuedIds = new Set();
let viewMenuOpen = false;
let userChangedViewMode = false;
let autoScrollUserPaused = false;
let autoScrollPausedUntil = 0;
let autoScrollTimer = null;
let autoScrollInFlight = false;
let autoScrollRunId = 0;
let tabWindowId = null;
let tabIsActive = true;
let tabWindowFocused = true;
let pageTabVisible = true;
let settingsTab = 'general';
let pendingLargeLimitAck = false;
let streamRenderTimer = null;
let lastStreamRenderAt = 0;
let streamPendingCompletedParents = new Set();
let history = [];
let historyDestination = '';
let historyHasTranscript = false;
let askHistory = [];
let askHistoryOpen = false;
let askHistoryScope = 'current';
let activeConversationId = '';
let activeConversationTurns = [];
const approvedModels = new Set();
let closing = false;
let reconnect;
let modelReconnect;
let connectingTab = false;
let connectAttempts = 0;

const activeLlm = () => activeProfile(llm);

function destinationOf(profile) {
  try { return profileDestination(profile); } catch { return ''; }
}

function setLlmConfig(next) {
  const before = destinationOf(activeLlm());
  llm = next;
  if (destinationOf(activeLlm()) === before) return;
  if (job || activeConversationId || history.length || leaseRequested) clearChat();
  resetVideoCost();
  clearTelemetry();
}

let viewer = null;
viewer = new CommentsView({
  list: byId('comments'), inner: byId('comments-inner'), scrollMarkers: byId('new-scroll-markers'),
  count: byId('count'), follow: byId('follow'),
  timestampOnly: byId('timestamp-only'), playhead: byId('playhead-time'),
  seek: (seconds) => tab('seek', { seconds }),
  onFilterChange: (summary) => {
    lastFilterSummary = summary;
    renderSearchMetaAndDiagnostics();
    if (viewer) updateFeedToolsUi();
  },
  onFollowChange: () => {
    if (viewer) updateFeedToolsUi();
  },
  onRequestReplies: (commentId) => {
    tab('prioritize-replies', { commentId }).catch(() => {});
  },
  onReadMoreToggle: (info) => {
    handleReadMoreAutoScroll(info);
  },
  getBottomObstruction: () => {
    const stack = byId('ask-overlay-stack');
    return stack ? Math.max(0, stack.getBoundingClientRect().height) : 0;
  },
});
const actions = {
  seek: (seconds) => tab('seek', { seconds }),
  jump(id) {
    const hadFilters = countActiveFilters(searchFilters) > 0 || searchIsRegex || !!query.value.trim();
    if (!viewer.jump(id)) {
      notice('That comment is unavailable in the current export.');
      return;
    }
    if (hadFilters && !viewer.query && countActiveFilters(viewer.filters) === 0) {
      searchFilters = defaultFilters();
      searchIsRegex = false;
      query.value = '';
      searchDraft = '';
      updateSearchUi();
    }
  },
};

function notice(text) {
  byId('notice').textContent = text || '';
  byId('notice').hidden = !text;
  clampAskPanel();
}

function showToast(text, durationMs = 3500) {
  const el = byId('toast');
  if (!el) return;
  clearTimeout(toastTimer);
  clearTimeout(toastExitTimer);
  toastTimer = null;
  toastExitTimer = null;
  el.classList.remove('toast-exit');
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = text;
  el.hidden = false;
  el.style.animation = 'none';
  void el.offsetWidth;
  el.style.animation = '';
  toastTimer = setTimeout(() => {
    toastTimer = null;
    el.classList.add('toast-exit');
    toastExitTimer = setTimeout(() => {
      toastExitTimer = null;
      el.classList.remove('toast-exit');
      el.hidden = true;
      el.textContent = '';
    }, 290);
  }, durationMs);
}

function resolveDefaultSearchMode(s = settings) {
  if (s?.defaultSearchMode === 'exact') return 'exact';
  if (s?.defaultSearchMode === 'semantic' && s?.semanticSearchEnabled) return 'semantic';
  return 'fuzzy';
}

function setViewMenuOpen(open) {
  const next = !!open && !!state;
  if (viewMenuOpen === next) return;
  viewMenuOpen = next;
  const menu = byId('view-menu');
  const btn = byId('view-menu-btn');
  if (menu) menu.hidden = !viewMenuOpen;
  if (btn) btn.setAttribute('aria-expanded', String(viewMenuOpen));
  syncAutoScrollLoop();
}

function canAutoScrollNow() {
  if (closing || !state?.entry || !settings.autoScrollEnabled || autoScrollUserPaused) return false;
  if (byId('timestamp-only').checked) return false;
  if (mode !== 'search') return false;
  if (viewMenuOpen || dialog.open || filterDrawerOpen || telemetryDrawerOpen || askHistoryOpen) return false;
  if (!tabIsActive || !tabWindowFocused || !pageTabVisible || document.visibilityState === 'hidden') return false;
  return true;
}

async function refreshTabForegroundState() {
  if (!(tabId > 0)) return;
  try {
    const info = await chrome.tabs.get(tabId);
    tabWindowId = info.windowId;
    tabIsActive = !!info.active;
    if (typeof chrome.windows?.get === 'function' && Number.isInteger(tabWindowId)) {
      const win = await chrome.windows.get(tabWindowId);
      tabWindowFocused = !!win.focused;
    }
  } catch {
    // Ignore transient tab/window query errors during navigation or close.
  }
  syncAutoScrollLoop();
}

function stopAutoScrollActivity() {
  autoScrollRunId++;
  clearTimeout(autoScrollTimer);
  autoScrollTimer = null;
  autoScrollInFlight = false;
  viewer?.cancelAutoScrollAnimation();
}

function scheduleAutoScrollStep(delayMs = null) {
  clearTimeout(autoScrollTimer);
  autoScrollTimer = null;
  if (!canAutoScrollNow() || autoScrollInFlight) return;
  const waitInteraction = Math.max(0, autoScrollPausedUntil - performance.now());
  const delay = Math.max(waitInteraction, delayMs !== null ? delayMs : 900);
  const runId = ++autoScrollRunId;
  autoScrollTimer = setTimeout(async () => {
    autoScrollTimer = null;
    if (runId !== autoScrollRunId || !canAutoScrollNow()) return;
    const remainingInteraction = autoScrollPausedUntil - performance.now();
    if (remainingInteraction > 20) {
      scheduleAutoScrollStep(remainingInteraction);
      return;
    }
    autoScrollInFlight = true;
    try {
      const result = await viewer.stepOneCommentAutoScroll({
        wpm: settings.autoScrollWpm || 200,
        durationMs: settings.autoScrollDurationMs || 500,
      });
      if (runId !== autoScrollRunId) return;
      autoScrollInFlight = false;
      if (result?.cancelled || !canAutoScrollNow()) return;
      if (result?.done) {
        if (state?.entry?.streaming) scheduleAutoScrollStep(1500);
        return;
      }
      scheduleAutoScrollStep(result.pauseMs);
    } catch {
      if (runId === autoScrollRunId) autoScrollInFlight = false;
    }
  }, delay);
}

function pauseAutoScrollForInteraction(ms = 5000) {
  if (!settings.autoScrollEnabled) return;
  autoScrollPausedUntil = Math.max(autoScrollPausedUntil, performance.now() + ms);
  stopAutoScrollActivity();
  if (canAutoScrollNow()) scheduleAutoScrollStep(ms);
}

function handleReadMoreAutoScroll({ expanded, prevVisibleWords, visibleWordsNow, totalWords, fullyVisibleInViewport }) {
  if (!settings.autoScrollEnabled || !canAutoScrollNow()) return;
  autoScrollPausedUntil = 0;
  stopAutoScrollActivity();
  if (expanded) {
    const targetWords = fullyVisibleInViewport ? totalWords : visibleWordsNow;
    const newlyRevealedWords = Math.max(1, targetWords - Math.max(0, prevVisibleWords || 0));
    const pauseMs = computeExpandedCommentPauseMs({
      newlyRevealedWords,
      wpm: settings.autoScrollWpm || 200,
      durationMs: settings.autoScrollDurationMs || 500,
    });
    scheduleAutoScrollStep(pauseMs);
  } else {
    scheduleAutoScrollStep(1500);
  }
}

function syncAutoScrollLoop(immediateDelay = null) {
  if (!canAutoScrollNow()) {
    stopAutoScrollActivity();
    return;
  }
  if (!autoScrollInFlight && !autoScrollTimer) {
    scheduleAutoScrollStep(immediateDelay !== null ? immediateDelay : 900);
  }
}

function updateFeedToolsUi() {
  if (!viewer) return;
  const isVideo = !!state?.key.startsWith('video:');
  const viewMode = viewer.getViewMode();
  const isTimestamp = viewMode === 'timestamps';
  const labelEl = byId('view-menu-label');
  if (labelEl) {
    labelEl.textContent = isTimestamp ? 'Timestamps' : viewMode === 'newest' ? 'Newest' : 'Top';
  }
  const tsOption = byId('view-mode-timestamps');
  if (tsOption) tsOption.hidden = !isVideo;
  for (const item of byId('view-menu')?.querySelectorAll('[data-view-mode]') || []) {
    item.setAttribute('aria-checked', String(item.dataset.viewMode === viewMode));
  }
  const followBtn = byId('follow');
  if (followBtn) {
    if (isTimestamp) {
      followBtn.hidden = !isVideo;
      followBtn.disabled = !viewer.timeline.length;
      const synced = !!viewer.following;
      followBtn.textContent = synced ? 'Synced to video' : 'Sync to video time';
      followBtn.setAttribute('aria-pressed', String(synced));
      followBtn.title = synced
        ? 'Comments are synced to video playback'
        : 'Jump and sync comments to video playback';
    } else {
      const showAutoScroll = !!state?.entry && !!settings.autoScrollEnabled && mode === 'search';
      followBtn.hidden = !showAutoScroll;
      followBtn.disabled = !showAutoScroll;
      const active = !autoScrollUserPaused;
      followBtn.setAttribute('aria-pressed', String(active));
      followBtn.textContent = active ? 'Pause auto-scroll' : 'Resume auto-scroll';
      const wpmLabel = (settings.autoScrollWpm || 200) + ' WPM';
      followBtn.title = active
        ? 'Pause auto-scroll (' + wpmLabel + ')'
        : 'Resume auto-scroll (' + wpmLabel + ')';
    }
  }
  syncAutoScrollLoop();
}

function updateAskModeIndicator() {
  const btn = byId('ai-mode');
  if (!btn) return;
  const baseLabel = 'Ask ' + assistantLabel(llm);
  const showDot = hasUnreadAskAnswer && mode !== 'ai';
  btn.classList.toggle('has-unread', showDot);
  const label = showDot ? baseLabel + ' (new answer available)' : baseLabel;
  btn.setAttribute('aria-label', label);
  btn.title = label;
}

function setUnreadAskAnswer(unread) {
  const next = !!unread && mode !== 'ai';
  hasUnreadAskAnswer = next;
  updateAskModeIndicator();
}

function idleAiStatus() {
  if (!activeLlm()) return 'Configure an LLM in Settings → LLM';
  if (state?.progress?.running && !state?.entry) return 'Collecting comments…';
  if (state && !state.entry) {
    return state.progress?.status === 'empty'
      ? 'Ready (no comments)'
      : 'Ready (comments not collected)';
  }
  return 'Ready';
}

function applyAssistantName() {
  const name = assistantLabel(llm);
  const label = 'Ask ' + name;
  byId('ai-mode-label').textContent = label;
  byId('ai-heading').textContent = label;
  byId('ai').setAttribute('aria-label', label);
  byId('ai-resize').setAttribute('aria-label', 'Resize ' + label);
  updateAskModeIndicator();
  const placeholder = 'Ask ' + name;
  askInput.placeholder = placeholder;
  askInput.setAttribute('aria-label', placeholder);
  if (mode === 'ai' && !job) {
    byId('ai-status').textContent = idleAiStatus();
  }
}

async function loadLlmConfig() {
  try {
    setLlmConfig(await worker('llm-config'));
  } catch {
    return;
  }
  applyAssistantName();
  if (!lastTelemetry?.live) syncPrePromptTelemetry();
  renderTelemetry();
  if (dialog.open && settingsTab === 'llm' && !llmDirty) {
    llmEditingId = activeLlm()?.id || null;
    renderLlmSettings();
  }
}

async function worker(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw Object.assign(new Error(response?.error || 'The extension worker is unavailable.'), {
    status: response?.status, code: response?.code,
  });
  return response.value;
}

function tab(action, payload = {}) {
  if (!port || !state?.key) return Promise.reject(new Error('Open a YouTube video or post first.'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('YouTube did not respond. Reload the page and try again.'));
    }, action === 'collect' || action === 'direct-export' ? 92 * 60000 : 35000);
    pending.set(id, { resolve, reject, timer });
    try { port.postMessage({ action, id, key: state.key, ...payload }); }
    catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

function release() {
  if (!leaseRequested) return releasePending;
  leaseRequested = false;
  leasedDestination = '';
  releasePending = worker('model-release').catch((error) => {
    if (!closing) notice('Local model cleanup will retry. ' + error.message);
  });
  return releasePending;
}

function stopAsking() {
  job?.controller.abort(new Error('Question stopped.'));
  job = null;
  byId('confirm').hidden = true;
  return release();
}

function clearChat({ forgetSession = true } = {}) {
  if (forgetSession && activeConversationId && state) {
    worker('ask-history', { action: 'new', id: activeConversationId, pageId: state.pageId })
      .catch((error) => notice(error.message));
  }
  stopAsking();
  setUnreadAskAnswer(false);
  history = [];
  historyDestination = '';
  historyHasTranscript = false;
  activeConversationId = '';
  activeConversationTurns = [];
  if (state) state.commentRefs = new Map();
  setAskHistoryOpen(false);
  chat.replaceChildren();
  resetVideoCost();
  clearTelemetry();
  byId('ai-status').textContent = idleAiStatus();
  updateComposer();
}

function resizeTextarea(el) {
  if (!el) return;
  el.style.height = 'auto';
  const style = getComputedStyle(el);
  const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 14) * 1.45;
  const paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  const maxHeight = Math.ceil(lineHeight * 4 + paddingY + borderY);
  const scrollHeight = el.scrollHeight;
  el.style.height = Math.min(scrollHeight, maxHeight) + 'px';
  el.style.overflowY = scrollHeight > maxHeight + 1 ? 'auto' : 'hidden';
}

function resizeAskInput() {
  if (askExpanded || mode !== 'ai') return;
  resizeTextarea(askInput);
  clampAskPanel();
}

function resizeSearchInput() {
  if (mode !== 'search') return;
  resizeTextarea(query);
}

// ------------------------------------------------------------------ search worker & semantic/regex engine
function killSearchWorker() {
  if (searchWorker) {
    try { searchWorker.terminate(); } catch {}
    searchWorker = null;
  }
  for (const req of workerPending.values()) {
    clearTimeout(req.timer);
    req.reject(new Error('Search worker reset.'));
  }
  workerPending.clear();
  semanticIndexRunSeq++;
  semanticIndexedKey = '';
  semanticIndexing = false;
  semanticStage = '';
  semanticQueuedIds.clear();
  byId('embed-progress').hidden = true;
  const cancelBtn = byId('cancel-embed');
  if (cancelBtn) { cancelBtn.disabled = false; cancelBtn.textContent = 'Cancel'; }
}

function getSearchWorker() {
  if (searchWorker) return searchWorker;
  searchWorker = new Worker(new URL('./search-worker.mjs', import.meta.url), { type: 'module' });
  searchWorker.onmessage = (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'semantic-progress') {
      if (!semanticIndexing) return;
      const box = byId('embed-progress');
      const label = byId('embed-progress-label');
      const pctEl = byId('embed-progress-pct');
      const fill = byId('embed-progress-fill');
      box.hidden = false;
      if (msg.stage === 'downloading') {
        semanticStage = 'downloading';
        const pct = Number(msg.pct) || 0;
        label.textContent = 'Downloading ' + (msg.modelLabel || 'embedding model') + '…';
        pctEl.textContent = pct + '%';
        fill.style.width = pct + '%';
      } else if (msg.stage === 'indexing') {
        semanticStage = 'indexing';
        const total = Math.max(1, Number(msg.total) || 1);
        const done = Math.min(total, Number(msg.done) || 0);
        semanticLastDone = done;
        semanticLastTotal = total;
        const pct = Math.round((done / total) * 100);
        label.textContent = 'Indexing comments on ' + (msg.backend || 'browser') + ' (' + done.toLocaleString() + ' / ' + total.toLocaleString() + ')…';
        pctEl.textContent = pct + '%';
        fill.style.width = pct + '%';
      }
      return;
    }
    const req = workerPending.get(msg.requestId);
    if (!req) return;
    clearTimeout(req.timer);
    workerPending.delete(msg.requestId);
    if (msg.type === 'error') req.reject(new Error(msg.error || 'Search worker failed.'));
    else req.resolve(msg);
  };
  searchWorker.onerror = () => {
    killSearchWorker();
  };
  return searchWorker;
}

function postSearchWorker(payload, timeoutMs = 0) {
  const w = getSearchWorker();
  const requestId = ++workerReqSeq;
  return new Promise((resolve, reject) => {
    const timer = timeoutMs > 0 ? setTimeout(() => {
      workerPending.delete(requestId);
      reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' }));
    }, timeoutMs) : null;
    workerPending.set(requestId, { resolve, reject, timer });
    w.postMessage({ ...payload, requestId });
  });
}

function hideRegexErrorTip() {
  clearTimeout(regexHintTimer);
  regexHintTimer = null;
  const tip = byId('regex-error-tip');
  tip.hidden = true;
  tip.textContent = '';
  query.classList.remove('invalid');
}

function showRegexErrorTip(message) {
  const tip = byId('regex-error-tip');
  tip.textContent = 'Invalid regex: ' + message + ' — no results can match until fixed.';
  tip.hidden = false;
  query.classList.add('invalid');
}

function scheduleRegexValidation(immediate = false) {
  hideRegexErrorTip();
  if (!searchIsRegex || mode !== 'search') return true;
  const pattern = query.value.trim();
  if (!pattern) return true;
  const check = validateRegex(pattern);
  if (check.ok) return true;
  if (immediate) {
    showRegexErrorTip(check.error);
  } else {
    regexHintTimer = setTimeout(() => {
      regexHintTimer = null;
      if (!searchIsRegex || mode !== 'search') return;
      const recheck = validateRegex(query.value.trim());
      if (!recheck.ok) showRegexErrorTip(recheck.error);
    }, 3000);
  }
  return false;
}

function semanticKeyForState() {
  if (!state?.entry) return '';
  return [
    state.key,
    state.entry.snapshot?.exportedAt || '',
    YTCT.commentsFromExport(state.entry).length,
    settings.semanticModel || 'arctic-xs',
    settings.semanticDevice || 'auto',
  ].join('|');
}

async function cancelSemanticIndexing({ silent = false } = {}) {
  const wasIndexing = semanticIndexing;
  const wasStage = semanticStage;
  const key = semanticKeyForState();
  const doneBefore = semanticLastDone;
  const totalBefore = semanticLastTotal;
  const cancelBtn = byId('cancel-embed');
  if (cancelBtn) {
    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Cancelling…';
  }
  if (!silent && key) semanticCancelledKey = key;
  if (wasIndexing && searchWorker) {
    if (wasStage === 'indexing') {
      // Let the worker finish its current small batch and flush completed vectors to IndexedDB.
      try {
        await postSearchWorker({ type: 'semantic-cancel' }, 4000);
      } catch {
        killSearchWorker();
      }
    } else {
      // During model prep or download, terminate immediately so in-flight network requests abort cleanly.
      killSearchWorker();
    }
  }
  semanticIndexing = false;
  semanticStage = '';
  byId('embed-progress').hidden = true;
  if (cancelBtn) {
    cancelBtn.disabled = false;
    cancelBtn.textContent = 'Cancel';
  }
  if (!silent) {
    const done = Math.max(doneBefore, semanticLastDone);
    const total = Math.max(totalBefore, semanticLastTotal);
    semanticCancelNote = wasStage === 'indexing' && done > 0 && total > 0
      ? 'Indexing paused (' + done.toLocaleString() + ' / ' + total.toLocaleString() + ' comments saved locally).'
      : 'Semantic search indexing cancelled.';
    renderSearchMetaAndDiagnostics();
  }
}

async function feedSemanticStreamBatch(rawComments) {
  if (!state?.entry || !settings.semanticSearchEnabled || searchMode !== 'semantic' || searchIsRegex) return;
  if (!Array.isArray(rawComments) || !rawComments.length) return;
  if (semanticCancelledKey && semanticCancelledKey.startsWith(state.key + '|')) return;
  const freshItems = [];
  for (const c of rawComments) {
    if (!c?.id || semanticQueuedIds.has(c.id)) continue;
    semanticQueuedIds.add(c.id);
    freshItems.push({ id: c.id, text: (c.author ? '@' + c.author + ': ' : '') + String(c.text || '') });
  }
  if (!freshItems.length) return;
  if (semanticIndexing) {
    postSearchWorker({
      type: 'semantic-index',
      append: true,
      modelKey: settings.semanticModel || 'arctic-xs',
      device: settings.semanticDevice || 'auto',
      items: freshItems,
    }).catch(() => {});
  } else {
    ensureSemanticIndexed();
  }
}

async function ensureSemanticIndexed({ force = false } = {}) {
  if (!state?.entry || !settings.semanticSearchEnabled || searchMode !== 'semantic' || searchIsRegex) return false;
  const key = semanticKeyForState();
  if (!key) return false;
  if (semanticIndexedKey === key) return true;
  if (!force && semanticCancelledKey === key) return false;
  if (semanticIndexing) return false;
  const runSeq = ++semanticIndexRunSeq;
  semanticIndexing = true;
  semanticStage = 'preparing';
  semanticCancelledKey = '';
  semanticCancelNote = '';
  semanticError = '';
  semanticLastDone = 0;
  semanticLastTotal = 0;
  renderSearchMetaAndDiagnostics();
  const box = byId('embed-progress');
  const cancelBtn = byId('cancel-embed');
  if (cancelBtn) { cancelBtn.disabled = false; cancelBtn.textContent = 'Cancel'; }
  byId('embed-progress-label').textContent = 'Preparing ' + semanticModelSpec(settings.semanticModel).label + '…';
  byId('embed-progress-pct').textContent = '0%';
  byId('embed-progress-fill').style.width = '0%';
  box.hidden = false;
  try {
    const items = viewer.getAllIndexableRecords();
    for (const item of items) semanticQueuedIds.add(item.id);
    semanticLastTotal = items.length;
    const res = await postSearchWorker({
      type: 'semantic-index',
      modelKey: settings.semanticModel || 'arctic-xs',
      device: settings.semanticDevice || 'auto',
      items,
    });
    if (runSeq !== semanticIndexRunSeq) return false;
    if (res?.type === 'semantic-cancelled') {
      if (Number.isFinite(res.done)) semanticLastDone = res.done;
      if (Number.isFinite(res.total)) semanticLastTotal = res.total;
      return false;
    }
    const latestKey = semanticKeyForState();
    const indexedCount = Number(res?.count) || 0;
    if (latestKey !== key && viewer.records.length > indexedCount) {
      // More comments streamed in right as the worker finished; pick up the tail seamlessly.
      semanticIndexing = false;
      semanticStage = '';
      setTimeout(() => { ensureSemanticIndexed(); }, 0);
      return false;
    }
    semanticIndexedKey = latestKey;
    semanticBackend = res.backend || '';
    updateSearchUi();
    if (query.value.trim() && searchMode === 'semantic' && !searchIsRegex) runSemanticQuery();
    return true;
  } catch (error) {
    if (runSeq === semanticIndexRunSeq && error.message !== 'Search worker reset.') {
      semanticError = 'Semantic search failed to initialize: ' + error.message;
      renderSearchMetaAndDiagnostics();
    }
    return false;
  } finally {
    if (runSeq === semanticIndexRunSeq) {
      box.hidden = true;
      semanticIndexing = false;
      semanticStage = '';
      if (cancelBtn) { cancelBtn.disabled = false; cancelBtn.textContent = 'Cancel'; }
    }
  }
}

async function runSemanticQuery() {
  if (!state?.entry || !settings.semanticSearchEnabled || searchMode !== 'semantic' || searchIsRegex) return;
  const q = query.value.trim();
  if (!q) {
    viewer.setSearchState({ semanticScores: null });
    return;
  }
  const key = semanticKeyForState();
  if (semanticIndexedKey !== key) {
    await ensureSemanticIndexed();
    return;
  }
  const reqSeq = ++activeSemanticReqId;
  const candidateIds = viewer.getCandidateRecords().map((item) => item.id);
  try {
    const res = await postSearchWorker({
      type: 'semantic-query',
      modelKey: settings.semanticModel || 'arctic-xs',
      device: settings.semanticDevice || 'auto',
      query: q,
      candidateIds,
    }, 30000);
    if (reqSeq !== activeSemanticReqId || searchMode !== 'semantic' || searchIsRegex || query.value.trim() !== q) return;
    semanticError = '';
    viewer.setSearchState({
      query: q,
      searchMode: 'semantic',
      isRegex: false,
      filters: searchFilters,
      sort: searchSort,
      sortPinned: searchSortPinned,
      semanticScores: new Map(res.scores || []),
    });
  } catch (error) {
    if (reqSeq !== activeSemanticReqId) return;
    if (error.message !== 'Search worker reset.') {
      semanticError = 'Semantic search error: ' + error.message;
      renderSearchMetaAndDiagnostics();
    }
  }
}

async function runWorkerRegexSearch(pattern, { preserveScroll = false, markNewComments = false } = {}) {
  const currentState = state;
  const reqSeq = ++activeRegexReqId;
  regexTimeoutError = '';
  const items = viewer.getCandidateRecords();
  try {
    const res = await postSearchWorker({ type: 'regex-search', pattern, items }, 500);
    const activePattern = (mode === 'search' ? query.value : (viewer?.query || searchDraft || query.value)).trim();
    if (state !== currentState || reqSeq !== activeRegexReqId || !searchIsRegex || activePattern !== pattern) return;
    viewer.setSearchState({
      query: pattern,
      searchMode,
      isRegex: true,
      filters: searchFilters,
      sort: searchSort,
      sortPinned: searchSortPinned,
      regexHitIds: new Set(res.hitIds || []),
    }, { preserveScroll, markNewComments });
  } catch (error) {
    if (state !== currentState || reqSeq !== activeRegexReqId) return;
    if (error.code === 'TIMEOUT') {
      killSearchWorker();
      regexTimeoutError = 'Regex took too long to evaluate — simplify nested quantifiers.';
      viewer.setSearchState({
        query: pattern,
        searchMode,
        isRegex: true,
        filters: searchFilters,
        sort: searchSort,
        sortPinned: searchSortPinned,
        regexHitIds: new Set(),
      }, { preserveScroll, markNewComments: false });
      renderSearchMetaAndDiagnostics();
    }
  }
}

function refreshActiveRegexSearch({ preserveScroll = false, markNewComments = false } = {}) {
  if (!searchIsRegex || !state?.entry) return;
  const pattern = (viewer?.query || (mode === 'search' ? query.value : searchDraft) || '').trim();
  if (!pattern) return;
  if (!validateRegex(pattern).ok) return;
  runWorkerRegexSearch(pattern, { preserveScroll, markNewComments });
}

function applySearchNow({ immediateRegexHint = false } = {}) {
  clearTimeout(searchTimer);
  clearTimeout(semanticQueryTimer);
  regexTimeoutError = '';
  const q = mode === 'search' ? query.value.trim() : '';
  if (searchIsRegex) {
    const valid = scheduleRegexValidation(immediateRegexHint);
    if (!q) {
      viewer.setSearchState({ query: '', searchMode, isRegex: true, filters: searchFilters, sort: searchSort, sortPinned: searchSortPinned, regexHitIds: null, semanticScores: null });
      updateSearchUi();
      return;
    }
    if (!valid) {
      viewer.setSearchState({ query: q, searchMode, isRegex: true, filters: searchFilters, sort: searchSort, sortPinned: searchSortPinned, regexHitIds: new Set(), semanticScores: null });
      updateSearchUi();
      return;
    }
    updateSearchUi();
    if (state?.entry) runWorkerRegexSearch(q);
    return;
  }
  hideRegexErrorTip();
  viewer.setSearchState({
    query: q,
    searchMode,
    isRegex: false,
    filters: searchFilters,
    sort: searchSort,
    sortPinned: searchSortPinned,
    regexHitIds: null,
    semanticScores: searchMode === 'semantic' ? viewer.semanticScores : null,
  });
  updateSearchUi();
  if (searchMode === 'semantic' && settings.semanticSearchEnabled && state?.entry) {
    if (semanticIndexedKey !== semanticKeyForState()) {
      ensureSemanticIndexed();
    } else if (q) {
      semanticQueryTimer = setTimeout(runSemanticQuery, 200);
    }
  }
}

function updateSearchUi() {
  const placeholder = searchIsRegex
    ? 'Enter regex pattern'
    : searchMode === 'exact' ? 'Search comments (exact)'
      : searchMode === 'semantic' ? 'Search comments by meaning'
        : 'Search comments';
  query.placeholder = placeholder;
  query.setAttribute('aria-label', placeholder);
  regexToggleBtn.setAttribute('aria-pressed', String(searchIsRegex));
  searchStrengthEl.classList.toggle('regex-override', searchIsRegex);
  for (const btn of searchStrengthEl.querySelectorAll('button[data-search-mode]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.searchMode === searchMode));
  }
  const activeCount = countActiveFilters(searchFilters);
  filterToggleBtn.setAttribute('aria-expanded', String(filterDrawerOpen));
  filterToggleBtn.classList.toggle('has-filters', activeCount > 0);
  filterDrawer.hidden = !filterDrawerOpen || mode !== 'search';
  const countEl = byId('filter-count');
  countEl.hidden = activeCount === 0;
  countEl.textContent = String(activeCount);
  const channelName = viewer.getDatasetStats()?.channelName || '';
  const mentionsBtn = filterDrawer.querySelector('[data-filter-toggle="mentionsCreator"]');
  if (mentionsBtn) mentionsBtn.textContent = channelName ? 'Mentions ' + channelName : 'Mentions creator';
  for (const btn of filterDrawer.querySelectorAll('[data-filter-toggle]')) {
    btn.setAttribute('aria-pressed', String(!!searchFilters[btn.dataset.filterToggle]));
  }
  byId('f-min-likes').value = searchFilters.minLikes;
  byId('f-max-likes').value = searchFilters.maxLikes;
  byId('f-min-replies').value = searchFilters.minReplies;
  byId('f-max-replies').value = searchFilters.maxReplies;
  byId('f-author').value = searchFilters.author;
  syncOverlayInset();
}

function renderSearchMetaAndDiagnostics() {
  const summary = lastFilterSummary;
  const channelName = summary?.stats?.channelName || '';
  const activeList = activeFilterList(searchFilters, channelName);
  const showMeta = !!state?.entry && (summary?.hasQuery || activeList.length > 0);
  const metaBox = byId('search-meta');
  metaBox.hidden = !showMeta;
  if (showMeta) {
    const left = byId('search-meta-left');
    left.replaceChildren();
    const countSpan = document.createElement('span');
    const n = summary?.matchedThreads || 0;
    countSpan.textContent = n.toLocaleString() + (n === 1 ? ' thread' : ' threads');
    left.append(countSpan);
    for (const [key, label] of activeList) {
      const tag = document.createElement('span');
      tag.className = 'active-tag';
      tag.textContent = label + ' ';
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.setAttribute('aria-label', 'Remove ' + label);
      x.addEventListener('click', () => {
        searchFilters[key] = typeof searchFilters[key] === 'boolean' ? false : '';
        applySearchNow();
      });
      tag.append(x);
      left.append(tag);
    }
    const sortGroup = byId('sort-group');
    const showSort = !!summary?.hasQuery && !byId('timestamp-only').checked;
    sortGroup.hidden = !showSort;
    if (showSort) {
      for (const btn of sortGroup.querySelectorAll('button[data-sort]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.sort === summary.effectiveSort));
      }
    }
  }

  // Diagnostic banner: semantic opt-in prompt, regex timeout, semantic error, or OOB/conflict filters.
  const banner = byId('search-diagnostic');
  let diag = null;
  if (regexTimeoutError) {
    diag = { kind: 'error', text: regexTimeoutError, actions: [{ label: 'Exit regex mode', fn: () => { searchIsRegex = false; applySearchNow(); } }] };
  } else if (semanticError && searchMode === 'semantic' && !searchIsRegex) {
    diag = {
      kind: 'error',
      text: semanticError,
      actions: [
        { label: 'Retry', solid: true, fn: () => { semanticError = ''; ensureSemanticIndexed({ force: true }); } },
        { label: 'Switch to Fuzzy', fn: () => { semanticError = ''; searchMode = 'fuzzy'; applySearchNow(); } },
      ],
    };
  } else if (semanticCancelNote && searchMode === 'semantic' && !searchIsRegex && settings.semanticSearchEnabled && !semanticIndexing && mode === 'search') {
    diag = {
      kind: 'info',
      text: semanticCancelNote,
      actions: [
        { label: 'Resume indexing', solid: true, fn: () => { ensureSemanticIndexed({ force: true }); } },
        { label: 'Switch to Fuzzy', fn: () => { semanticCancelNote = ''; semanticCancelledKey = ''; searchMode = 'fuzzy'; applySearchNow(); } },
      ],
    };
  } else if (searchMode === 'semantic' && !searchIsRegex && !settings.semanticSearchEnabled && mode === 'search') {
    const spec = semanticModelSpec(settings.semanticModel);
    diag = {
      kind: 'info',
      text: 'Semantic search is off by default. Enabling downloads ' + spec.label + ' and the ONNX WebAssembly runtime on first use (cached locally). Comments never leave your device.',
      actions: [
        {
          label: 'Enable & download (~' + spec.sizeMB + ' MB)',
          solid: true,
          fn: async () => {
            try {
              const saved = (await worker('settings', { values: { ...settings, semanticSearchEnabled: true } })).settings;
              settings = saved;
              viewer.setSettings(settings);
              applySearchNow();
            } catch (err) { notice(err.message); }
          },
        },
        { label: 'Search settings', fn: () => { settingsTab = 'search'; showSettings(); } },
      ],
    };
  } else if (summary?.diagnosis) {
    const d = summary.diagnosis;
    diag = {
      kind: 'warn',
      text: d.text,
      actions: d.clearKeys?.length ? [{
        label: 'Clear filter',
        fn: () => {
          for (const k of d.clearKeys) searchFilters[k] = typeof searchFilters[k] === 'boolean' ? false : '';
          applySearchNow();
        },
      }] : [],
    };
  }

  if (!diag) {
    banner.hidden = true;
    banner.replaceChildren();
    return;
  }
  banner.hidden = false;
  banner.className = 'search-diagnostic' + (diag.kind === 'error' ? ' error' : diag.kind === 'info' ? ' info' : '');
  banner.replaceChildren();
  const p = document.createElement('p');
  p.textContent = diag.text;
  banner.append(p);
  if (diag.actions?.length) {
    const row = document.createElement('div');
    row.className = 'diagnostic-actions';
    for (const act of diag.actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini-btn' + (act.solid ? ' solid' : '');
      btn.textContent = act.label;
      btn.addEventListener('click', act.fn);
      row.append(btn);
    }
    banner.append(row);
  }
}

function renderSavedPresets() {
  const drawerSection = byId('drawer-presets-section');
  const drawerList = byId('drawer-preset-list');
  drawerSection.hidden = savedPresets.length === 0;
  drawerList.replaceChildren();
  for (const preset of savedPresets) {
    const chip = document.createElement('span');
    chip.className = 'preset-chip';
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'link-btn';
    applyBtn.style.padding = '0';
    applyBtn.style.color = 'inherit';
    applyBtn.textContent = preset.name;
    applyBtn.title = 'Apply preset “' + preset.name + '”';
    applyBtn.addEventListener('click', () => {
      searchFilters = { ...defaultFilters(), ...(preset.filters || {}) };
      searchIsRegex = !!preset.isRegex;
      if (preset.mode && ['exact', 'fuzzy', 'semantic'].includes(preset.mode)) searchMode = preset.mode;
      query.value = preset.query || '';
      resizeSearchInput();
      applySearchNow();
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'preset-chip-del';
    delBtn.textContent = '×';
    delBtn.setAttribute('aria-label', 'Delete preset ' + preset.name);
    delBtn.addEventListener('click', () => deleteSearchPreset(preset.id));
    chip.append(applyBtn, delBtn);
    drawerList.append(chip);
  }

  const settingsBox = byId('settings-presets-list');
  if (settingsBox) {
    settingsBox.replaceChildren();
    if (!savedPresets.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'No saved filter presets yet. Save one from the Filters drawer.';
      settingsBox.append(empty);
    } else {
      for (const preset of savedPresets) {
        const row = document.createElement('div');
        row.className = 'settings-preset-row';
        const label = document.createElement('span');
        label.textContent = preset.name;
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'link-btn';
        del.textContent = 'Delete';
        del.addEventListener('click', () => deleteSearchPreset(preset.id));
        row.append(label, del);
        settingsBox.append(row);
      }
    }
  }
}

async function loadSearchPresets() {
  try {
    savedPresets = await worker('search-presets', { action: 'list' }) || [];
    renderSavedPresets();
  } catch {}
}

async function saveSearchPreset(name) {
  const cleanName = String(name || '').trim().slice(0, 60);
  if (!cleanName) return;
  try {
    savedPresets = await worker('search-presets', {
      action: 'save',
      preset: {
        name: cleanName,
        query: query.value.trim(),
        isRegex: searchIsRegex,
        mode: searchMode,
        filters: { ...searchFilters },
      },
    }) || [];
    renderSavedPresets();
  } catch (err) { notice(err.message); }
}

async function deleteSearchPreset(id) {
  try {
    savedPresets = await worker('search-presets', { action: 'delete', id }) || [];
    renderSavedPresets();
  } catch (err) { notice(err.message); }
}

async function refreshEmbeddingCacheInfo() {
  const el = byId('search-cache-usage');
  if (!el) return;
  try {
    const res = await postSearchWorker({ type: 'semantic-cache-info' }, 5000);
    const modelMB = (res.stats?.modelBytes || 0) / 1e6;
    const vecMB = (res.stats?.vectorBytes || 0) / 1e6;
    const count = res.stats?.vectorCount || 0;
    if (modelMB < 0.05 && count === 0) {
      el.textContent = 'No embedding model or vectors cached yet.';
    } else {
      el.textContent = 'Cached locally: ' + modelMB.toFixed(1) + ' MB model/runtime · '
        + vecMB.toFixed(1) + ' MB vectors (' + count.toLocaleString() + ' comments).';
    }
  } catch {
    el.textContent = 'No embedding model or vectors cached yet.';
  }
}

async function clearIndexedComments() {
  const usageEl = byId('search-cache-usage');
  try {
    if (semanticIndexing) await cancelSemanticIndexing({ silent: true });
    try {
      await postSearchWorker({ type: 'semantic-clear-vectors' }, 10000);
    } catch {
      killSearchWorker();
      await postSearchWorker({ type: 'semantic-clear-vectors' }, 10000);
    }
    semanticIndexedKey = '';
    semanticCancelledKey = '';
    semanticCancelNote = '';
    semanticError = '';
    viewer.setSearchState({ semanticScores: null });
    await refreshEmbeddingCacheInfo();
    if (usageEl) usageEl.textContent = 'Indexed comments cleared. ' + usageEl.textContent;
  } catch (err) {
    if (usageEl) usageEl.textContent = 'Could not clear indexed comments: ' + err.message;
  }
}

async function clearDownloadedModels() {
  const usageEl = byId('search-cache-usage');
  try {
    if (semanticIndexing) await cancelSemanticIndexing({ silent: true });
    try {
      await postSearchWorker({ type: 'semantic-clear-models' }, 10000);
    } catch {
      killSearchWorker();
      if (typeof caches !== 'undefined') await caches.delete('transformers-cache').catch(() => {});
    }
    semanticIndexedKey = '';
    semanticCancelledKey = '';
    semanticCancelNote = '';
    semanticError = '';
    await refreshEmbeddingCacheInfo();
    if (usageEl) usageEl.textContent = 'Downloaded models cleared. ' + usageEl.textContent;
  } catch (err) {
    if (usageEl) usageEl.textContent = 'Could not clear downloaded models: ' + err.message;
  }
}

function setAskExpanded(expanded) {
  askExpanded = !!expanded && mode === 'ai';
  footerEl.classList.toggle('ask-expanded', askExpanded);
  expandAskBtn.setAttribute('aria-pressed', String(askExpanded));
  const label = askExpanded ? 'Collapse input' : 'Expand input to full height';
  expandAskBtn.title = label;
  expandAskBtn.setAttribute('aria-label', label);
  expandAskPath.setAttribute('d', askExpanded
    ? 'M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6'
    : 'M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6');
  if (!askExpanded) resizeAskInput();
}

function setMode(next) {
  if (next === mode) return;
  const savedScrollTop = viewer?.list ? viewer.list.scrollTop : 0;
  if (mode === 'search') searchDraft = query.value;
  else questionDraft = askInput.value;
  clearTimeout(searchTimer);
  mode = next;
  const ai = mode === 'ai';
  if (!ai) setAskExpanded(false);
  else {
    hideRegexErrorTip();
    if (semanticIndexing) cancelSemanticIndexing({ silent: true });
  }
  byId('ai').hidden = !ai;
  searchField.hidden = ai;
  filterToggleBtn.hidden = ai;
  searchStrengthEl.hidden = ai;
  filterDrawer.hidden = ai || !filterDrawerOpen;
  telemetryToggleBtn.hidden = !ai;
  if (!ai) {
    telemetryDrawerOpen = false;
    setAskHistoryOpen(false);
  }
  telemetryDrawer.hidden = !ai || !telemetryDrawerOpen;
  askField.hidden = !ai;
  byId('send').hidden = !ai;
  byId('search-mode').setAttribute('aria-pressed', String(!ai));
  byId('ai-mode').setAttribute('aria-pressed', String(ai));
  if (ai) askInput.value = questionDraft;
  else query.value = searchDraft;
  const restoreFeedScroll = () => {
    if (!viewer?.list) return;
    if (Math.abs(viewer.list.scrollTop - savedScrollTop) >= 1) {
      viewer.holdScroll(250);
      viewer.list.scrollTop = savedScrollTop;
      viewer.expectedScrollTop = viewer.list.scrollTop;
    }
  };
  if (ai) {
    setUnreadAskAnswer(false);
    applyAssistantName();
    renderTelemetry();
    chat.scrollTop = chat.scrollHeight;
    resizeAskInput();
    syncOverlayInset();
    restoreFeedScroll();
    requestAnimationFrame(() => { resizeAskInput(); clampAskPanel(); syncOverlayInset(); restoreFeedScroll(); });
  } else {
    if (!job && !telemetryTesting && leaseRequested) release();
    updateAskModeIndicator();
    resizeSearchInput();
    syncOverlayInset();
    restoreFeedScroll();
    requestAnimationFrame(() => { resizeSearchInput(); syncOverlayInset(); restoreFeedScroll(); });
    if (query.value.trim() !== (viewer?.query || '')) applySearchNow();
    else {
      updateSearchUi();
      if (searchMode === 'semantic' && settings.semanticSearchEnabled && state?.entry
        && semanticIndexedKey !== semanticKeyForState()) {
        ensureSemanticIndexed();
      }
    }
  }
  updateComposer();
  updateFeedToolsUi();
}

function updateComposer() {
  const value = mode === 'ai' ? askInput.value : query.value;
  byId('send').disabled = !state || !!job || !value.trim();
}

function stopCountPolling() {
  clearInterval(countPollTimer);
  countPollTimer = null;
  newCommentsCount = 0;
  countCheckInFlight = false;
  lastCountCheckAt = 0;
}

function countBaseline(entry) {
  if (!entry) return 0;
  const reported = Number(entry.snapshot?.reportedCount) || 0;
  const loaded = YTCT.commentsFromExport(entry).length;
  return Math.max(reported, loaded);
}

function preferredSortForActiveView() {
  const vm = viewer?.getViewMode?.() || settings.defaultViewMode || 'top';
  return vm === 'newest' ? 'newest' : 'top';
}

function syncPreferredSortToTab() {
  if (!state?.key) return;
  tab('set-view-mode', { viewMode: viewer?.getViewMode?.() || settings.defaultViewMode || 'top' }).catch(() => {});
}

function canAutoRefresh(current) {
  if (!settings.autoRefreshEnabled) return false;
  if (!current || state !== current || !current.entry || current.entry.streaming) return false;
  if (current.progress?.running || current.autoRefreshInFlight) return false;
  if (document.visibilityState === 'hidden') return false;
  const snap = current.entry.snapshot;
  if (!snap?.comments?.length || snap.collection?.status === 'partial' || snap.collection?.limitReached) return false;
  return true;
}

function maybeAutoRefresh(current, { liveCount = 0 } = {}) {
  if (!canAutoRefresh(current)) return false;
  const now = Date.now();
  if (now - (current.lastAutoRefreshAt || 0) < 30000) return false;
  const minNew = Math.max(0, Math.floor(Number(settings.autoRefreshMinNew) || 0));
  const intervalMinutes = Math.max(0, Math.floor(Number(settings.autoRefreshMinutes) || 0));
  if (minNew === 0 && intervalMinutes === 0) return false;

  const baseline = countBaseline(current.entry);
  const targetLive = Number(liveCount) || (baseline + newCommentsCount);
  const diff = targetLive > baseline ? targetLive - baseline : 0;
  const countDue = minNew > 0 && diff >= minNew && targetLive > (current.lastAutoRefreshLiveCount || 0);

  const lastCollectedAt = Math.max(
    Number(current.lastAutoRefreshAt) || 0,
    YTCT.exportTimestamp(current.entry)?.getTime() || 0,
  );
  const timeDue = intervalMinutes > 0 && lastCollectedAt > 0 && (now - lastCollectedAt) >= intervalMinutes * 60000;

  if (!countDue && !timeDue) return false;
  current.pendingAutoRefreshTarget = countDue && targetLive > 0 ? targetLive : 0;
  current.lastAutoRefreshAt = now;
  current.autoRefreshInFlight = true;
  collect(false, { autoRefresh: true }).finally(() => {
    if (current) current.autoRefreshInFlight = false;
  });
  return true;
}

async function checkNewComments(current, { minIntervalMs = 0 } = {}) {
  if (!current || state !== current || !current.entry || current.entry.streaming || current.progress?.running || countCheckInFlight) return;
  const now = Date.now();
  if (minIntervalMs > 0 && now - lastCountCheckAt < minIntervalMs) {
    maybeAutoRefresh(current);
    return;
  }
  countCheckInFlight = true;
  lastCountCheckAt = now;
  let live = 0;
  try {
    const result = await tab('check-count');
    if (state !== current || !current.entry || current.entry.streaming || current.progress?.running) return;
    live = Number(typeof result === 'number' ? result : result?.count) || 0;
    const baseline = countBaseline(current.entry);
    const diff = live > baseline ? live - baseline : 0;
    if (diff !== newCommentsCount) {
      newCommentsCount = diff;
      updatePageHeader();
    }
  } catch {
    // Ignore transient errors while checking reported comment count.
  } finally {
    countCheckInFlight = false;
  }
  maybeAutoRefresh(current, { liveCount: live });
}

function startCountPolling(current, checkImmediately = false) {
  clearInterval(countPollTimer);
  countPollTimer = null;
  if (!current || state !== current || !current.entry || current.entry.streaming) return;
  if (checkImmediately) checkNewComments(current);
  else maybeAutoRefresh(current);
  const intervalMs = settings.autoRefreshEnabled ? 30000 : 45000;
  countPollTimer = setInterval(() => checkNewComments(current), intervalMs);
}

function resetView(info) {
  stopAsking();
  setUnreadAskAnswer(false);
  stopCountPolling();
  stopCollectedTimeRefresh();
  hideRegexErrorTip();
  showToast('');
  clearTimeout(searchTimer);
  clearTimeout(semanticQueryTimer);
  clearTimeout(streamRenderTimer);
  streamRenderTimer = null;
  lastStreamRenderAt = 0;
  streamPendingCompletedParents.clear();
  setAskExpanded(false);
  filterDrawerOpen = false;
  byId('preset-save-row').hidden = true;
  searchFilters = defaultFilters();
  searchIsRegex = false;
  searchSort = 'likes';
  searchSortPinned = false;
  searchMode = resolveDefaultSearchMode(settings);
  regexTimeoutError = '';
  semanticError = '';
  semanticIndexRunSeq++;
  semanticIndexedKey = '';
  semanticCancelledKey = '';
  semanticCancelNote = '';
  semanticIndexing = false;
  semanticStage = '';
  semanticLastDone = 0;
  semanticLastTotal = 0;
  semanticQueuedIds.clear();
  setViewMenuOpen(false);
  userChangedViewMode = false;
  autoScrollPausedUntil = 0;
  stopAutoScrollActivity();
  byId('embed-progress').hidden = true;
  if (searchWorker) searchWorker.postMessage({ type: 'semantic-reset-memory' });
  setMode('search');
  searchDraft = '';
  questionDraft = '';
  query.value = '';
  askInput.value = '';
  resizeSearchInput();
  history = [];
  historyDestination = '';
  historyHasTranscript = false;
  activeConversationId = '';
  activeConversationTurns = [];
  setAskHistoryOpen(false);
  chat.replaceChildren();
  telemetryDrawerOpen = false;
  confirmedPartialKey = '';
  videoCost = { key: info?.key || '', total: 0, prompts: 0 };
  clearTelemetry();
  renderAskHistoryButton();
  notice('');
  viewer.reset(info?.key || '');
  state = info ? { ...info, entry: null, streamMap: null, streamMeta: null, streamAvatars: null, directExportProgress: null } : null;
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error('YouTube source changed.'));
  }
  pending.clear();
  if (state?.key) syncPreferredSortToTab();
  updateSearchUi();
  renderSearchMetaAndDiagnostics();
  updatePageHeader();
  updateComposer();
  if (!state) viewer.showEmpty('Open a YouTube video or community post.');
  else viewer.showEmpty('');
}

function stopCollectedTimeRefresh() {
  clearInterval(collectedTimeTimer);
  collectedTimeTimer = null;
}

function syncCollectedTimeRefresh() {
  const active = !!state?.entry && !state.entry.streaming && !state.progress?.running && !state.directExportProgress?.running;
  if (!active || closing || document.visibilityState === 'hidden') {
    stopCollectedTimeRefresh();
    return;
  }
  if (!collectedTimeTimer) {
    collectedTimeTimer = setInterval(() => {
      if (closing || document.visibilityState === 'hidden' || !state?.entry || state.entry.streaming
        || state.progress?.running || state.directExportProgress?.running) {
        stopCollectedTimeRefresh();
        return;
      }
      const statusEl = byId('collection-status');
      if (!statusEl) return;
      const collected = formatCollectedTime(state.entry);
      if (!collected) return;
      const partial = state.entry.snapshot?.collection?.status === 'partial';
      const limitReached = !!state.entry.snapshot?.collection?.limitReached;
      const suffix = limitReached ? ' · size limit reached' : partial ? ' · partial' : '';
      const nextText = collected.text + suffix;
      if (statusEl.textContent !== nextText) statusEl.textContent = nextText;
    }, 30000);
  }
}

function formatCollectedTime(entry) {
  const date = YTCT.exportTimestamp(entry);
  if (!date) return null;
  return YTCT.formatRelativeCollectedTime(date);
}

async function loadEntryFromIdb(key) {
  if (!key || !hasIndexedDb()) return null;
  return readExportEntry(key, { includeAvatars: false });
}

function makeLazyAvatarLoader(key) {
  if (!key || !hasIndexedDb()) return null;
  return () => getExportAvatars(key);
}

function syncHeaderCount() {
  const countEl = byId('count');
  if (!countEl || !state) return;
  const hasNarrowing = !!viewer?.query || !!byId('timestamp-only')?.checked || countActiveFilters(searchFilters) > 0;
  if (hasNarrowing) return;
  const live = Math.max(
    Number(state.progress?.count) || 0,
    state.streamMap?.size || 0,
    viewer?.records?.length || 0,
  );
  if (live > 0) countEl.textContent = live.toLocaleString();
}

function updatePageHeader() {
  byId('source-title').textContent = state?.title || 'Open a YouTube video or post';
  byId('video-tools').hidden = !state;
  byId('ai-mode').disabled = !state;
  if (state) document.documentElement.dataset.theme = state.dark ? 'dark' : 'light';
  const progress = state?.progress || {};
  const direct = state?.directExportProgress || null;
  const isFinalEntry = !!state?.entry && !state.entry.streaming;
  const partial = isFinalEntry && state.entry.snapshot?.collection?.status === 'partial';
  const limitReached = isFinalEntry && !!state.entry.snapshot?.collection?.limitReached;
  byId('collection').hidden = !state;
  const exportFullBtn = byId('export-full');
  if (exportFullBtn) {
    const showExportFull = !!direct?.running || (isFinalEntry && limitReached && !progress.running);
    exportFullBtn.hidden = !showExportFull;
    exportFullBtn.disabled = false;
    exportFullBtn.textContent = direct?.running ? 'Stop export' : 'Export full';
    exportFullBtn.title = direct?.running
      ? 'Stop streaming full comment export'
      : 'Stream full comment section straight to a file (bypasses in-panel limit)';
  }
  const collectButton = byId('collect');
  collectButton.textContent = progress.running ? 'Stop' : isFinalEntry ? 'Refresh' : 'Collect';
  collectButton.title = progress.running ? 'Stop collecting comments'
    : isFinalEntry ? 'Check for and collect new comments' : 'Collect comments';
  const newBadge = byId('new-comments-badge');
  const showNew = !progress.running && !direct?.running && isFinalEntry && newCommentsCount > 0;
  newBadge.hidden = !showNew;
  newBadge.textContent = showNew
    ? '+' + newCommentsCount.toLocaleString() + (newCommentsCount === 1 ? ' New Comment' : ' New Comments')
    : '';
  const statusEl = byId('collection-status');
  if (direct?.running) {
    const pct = direct.ratio > 0 ? ' (' + Math.round(direct.ratio) + '%)' : '';
    statusEl.textContent = 'Streaming full export' + (direct.count ? ' · ' + direct.count.toLocaleString() : '') + pct + '…';
    statusEl.removeAttribute('title');
  } else if (progress.running) {
    statusEl.textContent = progress.phase === 'replies' ? 'Collecting replies…' : 'Collecting…';
    statusEl.removeAttribute('title');
  } else if (isFinalEntry) {
    const collected = formatCollectedTime(state.entry);
    const base = collected ? collected.text : 'Imported comments';
    const suffix = limitReached ? ' · size limit reached' : partial ? ' · partial' : '';
    statusEl.textContent = base + suffix;
    if (partial && state.entry.snapshot.collection.reason) statusEl.title = state.entry.snapshot.collection.reason;
    else if (collected) statusEl.title = 'Collected ' + collected.full;
    else statusEl.removeAttribute('title');
  } else if (progress.status === 'scheduled') {
    statusEl.textContent = progress.reason || 'Collection will begin soon…';
    statusEl.removeAttribute('title');
  } else if (progress.status === 'empty') {
    statusEl.textContent = progress.reason || 'No comments available';
    statusEl.removeAttribute('title');
  } else {
    statusEl.textContent = progress.status === 'error' && progress.reason ? progress.reason : 'Not collected yet';
    statusEl.removeAttribute('title');
  }
  if (progress.running) syncHeaderCount();
  if (mode === 'ai' && !job) {
    byId('ai-status').textContent = idleAiStatus();
  }
  syncCollectedTimeRefresh();
  updateFeedToolsUi();
}

function flushStreamViewer(current) {
  clearTimeout(streamRenderTimer);
  streamRenderTimer = null;
  if (!current || state !== current || !current.streamMap?.size) return;
  lastStreamRenderAt = performance.now();
  const completedReplyParents = streamPendingCompletedParents.size ? [...streamPendingCompletedParents] : null;
  streamPendingCompletedParents.clear();
  const streamEntry = {
    streaming: true,
    snapshot: {
      source: current.streamMeta.source,
      metadata: current.streamMeta.metadata,
      reportedCount: current.streamMeta.reportedCount,
      collection: { status: 'partial', reason: 'collection in progress', pendingPages: 1, limitReached: false },
      stats: { requests: 0, attempts: 0, sort: '', errors: [] },
      avatars: current.streamAvatars,
      comments: [...current.streamMap.values()],
    },
  };
  current.entry = streamEntry;
  viewer.load(streamEntry, {
    streaming: true,
    completedReplyParents,
    preserveScroll: true,
    markNewComments: false,
  });
  updateSearchUi();
  refreshActiveRegexSearch({ preserveScroll: true, markNewComments: false });
  updatePageHeader();
  updateComposer();
}

function applyStreamBatch(current, batch) {
  if (!current || state !== current || !batch || !Array.isArray(batch.comments)) return;
  if (!current.streamMap) {
    current.streamMap = new Map();
    current.streamAvatars = Object.create(null);
    current.streamMeta = {
      source: typeof batch.source === 'string' ? batch.source : '',
      metadata: batch.metadata || { kind: current.key.split(':')[0], title: current.title || '' },
      reportedCount: Number(batch.reportedCount) || 0,
    };
  }
  if (!current.streamAvatars) current.streamAvatars = Object.create(null);
  if (batch.avatars && typeof batch.avatars === 'object') {
    for (const [cid, val] of Object.entries(batch.avatars)) {
      if (cid && val && !Object.hasOwn(current.streamAvatars, cid)) current.streamAvatars[cid] = val;
    }
  }
  if (batch.source && !current.streamMeta.source) current.streamMeta.source = batch.source;
  if (batch.metadata) current.streamMeta.metadata = { ...current.streamMeta.metadata, ...batch.metadata };
  if (Number(batch.reportedCount) > 0) current.streamMeta.reportedCount = Number(batch.reportedCount);
  const added = [];
  for (const rawComment of batch.comments) {
    const comment = YTCT.unpackComment(rawComment);
    if (!comment?.id) continue;
    if (!current.streamMap.has(comment.id)) {
      current.streamMap.set(comment.id, comment);
      added.push(comment);
    }
  }
  if (Array.isArray(batch.completedReplyParents)) {
    for (const pid of batch.completedReplyParents) {
      if (pid) streamPendingCompletedParents.add(pid);
    }
  }
  if (!added.length && !streamPendingCompletedParents.size) return;
  syncHeaderCount();
  if (added.length) feedSemanticStreamBatch(added);
  const total = current.streamMap.size;
  const minInterval = total >= 30000 ? 3500 : total >= 10000 ? 2000 : total >= 2000 ? 800 : 250;
  const urgent = !current.entry || (Array.isArray(batch.completedReplyParents) && batch.completedReplyParents.length > 0);
  const elapsed = performance.now() - lastStreamRenderAt;
  if (urgent || (!streamRenderTimer && elapsed >= minInterval)) {
    flushStreamViewer(current);
  } else if (!streamRenderTimer) {
    const delay = Math.max(50, minInterval - elapsed);
    streamRenderTimer = setTimeout(() => flushStreamViewer(current), delay);
  }
}

function adoptEntry(entry, { checkNow = false, preserveScroll = false, markNewComments = false, lazyAvatarsKey = '', savedGeneration = undefined, savedAt = undefined } = {}) {
  if (!state || !entry) return;
  clearTimeout(streamRenderTimer);
  streamRenderTimer = null;
  streamPendingCompletedParents.clear();
  const previous = state.entry;
  const wasStreaming = !!previous?.streaming;
  state.streamMap = null;
  state.streamMeta = null;
  state.streamAvatars = null;
  state.entry = entry;
  state.avatarKey = entry.avatarKey || lazyAvatarsKey;
  if (savedGeneration !== undefined) state.savedGeneration = savedGeneration || '';
  if (savedAt !== undefined) state.savedAt = Number(savedAt) || 0;
  newCommentsCount = 0;
  const loadAvatars = !entry.snapshot?.avatars && entry.snapshot?.hasAvatars && state.avatarKey
    ? makeLazyAvatarLoader(state.avatarKey)
    : null;
  if (wasStreaming || entry.snapshot?.exportedAt !== previous?.snapshot?.exportedAt || entry.markdown !== previous?.markdown || !previous) {
    viewer.load(entry, {
      streaming: false,
      preserveScroll: preserveScroll || wasStreaming,
      markNewComments: !wasStreaming && markNewComments,
      loadAvatars,
    });
    updateSearchUi();
    refreshActiveRegexSearch({
      preserveScroll: preserveScroll || wasStreaming,
      markNewComments: !wasStreaming && markNewComments,
    });
    if (searchMode === 'semantic' && settings.semanticSearchEnabled && !searchIsRegex) {
      ensureSemanticIndexed();
    }
  }
  updatePageHeader();
  updateComposer();
  const collectedAt = YTCT.exportTimestamp(entry)?.getTime() || Date.now();
  startCountPolling(state, checkNow || Date.now() - collectedAt >= 60000);
}

function renderErrorContent(node, content) {
  const text = String(content || '');
  let pos = 0;
  for (const match of text.matchAll(/https:\/\/[^\s<>()[\]"']+/gi)) {
    const raw = match[0];
    const cleaned = raw.replace(/[.,;:!?]+$/, '');
    let safeHref = '';
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) safeHref = parsed.href;
    } catch {}
    if (!safeHref) continue;
    if (match.index > pos) node.append(text.slice(pos, match.index));
    const link = document.createElement('a');
    link.href = safeHref;
    link.textContent = cleaned;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.referrerPolicy = 'no-referrer';
    node.append(link);
    pos = match.index + cleaned.length;
  }
  if (pos < text.length) node.append(text.slice(pos));
}

function bubble(role, content = '') {
  const node = document.createElement('div');
  node.className = 'bubble ' + role;
  if (role === 'error' && content) renderErrorContent(node, content);
  else node.textContent = content;
  chat.append(node);
  chat.scrollTop = chat.scrollHeight;
  return node;
}

function linksForEntry() {
  if (!state?.key) return { key: '', duration: 0, comments: new Map(), authors: new Map() };
  if (!state.entry) return { key: state.key, duration: 0, comments: new Map(), authors: new Map() };
  const duration = state.entry.snapshot?.metadata?.lengthSeconds || 0;
  const refs = state.commentRefs instanceof Map && state.commentRefs.size ? state.commentRefs : null;
  return YTCT.citationLinks(state.key, duration, YTCT.commentRows(state.entry, refs));
}

function linksForTurn(turn) {
  const base = linksForEntry();
  // Use the turn's captured [C#] -> YouTube commentId map when present so re-collections
  // never remap an older turn's [C2] onto a different comment.
  const comments = Array.isArray(turn?.comments)
    ? new Map(turn.comments)
    : new Map(base.comments);
  const authors = new Map(base.authors);
  for (const [author, href] of turn?.authors || []) authors.set(author, href);
  return { key: state?.key || '', duration: turn?.duration || base.duration, comments, authors };
}

function createThinkingBlock(text, { streaming = false, open = false } = {}) {
  const details = document.createElement('details');
  details.className = 'thinking-block' + (streaming ? ' streaming' : '');
  details.open = !!open;
  const summary = document.createElement('summary');
  summary.textContent = streaming ? 'Thinking…' : 'Thought process';
  const body = document.createElement('div');
  body.className = 'thinking-content';
  body.textContent = text || '';
  details.append(summary, body);
  return { details, summary, body };
}

function renderSavedAssistantBubble(node, turn, turnLinks, linkActions = actions) {
  node.replaceChildren();
  if (turn?.thinkingText) {
    const { details } = createThinkingBlock(turn.thinkingText, { streaming: false, open: false });
    node.append(details);
  }
  const body = document.createElement('div');
  body.className = 'answer-body';
  renderAnswer(body, turn.answer ?? turn.content ?? '', turnLinks, linkActions);
  node.append(body);
}

function appendRetryButton(parent, turn) {
  if (!turn.question) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-btn';
  button.textContent = 'Retry with another model';
  button.addEventListener('click', () => retryWithModel(turn));
  parent.append(button);
}

async function retryWithModel(turn) {
  if (job || !state) return notice('Finish or stop the current question first.');
  const current = state;
  const candidates = llm.profiles.filter((p) => p.id !== turn.profileId || p.model !== turn.model);
  if (!candidates.length) return notice('Add another profile in Settings → LLM to compare answers.');
  const picker = byId('retry-dialog');
  const select = byId('retry-profile');
  select.replaceChildren(...candidates.map((p) => new Option(p.label || p.model, p.id)));
  if (candidates.some((p) => p.id === activeLlm()?.id)) select.value = activeLlm().id;
  const selected = () => candidates.find((p) => p.id === select.value);
  select.onchange = () => { byId('retry-destination').textContent = describeDestination(destinationOf(selected())); };
  select.onchange();
  byId('retry-question').textContent = turn.question;
  byId('retry-unsaved').hidden = settings.saveChatHistory || !activeConversationTurns.length;
  picker.returnValue = '';
  picker.showModal();
  await new Promise((resolve) => picker.addEventListener('close', resolve, { once: true }));
  const profile = selected();
  if (picker.returnValue !== 'send' || !profile || job || state !== current) return;
  try {
    const { config } = await worker('llm-activate', { id: profile.id });
    if (job || state !== current) return;
    setLlmConfig(config);
    applyAssistantName();
    if (destinationOf(activeLlm()) !== destinationOf(profile)) return notice('Profile changed. Choose a model again.');
    clearChat();
    setMode('ai');
    await ask(turn.question);
  } catch (error) { notice(error.message); }
}

function appendBubbleMeta(node, meta = null) {
  if (!node || !meta) return;
  const parts = [];
  const modelLabel = String(meta.profileLabel || meta.model || '').trim();
  if (modelLabel) parts.push(modelLabel);
  const items = Array.isArray(meta.telemetry?.items) ? meta.telemetry.items : [];
  const byKey = new Map(items.map((item) => [item.key, item]));
  if (byKey.get('cost')?.shortValue) parts.push(byKey.get('cost').shortValue);
  if (byKey.get('speed')?.shortValue) parts.push(byKey.get('speed').shortValue);
  if (byKey.get('total_time')?.shortValue) parts.push(byKey.get('total_time').shortValue);
  if (!parts.length) return;
  const bar = document.createElement('div');
  bar.className = 'bubble-meta';
  bar.textContent = parts.join(' · ');
  appendRetryButton(bar, meta);
  node.append(bar);
}

function formatHistoryTime(ts) {
  const date = new Date(Number(ts) || Date.now());
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return 'Today ' + date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleString([], {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function renderAskHistoryButton() {
  if (!askHistoryBtn) return;
  const currentKey = state?.key || '';
  const forCurrent = currentKey ? askHistory.filter((c) => c.key === currentKey).length : 0;
  askHistoryBtn.setAttribute('aria-expanded', String(askHistoryOpen));
  const kind = currentKey.startsWith('post:') ? 'post' : 'video';
  askHistoryBtn.title = forCurrent > 0
    ? `Past answers & telemetry (${forCurrent} for this ${kind})`
    : 'Past answers & telemetry';
}

function setAskHistoryOpen(open) {
  askHistoryOpen = !!open;
  if (askHistoryPanel) askHistoryPanel.hidden = !askHistoryOpen;
  chat.hidden = askHistoryOpen;
  renderAskHistoryButton();
  if (askHistoryOpen) renderAskHistoryPanel();
}

async function loadAskHistory() {
  try {
    const list = await worker('ask-history', { action: 'list' });
    askHistory = Array.isArray(list) ? list : [];
  } catch {
    askHistory = [];
  }
  renderAskHistoryButton();
  if (askHistoryOpen) renderAskHistoryPanel();
}

async function persistActiveConversation() {
  if (!state?.key || !activeConversationId || !activeConversationTurns.length) return;
  const conversation = {
    id: activeConversationId,
    key: state.key,
    destination: historyDestination,
    title: state.title || state.entry?.snapshot?.metadata?.title || '',
    createdAt: activeConversationTurns[0]?.timestamp || Date.now(),
    updatedAt: activeConversationTurns.at(-1)?.timestamp || Date.now(),
    shareTranscript: historyHasTranscript,
    turns: activeConversationTurns,
  };
  try {
    const saved = await worker('ask-history', {
      action: 'save', key: state.key, pageId: state.pageId, id: conversation.id,
      destination: conversation.destination, conversation,
    });
    if (!saved && activeConversationId === conversation.id) clearChat({ forgetSession: false });
  } catch (error) {
    notice('Could not save this chat. ' + error.message);
  }
}

function describeDestination(destination) {
  try {
    const [, provider, endpoint, model] = JSON.parse(destination);
    return provider + ' / ' + model + ' at ' + endpoint;
  } catch {
    return 'an older chat with an unverified destination';
  }
}

async function loadPastConversation(conv) {
  const current = state;
  if (!conv || !current?.key || conv.key !== current.key || job) return;
  const destination = destinationOf(activeLlm());
  if (!destination) return notice('Choose a model in Settings → LLM first.');
  const copy = !conv.destination || conv.destination !== destination;
  if (copy && !window.confirm('Copy this conversation from ' + describeDestination(conv.destination)
    + ' to ' + describeDestination(destination) + '? Future questions can send its earlier questions and answers to this model.')) return;
  try {
    const saved = await worker('ask-history', {
      action: 'resume', id: conv.id, key: current.key, pageId: current.pageId, destination,
      ...(copy ? { copyFrom: conv.destination || '' } : {}),
    });
    if (state === current && !job && destinationOf(activeLlm()) === destination) displayConversation(saved);
  } catch (error) { notice(error.message); }
}

function displayConversation(conv) {
  if (!conv?.destination || conv.destination !== destinationOf(activeLlm()) || conv.key !== state?.key) return;
  setAskHistoryOpen(false);
  activeConversationId = conv.id;
  activeConversationTurns = (conv.turns || []).map((t) => ({ ...t }));
  history = [];
  chat.replaceChildren();
  historyDestination = conv.destination;
  historyHasTranscript = !!conv.shareTranscript;
  if (state) {
    state.commentRefs = new Map();
    for (const turn of activeConversationTurns) {
      for (const pair of turn.comments || []) {
        if (Array.isArray(pair) && pair[0] && pair[1] && !state.commentRefs.has(pair[1])) {
          state.commentRefs.set(pair[1], pair[0]);
        }
      }
    }
  }
  let loadedCostTotal = 0;
  let loadedCostPrompts = 0;
  const allCitedIds = [];
  for (const turn of activeConversationTurns) {
    if (turn.question) {
      history.push({ role: 'user', content: turn.question });
      bubble('user', turn.question);
    }
    if (turn.answer) {
      const turnLinks = linksForTurn(turn);
      history.push({
        role: 'assistant',
        content: turn.answer,
        ...(turn.thinkingText ? { thinkingText: turn.thinkingText } : {}),
        duration: turnLinks.duration,
        comments: turn.comments || [],
        authors: turn.authors || [],
        model: turn.model || '',
        profileLabel: turn.profileLabel || turn.model || '',
        telemetry: turn.telemetry || null,
      });
      const node = bubble('assistant');
      renderSavedAssistantBubble(node, turn, turnLinks, actions);
      appendBubbleMeta(node, turn);
      allCitedIds.push(...extractCitedCommentIds(turn.answer, turnLinks));
    }
    if (turn.telemetry?.costInfo?.total > 0) {
      loadedCostTotal = Number((loadedCostTotal + turn.telemetry.costInfo.total).toFixed(8));
      loadedCostPrompts += 1;
    }
  }
  if (allCitedIds.length) viewer.ensureCommentsLoaded(allCitedIds);
  videoCost = { key: state.key, total: loadedCostTotal, prompts: loadedCostPrompts };
  const lastTurn = activeConversationTurns.at(-1);
  if (lastTurn?.telemetry?.items?.length) {
    lastTelemetry = lastTurn.telemetry;
    renderTelemetry();
  } else {
    syncPrePromptTelemetry();
    renderTelemetry();
  }
  chat.scrollTop = chat.scrollHeight;
  history = history.slice(-40);
  updateComposer();
}

function renderAskHistoryPanel() {
  if (!askHistoryPanel) return;
  askHistoryPanel.replaceChildren();
  const currentKey = state?.key || '';
  const kindLabel = currentKey.startsWith('post:') ? 'This post' : 'This video';
  const currentList = currentKey ? askHistory.filter((c) => c.key === currentKey) : [];
  const allList = askHistory;
  if (askHistoryScope === 'current' && !currentKey) askHistoryScope = 'all';
  const shown = askHistoryScope === 'current' ? currentList : allList;

  const head = document.createElement('div');
  head.className = 'history-head';
  const tabs = document.createElement('div');
  tabs.className = 'history-tabs';
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'History filter');
  const curTab = document.createElement('button');
  curTab.type = 'button';
  curTab.textContent = `${kindLabel} (${currentList.length})`;
  curTab.setAttribute('aria-pressed', String(askHistoryScope === 'current'));
  curTab.disabled = !currentKey;
  curTab.addEventListener('click', () => { askHistoryScope = 'current'; renderAskHistoryPanel(); });
  const allTab = document.createElement('button');
  allTab.type = 'button';
  allTab.textContent = `All (${allList.length})`;
  allTab.setAttribute('aria-pressed', String(askHistoryScope === 'all'));
  allTab.addEventListener('click', () => { askHistoryScope = 'all'; renderAskHistoryPanel(); });
  tabs.append(curTab, allTab);

  const headActions = document.createElement('div');
  headActions.className = 'history-head-actions';
  if (shown.length) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'link-btn';
    clearBtn.textContent = askHistoryScope === 'all' ? 'Clear all history' : 'Clear history';
    clearBtn.addEventListener('click', async () => {
      const targetMsg = askHistoryScope === 'current'
        ? `Delete all saved and active chats for ${kindLabel.toLowerCase()}?`
        : 'Delete all saved and active chats across all videos and posts?';
      if (!window.confirm(targetMsg)) return;
      try {
        const list = await worker('ask-history', {
          action: 'clear',
          key: askHistoryScope === 'current' ? currentKey : '',
        });
        askHistory = Array.isArray(list) ? list : [];
        if (activeConversationId && (askHistoryScope === 'all' || state?.key === currentKey)) {
          clearChat({ forgetSession: false });
        }
        renderAskHistoryButton();
        renderAskHistoryPanel();
      } catch (err) { notice(err.message); }
    });
    headActions.append(clearBtn);
  }
  const doneBtn = document.createElement('button');
  doneBtn.type = 'button';
  doneBtn.className = 'link-btn';
  doneBtn.textContent = 'Back';
  doneBtn.addEventListener('click', () => setAskHistoryOpen(false));
  headActions.append(doneBtn);
  head.append(tabs, headActions);
  askHistoryPanel.append(head);
  if (!settings.saveChatHistory) {
    const info = document.createElement('p');
    info.className = 'history-sub';
    info.textContent = 'Saving is off. Enable Save chat history in Settings → General to keep new chats.';
    askHistoryPanel.append(info);
  }

  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = askHistoryScope === 'current'
      ? `No past Ask conversations logged for ${kindLabel.toLowerCase()} yet.`
      : 'No past Ask conversations logged yet.';
    askHistoryPanel.append(empty);
    return;
  }

  const compareKeys = ['input_tokens', 'cache_read', 'output_tokens', 'reasoning_tokens', 'total_tokens', 'speed', 'total_time', 'cost', 'web_search'];

  for (const conv of shown) {
    const card = document.createElement('article');
    card.className = 'history-card';

    if (askHistoryScope === 'all' && conv.title) {
      const hasLink = YTCT.isMediaSource(conv.key);
      const vTitle = document.createElement(hasLink ? 'a' : 'div');
      vTitle.className = 'history-video-title';
      vTitle.textContent = conv.title;
      vTitle.title = conv.title;
      if (hasLink) {
        const dest = YTCT.sourceLink(conv.key);
        vTitle.href = dest.href;
        vTitle.target = '_blank';
        vTitle.rel = 'noopener noreferrer';
        vTitle.addEventListener('click', (event) => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          if (conv.key === currentKey) return;
          if (tabId > 0) chrome.tabs.update(tabId, { url: dest.href }).catch(() => {});
          else chrome.tabs.create({ url: dest.href }).catch(() => {});
        });
      }
      card.append(vTitle);
    }

    const firstQ = conv.turns[0]?.question || '(Conversation)';
    const qEl = document.createElement('div');
    qEl.className = 'history-question';
    qEl.textContent = firstQ;
    qEl.title = firstQ;
    card.append(qEl);

    const sub = document.createElement('div');
    sub.className = 'history-sub';
    const models = [...new Set(conv.turns.map((t) => t.profileLabel || t.model).filter(Boolean))];
    for (const m of models.slice(0, 3)) {
      const tag = document.createElement('span');
      tag.className = 'history-model-tag';
      tag.textContent = m;
      tag.title = m;
      sub.append(tag);
    }
    const turnCount = conv.turns.length;
    const metaText = document.createElement('span');
    metaText.textContent = `${turnCount} ${turnCount === 1 ? 'turn' : 'turns'} · ${formatHistoryTime(conv.updatedAt)}`;
    sub.append(metaText);
    card.append(sub);

    // Compact telemetry comparison strip (latest turn)
    const latestTurn = conv.turns.at(-1);
    const tItems = Array.isArray(latestTurn?.telemetry?.items) ? latestTurn.telemetry.items : [];
    const byKey = new Map(tItems.map((item) => [item.key, item]));
    const metricChips = [];
    for (const key of compareKeys) {
      const item = byKey.get(key);
      if (!item || !item.shortValue || item.shortValue === '—' || item.shortValue === 'Off' || item.shortValue === 'Not used') continue;
      metricChips.push(item);
    }
    if (metricChips.length) {
      const metricsRow = document.createElement('div');
      metricsRow.className = 'history-metrics';
      for (const item of metricChips) {
        const chip = document.createElement('span');
        chip.className = 'history-metric-chip' + (item.tone === 'accent' ? ' accent' : '');
        chip.title = item.detail ? `${item.label}: ${item.value} (${item.detail})` : `${item.label}: ${item.value}`;
        chip.append(item.shortLabel + ' ');
        const strong = document.createElement('strong');
        strong.textContent = item.shortValue;
        chip.append(strong);
        metricsRow.append(chip);
      }
      card.append(metricsRow);
    }

    // Expandable full answers & per-turn telemetry details
    const details = document.createElement('details');
    details.className = 'history-details';
    const summary = document.createElement('summary');
    summary.textContent = 'Answers & full telemetry';
    details.append(summary);
    const turnsWrap = document.createElement('div');
    turnsWrap.className = 'history-turns';
    for (const turn of conv.turns) {
      const turnEl = document.createElement('div');
      turnEl.className = 'history-turn';
      const tHead = document.createElement('div');
      tHead.className = 'history-sub';
      if (turn.profileLabel || turn.model) {
        const mTag = document.createElement('span');
        mTag.className = 'history-model-tag';
        mTag.textContent = turn.profileLabel || turn.model;
        tHead.append(mTag);
      }
      const tsSpan = document.createElement('span');
      tsSpan.textContent = formatHistoryTime(turn.timestamp);
      tHead.append(tsSpan);
      turnEl.append(tHead);

      if (turn.question) {
        const tq = document.createElement('div');
        tq.className = 'history-turn-q';
        tq.textContent = turn.question;
        turnEl.append(tq);
      }
      if (turn.answer) {
        const ta = document.createElement('div');
        ta.className = 'history-turn-a';
        const samePage = conv.key === currentKey;
        const turnLinks = samePage
          ? linksForTurn(turn)
          : { key: conv.key, duration: turn.duration || 0, comments: new Map(), authors: new Map() };
        const turnActions = samePage ? actions : {
          jump: () => {},
          async seek(seconds) {
            if (!(tabId > 0) || !conv.key.startsWith('video:')) return false;
            const dest = YTCT.sourceLink(conv.key);
            dest.searchParams.set('t', seconds + 's');
            await chrome.tabs.update(tabId, { url: dest.href });
            return true;
          },
        };
        renderSavedAssistantBubble(ta, turn, turnLinks, turnActions);
        turnEl.append(ta);
        if (samePage) appendRetryButton(turnEl, turn);
      }
      const turnItems = Array.isArray(turn.telemetry?.items) ? turn.telemetry.items : [];
      if (turnItems.length) {
        const table = document.createElement('div');
        table.className = 'history-turn-table';
        for (const item of turnItems) {
          const stat = document.createElement('div');
          stat.className = 'history-turn-stat';
          const lbl = document.createElement('span');
          lbl.textContent = item.shortLabel;
          const val = document.createElement('strong');
          val.textContent = item.value;
          val.title = item.detail ? `${item.value} — ${item.detail}` : item.value;
          stat.append(lbl, val);
          table.append(stat);
        }
        turnEl.append(table);
        const srcItem = turnItems.find((i) => i.sources?.length);
        if (srcItem) {
          const pills = document.createElement('div');
          pills.className = 'telemetry-source-pills';
          for (const src of srcItem.sources) {
            const chip = document.createElement('a');
            chip.className = 'source-link-chip';
            chip.href = src.url;
            chip.target = '_blank';
            chip.rel = 'noopener noreferrer';
            chip.title = src.title;
            const sLbl = document.createElement('span');
            sLbl.textContent = src.host || src.title;
            chip.append(sLbl, makeExternalIcon());
            pills.append(chip);
          }
          turnEl.append(pills);
        }
      }
      turnsWrap.append(turnEl);
    }
    details.append(turnsWrap);
    card.append(details);

    const cardActions = document.createElement('div');
    cardActions.className = 'history-card-actions';
    if (conv.key === currentKey) {
      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'pill' + (conv.id === activeConversationId ? '' : ' primary');
      loadBtn.textContent = conv.id === activeConversationId ? 'Loaded' : 'Load & continue';
      loadBtn.disabled = conv.id === activeConversationId && history.length > 0;
      loadBtn.addEventListener('click', () => loadPastConversation(conv));
      cardActions.append(loadBtn);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'history-sub';
      spacer.textContent = 'Different page';
      cardActions.append(spacer);
    }
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'link-btn';
    delBtn.textContent = 'Delete conversation';
    delBtn.addEventListener('click', async () => {
      try {
        if (!window.confirm('Delete this conversation and close any active copies?')) return;
        const list = await worker('ask-history', { action: 'delete', id: conv.id });
        askHistory = Array.isArray(list) ? list : [];
        if (activeConversationId === conv.id) clearChat({ forgetSession: false });
        renderAskHistoryButton();
        renderAskHistoryPanel();
      } catch (err) { notice(err.message); }
    });
    cardActions.append(delBtn);
    card.append(cardActions);

    askHistoryPanel.append(card);
  }
}

async function preparePage(current) {
  try {
    const identity = { key: current.key, pageId: current.pageId };
    const [cacheInfo, collected] = await Promise.all([worker('cache-check', identity), tab('load-collected')]);
    if (state !== current) return;
    let loadedFromCache = false;
    if (!current.entry) {
      if (collected?.streaming && Array.isArray(collected.snapshot?.comments)) {
        applyStreamBatch(current, {
          source: collected.snapshot.source || '',
          metadata: collected.snapshot.metadata || null,
          reportedCount: collected.snapshot.reportedCount || 0,
          completedReplyParents: collected.completedReplyParents || [],
          avatars: collected.snapshot.avatars || null,
          comments: collected.snapshot.comments,
        });
      } else if (cacheInfo?.location === 'idb') {
        const stored = await loadEntryFromIdb(cacheInfo.storageKey);
        if (state !== current) return;
        if (stored) {
          adoptEntry(stored, {
            checkNow: true,
            lazyAvatarsKey: cacheInfo.storageKey,
            savedGeneration: !cacheInfo.ephemeral ? (cacheInfo.generation || '') : '',
            savedAt: !cacheInfo.ephemeral ? (cacheInfo.savedAt || 0) : 0,
          });
          loadedFromCache = cacheInfo?.location === 'idb' && !cacheInfo.ephemeral;
        }
      } else if (cacheInfo?.location === 'legacy' && cacheInfo.entry) {
        adoptEntry(cacheInfo.entry, { checkNow: true });
        loadedFromCache = true;
      } else if (collected?.snapshot) {
        await receiveEntry(current, collected);
      }
    }
    if (loadedFromCache || (cacheInfo?.location && cacheInfo.location !== 'none')) {
      await worker('mark-used', identity);
    }
    if (state !== current) return;
    await loadLlmConfig();
    if (state !== current) return;
    const saved = await worker('ask-history', { action: 'restore', ...identity, destination: destinationOf(activeLlm()) });
    if (state === current && saved?.pageId === current.pageId && saved.key === current.key
      && saved.destination && saved.destination === destinationOf(activeLlm())
      && saved.id && saved.turns?.length && !history.length && !job) {
      displayConversation(saved);
    }
    if (state === current && !current.entry) {
      if (current.progress?.status === 'empty' || current.progress?.status === 'scheduled' || current.progress?.running) {
        viewer.showEmpty('');
      } else {
        viewer.showEmpty('Use Collect to load comments from this YouTube page.');
      }
    }
  } catch (error) {
    if (state === current) notice(error.message);
  }
}

function accept(message) {
  if (message.id) {
    const request = pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error));
    else request.resolve(message.value);
    return;
  }
  if (message.event === 'page') {
    if (typeof message.visible === 'boolean') pageTabVisible = message.visible;
    if (!YTCT.isMediaSource(message.key) || !message.pageId) {
      if (state) resetView(null);
      return;
    }
    if (state?.pageId !== message.pageId || state.key !== message.key) {
      resetView(message);
      viewer.tick(message.media);
      preparePage(state);
    } else {
      state.title = message.title;
      state.progress = message.progress;
      state.dark = message.dark;
      updatePageHeader();
      if (!state.entry && (state.progress?.status === 'empty' || state.progress?.status === 'scheduled' || state.progress?.running)) {
        viewer.showEmpty('');
      }
    }
    syncAutoScrollLoop();
    return;
  }
  if (message.event === 'visibility') {
    if (typeof message.visible === 'boolean') {
      pageTabVisible = message.visible;
      syncAutoScrollLoop();
    }
    return;
  }
  if (message.event === 'panel-close') {
    // The side panel can close itself. The background fallback handles a browser that ignores it.
    window.close();
    setTimeout(() => { worker('close-panel').catch(() => { }); }, 300);
    return;
  }
  if (!state || message.key !== state.key) return;
  if (message.event === 'time') viewer.tick(message.media, !!message.seek);
  if (message.event === 'notice') notice(message.text);
  if (message.event === 'stream-batch' && message.pageId === state.pageId) {
    applyStreamBatch(state, message.batch);
  }
  if (message.event === 'export-ready' && message.pageId === state.pageId) {
    const current = state;
    loadEntryFromIdb(message.storageKey).then((entry) => {
      if (state !== current || !entry) return;
      adoptEntry(entry, {
        checkNow: false,
        lazyAvatarsKey: message.storageKey,
        savedGeneration: message.saved ? (message.generation || '') : '',
        savedAt: message.saved ? (message.savedAt || 0) : 0,
      });
      if (message.notice) notice(message.notice);
    }).catch((error) => {
      if (state === current) notice(error.message);
    });
  }
  if (message.event === 'direct-export-progress' && message.pageId === state.pageId) {
    state.directExportProgress = message.progress || null;
    updatePageHeader();
  }
  if (message.event === 'export' && message.pageId === state.pageId) {
    receiveEntry(state, message.entry).catch((error) => notice(error.message));
    if (message.notice) notice(message.notice);
  }
  if (message.event === 'export-delta' && message.pageId === state.pageId) {
    mergeDeltaEntry(state, message.delta).catch((error) => notice(error.message));
  }
}

async function connect() {
  if (closing || port || connectingTab || !tabId) return;
  clearTimeout(reconnect);
  reconnect = null;
  connectingTab = true;
  try {
    let tabInfo;
    try {
      tabInfo = await chrome.tabs.get(tabId);
    } catch {
      if (!closing) window.close();
      return;
    }
    if (closing || port) return;
    if (tabInfo.url && !YTCT.isMediaSource(YTCT.sourceKey(tabInfo.url))) {
      window.close();
      return;
    }
    if (tabInfo.discarded) return;
    const connected = chrome.tabs.connect(tabId, { name: 'ytct-tab' });
    port = connected;
    connected.onMessage.addListener((message) => {
      connectAttempts = 0;
      accept(message);
    });
    connected.onDisconnect.addListener(() => {
      // Read both runtime.lastError and port.error to avoid unchecked connection warnings during reloads/navigations.
      void chrome.runtime.lastError?.message;
      void connected.error?.message;
      if (port !== connected) return;
      port = null;
      if (!closing) {
        resetView(null);
        connectAttempts++;
        const delay = Math.min(4000, 750 * Math.min(connectAttempts, 5));
        reconnect = setTimeout(connect, delay);
      }
    });
  } finally {
    connectingTab = false;
  }
}

function connectModel() {
  if (closing || modelPort || !tabId) return;
  clearTimeout(modelReconnect);
  modelReconnect = null;
  const connection = chrome.runtime.connect({ name: 'ytct-model' });
  modelPort = connection;
  connection.onDisconnect.addListener(() => {
    void chrome.runtime.lastError?.message;
    void connection.error?.message;
    if (modelPort !== connection) return;
    modelPort = null;
    if (!closing) modelReconnect = setTimeout(connectModel, 750);
  });
}

// ------------------------------------------------------------------ telemetry drawer & pinned strip
function telemetryKeyOf(profile) {
  if (!profile) return '';
  if (profile.id) {
    try { return profileDestination(profile); } catch {}
  }
  try { return modelApprovalKey(profile); } catch { return ''; }
}

function activeTelemetryPins(profile = activeLlm()) {
  if (!profile?.id) return new Set();
  const stored = Object.hasOwn(telemetryPinsByProfile, profile.id)
    ? telemetryPinsByProfile[profile.id]
    : DEFAULT_TELEMETRY_PINS;
  return new Set(Array.isArray(stored) ? stored : DEFAULT_TELEMETRY_PINS);
}

function activePricingEntryFor(profile) {
  const key = telemetryKeyOf(profile);
  return key && activePricingCache.key === key ? activePricingCache.entry : null;
}

function setActivePricingEntry(profile, entry) {
  const key = telemetryKeyOf(profile);
  if (key && entry) activePricingCache = { key, entry };
}

function syncPrePromptTelemetry() {
  if (lastTelemetry?.live) return;
  const profile = activeLlm();
  if (!profile) {
    lastTelemetry = { model: '', items: [], live: false, tested: false };
    return;
  }
  const key = telemetryKeyOf(profile);
  let fallbackKey = '';
  try { fallbackKey = modelApprovalKey(profile); } catch {}
  const cachedProbe = (key && telemetryCache[key]) || (fallbackKey && telemetryCache[fallbackKey]) || null;
  lastTelemetry = buildPrePromptTelemetry({
    profile,
    contextWindow: effectiveContextWindow(profile, settings.contextWindow),
    pricingEntry: activePricingEntryFor(profile),
    cachedProbe,
    allowWebSearch: profile.allowWebSearch === true,
  });
}

async function loadTelemetryPins() {
  try {
    const map = await worker('telemetry-pins', { action: 'getAll' });
    telemetryPinsByProfile = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    renderTelemetry();
  } catch {}
}

async function saveTelemetryPins(pinsSet, profile = activeLlm()) {
  if (!profile?.id) return;
  const pins = [...pinsSet];
  telemetryPinsByProfile = { ...telemetryPinsByProfile, [profile.id]: pins };
  try {
    await worker('telemetry-pins', { action: 'set', profileId: profile.id, pins });
  } catch {}
}

async function loadTelemetryCache() {
  try {
    const cached = await worker('telemetry-cache', { action: 'get' });
    telemetryCache = cached && typeof cached === 'object' && !Array.isArray(cached) ? cached : {};
    syncPrePromptTelemetry();
    renderTelemetry();
  } catch {}
}

async function saveTelemetryProbe(profile, probe) {
  const key = telemetryKeyOf(profile);
  if (!key || !probe || typeof probe !== 'object') return;
  telemetryCache = { ...telemetryCache, [key]: probe };
  try {
    await worker('telemetry-cache', { action: 'set', key, probe });
  } catch {}
  if (telemetryKeyOf(activeLlm()) === key && !lastTelemetry?.live) {
    syncPrePromptTelemetry();
    renderTelemetry();
  }
}

function resetVideoCost() {
  videoCost = { key: state?.key || '', total: 0, prompts: 0 };
}

async function loadLlmSpend() {
  try {
    const res = await worker('llm-spend', { action: 'get' });
    llmSpend = res && typeof res === 'object' && !Array.isArray(res) ? res : {};
    if (dialog.open && settingsTab === 'llm') renderSpendUi();
  } catch {}
}

async function recordLlmSpend(profile, report) {
  const cost = Number(report?.costInfo?.total) || 0;
  if (!profile || providerSpec(profile.provider).local || cost <= 0) return;
  const key = spendRecordKey(profile);
  try {
    const updated = await worker('llm-spend', {
      action: 'record',
      key,
      profileId: profile.id || '',
      provider: profile.provider || '',
      model: profile.model || '',
      label: profile.label || profile.model || '',
      cost,
      inputTokens: report.promptTokens || 0,
      cachedTokens: report.cacheReadTokens || 0,
      outputTokens: report.outputTokens || 0,
    });
    if (updated && typeof updated === 'object') {
      llmSpend = updated;
      if (dialog.open && settingsTab === 'llm') renderSpendUi();
    }
  } catch {}
}

async function loadApprovedModels() {
  try {
    const list = await worker('llm-approvals', { action: 'list' });
    approvedModels.clear();
    if (Array.isArray(list)) for (const key of list) approvedModels.add(key);
  } catch {}
}

function clearTelemetry() {
  telemetryTestError = '';
  lastTelemetry = { model: activeLlm()?.model || '', items: [], live: false, tested: false };
  syncPrePromptTelemetry();
  renderTelemetry();
}

async function testActiveModelTelemetry() {
  const profile = activeLlm();
  if (!profile || telemetryTesting) return;
  if (!await hasHostAccess(profile.endpoint)) {
    telemetryTestError = 'Allow network access for ' + providerOrigin(profile) + ' in Settings → LLM.';
    renderTelemetry();
    return;
  }
  const spec = providerSpec(profile.provider);
  const loadsLocalChat = spec.local && profile.provider !== 'ollama';
  telemetryTesting = true;
  telemetryTestError = '';
  renderTelemetry();
  try {
    if (loadsLocalChat) {
      const destination = profileDestination(profile);
      leaseRequested = true;
      leasedDestination = destination;
      await worker('model-acquire', { profileId: profile.id, destination }).catch(() => {});
    }
    const result = await worker('llm-test', { profileId: profile.id });
    if (!spec.local) {
      try {
        const pr = await worker('pricing-lookup', {
          provider: profile.provider,
          model: profile.model,
          force: false,
          maxAgeMs: PRICING_TTL_MS,
        });
        if (pr?.entry) setActivePricingEntry(profile, pr.entry);
      } catch {}
    }
    if (result?.telemetryProbe) await saveTelemetryProbe(profile, result.telemetryProbe);
    if (activeLlm()?.id === profile.id && !lastTelemetry?.live) syncPrePromptTelemetry();
  } catch (error) {
    telemetryTestError = error.message || 'Connection test failed.';
  } finally {
    telemetryTesting = false;
    if (loadsLocalChat) {
      const immediateUnload = Number(profile.idleUnloadSeconds) === IMMEDIATE_LOCAL_UNLOAD;
      if (mode !== 'ai' || immediateUnload) {
        await release();
      } else if (leaseRequested) {
        worker('model-idle').catch(() => {});
      }
    }
    renderTelemetry();
  }
}

function makeTelemetryHint(text) {
  const badge = document.createElement('span');
  badge.className = 'telemetry-hint-icon';
  badge.textContent = '?';
  badge.title = text;
  badge.setAttribute('aria-label', text);
  badge.addEventListener('click', (event) => event.stopPropagation());
  return badge;
}

function makeExternalIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M14 5h5v5M19 5l-9 9M10 7H6a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-4');
  s.append(p);
  return s;
}

function renderTelemetry() {
  const profile = activeLlm();
  const spec = profile ? providerSpec(profile.provider) : null;
  const items = Array.isArray(lastTelemetry?.items) ? lastTelemetry.items : [];
  const modelTag = byId('drawer-model-tag');
  const tagText = lastTelemetry?.model || profile?.model || '';
  modelTag.textContent = tagText;
  modelTag.hidden = !tagText;

  // Tool permission status pill inside Telemetry drawer
  const permBadge = byId('drawer-tools-badge');
  if (!profile) {
    permBadge.textContent = 'No model';
    permBadge.className = 'tool-perm-pill';
  } else if (spec?.local) {
    permBadge.textContent = 'Tools: Offline';
    permBadge.className = 'tool-perm-pill';
  } else if (!spec?.webSearchCapable) {
    permBadge.textContent = 'Search: Unsupported';
    permBadge.className = 'tool-perm-pill';
  } else if (profile.allowWebSearch) {
    permBadge.textContent = 'Web search: Allowed';
    permBadge.className = 'tool-perm-pill allowed';
  } else {
    permBadge.textContent = 'Web search: Blocked';
    permBadge.className = 'tool-perm-pill';
  }

  // Telemetry drawer dynamic rows (live from response, or cached placeholders from Test)
  const list = byId('telemetry-list');
  list.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'telemetry-empty';
    const msg = document.createElement('div');
    msg.textContent = 'Live telemetry isn’t available.';
    empty.append(msg);
    if (profile) {
      const row = document.createElement('div');
      row.className = 'telemetry-empty-actions';
      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'pill';
      testBtn.textContent = telemetryTesting ? 'Testing…' : 'Test';
      testBtn.disabled = telemetryTesting;
      testBtn.addEventListener('click', testActiveModelTelemetry);
      row.append(testBtn);
      empty.append(row);
      if (!spec?.local) {
        const note = document.createElement('div');
        note.className = 'telemetry-test-note';
        note.textContent = 'Sends a short sample prompt; may incur minimal API cost.';
        empty.append(note);
      }
      if (telemetryTestError) {
        const err = document.createElement('div');
        err.className = 'telemetry-test-error';
        err.textContent = telemetryTestError;
        empty.append(err);
      }
    } else {
      const note = document.createElement('div');
      note.className = 'telemetry-test-note';
      note.textContent = 'Configure an LLM in Settings → LLM.';
      empty.append(note);
    }
    list.append(empty);
  } else {
    if (!lastTelemetry?.live) {
      const banner = document.createElement('div');
      banner.className = 'telemetry-probe-banner';
      const note = document.createElement('span');
      note.textContent = 'Live telemetry isn’t available · Test placeholders';
      const retestBtn = document.createElement('button');
      retestBtn.type = 'button';
      retestBtn.className = 'link-btn';
      retestBtn.textContent = telemetryTesting ? 'Testing…' : 'Test';
      retestBtn.disabled = telemetryTesting;
      retestBtn.title = spec?.local
        ? 'Re-run Test for this model'
        : 'Re-run Test (sends a short sample prompt; may incur minimal API cost)';
      retestBtn.addEventListener('click', testActiveModelTelemetry);
      banner.append(note, retestBtn);
      list.append(banner);
      if (telemetryTestError) {
        const err = document.createElement('div');
        err.className = 'telemetry-probe-error';
        err.textContent = telemetryTestError;
        list.append(err);
      }
    }
    const activePins = activeTelemetryPins(profile);
    for (const item of items) {
      const isPinned = activePins.has(item.key);
      const wrap = document.createElement('div');
      wrap.className = 'telemetry-row-wrap';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'telemetry-row';
      btn.setAttribute('aria-pressed', String(isPinned));
      btn.title = isPinned ? 'Pinned — click to hide when drawer closes' : 'Show always above chat';

      const sw = document.createElement('span');
      sw.className = 'pin-switch';
      sw.setAttribute('aria-hidden', 'true');

      const lblWrap = document.createElement('span');
      lblWrap.className = 'telemetry-row-label-wrap';
      const lbl = document.createElement('span');
      lbl.className = 'telemetry-row-label';
      lbl.textContent = item.label;
      lblWrap.append(lbl);
      if (item.hint) lblWrap.append(makeTelemetryHint(item.hint));

      const val = document.createElement('span');
      val.className = 'telemetry-row-value' + (item.tone ? ' ' + item.tone : '');
      val.textContent = item.value;
      val.title = item.hint ? item.value + ' — ' + item.hint : item.value;

      btn.append(sw, lblWrap, val);
      btn.addEventListener('click', () => {
        const nextPins = activeTelemetryPins(profile);
        if (nextPins.has(item.key)) nextPins.delete(item.key);
        else nextPins.add(item.key);
        saveTelemetryPins(nextPins, profile);
        renderTelemetry();
      });
      wrap.append(btn);

      if (item.detail || item.queries?.length || item.sources?.length) {
        const detail = document.createElement('div');
        detail.className = 'telemetry-detail';
        if (item.detail) {
          const line = document.createElement('div');
          line.textContent = item.detail;
          detail.append(line);
        }
        if (item.queries?.length) {
          const qRow = document.createElement('div');
          qRow.className = 'telemetry-query-list';
          for (const q of item.queries) {
            const tag = document.createElement('span');
            tag.className = 'query-tag';
            tag.textContent = '“' + q + '”';
            qRow.append(tag);
          }
          detail.append(qRow);
        }
        if (item.sources?.length) {
          const sList = document.createElement('div');
          sList.className = 'source-list';
          for (const src of item.sources) {
            const a = document.createElement('a');
            a.className = 'source-row';
            a.href = src.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            const t = document.createElement('span');
            t.className = 'source-row-title';
            t.textContent = src.title;
            const h = document.createElement('span');
            h.className = 'source-row-host';
            h.textContent = src.host;
            a.append(t, h);
            sList.append(a);
          }
          detail.append(sList);
        }
        wrap.append(detail);
      }
      list.append(wrap);
    }
  }

  // Pinned Telemetry Strip (per-profile pins; never renders unavailable items)
  const profilePins = activeTelemetryPins(profile);
  const visiblePinned = buildPinnedPreviewItems({
    pins: profilePins,
    report: lastTelemetry,
    profile,
    contextWindow: profile ? effectiveContextWindow(profile, settings.contextWindow) : 0,
  });
  const strip = byId('telemetry-strip');
  const grid = byId('telemetry-pinned-grid');
  const sourcesBox = byId('telemetry-pinned-sources');
  grid.replaceChildren();
  sourcesBox.replaceChildren();

  const scalarPinned = visiblePinned.filter((item) => !item.sources?.length && !item.queries?.length);
  const sourcesMetric = visiblePinned.find((item) => item.sources?.length || item.queries?.length);

  if (!visiblePinned.length) {
    strip.hidden = true;
  } else {
    strip.hidden = false;
    grid.hidden = scalarPinned.length === 0;
    for (const item of scalarPinned) {
      const cell = document.createElement('div');
      cell.className = 'telemetry-pinned-item';
      const lWrap = document.createElement('span');
      lWrap.className = 'telemetry-pinned-label-wrap';
      const l = document.createElement('span');
      l.className = 'telemetry-pinned-label';
      l.textContent = item.shortLabel;
      lWrap.append(l);
      if (item.hint) lWrap.append(makeTelemetryHint(item.hint));
      const v = document.createElement('span');
      v.className = 'telemetry-pinned-val' + (item.tone ? ' ' + item.tone : '');
      v.textContent = item.shortValue;
      const tipParts = [item.value];
      if (item.detail) tipParts.push(item.detail);
      if (item.hint) tipParts.push(item.hint);
      v.title = tipParts.join(' — ');
      cell.append(lWrap, v);
      grid.append(cell);
    }
    if (sourcesMetric) {
      sourcesBox.hidden = false;
      sourcesBox.style.borderTop = scalarPinned.length ? '' : '0';
      if (sourcesMetric.queries?.length) {
        const qLine = document.createElement('div');
        qLine.className = 'telemetry-pinned-queries';
        qLine.textContent = 'Searched: ' + sourcesMetric.queries.map((q) => '“' + q + '”').join(' · ');
        sourcesBox.append(qLine);
      }
      if (sourcesMetric.sources?.length) {
        const pills = document.createElement('div');
        pills.className = 'telemetry-source-pills';
        for (const src of sourcesMetric.sources) {
          const chip = document.createElement('a');
          chip.className = 'source-link-chip';
          chip.href = src.url;
          chip.target = '_blank';
          chip.rel = 'noopener noreferrer';
          chip.title = src.title;
          const label = document.createElement('span');
          label.textContent = src.host || src.title;
          chip.append(label, makeExternalIcon());
          pills.append(chip);
        }
        sourcesBox.append(pills);
      }
    } else {
      sourcesBox.hidden = true;
    }
  }

  // Telemetry trigger button state (kept as a basic button without pin highlight or count badge)
  telemetryToggleBtn.hidden = mode !== 'ai';
  telemetryToggleBtn.setAttribute('aria-expanded', String(telemetryDrawerOpen));
  telemetryDrawer.hidden = !telemetryDrawerOpen || mode !== 'ai';
  byId('unpin-telemetry').disabled = profilePins.size === 0;
  clampAskPanel();
  syncOverlayInset();
}

function updateTelemetryFromResponse({
  profile, response, contextWindow, resident = null, pricingEntry = null, recordSpend = true,
}) {
  let report = buildTelemetryReport({
    profile,
    response,
    contextWindow,
    resident,
    pricingEntry,
    allowWebSearch: profile?.allowWebSearch === true,
    videoCost: recordSpend ? null : videoCost,
  });
  if (recordSpend && profile && !providerSpec(profile.provider).local && report.costInfo?.total > 0) {
    const currentKey = state?.key || '';
    if (videoCost.key !== currentKey) videoCost = { key: currentKey, total: 0, prompts: 0 };
    videoCost.total = Number((videoCost.total + report.costInfo.total).toFixed(8));
    videoCost.prompts += 1;
    if (videoCost.prompts > 1) {
      report = buildTelemetryReport({
        profile,
        response,
        contextWindow,
        resident,
        pricingEntry,
        allowWebSearch: profile?.allowWebSearch === true,
        videoCost,
      });
    }
    recordLlmSpend(profile, report);
  }
  lastTelemetry = report;
  renderTelemetry();
  if (profile && response) {
    const probe = profile.provider === 'ollama'
      ? { kind: 'ollama', testedAt: Date.now() }
      : {
        kind: 'chat',
        testedAt: Date.now(),
        sampleResponse: {
          model: response.model || profile.model || '',
          finish: response.finish || '',
          serviceTier: response.serviceTier || '',
          usage: response.usage || null,
          rawUsage: response.rawUsage || null,
          rawTimings: response.rawTimings || null,
        },
      };
    saveTelemetryProbe(profile, probe);
  }
}

async function confirmIncompleteCollection(current, signal) {
  const snap = current?.entry?.snapshot;
  const loaded = current?.entry ? YTCT.commentsFromExport(current.entry).length : 0;
  const reported = Number(snap?.reportedCount) || 0;
  if (current?.progress?.running) {
    const soFar = Math.max(loaded, Number(current.progress.count) || 0);
    const text = soFar > 0
      ? 'Comments are still being collected (' + soFar.toLocaleString()
        + ' collected so far). Wait for collection to finish, or send now using only the currently loaded comments?'
      : 'Comments are still being collected. Wait for collection to finish, or send now without comments?';
    return confirmAction(text, 'Send anyway', signal);
  }
  if (!current?.entry) {
    if (current?.progress?.status === 'empty') return true;
    const emptyKey = (current?.pageId || '') + ':no-comments';
    if (confirmedPartialKey === emptyKey) return true;
    const withTranscript = settings.shareTranscript && current?.key?.startsWith('video:');
    const sourceLabel = current?.key?.startsWith('post:')
      ? 'post details'
      : (withTranscript ? 'video details and transcript' : 'video details');
    const text = 'No comments are loaded yet. Send your question using only the ' + sourceLabel + '?';
    if (!await confirmAction(text, 'Send anyway', signal)) return false;
    confirmedPartialKey = emptyKey;
    return true;
  }
  if (snap?.collection?.status === 'partial' || snap?.collection?.limitReached) {
    const partialKey = (current.pageId || '') + ':' + (snap?.exportedAt || '');
    if (confirmedPartialKey === partialKey) return true;
    const countNote = reported > loaded
      ? loaded.toLocaleString() + ' of ~' + reported.toLocaleString()
      : loaded.toLocaleString();
    const reason = snap?.collection?.limitReached ? 'size limit reached' : 'collection didn’t finish';
    const text = 'Comments aren’t all collected yet (' + countNote + ' loaded; ' + reason
      + '). Send your question anyway?';
    if (!await confirmAction(text, 'Send anyway', signal)) return false;
    confirmedPartialKey = partialKey;
    return true;
  }
  return true;
}

function confirmAction(text, label, signal) {
  byId('confirm-description').textContent = text;
  byId('confirm-load').textContent = label;
  byId('confirm').hidden = false;
  return new Promise((resolve) => {
    const accept = () => finish(true);
    const cancel = () => finish(false);
    function finish(value) {
      byId('confirm').hidden = true;
      byId('confirm-load').removeEventListener('click', accept);
      byId('cancel-load').removeEventListener('click', cancel);
      signal.removeEventListener('abort', cancel);
      resolve(value);
    }
    if (signal.aborted) cancel();
    else {
      byId('confirm-load').addEventListener('click', accept);
      byId('cancel-load').addEventListener('click', cancel);
      signal.addEventListener('abort', cancel, { once: true });
      byId('confirm-load').focus();
    }
  });
}

async function confirmSharing(profile, includeTranscript, signal) {
  const key = modelApprovalKey(profile);
  if (approvedModels.has(key)) return true;
  const endpoint = endpointUrl(profile.endpoint);
  const text = 'Send to ' + canonicalEndpoint(profile.endpoint) + ' (' + profile.model + ')? Ask sends your question, earlier turns in this chat, and source details such as the YouTube link, commenter names, and comment text, including from loaded exports.'
    + (includeTranscript ? ' It may include video captions.' : '')
    + (profile.provider === 'ollama' ? ' It may include a thumbnail or post images.' : '')
    + (isLoopback(endpoint) ? ' Your local server may forward requests to a cloud model.' : ' The provider handles the request under its own terms.')
    + ' Your choice is remembered for this provider, endpoint, and model.';
  if (!await confirmAction(text, 'Accept & send', signal)) return false;
  approvedModels.add(key);
  worker('llm-approvals', { action: 'approve', key }).catch(() => {});
  return true;
}

async function boundedImageBlob(response, maxBytes = 5 * 1024 * 1024) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) return null;
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!type.startsWith('image/')) return null;
  if (!response.body) {
    const blob = await response.blob();
    return blob.size > 0 && blob.size <= maxBytes && blob.type.startsWith('image/') ? blob : null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (; ;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => { });
    reader.releaseLock();
  }
  const blob = new Blob(chunks, { type });
  return blob.size > 0 && blob.size <= maxBytes ? blob : null;
}

async function sourceImages(meta, signal) {
  const urls = meta.kind === 'post' ? (Array.isArray(meta.images) ? meta.images.slice(0, 2) : []) : [meta.thumbnail];
  const images = [];
  for (const raw of urls) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.port || url.username || url.password
        || !['i.ytimg.com', 'yt3.ggpht.com', 'yt3.googleusercontent.com'].includes(url.hostname)) continue;
      const response = await fetch(url, {
        credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (!response.ok) continue;
      const blob = await boundedImageBlob(response);
      if (!blob) continue;
      const encoded = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      images.push(encoded);
    } catch { signal.throwIfAborted(); }
  }
  return images;
}

async function ask(question) {
  if (!state || job || mode !== 'ai' || !question) return;
  const current = state;
  const task = job = { controller: new AbortController() };
  const signal = task.controller.signal;
  const isCurrent = () => job === task && state === current && !signal.aborted;
  const status = (text) => { if (isCurrent()) byId('ai-status').textContent = text; };
  const profile = activeLlm();
  const options = { ...settings, systemPrompt: effectiveSystemPrompt(llm, profile) };
  let timer;
  let answerNode;
  let asked;
  let success = false;
  setAskExpanded(false);
  askInput.value = '';
  questionDraft = '';
  resizeAskInput();
  updateComposer();
  try {
    await releasePending;
    signal.throwIfAborted();
    if (!profile) throw new Error('Configure an LLM profile in Settings → LLM.');
    const destination = profileDestination(profile);
    if (!await hasHostAccess(profile.endpoint)) throw new Error('Allow network access for this endpoint in Settings → LLM.');
    signal.throwIfAborted();
    const includeTranscript = options.shareTranscript && current.key.startsWith('video:');
    if (!await confirmIncompleteCollection(current, signal)) return;
    signal.throwIfAborted();
    if (!await confirmSharing(profile, includeTranscript, signal)) return;
    signal.throwIfAborted();
    if (askHistoryOpen) setAskHistoryOpen(false);
    if ((history.length && (!activeConversationId || historyDestination !== destination))
      || destination !== destinationOf(activeLlm())) {
      throw new Error('The model changed. Start a new chat or explicitly load the previous conversation.');
    }
    const fresh = !activeConversationId;
    const id = activeConversationId || crypto.randomUUID();
    activeConversationId = id;
    historyDestination = destination;
    const canContinue = await worker('ask-history', {
      action: 'begin', fresh, id, destination, key: current.key, pageId: current.pageId,
    });
    if (!isCurrent()) return;
    if (!canContinue) {
      clearChat({ forgetSession: false });
      notice('This conversation was removed or changed. Start a new chat.');
      return;
    }
    historyHasTranscript = includeTranscript;
    // On prompt send, ensure pricing/output-limit data is < 1 hour old (never background-polled).
    const isLocalProvider = providerSpec(profile.provider).local;
    let pricingEntry = null;
    if (!isLocalProvider) {
      try {
        const res = await worker('pricing-lookup', {
          provider: profile.provider,
          model: profile.model,
          force: false,
          maxAgeMs: PRICING_TTL_MS,
        });
        pricingEntry = res?.entry || null;
        if (pricingEntry) setActivePricingEntry(profile, pricingEntry);
      } catch {}
    }
    signal.throwIfAborted();
    const contextWindow = effectiveContextWindow(profile, options.contextWindow);
    const maxOutputTokens = Math.max(Number(profile.maxOutputTokens) || 0, Number(pricingEntry?.maxOutputTokens) || 0);
    let acquired = { resident: null };
    if (isLocalProvider) {
      status(profile.provider === 'ollama' ? 'Checking Ollama…' : 'Connecting to ' + (PROVIDERS[profile.provider]?.label || profile.provider) + '…');
      leaseRequested = true;
      leasedDestination = destination;
      acquired = await worker('model-acquire', { profileId: profile.id, destination });
      signal.throwIfAborted();
      if (profile.provider === 'ollama') {
        status(acquired.resident ? 'Waiting for Ollama…' : 'Loading ' + profile.model + '…');
      }
    } else {
      if (leaseRequested) await release();
      leaseRequested = false;
      leasedDestination = '';
      status('Connecting to ' + (PROVIDERS[profile.provider]?.label || profile.provider) + '…');
    }
    const isEmptySource = !current.entry && current.progress?.status === 'empty';
    const entry = current.entry || {
      snapshot: {
        source: YTCT.sourceLink(current.key).href,
        metadata: { title: current.title || '', kind: current.key.split(':')[0] },
        collection: {
          status: isEmptySource ? 'complete' : 'partial',
          reason: current.progress?.reason || (isEmptySource ? 'No comments available' : 'comments not collected'),
        },
        comments: [],
      },
    };
    if (includeTranscript && !current.transcript && !current.transcriptTried) {
      current.transcriptTried = true;
      status('Fetching transcript…');
      try {
        const transcript = await tab('transcript');
        signal.throwIfAborted();
        current.transcript = normalizeTranscript(transcript);
        if (!current.transcript) bubble('note', 'Transcript unavailable. ' + (transcript?.reason || ''));
      } catch (error) {
        signal.throwIfAborted();
        bubble('note', 'Transcript unavailable. ' + error.message);
      }
    }
    const meta = entry.snapshot?.metadata || { title: current.title, kind: current.key.split(':')[0] };
    const wantsImages = profile.provider === 'ollama' && contextWindow >= 4096;
    const images = wantsImages ? current.images || await sourceImages(meta, signal) : [];
    signal.throwIfAborted();
    if (wantsImages) current.images = images;
    const refMap = current.commentRefs instanceof Map ? current.commentRefs : (current.commentRefs = new Map());
    for (const msg of history) {
      for (const pair of msg?.comments || []) {
        if (Array.isArray(pair) && pair[0] && pair[1] && !refMap.has(pair[1])) {
          refMap.set(pair[1], pair[0]);
        }
      }
    }
    const rows = YTCT.commentRows(entry, refMap.size ? refMap : null);
    for (const row of rows) {
      if (row.comment?.id && row.ref && !refMap.has(row.comment.id)) {
        refMap.set(row.comment.id, row.ref);
      }
    }
    const session = {
      entry: { ...entry, transcript: includeTranscript ? current.transcript : null },
      meta, key: current.key, contextWindow, maxOutputTokens, commentRows: rows, images,
    };
    await worker('mark-used', { key: current.key, pageId: current.pageId }).catch(() => {});
    signal.throwIfAborted();
    asked = bubble('user', question);
    answerNode = bubble('assistant');
    answerNode.hidden = true;
    const answerBody = document.createElement('div');
    answerBody.className = 'answer-body';
    answerNode.append(answerBody);
    let thinkingUi = null;
    let userToggledThinking = false;
    let collapsedThinkingOnce = false;
    let latest = '';
    let latestThinking = '';
    let links;
    function display() {
      timer = undefined;
      if (!isCurrent()) return;
      if (!latestThinking && !latest) return;
      answerNode.hidden = false;
      const atBottom = mode === 'ai' && (chat.scrollHeight - chat.clientHeight - chat.scrollTop < 35);
      if (latestThinking) {
        if (!thinkingUi) {
          thinkingUi = createThinkingBlock(latestThinking, { streaming: !latest, open: !latest });
          thinkingUi.details.addEventListener('toggle', () => {
            if (thinkingUi.details.dataset.autoToggle === '1') return;
            userToggledThinking = true;
          });
          answerNode.prepend(thinkingUi.details);
        }
        const stillThinking = !latest;
        thinkingUi.details.classList.toggle('streaming', stillThinking);
        thinkingUi.summary.textContent = stillThinking ? 'Thinking…' : 'Thought process';
        thinkingUi.body.textContent = latestThinking;
        if (stillThinking && thinkingUi.details.open) {
          thinkingUi.body.scrollTop = thinkingUi.body.scrollHeight;
        } else if (!stillThinking && !collapsedThinkingOnce && !userToggledThinking) {
          collapsedThinkingOnce = true;
          thinkingUi.details.dataset.autoToggle = '1';
          thinkingUi.details.open = false;
          delete thinkingUi.details.dataset.autoToggle;
        }
      }
      if (links && latest) {
        renderAnswer(answerBody, latest, links, actions);
      }
      if (atBottom) chat.scrollTop = chat.scrollHeight;
    }
    if (isLocalProvider) status('Processing prompt…');
    const thinking = profile.thinkingCapabilities?.supported === false ? 'default' : profile.thinking;
    const handleStreamUpdate = (update) => {
      if (!isCurrent()) return;
      if (update.status) status(update.status);
      if (typeof update.thinkingText === 'string' && update.thinkingText) {
        latestThinking = update.thinkingText;
      }
      if (update.links) links = update.links;
      if (update.content) {
        latest = update.content;
        status('Writing answer…');
      } else if (update.thinking || latestThinking) {
        status('Thinking…');
      } else {
        return;
      }
      if (timer === undefined) timer = setTimeout(display, 75);
    };
    if (!isCurrent() || historyDestination !== destination || destinationOf(activeLlm()) !== destination) {
      throw new Error('The model or conversation changed. Try again.');
    }
    const response = profile.provider === 'ollama'
      ? await askOllama(session, history, question, options, handleStreamUpdate, signal, {
        model: profile.model, thinking, idleUnloadSeconds: profile.idleUnloadSeconds,
      })
      : await askRemote(session, history, question, options, profile, handleStreamUpdate, signal);
    if (!isCurrent()) return;
    clearTimeout(timer);
    links = response.context.links;
    latest = response.content;
    if (typeof response.thinkingText === 'string' && response.thinkingText) latestThinking = response.thinkingText;
    display();
    const citations = extractCitedCommentPairs(latest, links);
    const citedIds = extractCitedCommentIds(latest, links);
    if (citedIds.length) viewer.ensureCommentsLoaded(citedIds);
    const authoredList = [...links.authors].filter(([author]) => latest.toLowerCase().includes('@' + author)).slice(0, 300);
    // Synthesize estimated prompt/output counts only when provider omitted usage completely.
    const enrichedResponse = {
      ...response,
      usage: response.usage || {
        prompt_tokens: messageTokens(response.context?.messages || []),
        completion_tokens: YTCT.estimatedTokens(String(response.content || '')),
      },
    };
    updateTelemetryFromResponse({
      profile,
      response: enrichedResponse,
      contextWindow,
      resident: acquired.resident,
      pricingEntry,
    });
    const turnModel = response.model || profile.model || '';
    const turnProfileLabel = profile.label || turnModel;
    const savedThinking = latestThinking ? latestThinking.slice(0, 50000) : '';
    const turnRecord = {
      id: 'turn-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      timestamp: Date.now(),
      question,
      answer: latest,
      ...(savedThinking ? { thinkingText: savedThinking } : {}),
      provider: profile.provider || '',
      model: turnModel,
      profileId: profile.id || '',
      profileLabel: turnProfileLabel,
      duration: links.duration || 0,
      comments: citations.slice(0, 300),
      authors: authoredList,
      telemetry: lastTelemetry,
    };
    appendBubbleMeta(answerNode, turnRecord);
    activeConversationTurns.push(turnRecord);
    activeConversationTurns = activeConversationTurns.slice(-40);
    history.push({ role: 'user', content: question }, {
      role: 'assistant',
      content: latest,
      ...(savedThinking ? { thinkingText: savedThinking } : {}),
      duration: links.duration,
      comments: citations.slice(0, 300),
      authors: authoredList,
      model: turnModel,
      profileLabel: turnProfileLabel,
      telemetry: lastTelemetry,
    });
    history = history.slice(-40);
    success = true;
    await persistActiveConversation();
    if (!isCurrent()) return;
    const scope = [];
    if (response.fallbackNote) scope.push(response.fallbackNote);
    if (response.context.truncated) scope.push(response.context.included.toLocaleString() + ' of ' + response.context.total.toLocaleString() + ' source rows sent');
    if (response.context.transcriptTruncated) scope.push('Transcript shortened to fit');
    if (response.context.trimmed) scope.push('Older chat turns omitted from the prompt');
    if (response.metrics?.done_reason === 'length') scope.push('Answer reached the output limit');
    if (scope.length) bubble('note', scope.join(' · '));
    if (profile.provider === 'ollama' && mode === 'ai' && Number(profile.idleUnloadSeconds) !== IMMEDIATE_LOCAL_UNLOAD) {
      const model = await loadedModel(profile.model).catch(() => acquired.resident);
      if (isCurrent()) {
        updateTelemetryFromResponse({
          profile,
          response: enrichedResponse,
          contextWindow,
          resident: model,
          pricingEntry: null,
          recordSpend: false,
        });
        turnRecord.telemetry = lastTelemetry;
        await persistActiveConversation();
      }
    }
    if (mode !== 'ai') setUnreadAskAnswer(true);
    status(idleAiStatus());
  } catch (error) {
    if (isCurrent()) {
      if (!answerNode?.textContent?.trim()) answerNode?.remove();
      bubble('error', error.message);
      status('Couldn’t complete the answer');
      if (mode !== 'ai') setUnreadAskAnswer(true);
      release();
    }
  } finally {
    clearTimeout(timer);
    if (job === task) {
      job = null;
      if (leaseRequested && !signal.aborted && providerSpec(profile?.provider).local) {
        if (mode !== 'ai' || Number(profile?.idleUnloadSeconds) === IMMEDIATE_LOCAL_UNLOAD) {
          release();
        } else {
          worker('model-idle').catch(() => {});
        }
      }
      const currentAskText = mode === 'ai' ? askInput.value : questionDraft;
      if (!success && !currentAskText) {
        questionDraft = question;
        if (mode === 'ai') {
          askInput.value = question;
          resizeAskInput();
        }
      }
      updateComposer();
    }
  }
}

async function collect(fresh = false, { autoRefresh = false } = {}) {
  const current = state;
  if (!current) return;
  try {
    if (current.progress?.running) return autoRefresh ? undefined : await tab('stop');
    const snap = current.entry?.snapshot;
    const isStreaming = !!current.entry?.streaming;
    const partial = snap?.collection?.status === 'partial';
    const limitReached = !!snap?.collection?.limitReached;
    const canIncremental = !fresh && !isStreaming && !!snap?.comments?.length && !partial && !limitReached;
    if (autoRefresh && !canIncremental) return;
    current.lastCollectWasAuto = !!autoRefresh;
    if (canIncremental) {
      const knownIds = [];
      const knownAllIds = [];
      const storedReplies = Object.create(null);
      for (const comment of snap.comments) {
        knownAllIds.push(comment.id);
        if (comment.parent) storedReplies[comment.parent] = (storedReplies[comment.parent] || 0) + 1;
        else knownIds.push(comment.id);
      }
      const knownReplyCounts = Object.create(null);
      for (const comment of snap.comments) {
        if (comment.parent) continue;
        const count = storedReplies[comment.id] || 0;
        if (count > 0) knownReplyCounts[comment.id] = count;
      }
      const baseCommentBytes = typeof YTCT.compactCommentsByteSize === 'function'
        ? YTCT.compactCommentsByteSize(snap.comments, snap.avatars)
        : 0;
      await tab('collect', {
        refresh: true,
        knownIds,
        knownAllIds,
        knownReplyCounts,
        baselineCount: countBaseline(current.entry),
        baseCommentCount: snap.comments.length,
        baseCommentBytes,
      });
      return;
    }
    // A failed page may belong to a parent well outside the incremental scan.
    // Rebuild partial snapshots, including after the page or browser was reloaded.
    const startFresh = fresh || (!!current.entry && !isStreaming);
    const preferredSort = typeof preferredSortForActiveView === 'function' ? preferredSortForActiveView() : 'top';
    await tab('collect', { fresh: startFresh, preferredSort });
  } catch (error) {
    if (current === state) {
      current.lastCollectWasAuto = false;
      current.pendingAutoRefreshTarget = 0;
      if (!autoRefresh) notice(error.message);
    }
  }
}

async function runFullDirectExport() {
  const current = state;
  if (!current) return;
  if (current.directExportProgress?.running) {
    try { await tab('stop'); } catch {}
    return;
  }
  try {
    const res = await tab('direct-export');
    if (state === current && res?.ok) {
      const count = Number(res.count) || 0;
      showToast(res.status === 'partial' ? 'Partial export. Some comments could not be loaded.' : count > 0
        ? 'Exported ' + count.toLocaleString() + ' comments to file.'
        : 'Comment export finished.');
    }
  } catch (error) {
    if (state === current) {
      if (/stopped/i.test(error?.message || '')) showToast('Full export stopped.');
      else notice(error.message);
    }
  }
}

async function persistEntryToStore(current, entry, options = {}) {
  const registerMeta = {
    ...(options.refresh ? { refresh: true } : {}),
    ...(options.baseGeneration ? { baseGeneration: options.baseGeneration } : {}),
    ...(options.baseSavedAt ? { baseSavedAt: options.baseSavedAt } : {}),
    ...(options.baseExportedAt ? { baseExportedAt: options.baseExportedAt } : {}),
  };
  if (hasIndexedDb()) {
    const { generation } = await putExportChunked(current.key, entry, {
      defer: true, tabId, pageId: current.pageId,
    });
    try {
      const result = await worker('cache-register', {
        key: current.key, pageId: current.pageId, generation, ...registerMeta,
      });
      if (state === current && current.entry === entry) {
        current.avatarKey = generation;
        if (result?.saved) {
          current.savedGeneration = result.generation || generation;
          current.savedAt = result.savedAt || Date.now();
        }
      }
      return result;
    } catch (error) {
      await deleteExport(generation).catch(() => {});
      throw error;
    }
  }
  const result = await worker('write-cache', { key: current.key, pageId: current.pageId, entry, ...registerMeta });
  if (state === current && current.entry === entry && result?.saved && result.savedAt) {
    current.savedAt = result.savedAt;
  }
  return result;
}

function buildMergedDeltaEntry(baseEntry, delta, mergedAvatars, { maxComments, maxCommentBytes }) {
  const base = baseEntry.snapshot;
  const updatedCounts = delta.updatedReplyCounts || {};
  const existing = new Set((base.comments || []).map((comment) => comment.id));
  const rawAdditions = [];
  for (const raw of delta.comments || []) {
    const comment = YTCT.unpackComment(raw);
    if (!comment?.id || existing.has(comment.id)) continue;
    existing.add(comment.id);
    rawAdditions.push(comment);
  }
  let replyCountsChanged = false;
  const updatedBase = (base.comments || []).map((comment) => {
    const nextReplyCount = updatedCounts[comment.id];
    if (nextReplyCount && nextReplyCount !== comment.replyCount) {
      replyCountsChanged = true;
      return { ...comment, replyCount: nextReplyCount };
    }
    return comment;
  });

  // Enforce the same compact size and count budgets as youtube.js so large collections stay refreshable.
  const acceptedAdditions = [];
  let hitLimit = false;
  if (rawAdditions.length > 0) {
    const baseAvatars = mergedAvatars ? { ...mergedAvatars } : Object.create(null);
    let usedBytes = typeof YTCT.compactCommentsByteSize === 'function'
      ? YTCT.compactCommentsByteSize(updatedBase, baseAvatars)
      : 0;
    const utf8 = new TextEncoder();
    for (const addition of rawAdditions) {
      if (updatedBase.length + acceptedAdditions.length >= maxComments) {
        hitLimit = true;
        break;
      }
      let addBytes = 0;
      if (maxCommentBytes > 0) {
        const cid = addition.authorChannelId || '';
        const hadAvatar = !!(cid && Object.hasOwn(baseAvatars, cid));
        const packed = YTCT.packComment(addition, baseAvatars);
        if (packed) {
          addBytes = utf8.encode(JSON.stringify(packed)).byteLength + 1;
          if (cid && !hadAvatar && Object.hasOwn(baseAvatars, cid)) {
            addBytes += utf8.encode(cid).byteLength + utf8.encode(baseAvatars[cid]).byteLength + 6;
          }
        }
        if (usedBytes + addBytes > maxCommentBytes) {
          hitLimit = true;
          break;
        }
      }
      usedBytes += addBytes;
      acceptedAdditions.push(addition);
    }
  }

  // Keep existing base comments at their original indices so [C1], [C2], ... stay stable across refreshes,
  // while shifting base seq above new arrivals so Newest-first tie-breaks still surface new comments first.
  const seqOffset = acceptedAdditions.length;
  const shiftedBase = seqOffset > 0
    ? updatedBase.map((comment) => (Number.isFinite(comment.seq) ? { ...comment, seq: comment.seq + seqOffset } : comment))
    : updatedBase;
  const comments = [...shiftedBase, ...acceptedAdditions];
  const deltaComplete = delta.collection?.status === 'complete' && !delta.collection?.limitReached;
  const deltaReported = Number(delta.reportedCount) || 0;
  const mergedSnapshot = {
    ...base,
    metadata: delta.metadata?.title ? { ...base.metadata, ...delta.metadata } : base.metadata,
    exportedAt: delta.exportedAt || new Date().toISOString(),
    reportedCount: Math.max(
      deltaComplete ? deltaReported : 0,
      Number(base.reportedCount) || 0,
      comments.length,
    ),
    collection: {
      ...base.collection,
      ...delta.collection,
      status: deltaComplete && !hitLimit && base.collection?.status === 'complete' ? 'complete' : 'partial',
      limitReached: !!base.collection?.limitReached || !!delta.collection?.limitReached || hitLimit,
    },
    stats: delta.stats || base.stats,
    ...(mergedAvatars ? { avatars: mergedAvatars } : {}),
    comments,
  };
  return {
    mergedRaw: { ...baseEntry, snapshot: mergedSnapshot },
    additions: acceptedAdditions,
    replyCountsChanged,
    deltaComplete,
    hitLimit,
  };
}

async function mergeDeltaEntry(current, delta) {
  if (state !== current || !current.entry?.snapshot || !delta) return;
  const wasAutoRefresh = !!current.lastCollectWasAuto;
  current.lastCollectWasAuto = false;
  const pendingTarget = Number(current.pendingAutoRefreshTarget) || 0;
  current.pendingAutoRefreshTarget = 0;
  const base = current.entry.snapshot;
  const maxComments = YTCT.maxCommentsForLimitMB(settings.commentSizeLimitMB);
  const maxCommentBytes = YTCT.maxCommentBytesForLimitMB(settings.commentSizeLimitMB);
  let mergedAvatars = base.avatars ? { ...base.avatars } : null;
  if (!mergedAvatars && base.hasAvatars && hasIndexedDb()) {
    const storedAvatars = await getExportAvatars(current.avatarKey || current.key).catch(() => null);
    if (state !== current) return;
    if (storedAvatars) mergedAvatars = { ...storedAvatars };
  }
  if (delta.avatars && typeof delta.avatars === 'object') {
    mergedAvatars ||= Object.create(null);
    for (const [cid, val] of Object.entries(delta.avatars)) {
      if (cid && val && !Object.hasOwn(mergedAvatars, cid)) mergedAvatars[cid] = val;
    }
  }
  const { mergedRaw, additions, replyCountsChanged, deltaComplete, hitLimit } = buildMergedDeltaEntry(
    current.entry,
    delta,
    mergedAvatars,
    { maxComments, maxCommentBytes },
  );

  // Never downgrade a complete collection to partial on a failed refresh with no new data.
  if (!deltaComplete && additions.length === 0 && !replyCountsChanged && base.collection?.status === 'complete') {
    if (!wasAutoRefresh) notice(delta.collection?.reason || 'Refresh was incomplete.');
    return;
  }

  // If a count-triggered auto-refresh returned no additions and reported fewer comments than the live count check,
  // keep the existing baseline and pending new-comment indicator rather than faking completion at the higher count.
  const deltaReported = Number(delta.reportedCount) || 0;
  if (wasAutoRefresh && additions.length === 0 && !replyCountsChanged && pendingTarget > 0 && deltaReported < pendingTarget) {
    const baseline = countBaseline(current.entry);
    newCommentsCount = pendingTarget > baseline ? pendingTarget - baseline : 0;
    updatePageHeader();
    return;
  }

  const persistOptions = {
    refresh: true,
    baseGeneration: current.savedGeneration || '',
    baseSavedAt: current.savedAt || 0,
    baseExportedAt: base.exportedAt || '',
  };

  const rebaseIfStale = async (persistResult, preserveScroll, markNewComments) => {
    if (!persistResult?.stale || state !== current || !hasIndexedDb()) return false;
    const latestInfo = await worker('cache-check', { key: current.key, pageId: current.pageId, explicit: true }).catch(() => null);
    if (state !== current || latestInfo?.location !== 'idb') return false;
    const latestEntry = await loadEntryFromIdb(latestInfo.storageKey).catch(() => null);
    if (state !== current || !latestEntry?.snapshot) return false;
    let latestAvatars = latestEntry.snapshot.avatars ? { ...latestEntry.snapshot.avatars } : null;
    if (!latestAvatars && latestEntry.snapshot.hasAvatars) {
      const loadedAv = await getExportAvatars(latestInfo.storageKey).catch(() => null);
      if (state !== current) return true;
      if (loadedAv) latestAvatars = { ...loadedAv };
    }
    if (mergedAvatars) {
      latestAvatars ||= Object.create(null);
      for (const [cid, val] of Object.entries(mergedAvatars)) {
        if (cid && val && !Object.hasOwn(latestAvatars, cid)) latestAvatars[cid] = val;
      }
    }
    const rebased = buildMergedDeltaEntry(
      latestEntry,
      delta,
      latestAvatars,
      { maxComments, maxCommentBytes },
    );
    const hasNewForSaved = rebased.additions.length > 0 || rebased.replyCountsChanged;
    if (hasNewForSaved) {
      await receiveEntry(current, rebased.mergedRaw, {
        preserveScroll,
        markNewComments,
        persistOptions: {
          refresh: true,
          baseGeneration: latestInfo.generation || '',
          baseSavedAt: latestInfo.savedAt || 0,
          baseExportedAt: latestEntry.snapshot.exportedAt || '',
        },
      });
    } else {
      if (persistResult.ephemeral && persistResult.storageKey) {
        await deleteExport(persistResult.storageKey).catch(() => {});
      }
      adoptEntry(latestEntry, {
        checkNow: false,
        preserveScroll,
        markNewComments: false,
        lazyAvatarsKey: latestInfo.storageKey,
        savedGeneration: latestInfo.generation || '',
        savedAt: latestInfo.savedAt || 0,
      });
    }
    return true;
  };

  newCommentsCount = 0;
  let persistResult = null;
  if (additions.length > 0) {
    const preserveScroll = wasAutoRefresh || viewer.list.scrollTop > 24;
    const markNewComments = wasAutoRefresh || viewer.list.scrollTop > 24;
    persistResult = await receiveEntry(current, mergedRaw, { preserveScroll, markNewComments, persistOptions });
    if (state !== current) return;
    await rebaseIfStale(persistResult, preserveScroll, markNewComments);
    if (state !== current) return;
    if (current.entry.snapshot.collection.status === 'partial') {
      notice(current.entry.snapshot.collection.reason || 'Refresh was incomplete.');
    } else {
      showToast(additions.length === 1 ? 'Added 1 new comment.' : 'Added ' + additions.length.toLocaleString() + ' new comments.');
    }
  } else {
    const normalized = normalizeEntry(current.key, mergedRaw, { maxLimitMB: settings.commentSizeLimitMB });
    if (state !== current) return;
    current.entry = normalized;
    updatePageHeader();
    startCountPolling(current, false);
    persistResult = await persistEntryToStore(current, normalized, persistOptions);
    if (state !== current) return;
    const rebased = await rebaseIfStale(persistResult, true, false);
    if (state !== current) return;
    if (!rebased) {
      if (normalized.snapshot.collection.status === 'partial') notice(normalized.snapshot.collection.reason || 'Refresh was incomplete.');
      else if (!wasAutoRefresh) showToast('No new comments found.');
    } else if (!wasAutoRefresh) {
      showToast('No new comments found.');
    }
  }
  if (state === current && deltaComplete && !hitLimit && (additions.length > 0 || deltaReported >= pendingTarget)) {
    const achieved = Math.max(pendingTarget, deltaReported, current.entry?.snapshot?.comments?.length || 0);
    if (achieved > 0) {
      current.lastAutoRefreshLiveCount = Math.max(Number(current.lastAutoRefreshLiveCount) || 0, achieved);
    }
  }
}

async function receiveEntry(current, raw, { preserveScroll = false, markNewComments = false, persistOptions = {} } = {}) {
  const entry = normalizeEntry(current.key, raw, { maxLimitMB: settings.commentSizeLimitMB });
  if (state !== current) return null;
  adoptEntry(entry, { preserveScroll, markNewComments, lazyAvatarsKey: hasIndexedDb() ? current.key : '' });
  const result = await persistEntryToStore(current, entry, persistOptions);
  if (result?.reason && state === current) notice(result.reason);
  return result;
}

async function loadSavedExport() {
  const current = state;
  if (!current) return;
  try {
    const identity = { key: current.key, pageId: current.pageId, explicit: true };
    const cacheInfo = await worker('cache-check', identity);
    if (state !== current) return;
    let entry = null;
    if (cacheInfo?.location === 'idb') {
      entry = await loadEntryFromIdb(cacheInfo.storageKey);
    } else if (cacheInfo?.location === 'legacy' && cacheInfo.entry) {
      entry = cacheInfo.entry;
    }
    if (state !== current) return;
    if (!entry) return settingsError('There is no saved export for this source.');
    adoptEntry(entry, {
      checkNow: true,
      lazyAvatarsKey: cacheInfo.storageKey || '',
      savedGeneration: !cacheInfo.ephemeral ? (cacheInfo.generation || '') : '',
      savedAt: !cacheInfo.ephemeral ? (cacheInfo.savedAt || 0) : 0,
    });
    await worker('mark-used', identity);
    closeSettings();
  } catch (error) { settingsError(error.message); }
}

async function clearSavedExports() {
  if (!window.confirm('Delete all saved comment exports from this browser profile?')) return;
  try {
    await worker('clear-cache');
    byId('cache-usage').textContent = 'Saved exports cleared.';
  } catch (error) { settingsError(error.message); }
}

function syncCommentLimitWarning() {
  const select = config.elements.namedItem('commentSizeLimitMB');
  const box = byId('comment-limit-warning');
  if (!select || !box) return;
  const chosen = YTCT.normalizeCommentSizeLimitMB(select.value);
  box.hidden = !(chosen > YTCT.DEFAULT_COMMENT_LIMIT_MB && !settings.largeLimitWarned && !pendingLargeLimitAck);
}

async function showSettings() {
  try {
    const value = await worker('settings');
    settings = value.settings;
    pendingLargeLimitAck = false;
    for (const [name, setting] of Object.entries(settings)) {
      const input = config.elements.namedItem(name);
      if (!input) continue;
      if (input.type === 'checkbox') input.checked = setting;
      else input.value = setting;
    }
    const mb = value.bytes / 1000000;
    byId('cache-usage').textContent = (mb > 0 && mb < .1 ? '<0.1' : mb.toFixed(1)) + ' MB of ' + settings.cacheMB + ' MB used';
    byId('font-scale-value').textContent = settings.fontScale + '%';
    const excludeLiveInput = config.elements.namedItem('excludeLiveTheater');
    if (excludeLiveInput) excludeLiveInput.disabled = !settings.linkTheater;
    const autoRefreshMinNewInput = config.elements.namedItem('autoRefreshMinNew');
    if (autoRefreshMinNewInput) autoRefreshMinNewInput.disabled = !settings.autoRefreshEnabled;
    const autoRefreshMinutesInput = config.elements.namedItem('autoRefreshMinutes');
    if (autoRefreshMinutesInput) autoRefreshMinutesInput.disabled = !settings.autoRefreshEnabled;
    config.elements.namedItem('stackWindow').disabled = !settings.stackComments;
    const wpmInput = config.elements.namedItem('autoScrollWpm');
    if (wpmInput) wpmInput.disabled = !settings.autoScrollEnabled;
    const durInput = config.elements.namedItem('autoScrollDurationMs');
    if (durInput) durInput.disabled = !settings.autoScrollEnabled;
    syncCommentLimitWarning();
    const exportFullSettingsBtn = byId('export-full-settings');
    if (exportFullSettingsBtn) exportFullSettingsBtn.disabled = !state || !!state.directExportProgress?.running;
    byId('settings-error').hidden = true;
    await loadLlmConfig();
    await loadLlmSpend();
    llmEditingId = activeLlm()?.id || null;
    llmNewDraft = null;
    setLlmDirty(false);
    llmKeyClear = false;
    clearLlmKeyReveal();
    setLlmStatus('');
    renderLlmSettings();
    setSettingsTab(settingsTab);
    byId('open-settings').setAttribute('aria-expanded', 'true');
    setViewMenuOpen(false);
    dialog.showModal();
    syncAutoScrollLoop();
  } catch (error) { notice(error.message); }
}

async function saveSettings(event) {
  event.preventDefault();
  const previous = settings;
  const values = { ...settings };
  for (const name of Object.keys(YTCT.settingsDefaults)) {
    const input = config.elements.namedItem(name);
    if (!input) continue;
    values[name] = input.type === 'checkbox' ? input.checked : input.value;
  }
  if (YTCT.normalizeCommentSizeLimitMB(values.commentSizeLimitMB) > YTCT.DEFAULT_COMMENT_LIMIT_MB || pendingLargeLimitAck) {
    values.largeLimitWarned = true;
  }
  try {
    const days = Number(values.chatHistoryDays);
    if (days > 0 && (!previous.chatHistoryDays || previous.chatHistoryDays > days)
      && !window.confirm('Delete saved chats last updated more than ' + days + ' day(s) ago and apply this limit going forward?')) return;
    settings = (await worker('settings', { values })).settings;
    viewer.setSettings(settings);
    if (previous.semanticModel !== settings.semanticModel || previous.semanticDevice !== settings.semanticDevice || !settings.semanticSearchEnabled) {
      if (semanticIndexing) await cancelSemanticIndexing({ silent: true });
      semanticIndexedKey = '';
      semanticCancelledKey = '';
      semanticCancelNote = '';
      semanticQueuedIds.clear();
      viewer.setSearchState({ semanticScores: null });
    }
    if (!settings.semanticSearchEnabled && searchMode === 'semantic') {
      searchMode = resolveDefaultSearchMode(settings);
    } else if (previous.defaultSearchMode !== settings.defaultSearchMode && !query.value.trim()) {
      searchMode = resolveDefaultSearchMode(settings);
    } else if (!previous.semanticSearchEnabled && settings.semanticSearchEnabled && settings.defaultSearchMode === 'semantic' && !query.value.trim()) {
      searchMode = 'semantic';
    }
    if ((!previous.autoScrollEnabled && settings.autoScrollEnabled)
      || previous.autoScrollWpm !== settings.autoScrollWpm
      || previous.autoScrollDurationMs !== settings.autoScrollDurationMs) {
      if (!previous.autoScrollEnabled && settings.autoScrollEnabled) autoScrollUserPaused = false;
      autoScrollPausedUntil = 0;
    }
    if (previous.defaultViewMode !== settings.defaultViewMode) {
      viewer.setViewMode(settings.defaultViewMode);
      syncPreferredSortToTab();
    }
    if (previous.autoRefreshEnabled !== settings.autoRefreshEnabled
      || previous.autoRefreshMinNew !== settings.autoRefreshMinNew
      || previous.autoRefreshMinutes !== settings.autoRefreshMinutes) {
      if (state?.entry && !state.entry.streaming) startCountPolling(state, false);
    }
    updateFeedToolsUi();
    applySearchNow();
    closeSettings();
  } catch (error) { settingsError(error.message); }
}

function settingsError(text) {
  byId('settings-error').textContent = text;
  byId('settings-error').hidden = false;
}

// ------------------------------------------------------------------ settings tabs and LLM profiles
function setSettingsTab(name) {
  settingsTab = name === 'llm' ? 'llm' : name === 'search' ? 'search' : 'general';
  const llmActive = settingsTab === 'llm';
  const searchActive = settingsTab === 'search';
  if (!llmActive) {
    clearLlmKeyReveal();
    closeModelMenu();
  }
  for (const [tab, panel, active] of [
    [byId('settings-tab-general'), byId('settings-general'), settingsTab === 'general'],
    [byId('settings-tab-search'), byId('settings-search'), searchActive],
    [byId('settings-tab-llm'), byId('settings-llm'), llmActive],
  ]) {
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    panel.hidden = !active;
  }
  if (llmActive) renderLlmSettings();
  if (searchActive) {
    renderSavedPresets();
    refreshEmbeddingCacheInfo();
  }
  const body = dialog.querySelector('.settings-body');
  if (body) body.scrollTop = 0;
}

function profileOptionLabel(profile) {
  const spec = PROVIDERS[profile.provider] || { label: profile.provider };
  return (profile.label || '').trim() || (profile.model || '').trim() || spec.label;
}

function renderProfileNameControl() {
  const select = byId('llm-profile-select');
  const input = byId('llm-label');
  const btn = byId('llm-rename-btn');
  const icon = byId('llm-rename-icon');
  const lbl = byId('llm-profile-label');
  const editingText = !llmEditingId || llmRenaming;
  select.hidden = editingText;
  input.hidden = !editingText;
  lbl.htmlFor = editingText ? 'llm-label' : 'llm-profile-select';
  if (!llmEditingId) {
    btn.hidden = llm.profiles.length === 0;
    btn.title = 'Back to saved profiles';
    btn.setAttribute('aria-label', 'Back to saved profiles');
    icon.setAttribute('d', 'm6 9 6 6 6-6');
  } else if (llmRenaming) {
    btn.hidden = false;
    btn.title = 'Done renaming';
    btn.setAttribute('aria-label', 'Done renaming');
    icon.setAttribute('d', 'M20 6 9 17l-5-5');
  } else {
    btn.hidden = false;
    btn.title = 'Rename profile';
    btn.setAttribute('aria-label', 'Rename profile');
    icon.setAttribute('d', 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z');
  }
}

function setDynamicInfoTip(btnId, tipId, text) {
  const btn = byId(btnId);
  const tip = byId(tipId);
  const clean = String(text || '').trim();
  if (tip) tip.textContent = clean;
  if (btn) btn.hidden = !clean;
}

function normalizedSystemPromptInput(raw) {
  const clean = normalizeSystemPrompt(raw);
  if (!clean || clean === YTCT.AI_SYSTEM_PROMPT) return '';
  return clean;
}

function syncSystemPromptResetBtn() {
  const input = byId('llm-system-prompt');
  const btn = byId('llm-system-prompt-reset');
  if (!input || !btn) return;
  btn.disabled = normalizedSystemPromptInput(input.value) === '';
}

function syncSystemPromptScopeLabel() {
  const override = !!byId('llm-system-prompt-override')?.checked;
  const label = byId('llm-system-prompt-label');
  if (label) label.textContent = override ? 'Profile instructions' : 'Global instructions';
}

function formDirtyKey(values) {
  return JSON.stringify({
    label: values.label,
    provider: values.provider,
    endpoint: values.endpoint,
    model: values.model,
    thinking: values.thinking,
    contextWindow: values.contextWindow,
    idleUnloadSeconds: values.idleUnloadSeconds,
    allowWebSearch: values.allowWebSearch,
    systemPromptOverride: values.systemPromptOverride,
    profileSystemPrompt: values.profileSystemPrompt,
    globalSystemPrompt: values.globalSystemPrompt,
    pricingMode: values.pricingMode,
    pricing: values.pricing,
  });
}

function setLlmDirty(dirty) {
  llmDirty = !!dirty;
  byId('llm-save')?.classList.toggle('primary', llmDirty);
}

function syncLlmDirty() {
  const values = readLlmForm();
  const promptChanged = values.globalSystemPrompt !== (llm.systemPrompt || '')
    || values.systemPromptOverride;
  if (!llmEditingId) {
    setLlmDirty(!!(values.model || values.endpoint || values.label || values.key.trim() || promptChanged));
    return;
  }
  const changed = llmKeyClear || !!values.key.trim() || formDirtyKey(values) !== llmSavedSnapshot;
  setLlmDirty(changed);
}

function syncDefaultProfileLabel(model) {
  const labelInput = byId('llm-label');
  const cleanModel = String(model || '').trim();
  labelInput.placeholder = cleanModel || 'Model name';
  if (!llmLabelCustom) {
    labelInput.value = cleanModel;
    if (llmEditingId && !llmRenaming) fillLlmSelect();
  }
}

function fillLlmSelect() {
  const select = byId('llm-profile-select');
  const options = [new Option('New profile…', '')];
  const pendingLabel = llmEditingId && llmDirty ? byId('llm-label').value.trim() : '';
  for (const profile of [...llm.profiles].sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
    const text = profile.id === llmEditingId && pendingLabel ? pendingLabel : profileOptionLabel(profile);
    options.push(new Option(text, profile.id));
  }
  select.replaceChildren(...options);
  select.value = llmEditingId || '';
  byId('llm-delete').disabled = !llmEditingId;
  renderProfileNameControl();
}

function populateProviderSelect() {
  const select = byId('llm-provider');
  const current = select.value;
  const groups = [];
  for (const group of PROVIDER_GROUPS) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = group.label;
    for (const id of group.ids) {
      const spec = PROVIDERS[id];
      if (spec) optgroup.append(new Option(spec.label, id));
    }
    if (optgroup.children.length) groups.push(optgroup);
  }
  select.replaceChildren(...groups);
  if (PROVIDERS[current]) select.value = current;
}

function availableModelsFor(provider = byId('llm-provider').value) {
  const loaded = llmModelsByProvider.get(provider) || [];
  if (loaded.length) return loaded;
  return [...(providerSpec(provider).models || [])];
}

function positionModelMenuFallback() {
  const menu = byId('llm-model-menu');
  const anchor = byId('llm-model')?.closest('.model-combo');
  if (!menu || !anchor) return;
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area', 'block-end')) {
    return;
  }
  const rect = anchor.getBoundingClientRect();
  const margin = 12;
  const gap = 4;
  menu.style.position = 'fixed';
  menu.style.margin = '0';
  menu.style.inset = 'auto';
  const width = Math.min(360, Math.max(rect.width, Math.min(window.innerWidth - margin * 2, rect.width + 80)));
  menu.style.width = Math.round(width) + 'px';
  const spaceBelow = window.innerHeight - rect.bottom - margin - gap;
  const spaceAbove = rect.top - margin - gap;
  const height = Math.min(240, menu.scrollHeight || 200);
  const placeBelow = spaceBelow >= Math.min(height, 140) || spaceBelow >= spaceAbove;
  const top = placeBelow
    ? rect.bottom + gap
    : Math.max(margin, rect.top - Math.min(height, spaceAbove) - gap);
  const left = Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left));
  menu.style.top = Math.round(top) + 'px';
  menu.style.left = Math.round(left) + 'px';
}

function syncModelActiveOption() {
  const menu = byId('llm-model-menu');
  const input = byId('llm-model');
  if (!menu || !input) return;
  const options = menu.querySelectorAll('.model-combo-opt');
  options.forEach((opt, idx) => {
    opt.classList.toggle('is-active', idx === llmModelActiveIdx);
  });
  if (llmModelActiveIdx >= 0 && options[llmModelActiveIdx]) {
    const active = options[llmModelActiveIdx];
    input.setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView?.({ block: 'nearest' });
  } else {
    input.removeAttribute('aria-activedescendant');
  }
}

function renderModelMenu(provider = byId('llm-provider').value) {
  const menu = byId('llm-model-menu');
  const input = byId('llm-model');
  const toggle = byId('llm-model-toggle');
  if (!menu || !input) return [];
  const models = availableModelsFor(provider);
  if (toggle) toggle.disabled = models.length === 0;
  const current = input.value.trim();
  const ranked = rankModelChoices(models, current);
  llmModelRanked = ranked;
  if (!ranked.length) {
    menu.replaceChildren();
    closeModelMenu();
    return ranked;
  }
  const matchedCount = current ? ranked.filter((item) => item.matched).length : 0;
  const showDivider = current && matchedCount > 0 && matchedCount < ranked.length;
  const frag = document.createDocumentFragment();
  ranked.forEach((item, idx) => {
    if (showDivider && idx === matchedCount) {
      const divider = document.createElement('div');
      divider.className = 'model-combo-divider';
      divider.setAttribute('role', 'presentation');
      divider.textContent = 'Other models';
      frag.append(divider);
    }
    const opt = document.createElement('div');
    opt.id = 'llm-model-opt-' + idx;
    opt.className = 'model-combo-opt';
    opt.setAttribute('role', 'option');
    opt.dataset.modelId = item.id;
    opt.setAttribute('aria-selected', String(item.id === current));
    opt.textContent = item.id;
    frag.append(opt);
  });
  menu.replaceChildren(frag);
  if (llmModelActiveIdx >= ranked.length) llmModelActiveIdx = ranked.length - 1;
  syncModelActiveOption();
  if (llmModelMenuOpen) positionModelMenuFallback();
  return ranked;
}

function openModelMenu(provider = byId('llm-provider').value) {
  const menu = byId('llm-model-menu');
  const input = byId('llm-model');
  const toggle = byId('llm-model-toggle');
  if (!menu || !input) return;
  const ranked = renderModelMenu(provider);
  if (!ranked.length) return;
  if (!llmModelMenuOpen) {
    llmModelMenuOpen = true;
    try {
      if (!menu.matches(':popover-open')) menu.showPopover();
    } catch {}
    input.setAttribute('aria-expanded', 'true');
    toggle?.setAttribute('aria-expanded', 'true');
  }
  positionModelMenuFallback();
  menu.scrollTop = 0;
}

function closeModelMenu() {
  const menu = byId('llm-model-menu');
  const input = byId('llm-model');
  const toggle = byId('llm-model-toggle');
  llmModelMenuOpen = false;
  llmModelActiveIdx = -1;
  input?.setAttribute('aria-expanded', 'false');
  input?.removeAttribute('aria-activedescendant');
  toggle?.setAttribute('aria-expanded', 'false');
  if (menu) {
    try {
      if (menu.matches(':popover-open')) menu.hidePopover();
    } catch {}
  }
}

function selectModelChoice(id) {
  const input = byId('llm-model');
  if (!input || !id) return;
  input.value = id;
  closeModelMenu();
  syncDefaultProfileLabel(id);
  renderSpendUi();
  clearTimeout(llmModelDebounce);
  refreshModelCapabilities({ queryApi: true });
  refreshPricingForForm({ force: true });
  syncLlmDirty();
  input.focus();
}

function updateModelDatalist(provider = byId('llm-provider').value) {
  renderModelMenu(provider);
}

const THINKING_LABELS = {
  default: 'Default (model setting)',
  off: 'Off',
  on: 'On',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

function storeModelMeta(provider, modelMeta) {
  if (!provider || !modelMeta || typeof modelMeta !== 'object') return;
  let map = llmModelMetaByProvider.get(provider);
  if (!map) {
    map = new Map();
    llmModelMetaByProvider.set(provider, map);
  }
  for (const [id, meta] of Object.entries(modelMeta)) {
    if (id && meta) map.set(id, meta);
  }
}

function cachedModelMeta(provider, modelId) {
  const map = llmModelMetaByProvider.get(provider);
  if (!map || !modelId) return null;
  return map.get(modelId) || map.get(modelId + ':latest') || null;
}

function nearestStepIndex(steps, value) {
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < steps.length; i++) {
    const diff = Math.abs(steps[i] - value);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
}

function renderThinkingControls(caps, preferredValue = null) {
  const select = byId('llm-thinking');
  const previous = preferredValue ?? select.value ?? 'default';
  const thinking = caps?.thinking || { supported: null, levels: ['default', 'off', 'low', 'medium', 'high'] };
  const levels = thinking.levels?.length ? thinking.levels : ['default'];
  select.replaceChildren(...levels.map((level) => new Option(THINKING_LABELS[level] || level, level)));
  select.value = levels.includes(previous) ? previous : 'default';
  select.disabled = thinking.supported === false || levels.length <= 1;
  if (thinking.supported === false) {
    setDynamicInfoTip('info-llm-thinking', 'tip-llm-thinking', 'This model does not support configurable thinking.');
  } else if (thinking.supported === true && levels.length <= 1) {
    setDynamicInfoTip('info-llm-thinking', 'tip-llm-thinking', 'Thinking is controlled automatically by this model.');
  } else {
    setDynamicInfoTip('info-llm-thinking', 'tip-llm-thinking', 'Controls reasoning effort when supported by the selected model.');
  }
}

function renderContextControls(provider, caps, preferredValue = null) {
  const autoBox = byId('llm-context-auto');
  const manualBox = byId('llm-context-manual');
  const slider = byId('llm-context-slider');
  const input = byId('llm-context');
  const ticks = byId('llm-context-ticks');
  const hint = byId('llm-context-hint');
  const maxCtx = caps?.contextLength || 0;
  const maxOut = caps?.maxOutputTokens || 0;
  if (isCloudManagedProvider(provider)) {
    manualBox.hidden = true;
    autoBox.hidden = false;
    const parts = [];
    if (maxCtx) parts.push('Context: ' + formatContextLabel(maxCtx));
    if (maxOut) parts.push('Max output: ' + formatContextLabel(maxOut));
    autoBox.textContent = parts.length ? parts.join(' · ') : 'Context: Auto';
    return;
  }
  autoBox.hidden = true;
  manualBox.hidden = false;
  const sliderTop = maxCtx || 1048576;
  llmCurrentSteps = contextSteps(sliderTop, 7);
  const maxBound = maxCtx || 2097152;
  const raw = preferredValue ?? Number(input.value) ?? 32768;
  const clamped = Math.max(1024, Math.min(maxBound, Math.floor(Number(raw) || 32768)));
  input.min = '1024';
  input.max = String(maxBound);
  input.value = String(clamped);
  slider.min = '0';
  slider.max = String(Math.max(0, llmCurrentSteps.length - 1));
  slider.disabled = llmCurrentSteps.length <= 1;
  slider.value = String(nearestStepIndex(llmCurrentSteps, clamped));
  const count = llmCurrentSteps.length;
  ticks.replaceChildren(...llmCurrentSteps.map((step, index) => {
    const span = document.createElement('span');
    span.textContent = formatContextLabel(step);
    span.title = step.toLocaleString() + ' tokens';
    span.style.left = (count > 1 ? (index / (count - 1)) * 100 : 50) + '%';
    span.addEventListener('click', () => {
      slider.value = String(index);
      input.value = String(step);
      syncLlmDirty();
    });
    return span;
  }));
  const parts = [];
  if (maxCtx) parts.push('Context: ' + formatContextLabel(maxCtx));
  if (maxOut) parts.push('Max output: ' + formatContextLabel(maxOut));
  hint.textContent = parts.join(' · ');
  hint.hidden = !hint.textContent;
}

function renderSpendUi(provider = byId('llm-provider').value || 'cloud') {
  const spec = providerSpec(provider);
  const box = byId('llm-spend-box');
  if (!box) return;
  box.hidden = spec.local;
  if (spec.local) return;
  const model = byId('llm-model').value.trim();
  const key = spendRecordKey({ id: llmEditingId || '', provider, model });
  const current = Object.hasOwn(llmSpend, key) ? llmSpend[key] : null;
  const curEl = byId('llm-spend-current');
  curEl.replaceChildren();
  const addRow = (label, value) => {
    const row = document.createElement('div');
    const k = document.createElement('span'); k.textContent = label;
    const v = document.createElement('strong'); v.textContent = value;
    row.append(k, v);
    curEl.append(row);
  };
  const curTotal = Number(current?.totalCost) || 0;
  const curPrompts = Math.floor(Number(current?.promptCount) || 0);
  addRow('This model', formatMoney(curTotal));
  addRow('Prompts', curPrompts.toLocaleString());
  if (current?.inputTokens > 0 && current?.cachedTokens > 0) {
    addRow('Avg cache hit', Math.round((current.cachedTokens / current.inputTokens) * 100) + '%');
  }
  byId('llm-spend-reset').disabled = !current || curTotal <= 0;

  const allEntries = Object.entries(llmSpend)
    .filter(([, rec]) => Number(rec?.totalCost) > 0)
    .sort(([, a], [, b]) => (Number(b?.totalCost) || 0) - (Number(a?.totalCost) || 0));
  const wrap = byId('llm-spend-all-wrap');
  const list = byId('llm-spend-all-list');
  list.replaceChildren();
  if (!allEntries.length || (allEntries.length === 1 && allEntries[0][0] === key)) {
    wrap.hidden = true;
    wrap.open = false;
  } else {
    wrap.hidden = false;
    const grandTotal = allEntries.reduce((sum, [, rec]) => sum + (Number(rec.totalCost) || 0), 0);
    byId('llm-spend-all-summary').textContent = 'All models (' + allEntries.length + ') · ' + formatMoney(grandTotal);
    for (const [, rec] of allEntries) {
      const row = document.createElement('div');
      row.className = 'spend-row';
      const name = document.createElement('span');
      name.className = 'spend-row-name';
      const provLabel = PROVIDERS[rec.provider]?.label || rec.provider || '';
      const displayName = rec.label && rec.label !== rec.model
        ? rec.label + ' (' + rec.model + ')'
        : (rec.model || rec.label || 'Unknown') + (provLabel ? ' · ' + provLabel : '');
      name.textContent = displayName;
      name.title = displayName;
      const val = document.createElement('span');
      val.className = 'spend-row-val';
      const count = Math.floor(Number(rec.promptCount) || 0);
      val.textContent = formatMoney(rec.totalCost) + (count ? ' (' + count + ')' : '');
      row.append(name, val);
      list.append(row);
    }
  }
}

function renderPricingUi(provider = byId('llm-provider').value || 'cloud', info = llmPricingInfo) {
  const spec = providerSpec(provider);
  const fieldset = byId('llm-pricing');
  fieldset.hidden = spec.local;
  if (spec.local) return;
  const mode = byId('llm-pricing-mode').value === 'custom' ? 'custom' : 'auto';
  byId('llm-pricing-auto').hidden = mode === 'custom';
  byId('llm-pricing-custom').hidden = mode !== 'custom';

  const badge = byId('llm-pricing-badge');
  const summary = byId('llm-pricing-summary');
  summary.replaceChildren();
  const entry = info?.entry || null;
  if (!entry) {
    badge.textContent = info?.loading ? 'Syncing…' : (info?.error ? 'Unavailable' : 'No catalog entry');
    renderSpendUi(provider);
    return;
  }
  const sourceName = entry.source === 'openrouter' ? 'OpenRouter'
    : entry.source === 'snapshot' ? 'Snapshot'
      : 'LiteLLM';
  badge.textContent = sourceName + ' · ' + formatRefreshAge(entry.fetchedAt || info?.fetchedAt);
  const schedule = timeOfDayPricingFor({ provider, endpoint: byId('llm-endpoint').value.trim() });
  const mult = schedule?.multiplier || 1;
  for (const [label, val] of [
    ['Input', formatRatePerMillion(entry.inputPerToken * mult)],
    ['Output', formatRatePerMillion(entry.outputPerToken * mult)],
    ['Cache hit', formatRatePerMillion(entry.cacheReadPerToken * mult)],
    ['Web search', formatRatePerThousand(entry.webSearchPerQuery)],
    ...(schedule ? [['Rate window', schedule.label]] : []),
  ]) {
    if (!val) continue;
    const row = document.createElement('div');
    const k = document.createElement('span'); k.textContent = label;
    const v = document.createElement('strong'); v.textContent = val;
    row.append(k, v);
    summary.append(row);
  }
  if (!summary.children.length) {
    badge.textContent = sourceName + ' · no rates';
  }
  renderSpendUi(provider);
}

async function refreshPricingForForm({ force = false } = {}) {
  const provider = byId('llm-provider').value || 'cloud';
  const model = byId('llm-model').value.trim();
  const spec = providerSpec(provider);
  if (spec.local || !model) {
    llmPricingInfo = null;
    renderPricingUi(provider, null);
    return null;
  }
  const seq = ++llmPricingSeq;
  renderPricingUi(provider, { loading: true });
  try {
    const info = await worker('pricing-lookup', {
      provider,
      model,
      force,
      maxAgeMs: PRICING_TTL_MS,
    });
    if (seq !== llmPricingSeq || byId('llm-provider').value !== provider || byId('llm-model').value.trim() !== model) return null;
    llmPricingInfo = info;
    if (info?.entry) {
      const mergedCaps = {
        ...llmCurrentCaps,
        contextLength: llmCurrentCaps?.contextLength || info.entry.maxInputTokens || 0,
        maxOutputTokens: Math.max(Number(llmCurrentCaps?.maxOutputTokens) || 0, Number(info.entry.maxOutputTokens) || 0),
      };
      llmCurrentCaps = mergedCaps;
      renderContextControls(provider, mergedCaps);
    }
    renderPricingUi(provider, info);
    return info;
  } catch (error) {
    if (seq === llmPricingSeq) {
      llmPricingInfo = { entry: null, error: error.message };
      renderPricingUi(provider, llmPricingInfo);
    }
    return null;
  }
}

function renderToolsUi(provider = byId('llm-provider').value || 'cloud') {
  const spec = providerSpec(provider);
  const section = byId('llm-tools-section');
  const box = byId('llm-allow-web-search');
  section.hidden = spec.local;
  if (spec.local) return;
  box.disabled = !spec.webSearchCapable;
  if (!spec.webSearchCapable) {
    box.checked = false;
    setDynamicInfoTip('info-llm-tools', 'tip-llm-tools', 'Not supported by this provider.');
  } else if (provider === 'perplexity') {
    setDynamicInfoTip('info-llm-tools', 'tip-llm-tools', 'Off sends disable_search: true.');
  } else if (provider === 'deepseek') {
    setDynamicInfoTip('info-llm-tools', 'tip-llm-tools', 'Declares DeepSeek web search & URL reader tools when enabled.');
  } else if (provider === 'meta') {
    setDynamicInfoTip('info-llm-tools', 'tip-llm-tools', 'Routes requests through Meta’s Responses API with built-in web search when enabled.');
  } else {
    setDynamicInfoTip('info-llm-tools', 'tip-llm-tools', 'Allows supported providers to invoke built-in web search tools when answering.');
  }
}

async function refreshModelCapabilities({ queryApi = true, preferredContext = null, preferredThinking = null, fallbackCaps = null } = {}) {
  const provider = byId('llm-provider').value || 'cloud';
  const model = byId('llm-model').value.trim();
  const endpoint = byId('llm-endpoint').value.trim();
  const cached = cachedModelMeta(provider, model);
  const resolved = resolveModelCapabilities(provider, model, cached || fallbackCaps);
  llmCurrentCaps = resolved;
  renderThinkingControls(resolved, preferredThinking);
  renderContextControls(provider, resolved, preferredContext);
  if (!queryApi || !model || !endpoint) return;
  const needsDetail = provider === 'ollama' || provider === 'gemini' || provider === 'llamacpp' || provider === 'lmstudio';
  if (!needsDetail) return;
  const seq = ++llmCapSeq;
  if (!await hasHostAccess(endpoint)) return;
  if (seq !== llmCapSeq) return;
  try {
    const values = readLlmForm();
    const result = await worker('llm-model-info', testPayload(values));
    if (seq !== llmCapSeq || byId('llm-provider').value !== provider || byId('llm-model').value.trim() !== model) return;
    if (result?.capabilities) {
      storeModelMeta(provider, { [model]: result.capabilities });
      llmCurrentCaps = result.capabilities;
      renderThinkingControls(result.capabilities);
      renderContextControls(provider, result.capabilities);
    }
  } catch {
    // Keep resolved fallback capabilities if the optional detail query fails.
  }
}

async function autoPopulateLocalModels(provider = byId('llm-provider').value) {
  const spec = providerSpec(provider);
  if (!spec.local) return;
  const endpoint = byId('llm-endpoint').value.trim() || spec.defaultEndpoint;
  if (!endpoint) return;
  const seq = ++llmLocalFetchSeq;
  if (!await hasHostAccess(endpoint)) return;
  if (seq !== llmLocalFetchSeq || byId('llm-provider').value !== provider) return;
  const values = readLlmForm();
  const saved = llmEditingId ? llm.profiles.find((row) => row.id === llmEditingId) : null;
  const hasKey = !!values.key.trim() || (!!saved?.hasKey && !llmKeyClear && !llmProviderChanged);
  if (spec.keyRequired && !hasKey) return;
  setModelStatus('Loading local models…');
  try {
    const result = await worker('llm-models', testPayload(values));
    if (seq !== llmLocalFetchSeq || byId('llm-provider').value !== provider) return;
    const models = applyModels(result.models, result.provider || provider, result.modelMeta);
    const modelInput = byId('llm-model');
    if (!modelInput.value.trim() && models.length) {
      modelInput.value = models[0];
      syncDefaultProfileLabel(models[0]);
      syncLlmDirty();
    }
    if (!noteModelChoice(models)) {
      setModelStatus(models.length
        ? 'Found ' + models.length + ' local model' + (models.length === 1 ? '' : 's') + '.'
        : 'No local models reported yet.');
    }
    await refreshModelCapabilities({ queryApi: true });
  } catch {
    if (seq === llmLocalFetchSeq && byId('llm-provider').value === provider) setModelStatus('');
  }
}

function applyModels(models, provider, modelMeta = null) {
  if (modelMeta) storeModelMeta(provider, modelMeta);
  const list = [...new Set((models || []).filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
  if (list.length) llmModelsByProvider.set(provider, list);
  updateModelDatalist();
  return list;
}

function noteModelChoice(models) {
  const chosen = byId('llm-model').value.trim();
  if (!models?.length || !chosen || models.includes(chosen)) return false;
  setModelStatus('Connected · ' + models.length + ' models. “' + chosen + '” is not in the provider’s list; select one.', true);
  return true;
}

function setModelStatus(text, error = false) {
  const box = byId('llm-model-status');
  box.textContent = text || '';
  box.classList.toggle('error', !!error);
}

function hideGrant() {
  llmGrantOrigin = '';
  byId('llm-grant').hidden = true;
}

function showGrant(origin) {
  if (!origin) return;
  llmGrantOrigin = origin;
  byId('llm-grant-text').textContent = 'The browser needs one-time network access to ' + origin
    + ' for this endpoint. This grants access to that host only.';
  byId('llm-grant').hidden = false;
}

async function hasHostAccess(endpoint) {
  const pattern = originPattern({ endpoint });
  if (!pattern) return false;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

async function ensureFormHost(endpoint) {
  if (!endpoint) {
    setLlmStatus('Enter a base URL first.', true);
    return false;
  }
  let url;
  try {
    url = endpointUrl(endpoint);
  } catch (error) {
    setLlmStatus(error.message, true);
    return false;
  }
  if (await hasHostAccess(endpoint)) {
    hideGrant();
    return true;
  }
  showGrant(url.origin);
  setLlmStatus('Network access is needed for ' + url.origin + '. Use “Grant network access”, then test again.', true);
  return false;
}

function updateLlmProviderUi() {
  const provider = byId('llm-provider').value || 'cloud';
  const spec = providerSpec(provider);
  const endpoint = byId('llm-endpoint');
  endpoint.readOnly = provider === 'ollama';
  endpoint.placeholder = spec.defaultEndpoint || 'https://api.example.com/v1';
  byId('llm-model').placeholder = spec.defaultModel || 'model-id';
  renderToolsUi(provider);
  renderPricingUi(provider, llmPricingInfo);
  const idleWrap = byId('llm-idle-wrap');
  if (idleWrap) idleWrap.hidden = !spec.local;
  byId('llm-key').placeholder = spec.keyRequired ? 'API key' : 'Optional API key';
  if (provider === 'ollama') endpoint.value = spec.defaultEndpoint;
  setDynamicInfoTip('info-llm-provider', 'tip-llm-provider', spec.help || '');
  setDynamicInfoTip(
    'info-llm-endpoint',
    'tip-llm-endpoint',
    spec.defaultEndpoint ? 'Default endpoint for ' + spec.label + ': ' + spec.defaultEndpoint : '',
  );
  const signup = byId('llm-signup');
  if (spec.signupUrl) {
    signup.href = spec.signupUrl;
    signup.textContent = 'Get an API key for ' + spec.label;
    signup.hidden = false;
  } else {
    signup.removeAttribute('href');
    signup.hidden = true;
  }
  updateModelDatalist(provider);
}

function fillLlmForm(profile, isNew = false) {
  const draft = profile || defaultProfile('cloud');
  const provider = PROVIDERS[draft.provider] ? draft.provider : 'cloud';
  const spec = providerSpec(provider);
  const modelVal = draft.model || '';
  llmRenaming = false;
  llmLabelCustom = !isNew && !!draft.label && draft.label !== modelVal && draft.label !== spec.label;
  byId('llm-form-title').textContent = isNew ? 'New profile' : 'Profile details';
  byId('llm-label').value = isNew ? modelVal : (draft.label || modelVal || '');
  byId('llm-label').placeholder = modelVal || 'Model name';
  renderProfileNameControl();
  byId('llm-provider').value = provider;
  byId('llm-endpoint').value = draft.endpoint || spec.defaultEndpoint;
  byId('llm-model').value = modelVal;
  const idleSelect = byId('llm-idle-unload');
  const idleCustom = byId('llm-idle-custom');
  if (idleSelect) {
    const idleNum = spec.local
      ? normalizeIdleUnloadSeconds(draft.idleUnloadSeconds, true)
      : DEFAULT_LOCAL_IDLE_SECONDS;
    const idleVal = String(idleNum);
    const hasPreset = [...idleSelect.options].some((opt) => opt.value === idleVal && opt.value !== 'custom');
    if (hasPreset) {
      idleSelect.value = idleVal;
      if (idleCustom) {
        idleCustom.hidden = true;
        idleCustom.value = String(idleNum > 0 ? idleNum : DEFAULT_LOCAL_IDLE_SECONDS);
      }
    } else {
      idleSelect.value = 'custom';
      if (idleCustom) {
        idleCustom.hidden = false;
        idleCustom.value = String(Math.max(1, Math.min(MAX_LOCAL_IDLE_SECONDS, idleNum)));
      }
    }
  }
  byId('llm-allow-web-search').checked = !!draft.allowWebSearch;
  llmGlobalPromptDraft = llm.systemPrompt || '';
  const hasOverride = !isNew && draft.systemPromptOverride === true;
  llmProfilePromptDraft = hasOverride ? (draft.systemPrompt || '') : llmGlobalPromptDraft;
  llmProfilePromptTouched = hasOverride;
  const overrideEl = byId('llm-system-prompt-override');
  if (overrideEl) overrideEl.checked = hasOverride;
  syncSystemPromptScopeLabel();
  const promptEl = byId('llm-system-prompt');
  if (promptEl) promptEl.value = (hasOverride ? llmProfilePromptDraft : llmGlobalPromptDraft) || YTCT.AI_SYSTEM_PROMPT;
  syncSystemPromptResetBtn();
  closeModelMenu();
  byId('llm-pricing-mode').value = draft.pricingMode === 'custom' ? 'custom' : 'auto';
  byId('llm-input-price').value = draft.pricing?.input ?? 0;
  byId('llm-output-price').value = draft.pricing?.output ?? 0;
  byId('llm-cache-read-price').value = draft.pricing?.cacheRead ?? 0;
  byId('llm-web-search-price').value = draft.pricing?.webSearch ?? 0;
  byId('llm-key').value = '';
  llmKeyClear = false;
  llmProviderChanged = false;
  const sameGrantOrigin = llmGrantOrigin
    && providerOrigin({ endpoint: draft.endpoint || spec.defaultEndpoint }) === llmGrantOrigin;
  if (!sameGrantOrigin) hideGrant();
  clearLlmKeyReveal();
  setModelStatus('');
  const saved = !isNew && !!draft.hasKey;
  byId('llm-key-mask').textContent = saved ? 'Saved key ' + maskKey(draft.keyHint) : 'No saved key';
  byId('llm-reveal').disabled = !saved;
  byId('llm-copy').disabled = !saved;
  byId('llm-clear-key').disabled = !saved;
  llmPricingInfo = null;
  updateLlmProviderUi();
  if (saved) byId('llm-key').placeholder = 'Leave blank to keep ' + maskKey(draft.keyHint);
  refreshModelCapabilities({
    queryApi: !isNew || spec.local,
    preferredContext: draft.contextWindow || 32768,
    preferredThinking: draft.thinking || 'default',
    fallbackCaps: {
      contextLength: draft.maxContext || 0,
      maxOutputTokens: draft.maxOutputTokens || 0,
      thinking: draft.thinkingCapabilities || null,
    },
  });
  if (!spec.local && modelVal.trim()) {
    refreshPricingForForm({ force: false });
  }
  const endpoint = byId('llm-endpoint').value;
  if (endpoint && (!isNew || spec.local)) {
    hasHostAccess(endpoint).then((allowed) => {
      if (byId('llm-provider').value !== provider || byId('llm-endpoint').value !== endpoint) return;
      if (!allowed) {
        if (isNew || llmEditingId === draft.id) showGrant(providerOrigin({ endpoint }));
      } else if (spec.local) {
        autoPopulateLocalModels(provider);
      }
    });
  }
  llmSavedSnapshot = isNew ? '' : formDirtyKey(readLlmForm());
  if (isNew) syncLlmDirty();
  else setLlmDirty(false);
}

function renderLlmSettings() {
  fillLlmSelect();
  if (llmDirty) return;
  const profile = llmEditingId ? llm.profiles.find((row) => row.id === llmEditingId) : null;
  if (profile) {
    fillLlmForm(profile);
    return;
  }
  if (llmEditingId === null) {
    llmNewDraft ||= defaultProfile('cloud');
    llmNewDraft.label = '';
    fillLlmForm(llmNewDraft, true);
  }
}

function newLlmProfile() {
  llmEditingId = null;
  llmNewDraft = defaultProfile('cloud');
  llmNewDraft.label = '';
  llmKeyClear = false;
  llmProviderChanged = false;
  fillLlmForm(llmNewDraft, true);
  fillLlmSelect();
  setLlmStatus('New profile. Pick a provider, enter its details, then save or test.');
}

async function activateLlmProfileById(id) {
  try {
    setLlmStatus('Switching profile…');
    const result = await worker('llm-activate', { id });
    setLlmConfig(result.config);
    llmEditingId = result.profileId;
    llmNewDraft = null;
    setLlmDirty(false);
    llmKeyClear = false;
    llmProviderChanged = false;
    applyAssistantName();
    fillLlmSelect();
    const profile = llm.profiles.find((row) => row.id === result.profileId);
    if (profile) {
      fillLlmForm(profile);
      // Connecting a newly activated model: force-refresh pricing regardless of stored age.
      if (!providerSpec(profile.provider).local) refreshPricingForForm({ force: true });
    }
    clearTelemetry();
    setLlmStatus('Using ' + (profile?.label || 'saved profile') + '.');
    if (leaseRequested && !job && leasedDestination !== destinationOf(activeLlm())) release();
  } catch (error) {
    setLlmStatus(error.message, true);
    fillLlmSelect();
  }
}

function applyProviderChange() {
  clearLlmKeyReveal();
  closeModelMenu();
  const provider = byId('llm-provider').value || 'cloud';
  const spec = providerSpec(provider);
  const saved = llmEditingId ? llm.profiles.find((row) => row.id === llmEditingId) : null;
  llmProviderChanged = !!saved && saved.provider !== provider;
  byId('llm-endpoint').value = spec.defaultEndpoint;
  byId('llm-model').value = spec.defaultModel;
  byId('llm-key').value = '';
  if (llmProviderChanged) {
    llmKeyClear = true;
    byId('llm-key-mask').textContent = 'Enter a key for ' + spec.label + '; the previous key is removed on save';
    byId('llm-key').placeholder = 'API key for ' + spec.label;
    byId('llm-reveal').disabled = true;
    byId('llm-copy').disabled = true;
    byId('llm-clear-key').disabled = true;
  } else if (saved) {
    llmKeyClear = false;
    byId('llm-key-mask').textContent = saved.hasKey ? 'Saved key ' + maskKey(saved.keyHint) : 'No saved key';
    byId('llm-key').placeholder = saved.hasKey ? 'Leave blank to keep ' + maskKey(saved.keyHint) : 'API key';
    byId('llm-reveal').disabled = !saved.hasKey;
    byId('llm-copy').disabled = !saved.hasKey;
    byId('llm-clear-key').disabled = !saved.hasKey;
  } else {
    llmKeyClear = false;
    byId('llm-key-mask').textContent = 'No saved key';
    byId('llm-key').placeholder = spec.keyRequired ? 'API key' : 'Optional API key';
    byId('llm-reveal').disabled = true;
    byId('llm-copy').disabled = true;
    byId('llm-clear-key').disabled = true;
  }
  syncDefaultProfileLabel(spec.defaultModel);
  updateLlmProviderUi();
  setModelStatus('');
  hideGrant();
  refreshModelCapabilities({ queryApi: false, preferredContext: 32768, preferredThinking: 'default' });
  if (spec.local && spec.defaultEndpoint) {
    hasHostAccess(spec.defaultEndpoint).then((allowed) => {
      if (byId('llm-provider').value !== provider) return;
      if (allowed) autoPopulateLocalModels(provider);
      else showGrant(providerOrigin({ endpoint: spec.defaultEndpoint }));
    });
  } else if (spec.defaultEndpoint && byId('llm-model').value.trim()) {
    refreshModelCapabilities({ queryApi: true });
    refreshPricingForForm({ force: false });
  }
  syncLlmDirty();
}

function draftProfileForTest(values) {
  const spec = providerSpec(values.provider);
  const model = values.model || spec.defaultModel;
  return {
    id: llmEditingId || undefined,
    label: values.label || model || spec.label,
    provider: values.provider,
    endpoint: values.endpoint,
    model,
    thinking: values.thinking,
    contextWindow: values.contextWindow,
    maxContext: values.maxContext,
    maxOutputTokens: values.maxOutputTokens,
    thinkingCapabilities: values.thinkingCapabilities,
    idleUnloadSeconds: values.idleUnloadSeconds,
    allowWebSearch: values.allowWebSearch,
    pricingMode: values.pricingMode,
    pricing: values.pricing,
  };
}

function testPayload(values) {
  return {
    profile: draftProfileForTest(values),
    key: values.key.trim() || undefined,
    profileId: llmEditingId && !llmKeyClear && !llmProviderChanged ? llmEditingId : undefined,
  };
}

async function loadModels() {
  if (llmTesting) return;
  const values = readLlmForm();
  if (!await ensureFormHost(values.endpoint)) return;
  const button = byId('llm-load-models');
  const old = button.textContent;
  llmTesting = true;
  button.disabled = true;
  button.textContent = 'Loading…';
  setModelStatus('Loading models…');
  try {
    const result = await worker('llm-models', testPayload(values));
    const models = applyModels(result.models, result.provider || values.provider, result.modelMeta);
    if (!byId('llm-model').value && models.length) {
      byId('llm-model').value = models[0];
      syncDefaultProfileLabel(models[0]);
      syncLlmDirty();
    }
    const warned = noteModelChoice(models);
    if (!warned) {
      setModelStatus(models.length
        ? 'Loaded ' + models.length + ' model' + (models.length === 1 ? '' : 's') + '.'
        : 'No models returned. Enter a model ID manually.');
    }
    setLlmStatus('Model list loaded from ' + providerSpec(values.provider).label + '.');
    await refreshModelCapabilities({ queryApi: true });
    if (models.length && dialog.open && settingsTab === 'llm') openModelMenu(result.provider || values.provider);
  } catch (error) {
    setModelStatus(error.message, true);
    setLlmStatus(error.message, true);
    if (/host access/i.test(error.message)) showGrant(providerOrigin({ endpoint: values.endpoint }));
  } finally {
    llmTesting = false;
    button.disabled = false;
    button.textContent = old;
  }
}

async function testConnection() {
  if (llmTesting) return;
  const values = readLlmForm();
  if (!await ensureFormHost(values.endpoint)) return;
  const spec = providerSpec(values.provider);
  const loadsLocalChat = spec.local && values.provider !== 'ollama';
  const active = activeLlm();
  const testingActiveSaved = loadsLocalChat && !!active && llmEditingId === active.id
    && destinationOf(draftProfileForTest(values)) === destinationOf(active);
  const keepLeasedInAi = testingActiveSaved && mode === 'ai' && values.idleUnloadSeconds !== IMMEDIATE_LOCAL_UNLOAD;
  const button = byId('llm-test');
  const old = button.textContent;
  llmTesting = true;
  button.disabled = true;
  button.textContent = 'Testing…';
  setLlmStatus('Testing ' + spec.label + '…');
  try {
    if (keepLeasedInAi) {
      const destination = profileDestination(active);
      leaseRequested = true;
      leasedDestination = destination;
      await worker('model-acquire', { profileId: active.id, destination }).catch(() => {});
    }
    const result = await worker('llm-test', {
      ...testPayload(values),
      unloadAfterTest: loadsLocalChat && !keepLeasedInAi,
    });
    applyModels(result.models, result.provider || values.provider, result.modelMeta);
    if (!byId('llm-model').value && result.models?.length) {
      byId('llm-model').value = result.models[0];
      syncDefaultProfileLabel(result.models[0]);
      syncLlmDirty();
    }
    setModelStatus(result.mode === 'chat'
      ? 'The selected model answered a test request.'
      : 'Ollama is reachable and lists the selected model.');
    setLlmStatus('Connected to ' + spec.label + '.');
    await refreshModelCapabilities({ queryApi: true });
    const testedProfile = draftProfileForTest({
      ...values,
      model: byId('llm-model').value.trim() || values.model,
    });
    if (!spec.local) {
      const freshPricing = await refreshPricingForForm({ force: true });
      if (freshPricing?.entry) setActivePricingEntry(testedProfile, freshPricing.entry);
    }
    if (result.telemetryProbe) {
      await saveTelemetryProbe(testedProfile, result.telemetryProbe);
    }
  } catch (error) {
    setLlmStatus(error.message, true);
    if (/host access/i.test(error.message)) showGrant(providerOrigin({ endpoint: values.endpoint }));
  } finally {
    llmTesting = false;
    button.disabled = false;
    button.textContent = old;
    if (keepLeasedInAi) {
      if (mode !== 'ai') await release();
      else if (leaseRequested) worker('model-idle').catch(() => {});
    }
  }
}

async function showSavedStatus(profile) {
  if (!await hasHostAccess(profile.endpoint)) {
    showGrant(providerOrigin(profile));
    setLlmStatus('Saved ' + profile.label + '. Grant network access for ' + providerOrigin(profile) + ' to connect.', true);
    return;
  }
  setLlmStatus('Saved ' + profile.label + '. Choose Test to check the connection.');
}

function readLlmForm() {
  const provider = byId('llm-provider').value;
  let endpoint = byId('llm-endpoint').value.trim();
  if (provider === 'ollama') endpoint = 'http://127.0.0.1:11434';
  const contextWindow = isCloudManagedProvider(provider)
    ? 0
    : Math.max(1024, Math.floor(Number(byId('llm-context').value) || 32768));
  return {
    provider,
    endpoint,
    label: byId('llm-label').value.trim(),
    model: byId('llm-model').value.trim(),
    thinking: byId('llm-thinking').value || 'default',
    contextWindow,
    maxContext: llmCurrentCaps?.contextLength || 0,
    maxOutputTokens: llmCurrentCaps?.maxOutputTokens || llmPricingInfo?.entry?.maxOutputTokens || 0,
    thinkingCapabilities: llmCurrentCaps?.thinking || undefined,
    idleUnloadSeconds: (() => {
      if (!providerSpec(provider).local) return 0;
      const selVal = byId('llm-idle-unload')?.value;
      if (selVal === 'custom') {
        const rawCustom = Math.floor(Number(byId('llm-idle-custom')?.value));
        return Number.isFinite(rawCustom) && rawCustom >= 1
          ? Math.min(MAX_LOCAL_IDLE_SECONDS, rawCustom)
          : DEFAULT_LOCAL_IDLE_SECONDS;
      }
      return normalizeIdleUnloadSeconds(selVal, true);
    })(),
    allowWebSearch: byId('llm-allow-web-search').checked === true,
    ...(() => {
      const override = !!byId('llm-system-prompt-override')?.checked;
      const currentPrompt = normalizedSystemPromptInput(byId('llm-system-prompt')?.value || '');
      return {
        systemPromptOverride: override,
        profileSystemPrompt: override ? currentPrompt : '',
        globalSystemPrompt: override ? llmGlobalPromptDraft : currentPrompt,
      };
    })(),
    pricingMode: byId('llm-pricing-mode').value === 'custom' ? 'custom' : 'auto',
    pricing: {
      input: Math.max(0, Number(byId('llm-input-price').value) || 0),
      output: Math.max(0, Number(byId('llm-output-price').value) || 0),
      cacheRead: Math.max(0, Number(byId('llm-cache-read-price').value) || 0),
      webSearch: Math.max(0, Number(byId('llm-web-search-price').value) || 0),
    },
    key: byId('llm-key').value,
  };
}

async function saveLlm() {
  const values = readLlmForm();
  const spec = providerSpec(values.provider);
  const promptOnly = !llmEditingId && !values.model && !values.endpoint && !values.key.trim()
    && !values.systemPromptOverride && values.globalSystemPrompt !== (llm.systemPrompt || '');
  if (promptOnly) {
    try {
      setLlmStatus('Saving…');
      const result = await worker('llm-save-system-prompt', { systemPrompt: values.globalSystemPrompt });
      setLlmConfig(result.config);
      llmGlobalPromptDraft = llm.systemPrompt || '';
      syncSystemPromptResetBtn();
      setLlmDirty(false);
      setLlmStatus('Saved global system prompt.');
    } catch (error) {
      setLlmStatus(error.message, true);
    }
    return;
  }
  if (!values.model) {
    setLlmStatus('Enter or load a model name.', true);
    return;
  }
  try {
    values.endpoint = canonicalEndpoint(values.endpoint);
  } catch (error) {
    setLlmStatus(error.message, true);
    return;
  }
  const previousActive = activeLlm();
  const isNewModelConnection = !previousActive
    || previousActive.provider !== values.provider
    || previousActive.model !== values.model;
  try {
    setLlmStatus('Saving…');
    // Force pricing refresh when connecting a new model (also refreshes maxOutputTokens!).
    let freshPricingEntry = null;
    if (!spec.local && isNewModelConnection) {
      const fresh = await refreshPricingForForm({ force: true });
      freshPricingEntry = fresh?.entry || null;
      if (fresh?.entry?.maxOutputTokens) {
        values.maxOutputTokens = Math.max(values.maxOutputTokens || 0, fresh.entry.maxOutputTokens);
      }
      if (fresh?.entry?.maxInputTokens && !values.maxContext) {
        values.maxContext = fresh.entry.maxInputTokens;
      }
    }
    const result = await worker('llm-save-profile', {
      profile: {
        id: llmEditingId || undefined,
        label: values.label || values.model || spec.label,
        provider: values.provider,
        endpoint: values.endpoint,
        model: values.model,
        thinking: values.thinking,
        contextWindow: values.contextWindow,
        maxContext: values.maxContext,
        maxOutputTokens: values.maxOutputTokens,
        thinkingCapabilities: values.thinkingCapabilities,
        idleUnloadSeconds: values.idleUnloadSeconds,
        allowWebSearch: values.allowWebSearch,
        systemPromptOverride: values.systemPromptOverride,
        systemPrompt: values.profileSystemPrompt,
        pricingMode: values.pricingMode,
        pricing: values.pricing,
      },
      key: values.key.trim() || undefined,
      clearKey: llmKeyClear || (llmProviderChanged && !values.key.trim()),
      assistantName: '',
      ...(!values.systemPromptOverride || values.globalSystemPrompt !== (llm.systemPrompt || '')
        ? { systemPrompt: values.globalSystemPrompt }
        : {}),
    });
    setLlmConfig(result.config);
    llmEditingId = result.profileId;
    llmNewDraft = null;
    setLlmDirty(false);
    llmKeyClear = false;
    llmProviderChanged = false;
    applyAssistantName();
    fillLlmSelect();
    const profile = llm.profiles.find((row) => row.id === result.profileId);
    if (profile) {
      fillLlmForm(profile);
      if (freshPricingEntry) setActivePricingEntry(profile, freshPricingEntry);
    }
    clearTelemetry();
    if (leaseRequested && !job && leasedDestination !== destinationOf(activeLlm())) release();
    if (!profile) {
      setLlmStatus('Saved profile.');
      return;
    }
    await showSavedStatus(profile);
  } catch (error) {
    setLlmStatus(error.message, true);
  }
}

async function deleteLlmProfile() {
  if (!llmEditingId) {
    setLlmStatus('Select a saved profile first.', true);
    return;
  }
  const profile = llm.profiles.find((row) => row.id === llmEditingId);
  if (!profile) return;
  if (!window.confirm('Delete the saved LLM profile “' + profile.label + '”?')) return;
  try {
    const result = await worker('llm-delete', { id: llmEditingId });
    setLlmConfig(result.config);
    llmEditingId = result.profileId || null;
    llmNewDraft = llmEditingId ? null : defaultProfile('cloud');
    if (llmNewDraft) llmNewDraft.label = '';
    setLlmDirty(false);
    llmKeyClear = false;
    applyAssistantName();
    fillLlmSelect();
    const active = result.profileId ? llm.profiles.find((row) => row.id === result.profileId) : null;
    if (active) fillLlmForm(active);
    else fillLlmForm(llmNewDraft, true);
    clearTelemetry();
    setLlmStatus('Deleted the profile.');
    if (leaseRequested && !job && leasedDestination !== destinationOf(activeLlm())) release();
  } catch (error) {
    setLlmStatus(error.message, true);
  }
}

function clearLlmKeyReveal() {
  clearTimeout(llmRevealTimer);
  llmRevealTimer = null;
  const value = byId('llm-key-value');
  if (!value) return;
  value.textContent = '';
  value.hidden = true;
}

async function revealLlmKey() {
  if (!llmEditingId) {
    setLlmStatus('Save the profile before revealing its key.', true);
    return;
  }
  const id = llmEditingId;
  try {
    const result = await worker('llm-reveal-key', { id });
    if (llmEditingId !== id || !dialog.open || settingsTab !== 'llm' || byId('llm-reveal').disabled) return;
    const value = byId('llm-key-value');
    value.textContent = result.key;
    value.hidden = false;
    clearTimeout(llmRevealTimer);
    llmRevealTimer = setTimeout(clearLlmKeyReveal, 30000);
    setLlmStatus('Key revealed for 30 seconds. Hide it when you are done.');
  } catch (error) {
    setLlmStatus(error.message, true);
  }
}

async function copyLlmKey() {
  if (!llmEditingId) {
    setLlmStatus('Save the profile before copying its key.', true);
    return;
  }
  const id = llmEditingId;
  try {
    const result = await worker('llm-reveal-key', { id });
    if (llmEditingId !== id || !dialog.open || settingsTab !== 'llm' || byId('llm-copy').disabled) return;
    await navigator.clipboard.writeText(result.key);
    setLlmStatus('API key copied to the clipboard.');
  } catch (error) {
    setLlmStatus(error.message, true);
  }
}

function setLlmStatus(text, error = false) {
  const box = byId('llm-status');
  box.textContent = text || '';
  box.classList.toggle('error', !!error);
}

function closeSettings() {
  for (const pop of dialog.querySelectorAll('.info-tip-pop')) {
    try { if (pop.matches(':popover-open')) pop.hidePopover(); } catch {}
  }
  closeModelMenu();
  clearLlmKeyReveal();
  hideGrant();
  byId('llm-key').value = '';
  dialog.close();
}


async function importFile(file) {
  if (!file || !state) return;
  const current = state;
  try {
    const maxBytes = YTCT.maxEntryBytesForLimitMB(settings.commentSizeLimitMB);
    if (file.size > maxBytes) throw new Error('Choose an export up to ' + Math.round(maxBytes / (1024 * 1024)) + ' MiB.');
    const text = await file.text();
    const stem = YTCT.sanitizeName(file.name.replace(/\.(md|markdown|json)$/i, ''), 180) || 'youtube-comments';
    const rawEntry = /\.json$/i.test(file.name)
      ? { stem, snapshot: JSON.parse(text.replace(/^\uFEFF/, '')) } : { stem, markdown: text };
    await receiveEntry(current, rawEntry);
    if (state === current) closeSettings();
  } catch (error) { settingsError(error.message); }
}

// ---- Ask panel height ----
const askSection = byId('ai');
const askHandle = byId('ai-resize');
const ASK_MIN = 110;
let preferredAskHeight = Math.min(window.innerHeight * 0.41, 310);
let askHeight = preferredAskHeight;
let askDrag = null;

function reservedHeightOutsideAsk() {
  let used = 68; // keep top strip of #comments reachable above Ask overlay
  for (const el of document.body.children) {
    if (el.id === 'feed-stage' || el === askSection || el.id === 'comments' || el.id === 'toast' || el.tagName === 'DIALOG' || el.tagName === 'SCRIPT' || el.hidden) continue;
    used += el.getBoundingClientRect().height;
  }
  if (telemetryDrawer && !telemetryDrawer.hidden) {
    used += telemetryDrawer.getBoundingClientRect().height;
  }
  return Math.ceil(used);
}

const askMax = () => {
  const stage = byId('feed-stage');
  const stageHeight = stage ? stage.getBoundingClientRect().height : 0;
  const telemetryH = telemetryDrawer && !telemetryDrawer.hidden
    ? telemetryDrawer.getBoundingClientRect().height
    : 0;
  if (stageHeight > 0) {
    return Math.max(ASK_MIN, Math.floor(stageHeight - telemetryH - 68));
  }
  return Math.max(ASK_MIN, window.innerHeight - reservedHeightOutsideAsk());
};

function syncOverlayInset() {
  const stage = byId('feed-stage');
  const stack = byId('ask-overlay-stack');
  if (!stage || !stack) return;
  const height = Math.max(0, Math.ceil(stack.getBoundingClientRect().height || 0));
  stage.style.setProperty('--overlay-inset', height + 'px');
}

function setAskHeight(height, persist = false, updatePreferred = true) {
  const max = askMax();
  const clamped = Math.round(Math.min(max, Math.max(ASK_MIN, Number(height) || ASK_MIN)));
  askHeight = clamped;
  if (updatePreferred) preferredAskHeight = clamped;
  askSection.style.height = askHeight + 'px';
  askHandle.setAttribute('aria-valuenow', String(askHeight));
  askHandle.setAttribute('aria-valuemax', String(Math.round(max)));
  if (persist) {
    try { localStorage.setItem('ytct-ask-height', String(preferredAskHeight)); } catch { }
  }
  syncOverlayInset();
  return askHeight;
}

function clampAskPanel() {
  if (mode !== 'ai' || askExpanded) return;
  setAskHeight(preferredAskHeight, false, false);
}

try {
  const stored = Number(localStorage.getItem('ytct-ask-height'));
  if (Number.isFinite(stored) && stored > 0) preferredAskHeight = stored;
} catch { }
setAskHeight(preferredAskHeight, false, false);
if (typeof ResizeObserver === 'function') {
  const overlayStack = byId('ask-overlay-stack');
  if (overlayStack) {
    const overlayObserver = new ResizeObserver(() => {
      syncOverlayInset();
      viewer?.updateNewScrollbarMarkers?.();
    });
    overlayObserver.observe(overlayStack);
  }
}
syncOverlayInset();

askHandle.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  askDrag = { id: event.pointerId, y: event.clientY, height: askSection.getBoundingClientRect().height || askHeight };
  try { askHandle.setPointerCapture(event.pointerId); } catch { }
  event.preventDefault();
});
askHandle.addEventListener('pointermove', (event) => {
  if (!askDrag || event.pointerId !== askDrag.id) return;
  setAskHeight(askDrag.height + askDrag.y - event.clientY);
});
function endAskDrag(event) {
  if (!askDrag || (event && event.pointerId !== askDrag.id)) return;
  askDrag = null;
  try { askHandle.releasePointerCapture(event.pointerId); } catch { }
  setAskHeight(askHeight, true);
}
askHandle.addEventListener('pointerup', endAskDrag);
askHandle.addEventListener('pointercancel', endAskDrag);
askHandle.addEventListener('keydown', (event) => {
  const step = event.shiftKey ? 48 : 16;
  if (event.key === 'ArrowUp') { setAskHeight(askHeight + step, true); event.preventDefault(); }
  else if (event.key === 'ArrowDown') { setAskHeight(askHeight - step, true); event.preventDefault(); }
});
window.addEventListener('resize', () => {
  resizeAskInput();
  resizeSearchInput();
  clampAskPanel();
  syncOverlayInset();
  if (llmModelMenuOpen) positionModelMenuFallback();
});

byId('search-mode').addEventListener('click', () => setMode('search'));
byId('ai-mode').addEventListener('click', () => setMode('ai'));
expandAskBtn.addEventListener('click', () => {
  setAskExpanded(!askExpanded);
  askInput.focus();
});
regexToggleBtn.addEventListener('click', () => {
  searchIsRegex = !searchIsRegex;
  if (searchIsRegex && semanticIndexing) cancelSemanticIndexing({ silent: true });
  applySearchNow();
  query.focus();
});
for (const btn of searchStrengthEl.querySelectorAll('button[data-search-mode]')) {
  btn.addEventListener('click', () => {
    const nextMode = btn.dataset.searchMode;
    if (nextMode !== 'semantic' && semanticIndexing) cancelSemanticIndexing({ silent: true });
    searchIsRegex = false;
    searchMode = nextMode;
    semanticError = '';
    if (nextMode === 'semantic') {
      semanticCancelledKey = '';
      semanticCancelNote = '';
    }
    applySearchNow();
  });
}
for (const btn of byId('sort-group').querySelectorAll('button[data-sort]')) {
  btn.addEventListener('click', () => {
    searchSort = btn.dataset.sort;
    searchSortPinned = true;
    applySearchNow();
  });
}
const viewMenuWrap = byId('view-menu-wrap');
const viewMenuBtn = byId('view-menu-btn');
const viewMenuEl = byId('view-menu');
viewMenuBtn?.addEventListener('click', (event) => {
  event.stopPropagation();
  setViewMenuOpen(!viewMenuOpen);
  if (viewMenuOpen) {
    const activeItem = viewMenuEl?.querySelector('[aria-checked="true"]:not([hidden])')
      || viewMenuEl?.querySelector('.view-menu-item:not([hidden])');
    activeItem?.focus();
  }
});
viewMenuBtn?.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    setViewMenuOpen(true);
    const activeItem = viewMenuEl?.querySelector('[aria-checked="true"]:not([hidden])')
      || viewMenuEl?.querySelector('.view-menu-item:not([hidden])');
    activeItem?.focus();
  }
});
viewMenuEl?.addEventListener('keydown', (event) => {
  const visibleItems = [...viewMenuEl.querySelectorAll('.view-menu-item:not([hidden])')];
  if (!visibleItems.length) return;
  const idx = visibleItems.indexOf(document.activeElement);
  if (event.key === 'Escape') {
    event.preventDefault();
    setViewMenuOpen(false);
    viewMenuBtn?.focus();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    visibleItems[(idx + 1 + visibleItems.length) % visibleItems.length]?.focus();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    visibleItems[(idx - 1 + visibleItems.length) % visibleItems.length]?.focus();
  } else if (event.key === 'Home') {
    event.preventDefault();
    visibleItems[0]?.focus();
  } else if (event.key === 'End') {
    event.preventDefault();
    visibleItems[visibleItems.length - 1]?.focus();
  }
});
for (const item of viewMenuEl?.querySelectorAll('[data-view-mode]') || []) {
  item.addEventListener('click', () => {
    setViewMenuOpen(false);
    userChangedViewMode = true;
    viewer.setViewMode(item.dataset.viewMode);
    syncPreferredSortToTab();
    refreshActiveRegexSearch();
    updateFeedToolsUi();
    viewMenuBtn?.focus();
    if (settings.autoRefreshEnabled && state?.entry && !state.entry.streaming) {
      if (!maybeAutoRefresh(state)) checkNewComments(state, { minIntervalMs: 15000 });
    }
  });
}
document.addEventListener('click', (event) => {
  if (viewMenuOpen && !viewMenuWrap?.contains(event.target)) {
    setViewMenuOpen(false);
  }
});
byId('follow')?.addEventListener('click', () => {
  if (byId('timestamp-only').checked) return;
  if (!settings.autoScrollEnabled) return;
  autoScrollUserPaused = !autoScrollUserPaused;
  if (!autoScrollUserPaused) {
    autoScrollPausedUntil = 0;
    updateFeedToolsUi();
    syncAutoScrollLoop(250);
  } else {
    stopAutoScrollActivity();
    updateFeedToolsUi();
  }
});
for (const evt of ['wheel', 'pointerdown', 'touchstart', 'click']) {
  document.addEventListener(evt, (event) => {
    if (!byId('timestamp-only').checked && event.target?.closest?.('#follow')) return;
    if (event.target?.closest?.('.read-more-btn')) {
      if (evt === 'pointerdown' || evt === 'touchstart') stopAutoScrollActivity();
      return;
    }
    pauseAutoScrollForInteraction(5000);
  }, { passive: true, capture: true });
}
document.addEventListener('keydown', (event) => {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'].includes(event.key)) {
    pauseAutoScrollForInteraction(5000);
  }
}, { capture: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (state?.entry && !state.entry.streaming) {
      updatePageHeader();
      checkNewComments(state, { minIntervalMs: 15000 });
    }
    syncAutoScrollLoop();
  } else {
    stopCollectedTimeRefresh();
    stopAutoScrollActivity();
  }
});
window.addEventListener('focus', () => {
  refreshTabForegroundState();
  if (state?.entry && !state.entry.streaming) {
    checkNewComments(state, { minIntervalMs: 15000 });
  }
});
filterToggleBtn.addEventListener('click', () => {
  filterDrawerOpen = !filterDrawerOpen;
  if (!filterDrawerOpen) byId('preset-save-row').hidden = true;
  updateSearchUi();
  syncAutoScrollLoop();
});
byId('close-filters').addEventListener('click', () => {
  filterDrawerOpen = false;
  byId('preset-save-row').hidden = true;
  updateSearchUi();
  syncAutoScrollLoop();
});
byId('clear-filters').addEventListener('click', () => {
  searchFilters = defaultFilters();
  applySearchNow();
});
byId('save-preset-btn').addEventListener('click', () => {
  const row = byId('preset-save-row');
  const input = byId('preset-name-input');
  row.hidden = false;
  input.value = '';
  input.focus();
});
byId('preset-save-cancel').addEventListener('click', () => {
  byId('preset-save-row').hidden = true;
});
byId('preset-save-confirm').addEventListener('click', async () => {
  const input = byId('preset-name-input');
  if (!input.value.trim()) { input.focus(); return; }
  await saveSearchPreset(input.value);
  byId('preset-save-row').hidden = true;
});
byId('preset-name-input').addEventListener('keydown', async (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    byId('preset-save-row').hidden = true;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const input = event.target;
    if (!input.value.trim()) return;
    await saveSearchPreset(input.value);
    byId('preset-save-row').hidden = true;
  }
});
for (const btn of filterDrawer.querySelectorAll('[data-filter-toggle]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.filterToggle;
    searchFilters[key] = !searchFilters[key];
    applySearchNow();
  });
}
for (const [id, key] of [
  ['f-min-likes', 'minLikes'],
  ['f-max-likes', 'maxLikes'],
  ['f-min-replies', 'minReplies'],
  ['f-max-replies', 'maxReplies'],
  ['f-author', 'author'],
]) {
  byId(id).addEventListener('input', (event) => {
    searchFilters[key] = event.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => applySearchNow(), 120);
  });
}
byId('cancel-embed').addEventListener('click', () => cancelSemanticIndexing({ silent: false }));
byId('clear-indexed-comments').addEventListener('click', clearIndexedComments);
byId('clear-downloaded-models').addEventListener('click', clearDownloadedModels);
byId('collect').addEventListener('click', () => collect());
byId('export-full')?.addEventListener('click', () => runFullDirectExport());
byId('clear-chat').addEventListener('click', () => { clearChat(); });
askHistoryBtn?.addEventListener('click', () => {
  askHistoryScope = state?.key ? 'current' : 'all';
  setAskHistoryOpen(!askHistoryOpen);
  if (askHistoryOpen) loadAskHistory();
});
telemetryToggleBtn.addEventListener('click', () => {
  telemetryDrawerOpen = !telemetryDrawerOpen;
  renderTelemetry();
});
byId('close-telemetry').addEventListener('click', () => {
  telemetryDrawerOpen = false;
  renderTelemetry();
});
byId('unpin-telemetry').addEventListener('click', () => {
  saveTelemetryPins(new Set());
  renderTelemetry();
});
byId('drawer-tools-badge').addEventListener('click', () => {
  telemetryDrawerOpen = false;
  renderTelemetry();
  settingsTab = 'llm';
  showSettings();
});
byId('llm-pricing-mode').addEventListener('change', () => {
  renderPricingUi();
  syncLlmDirty();
});
byId('llm-pricing-refresh').addEventListener('click', () => {
  refreshPricingForForm({ force: true });
});
byId('llm-spend-reset').addEventListener('click', async () => {
  const provider = byId('llm-provider').value || 'cloud';
  const model = byId('llm-model').value.trim();
  const key = spendRecordKey({ id: llmEditingId || '', provider, model });
  if (!Object.hasOwn(llmSpend, key)) return;
  try {
    const updated = await worker('llm-spend', { action: 'reset', key });
    if (updated && typeof updated === 'object') llmSpend = updated;
    renderSpendUi(provider);
  } catch {}
});
byId('llm-spend-reset-all').addEventListener('click', async () => {
  if (!window.confirm('Reset all recorded API spend across all models and profiles?')) return;
  try {
    const updated = await worker('llm-spend', { action: 'reset', all: true });
    if (updated && typeof updated === 'object') llmSpend = updated;
    renderSpendUi();
  } catch {}
});
byId('load-saved-export').addEventListener('click', loadSavedExport);
byId('export-full-settings')?.addEventListener('click', () => { closeSettings(); runFullDirectExport(); });
byId('clear-cache').addEventListener('click', clearSavedExports);
byId('collect-fresh').addEventListener('click', () => { closeSettings(); collect(true); });
config.elements.namedItem('commentSizeLimitMB')?.addEventListener('change', syncCommentLimitWarning);
byId('ack-large-limit')?.addEventListener('click', () => {
  pendingLargeLimitAck = true;
  syncCommentLimitWarning();
});
byId('open-settings').addEventListener('click', showSettings);
byId('close-settings').addEventListener('click', closeSettings);
dialog.addEventListener('close', () => {
  byId('open-settings').setAttribute('aria-expanded', 'false');
  // Undo any unsaved scale preview.
  byId('font-scale-value').textContent = settings.fontScale + '%';
  viewer.setScale(settings.fontScale);
  resizeAskInput();
  resizeSearchInput();
  // Never leave a revealed key in the DOM after the dialog closes.
  clearLlmKeyReveal();
  byId('llm-key').value = '';
  syncAutoScrollLoop();
});
config.elements.namedItem('fontScale').addEventListener('input', (event) => {
  byId('font-scale-value').textContent = event.target.value + '%';
  viewer.setScale(Number(event.target.value));
  resizeAskInput();
  resizeSearchInput();
});
config.elements.namedItem('linkTheater')?.addEventListener('change', (event) => {
  const excludeLiveInput = config.elements.namedItem('excludeLiveTheater');
  if (excludeLiveInput) excludeLiveInput.disabled = !event.target.checked;
});
config.elements.namedItem('autoRefreshEnabled')?.addEventListener('change', (event) => {
  const disabled = !event.target.checked;
  const minNewInput = config.elements.namedItem('autoRefreshMinNew');
  if (minNewInput) minNewInput.disabled = disabled;
  const minsInput = config.elements.namedItem('autoRefreshMinutes');
  if (minsInput) minsInput.disabled = disabled;
});
config.elements.namedItem('stackComments').addEventListener('change', (event) => { config.elements.namedItem('stackWindow').disabled = !event.target.checked; });
config.elements.namedItem('autoScrollEnabled')?.addEventListener('change', (event) => {
  const disabled = !event.target.checked;
  const wpmInput = config.elements.namedItem('autoScrollWpm');
  if (wpmInput) wpmInput.disabled = disabled;
  const durInput = config.elements.namedItem('autoScrollDurationMs');
  if (durInput) durInput.disabled = disabled;
});
config.addEventListener('submit', (event) => {
  if (settingsTab === 'llm') {
    event.preventDefault();
    saveLlm();
  } else {
    saveSettings(event);
  }
});

// Settings tabs
const settingsTabs = [byId('settings-tab-general'), byId('settings-tab-search'), byId('settings-tab-llm')];
const tabNameOf = (el) => el.id === 'settings-tab-llm' ? 'llm' : el.id === 'settings-tab-search' ? 'search' : 'general';
for (const tab of settingsTabs) {
  tab.addEventListener('click', () => setSettingsTab(tabNameOf(tab)));
  tab.addEventListener('keydown', (event) => {
    const idx = settingsTabs.indexOf(tab);
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % settingsTabs.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + settingsTabs.length) % settingsTabs.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = settingsTabs.length - 1;
    if (nextIdx < 0) return;
    event.preventDefault();
    const next = settingsTabs[nextIdx];
    setSettingsTab(tabNameOf(next));
    next.focus();
  });
}

// LLM profile controls
byId('settings-llm').addEventListener('input', (event) => {
  if (event.target?.id === 'llm-profile-select') return;
  syncLlmDirty();
});
byId('settings-llm').addEventListener('change', (event) => {
  if (event.target?.id === 'llm-profile-select') return;
  syncLlmDirty();
});
byId('llm-label').addEventListener('input', () => {
  const val = byId('llm-label').value.trim();
  const mod = byId('llm-model').value.trim();
  llmLabelCustom = !!val && val !== mod;
});
byId('llm-label').addEventListener('keydown', (event) => {
  if (!llmRenaming) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    llmRenaming = false;
    fillLlmSelect();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    const saved = llm.profiles.find((row) => row.id === llmEditingId);
    if (saved) {
      byId('llm-label').value = saved.label || saved.model || '';
      llmLabelCustom = !!saved.label && saved.label !== saved.model;
    }
    llmRenaming = false;
    syncLlmDirty();
    fillLlmSelect();
  }
});
byId('llm-rename-btn').addEventListener('click', () => {
  if (!llmEditingId) {
    const active = activeLlm();
    if (!active) return;
    llmEditingId = active.id;
    llmNewDraft = null;
    llmKeyClear = false;
    llmProviderChanged = false;
    fillLlmForm(active);
    fillLlmSelect();
    setLlmStatus('');
    return;
  }
  llmRenaming = !llmRenaming;
  fillLlmSelect();
  if (llmRenaming) {
    const input = byId('llm-label');
    input.focus();
    input.select();
  }
});
byId('llm-provider').addEventListener('change', applyProviderChange);
byId('llm-idle-unload')?.addEventListener('change', (event) => {
  const custom = byId('llm-idle-custom');
  if (!custom) return;
  const isCustom = event.target.value === 'custom';
  custom.hidden = !isCustom;
  if (isCustom) {
    if (!Number(custom.value) || Number(custom.value) < 1) custom.value = String(DEFAULT_LOCAL_IDLE_SECONDS);
    custom.focus();
    custom.select();
  }
  syncLlmDirty();
});
byId('llm-model').addEventListener('focus', () => {
  if (availableModelsFor().length) openModelMenu();
});
byId('llm-model').addEventListener('click', () => {
  if (availableModelsFor().length) openModelMenu();
});
byId('llm-model').addEventListener('input', () => {
  const mod = byId('llm-model').value.trim();
  llmModelActiveIdx = -1;
  if (availableModelsFor().length) openModelMenu();
  else renderModelMenu();
  syncDefaultProfileLabel(mod);
  renderSpendUi();
  clearTimeout(llmModelDebounce);
  llmModelDebounce = setTimeout(() => {
    refreshModelCapabilities({ queryApi: true });
    refreshPricingForForm({ force: false });
  }, 250);
});
byId('llm-model').addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown') {
    if (!availableModelsFor().length) return;
    event.preventDefault();
    if (!llmModelMenuOpen) openModelMenu();
    if (llmModelRanked.length) {
      llmModelActiveIdx = llmModelActiveIdx < llmModelRanked.length - 1 ? llmModelActiveIdx + 1 : 0;
      syncModelActiveOption();
    }
  } else if (event.key === 'ArrowUp') {
    if (!availableModelsFor().length) return;
    event.preventDefault();
    if (!llmModelMenuOpen) openModelMenu();
    if (llmModelRanked.length) {
      llmModelActiveIdx = llmModelActiveIdx > 0 ? llmModelActiveIdx - 1 : llmModelRanked.length - 1;
      syncModelActiveOption();
    }
  } else if (event.key === 'Enter' && llmModelMenuOpen && llmModelActiveIdx >= 0 && llmModelRanked[llmModelActiveIdx]) {
    event.preventDefault();
    selectModelChoice(llmModelRanked[llmModelActiveIdx].id);
  } else if (event.key === 'Escape' && llmModelMenuOpen) {
    event.preventDefault();
    event.stopPropagation();
    closeModelMenu();
  }
});
byId('llm-model').addEventListener('blur', (event) => {
  const combo = byId('llm-model')?.closest('.model-combo');
  const menu = byId('llm-model-menu');
  if (event.relatedTarget && (combo?.contains(event.relatedTarget) || menu?.contains(event.relatedTarget))) return;
  closeModelMenu();
});
byId('llm-model').addEventListener('change', () => {
  const mod = byId('llm-model').value.trim();
  syncDefaultProfileLabel(mod);
  renderSpendUi();
  clearTimeout(llmModelDebounce);
  refreshModelCapabilities({ queryApi: true });
  refreshPricingForForm({ force: true });
});
byId('llm-model-toggle')?.addEventListener('mousedown', (event) => {
  event.preventDefault();
});
byId('llm-model-toggle')?.addEventListener('click', () => {
  if (llmModelMenuOpen) {
    closeModelMenu();
  } else if (availableModelsFor().length) {
    byId('llm-model').focus();
    openModelMenu();
  }
});
byId('llm-model-menu')?.addEventListener('mousedown', (event) => {
  const opt = event.target?.closest?.('.model-combo-opt');
  if (opt) event.preventDefault();
});
byId('llm-model-menu')?.addEventListener('click', (event) => {
  const opt = event.target?.closest?.('.model-combo-opt');
  if (opt?.dataset.modelId) selectModelChoice(opt.dataset.modelId);
});
document.addEventListener('pointerdown', (event) => {
  if (!llmModelMenuOpen) return;
  const combo = byId('llm-model')?.closest('.model-combo');
  const menu = byId('llm-model-menu');
  if (combo?.contains(event.target) || menu?.contains(event.target)) return;
  closeModelMenu();
}, true);
dialog.querySelector('.settings-body')?.addEventListener('scroll', () => {
  if (llmModelMenuOpen) positionModelMenuFallback();
}, { passive: true });
byId('llm-context-slider').addEventListener('input', () => {
  const step = llmCurrentSteps[Number(byId('llm-context-slider').value)];
  if (step) byId('llm-context').value = String(step);
  syncLlmDirty();
});
byId('llm-context').addEventListener('input', () => {
  const value = Number(byId('llm-context').value);
  if (Number.isFinite(value) && value >= 1024) {
    byId('llm-context-slider').value = String(nearestStepIndex(llmCurrentSteps, value));
  }
  syncLlmDirty();
});
byId('llm-context').addEventListener('change', () => {
  const input = byId('llm-context');
  const maxBound = Number(input.max) || 2097152;
  const clamped = Math.max(1024, Math.min(maxBound, Math.floor(Number(input.value) || 32768)));
  input.value = String(clamped);
  byId('llm-context-slider').value = String(nearestStepIndex(llmCurrentSteps, clamped));
  syncLlmDirty();
});
byId('llm-endpoint').addEventListener('change', () => {
  const provider = byId('llm-provider').value;
  if (providerSpec(provider).local) autoPopulateLocalModels(provider);
});
byId('llm-endpoint').addEventListener('input', () => {
  if (llmGrantOrigin && providerOrigin({ endpoint: byId('llm-endpoint').value }) !== llmGrantOrigin) hideGrant();
  clearLlmKeyReveal();
  if (byId('llm-key').value) {
    byId('llm-key').value = '';
    setLlmStatus('The endpoint changed. Re-enter the key for this destination.');
  }
  const saved = llm.profiles.find((row) => row.id === llmEditingId);
  const endpoint = byId('llm-endpoint').value.trim();
  let changed = true;
  try { changed = canonicalEndpoint(endpoint) !== canonicalEndpoint(saved?.endpoint); } catch { }
  if (saved?.hasKey && !llmProviderChanged) {
    const keep = !changed && !llmKeyClear;
    byId('llm-reveal').disabled = !keep;
    byId('llm-copy').disabled = !keep;
    byId('llm-key-mask').textContent = changed ? 'Enter a key for the new endpoint.' : 'Saved key ' + maskKey(saved.keyHint);
    byId('llm-key').placeholder = keep ? 'Leave blank to keep ' + maskKey(saved.keyHint) : 'API key';
  }
  syncLlmDirty();
});
byId('llm-load-models').addEventListener('click', loadModels);
byId('llm-test').addEventListener('click', testConnection);
byId('llm-grant-button').addEventListener('click', () => {
  if (!llmGrantOrigin) return;
  chrome.tabs.create({
    url: chrome.runtime.getURL('permissions.html?origin=' + encodeURIComponent(llmGrantOrigin)),
  }).catch((error) => setLlmStatus('Could not open the permission tab: ' + error.message, true));
  setLlmStatus('Opened a permission tab. Grant access there, then return and test again.');
});
chrome.permissions.onAdded.addListener(async () => {
  const origin = llmGrantOrigin;
  if (!origin || !await hasHostAccess(origin) || llmGrantOrigin !== origin) return;
  hideGrant();
  const provider = byId('llm-provider').value;
  if (providerSpec(provider).local && providerOrigin({ endpoint: byId('llm-endpoint').value }) === origin) {
    setLlmStatus('Access granted for ' + origin + '. Loading local models…');
    autoPopulateLocalModels(provider);
  } else {
    setLlmStatus('Access granted for ' + origin + '. Choose Test to check the connection.');
  }
});
byId('llm-profile-select').addEventListener('change', (event) => {
  if (!event.target.value) newLlmProfile();
  else activateLlmProfileById(event.target.value);
});
byId('llm-new').addEventListener('click', newLlmProfile);
byId('llm-delete').addEventListener('click', deleteLlmProfile);
byId('llm-save').addEventListener('click', saveLlm);
byId('llm-system-prompt-override')?.addEventListener('change', (event) => {
  const input = byId('llm-system-prompt');
  if (!input) return;
  const override = !!event.target.checked;
  if (override) {
    llmGlobalPromptDraft = normalizedSystemPromptInput(input.value);
    if (!llmProfilePromptTouched) {
      llmProfilePromptDraft = llmGlobalPromptDraft;
      llmProfilePromptTouched = true;
    }
    input.value = llmProfilePromptDraft || YTCT.AI_SYSTEM_PROMPT;
  } else {
    llmProfilePromptDraft = normalizedSystemPromptInput(input.value);
    llmProfilePromptTouched = true;
    input.value = llmGlobalPromptDraft || YTCT.AI_SYSTEM_PROMPT;
  }
  syncSystemPromptScopeLabel();
  syncSystemPromptResetBtn();
  syncLlmDirty();
});
byId('llm-system-prompt')?.addEventListener('input', () => {
  const input = byId('llm-system-prompt');
  const normalized = normalizedSystemPromptInput(input?.value || '');
  if (byId('llm-system-prompt-override')?.checked) {
    llmProfilePromptDraft = normalized;
    llmProfilePromptTouched = true;
  } else {
    llmGlobalPromptDraft = normalized;
  }
  syncSystemPromptResetBtn();
  syncLlmDirty();
});
byId('llm-system-prompt-reset')?.addEventListener('click', () => {
  const input = byId('llm-system-prompt');
  if (!input) return;
  input.value = YTCT.AI_SYSTEM_PROMPT;
  if (byId('llm-system-prompt-override')?.checked) {
    llmProfilePromptDraft = '';
    llmProfilePromptTouched = true;
  } else {
    llmGlobalPromptDraft = '';
  }
  syncSystemPromptResetBtn();
  syncLlmDirty();
  input.focus();
});
byId('llm-key').addEventListener('input', () => {
  if (byId('llm-key').value.trim()) {
    llmKeyClear = false;
    const profile = llm.profiles.find((row) => row.id === llmEditingId);
    byId('llm-key-mask').textContent = profile?.hasKey && !llmProviderChanged
      ? 'New key will replace ' + maskKey(profile.keyHint)
      : 'New key will be saved';
  }
  syncLlmDirty();
});
byId('llm-reveal').addEventListener('click', revealLlmKey);
byId('llm-copy').addEventListener('click', copyLlmKey);
byId('llm-clear-key').addEventListener('click', () => {
  if (!llmEditingId) {
    setLlmStatus('Select a saved profile first.', true);
    return;
  }
  llmKeyClear = true;
  clearLlmKeyReveal();
  byId('llm-key-mask').textContent = 'Key will be removed when saved';
  byId('llm-reveal').disabled = true;
  byId('llm-copy').disabled = true;
  setLlmStatus('The saved key will be removed when you save this profile.');
  syncLlmDirty();
});
byId('import-export').addEventListener('click', () => byId('import-file').click());
byId('import-file').addEventListener('change', (event) => {
  importFile(event.target.files[0]);
  event.target.value = '';
});
query.addEventListener('input', () => {
  resizeSearchInput();
  updateComposer();
  if (mode !== 'search') return;
  hideRegexErrorTip();
  searchSortPinned = false;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => applySearchNow(), 110);
});
query.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    applySearchNow({ immediateRegexHint: true });
  }
});
askInput.addEventListener('input', () => {
  resizeAskInput();
  updateComposer();
});
askInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && askExpanded) {
    event.preventDefault();
    setAskExpanded(false);
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!byId('send').disabled) ask(askInput.value.trim());
  }
});
byId('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  if (mode === 'ai') ask(askInput.value.trim());
  else applySearchNow({ immediateRegexHint: true });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session') {
    const change = changes['chat:' + tabId];
    if (change?.oldValue?.id && change.oldValue.id === activeConversationId && !change.newValue) {
      clearChat({ forgetSession: false });
    }
    return;
  }
  if (area !== 'local') return;
  if (changes.settings?.newValue) {
    settings = changes.settings.newValue;
    if (askHistoryOpen) renderAskHistoryPanel();
    viewer.setSettings(settings);
    updateFeedToolsUi();
  }
  if (changes.searchPresets?.newValue) {
    savedPresets = changes.searchPresets.newValue;
    renderSavedPresets();
  }
  if (changes.telemetryPinsByProfile?.newValue) {
    const nextMap = changes.telemetryPinsByProfile.newValue;
    telemetryPinsByProfile = nextMap && typeof nextMap === 'object' && !Array.isArray(nextMap) ? nextMap : {};
    renderTelemetry();
  }
  if (changes.telemetryCache?.newValue) {
    const nextCache = changes.telemetryCache.newValue;
    telemetryCache = nextCache && typeof nextCache === 'object' && !Array.isArray(nextCache) ? nextCache : {};
    syncPrePromptTelemetry();
    renderTelemetry();
  }
  if (changes.llmSpend?.newValue) {
    const nextSpend = changes.llmSpend.newValue;
    llmSpend = nextSpend && typeof nextSpend === 'object' && !Array.isArray(nextSpend) ? nextSpend : {};
    if (dialog.open && settingsTab === 'llm') renderSpendUi();
  }
  if (changes.approvedLlmDestinations?.newValue) {
    approvedModels.clear();
    if (Array.isArray(changes.approvedLlmDestinations.newValue)) {
      for (const k of changes.approvedLlmDestinations.newValue) approvedModels.add(k);
    }
  }
  if (changes.askHistory?.newValue) {
    askHistory = Array.isArray(changes.askHistory.newValue) ? changes.askHistory.newValue : [];
    renderAskHistoryButton();
    if (askHistoryOpen) renderAskHistoryPanel();
  }
  if (changes.llmConfig?.newValue) loadLlmConfig();
});
chrome.tabs.onUpdated.addListener((id, change, tabInfo) => {
  if (id !== tabId || change.status !== 'complete') return;
  if (!tabInfo?.url || !YTCT.isMediaSource(YTCT.sourceKey(tabInfo.url))) {
    window.close();
    return;
  }
  connect();
});
chrome.tabs.onRemoved.addListener((id) => { if (id === tabId) window.close(); });
chrome.tabs.onActivated?.addListener((activeInfo) => {
  if (tabWindowId !== null && activeInfo.windowId !== tabWindowId) return;
  tabIsActive = activeInfo.tabId === tabId;
  syncAutoScrollLoop();
});
chrome.tabs.onAttached?.addListener((attachedTabId, attachInfo) => {
  if (attachedTabId !== tabId) return;
  tabWindowId = attachInfo.newWindowId;
  refreshTabForegroundState();
});
chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (tabWindowId === null) return;
  tabWindowFocused = windowId === tabWindowId;
  syncAutoScrollLoop();
});
window.addEventListener('pagehide', () => {
  closing = true;
  clearTimeout(reconnect);
  clearTimeout(modelReconnect);
  clearTimeout(streamRenderTimer);
  streamRenderTimer = null;
  stopAutoScrollActivity();
  clearTimeout(toastTimer);
  clearTimeout(toastExitTimer);
  toastTimer = null;
  toastExitTimer = null;
  stopCountPolling();
  stopCollectedTimeRefresh();
  hideRegexErrorTip();
  killSearchWorker();
  clearLlmKeyReveal();
  byId('llm-key').value = '';
  stopAsking();
  modelPort?.disconnect();
  port?.disconnect();
});

function initInfoTooltips() {
  const probe = document.createElement('div');
  probe.popover = 'hint';
  if (probe.popover !== 'hint') {
    document.addEventListener('beforetoggle', ({ target, newState }) => {
      if (newState === 'open' && target?.getAttribute?.('popover') === 'hint'
        && document.querySelector(`[popovertarget="${CSS.escape(target.id)}"]`)) {
        target.popover = 'auto';
      }
    }, true);
  }
  const ownedTriggers = new WeakSet();
  const triggersByPopId = new Map();
  for (const btn of document.querySelectorAll('.info-tip-btn[interestfor]')) {
    const targetId = btn.getAttribute('interestfor');
    const pop = targetId ? byId(targetId) : null;
    if (!pop) continue;
    if (!pop.hasAttribute('role')) pop.setAttribute('role', 'tooltip');
    if (!btn.hasAttribute('aria-expanded')) {
      btn.setAttribute('aria-expanded', String(pop.matches(':popover-open')));
      ownedTriggers.add(btn);
    }
    if (!triggersByPopId.has(targetId)) triggersByPopId.set(targetId, []);
    triggersByPopId.get(targetId).push(btn);
  }
  document.addEventListener('toggle', ({ target, newState }) => {
    const list = target?.id ? triggersByPopId.get(target.id) : null;
    if (!list) return;
    const isOpen = newState === 'open';
    for (const btn of list) {
      if (ownedTriggers.has(btn)) btn.setAttribute('aria-expanded', String(isOpen));
    }
  }, true);

  const hasNativeInterest = typeof HTMLButtonElement !== 'undefined'
    && 'interestForElement' in HTMLButtonElement.prototype;
  const hasNativeAnchor = typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    && CSS.supports('position-area', 'block-start');

  if (hasNativeAnchor) {
    for (const [id, btns] of triggersByPopId.entries()) {
      const pop = byId(id);
      const btn = btns[0];
      if (!pop || !btn) continue;
      const anchorName = '--' + id;
      btn.style.anchorName = anchorName;
      pop.style.positionAnchor = anchorName;
    }
  }

  function positionTipFallback(btn, pop) {
    if (hasNativeAnchor) return;
    const rect = btn.getBoundingClientRect();
    const margin = 12;
    const gap = 6;
    pop.style.position = 'fixed';
    pop.style.margin = '0';
    pop.style.inset = 'auto';
    const popRect = pop.getBoundingClientRect();
    const width = popRect.width || 240;
    const height = popRect.height || 40;
    let top = rect.top - height - gap;
    if (top < margin) top = rect.bottom + gap;
    top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));
    let left = Math.max(margin, Math.min(window.innerWidth - width - margin, rect.left + rect.width / 2 - width / 2));
    pop.style.top = Math.round(top) + 'px';
    pop.style.left = Math.round(left) + 'px';
  }

  if (!hasNativeAnchor) {
    document.addEventListener('toggle', ({ target, newState }) => {
      if (newState !== 'open' || !target?.classList?.contains('info-tip-pop')) return;
      const btn = triggersByPopId.get(target.id)?.[0];
      if (btn) positionTipFallback(btn, target);
    }, true);
  }

  if (hasNativeInterest) return;

  let activePop = null;
  let openTimer = null;
  let closeTimer = null;
  const clearTimers = () => {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    openTimer = null;
    closeTimer = null;
  };
  const closePop = (pop) => {
    try {
      if (pop?.matches(':popover-open')) pop.hidePopover();
    } catch {}
    if (activePop === pop) activePop = null;
  };
  const openPop = (btn, pop) => {
    if (!pop || !pop.textContent.trim()) return;
    if (activePop && activePop !== pop) closePop(activePop);
    try {
      if (!pop.matches(':popover-open')) {
        try { pop.showPopover({ source: btn }); } catch { pop.showPopover(); }
      }
      activePop = pop;
      positionTipFallback(btn, pop);
    } catch {}
  };
  for (const [id, btns] of triggersByPopId.entries()) {
    const pop = byId(id);
    if (!pop) continue;
    for (const btn of btns) {
      btn.addEventListener('mouseenter', () => {
        clearTimers();
        const delay = activePop ? 0 : 120;
        openTimer = setTimeout(() => openPop(btn, pop), delay);
      });
      btn.addEventListener('mouseleave', () => {
        clearTimeout(openTimer);
        openTimer = null;
        closeTimer = setTimeout(() => closePop(pop), 140);
      });
      btn.addEventListener('focus', () => {
        clearTimers();
        openPop(btn, pop);
      });
      btn.addEventListener('blur', () => {
        clearTimers();
        closeTimer = setTimeout(() => closePop(pop), 120);
      });
    }
    pop.addEventListener('mouseenter', () => {
      clearTimeout(closeTimer);
      closeTimer = null;
    });
    pop.addEventListener('mouseleave', () => {
      clearTimers();
      closeTimer = setTimeout(() => closePop(pop), 120);
    });
  }
}

initInfoTooltips();
populateProviderSelect();
resetView(null);
if (tabId > 0) {
  connect();
  connectModel();
  refreshTabForegroundState();
  worker('settings').then((value) => {
    settings = value.settings;
    if (!query.value.trim()) searchMode = resolveDefaultSearchMode(settings);
    viewer.setSettings(settings);
    if (!userChangedViewMode && settings.defaultViewMode) {
      viewer.setViewMode(settings.defaultViewMode);
      syncPreferredSortToTab();
    }
    if (state?.entry && !state.entry.streaming && settings.autoRefreshEnabled) {
      startCountPolling(state, false);
    }
    updateSearchUi();
    updateFeedToolsUi();
    if (searchMode === 'semantic' && settings.semanticSearchEnabled && !searchIsRegex && state?.entry) {
      ensureSemanticIndexed();
    }
  }).catch((error) => notice(error.message));
  loadSearchPresets();
  loadTelemetryPins();
  loadTelemetryCache();
  loadLlmSpend();
  loadApprovedModels();
  loadAskHistory();
  loadLlmConfig();
} else {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id && YTCT.isMediaSource(YTCT.sourceKey(active.url))) location.replace('sidepanel.html?tab=' + active.id);
  else window.close();
}
