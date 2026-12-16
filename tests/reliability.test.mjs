// Exercise real extension handlers with synthetic Chrome services, no accounts or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const folder = path.resolve(import.meta.dirname, '../extension');
const code = (file) => fs.readFileSync(path.join(folder, file), 'utf8').replace(/\r\n/g, '\n');
const load = (file) => import(pathToFileURL(path.join(folder, file)).href);
const noNetwork = async () => {
  throw Error('No external requests in this fixture');
};
globalThis.fetch = noNetwork;
await load('common.js');
const cfg = await load('llm-config.mjs');
const remote = await load('remote.mjs');
const { performLlmChat } = await load('llm-worker.mjs');
const store = await load('export-store.mjs');
const { normalizeEntry } = await load('export-entry.mjs');
const { CommentsView } = await load('comments-view.mjs');
const { defaultFilters, validateRegex } = await load('search-engine.mjs');
const { extractCitedCommentIds, extractCitedCommentPairs } = await load('answer-view.mjs');
const empty = () => {};

// Simulate Chrome storage and intercept the panel's outgoing chat port before dispatch.
const key = 'video:example1234';
const pageId = 'p1';
const url = YTCT.sourceLink(key).href;
const sessionState = { visits: { 7: { key, pageId } } };
const localState = {};
const tabId = 7;
function storage(state) {
  return {
    async setAccessLevel() {},
    async get(keys) {
      if (keys == null) return structuredClone(state);
      const wanted = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return structuredClone(
        Object.fromEntries(wanted.filter((k) => k in state).map((k) => [k, state[k]])),
      );
    },
    async set(values) {
      Object.assign(state, structuredClone(values));
    },
    async remove(keys) {
      for (const k of [keys].flat()) delete state[k];
    },
    async getKeys() {
      return Object.keys(state);
    },
  };
}
const event = { addListener: empty };
let receive, removed, alarm, startup;
const outgoing = [];
globalThis.chrome = {
  storage: { local: storage(localState), session: storage(sessionState) },
  runtime: {
    id: 'demo',
    getContexts: async () => [],
    getURL: (path) => 'chrome-extension://demo/' + path,
    onMessage: {
      addListener: (f) => {
        receive = f;
      },
    },
    onConnect: event,
    onInstalled: event,
    onStartup: { addListener: (fn) => { startup = fn; } },
    connect: () => {
      let answer;
      return {
        onDisconnect: event,
        onMessage: {
          addListener: (f) => {
            answer = f;
          },
        },
        disconnect: empty,
        postMessage: (m) => {
          outgoing.push(m);
          queueMicrotask(() =>
            answer({
              type: 'done',
              content: 'Synthetic answer',
              usage: { prompt_tokens: 20, completion_tokens: 2 },
            }),
          );
        },
      };
    },
  },
  tabs: {
    get: async (id = tabId) => ({ id, url }),
    sendMessage: async () => {},
    onActivated: event,
    onUpdated: event,
    onRemoved: {
      addListener: (f) => {
        removed = f;
      },
    },
  },
  permissions: { onRemoved: event },
  alarms: {
    create: empty,
    onAlarm: {
      addListener: (fn) => {
        alarm = fn;
      },
    },
    clear: async () => true,
  },
  action: { onClicked: event },
  sidePanel: { onClosed: event, setOptions: async () => {} },
};
await load('background.mjs');
const panelSender = { id: 'demo', url: chrome.runtime.getURL('sidepanel.html?tab=7') };
const contentSender = { id: 'demo', url, frameId: 0, tab: { id: 7 } };
const worker = (type, values = {}, sender = panelSender) =>
  new Promise((resolve, reject) => {
    receive({ type, ...structuredClone(values) }, sender, (r) =>
      r.ok ? resolve(r.value) : reject(Error(r.error)),
    );
  });
// Evaluate a few panel functions with no-op rendering and simulated browser services.
function functionBody(file, name) {
  const text = code(file);
  const match = new RegExp('^( *)(?:async )?function ' + name + '\\(', 'm').exec(text);
  if (!match) throw Error('Not found: ' + name);
  const end = text.indexOf('\n' + match[1] + '}', match.index);
  assert(end > match.index);
  return text.slice(match.index, end + match[1].length + 2);
}
const pA = { ...cfg.defaultProfile('lmstudio'), model: 'local-fixture' };
const pB = cfg.defaultProfile('openai');
localState.llmKeys = {
  [pB.id]: { scope: JSON.stringify([pB.provider, pB.endpoint]), value: 'fake-key' },
};
const profileConfig = (active) => ({
  profiles: [pA, pB],
  activeProfileId: active.id,
  systemPrompt: '',
});
localState.llmConfig = profileConfig(pA);
const dom = { replaceChildren: empty, append: empty, remove: empty };
const trace = [];
function newPanel(active) {
  const state = { key, pageId, title: 'Test video', progress: { status: 'empty' } };
  const box = vm.createContext({
    ...cfg,
    ...remote,
    chrome, crypto,
    window: { confirm: () => false },
    videoCost: null, setMode: empty,
    worker: async (type, args) =>
      type.startsWith('model-') || type === 'pricing-lookup' ? {} : worker(type, args),
    YTCT,
    state,
    tabId,
    settings: { ...YTCT.settingsDefaults },
    llm: profileConfig(active),
    chat: dom,
    askHistory: [],
    askHistoryOpen: false,
    history: [],
    job: null,
    mode: 'ai',
    askInput: { value: '' },
    activeConversationTurns: [],
    activeConversationId: '',
    historyHasTranscript: false,
    historyDestination: '',
    leaseRequested: false,
    leasedDestination: '',
    releasePending: Promise.resolve(),
    release: empty,
    questionDraft: '',
    confirmedPartialKey: '',
    lastTelemetry: null,
    PRICING_TTL_MS: 3600000,
    setTimeout,
    clearTimeout,
    AbortController,
    document: { createElement: () => ({}) },
    actions: {},
    dialog: { open: false },
    setUnreadAskAnswer: empty,
    setAskExpanded: empty,
    resizeAskInput: empty,
    updateComposer: empty,
    stopAsking: empty,
    setAskHistoryOpen: empty,
    resetVideoCost: empty,
    clearTelemetry: empty,
    idleAiStatus: () => '',
    byId: () => dom,
    renderAskHistoryButton: empty,
    hasHostAccess: async () => true,
    approvedModels: new Set([pA, pB].map(cfg.modelApprovalKey)),
    confirmAction: async () => {
      throw Error('Confirmation requested');
    },
    updateTelemetryFromResponse: empty,
    extractCitedCommentIds,
    extractCitedCommentPairs,
    bubble: (type, message) => {
      if (type === 'error') trace.push(message);
      return dom;
    },
    linksForTurn: () => ({}),
    renderSavedAssistantBubble: empty,
    appendBubbleMeta: empty,
    renderAnswer: empty,
    viewer: { showEmpty: empty },
    tab: async () => null,
    notice: (msg) => trace.push(msg),
    applyAssistantName: empty,
    syncPrePromptTelemetry: empty,
    renderTelemetry: empty,
  });
  vm.runInContext(
    'const activeLlm=()=>activeProfile(llm);\n' +
      [
        'preparePage',
        'describeDestination',
        'displayConversation',
        'loadPastConversation',
        'retryWithModel',
        'loadLlmConfig',
        'setLlmConfig',
        'destinationOf',
        'persistActiveConversation',
        'clearChat',
        'confirmIncompleteCollection',
        'confirmSharing',
        'ask',
      ]
        .map((n) => functionBody('sidepanel.mjs', n))
        .join('\n'),
    box,
  );
  return box;
}

const history = (action, fields = {}) => worker('ask-history', { action, ...fields });
async function resetChat(saveChatHistory = false) {
  await history('clear');
  localState.settings = { saveChatHistory };
  localState.llmConfig = profileConfig(pA);
  outgoing.length = trace.length = 0;
  const panel = newPanel(pA);
  await panel.preparePage(panel.state);
  return panel;
}

test('chat defaults to session-only, restores on the same page, and opt-in starts with a new chat', async () => {
  const a = await resetChat();
  delete localState.settings;
  await a.ask('Private question');
  assert.equal(outgoing.length, 1, trace.join('\n'));
  assert.equal(sessionState['chat:7'].turns[0].question, 'Private question');
  assert.deepEqual(await history('list'), []);
  const reopened = newPanel(pA);
  await reopened.preparePage(reopened.state);
  assert.equal(reopened.history[0].content, 'Private question');
  await worker('settings', { values: { saveChatHistory: true } });
  await reopened.ask('Private follow-up');
  assert.deepEqual(await history('list'), []);
  reopened.clearChat();
  await reopened.ask('Saved comparison');
  reopened.clearChat();
  const saved = await history('list');
  assert.equal(sessionState['chat:7'], undefined);
  assert.deepEqual(saved.map((c) => c.turns.map((t) => t.question)), [['Saved comparison']]);
  await reopened.loadPastConversation(saved[0]);
  assert.equal(reopened.activeConversationId, saved[0].id);
  await worker('settings', { values: { saveChatHistory: false } });
  await reopened.ask('Session only');
  assert.deepEqual(await history('list'), saved);
});

test('profile, endpoint or unknown destination cannot silently restore earlier questions', async () => {
  const a = await resetChat(true);
  await a.ask('Local question');
  const original = structuredClone(sessionState['chat:7']);
  for (const dest of [undefined, cfg.profileDestination({ ...pA, endpoint: 'http://localhost:1235/v1' })]) {
    sessionState['chat:7'] = { ...original, destination: dest };
    const changed = newPanel(pA);
    await changed.preparePage(changed.state);
    assert.equal(changed.history.length, 0);
  }
  sessionState['chat:7'] = original;
  localState.llmConfig = profileConfig(pB);
  const b = newPanel(pB);
  await b.preparePage(b.state);
  await b.ask('New topic for B');
  assert.equal(outgoing[1]?.profileId, pB.id, trace.join('\n'));
  assert.ok(!JSON.stringify(outgoing[1].messages).includes('Local question'));
  const saved = (await history('list')).find((row) => row.id === original.id);
  const target = { id: saved.id, key, pageId, destination: cfg.profileDestination(pB) };
  await assert.rejects(history('resume', target), /Confirm/);
  await b.loadPastConversation(saved);
  assert.notEqual(b.history[0].content, 'Local question');
  b.window.confirm = (prompt) => prompt.includes(pA.model) && prompt.includes(pB.model);
  await b.loadPastConversation(saved);
  assert.equal(b.history[0].content, 'Local question');
  assert.notEqual(b.activeConversationId, saved.id);
  await b.ask('Continue explicitly');
  assert.ok(JSON.stringify(outgoing.at(-1).messages).includes('Local question'));
  assert.deepEqual((await history('list')).find((row) => row.id === saved.id), saved);
});

test('existing archived chats stay available with saving off and require confirmation to copy', async () => {
  const panel = await resetChat();
  const legacy = { key, id: 'legacy', updatedAt: Date.now(), turns: [{ question: 'Old question', answer: 'Old answer' }] };
  localState.askHistory = [legacy];
  const [chat] = await history('list');
  assert.equal(chat.destination, '');
  await panel.loadPastConversation(chat);
  assert.equal(panel.history.length, 0);
  assert.equal(sessionState['chat:7'], undefined);
  panel.window.confirm = (prompt) => prompt.includes('unverified') && prompt.includes(pA.model);
  await panel.loadPastConversation(chat);
  assert.equal(panel.history[0].content, legacy.turns[0].question);
  assert.notEqual(panel.activeConversationId, chat.id);
  await panel.ask('New question');
  assert.equal(outgoing.length, 1);
  assert.deepEqual(localState.askHistory, [legacy]);
});

test('Retry with another model sends just the selected question in a new conversation', async () => {
  const a = await resetChat(true);
  await a.ask('Earlier question');
  await a.ask('Repeat this');
  const original = sessionState['chat:7'];
  const picker = {
    showModal() {},
    addEventListener(_, callback) { this.returnValue = 'send'; callback(); },
  };
  const select = { replaceChildren(option) { this.value = option.value; } };
  a.byId = (id) => ({ 'retry-dialog': picker, 'retry-profile': select }[id] || dom);
  a.Option = function (_, value) { this.value = value; };
  await a.retryWithModel(original.turns.at(-1));
  assert.equal(outgoing.length, 3, trace.join('\n'));
  assert.equal(outgoing[2].profileId, pB.id);
  const body = JSON.stringify(outgoing[2].messages);
  assert.match(body, /Repeat this/);
  assert.doesNotMatch(body, /Earlier question|Synthetic answer/);
  assert.equal((await history('list')).length, 2);
});

for (const action of ['delete', 'clear', 'expire']) {
  test(action + ' invalidates matching sessions across tabs and prevents late saves', async () => {
    const a = await resetChat(true);
    await a.ask('Private question');
    const [conversation] = await history('list');
    const { id, destination } = conversation;
    sessionState['chat:8'] = structuredClone(sessionState['chat:7']);
    if (action === 'expire') {
      localState.askHistory[0].updatedAt = Date.now() - 8 * 86400000;
      await worker('settings', { values: { saveChatHistory: true, chatHistoryDays: 7 } });
    } else {
      await history(action, { id });
    }
    assert.equal(sessionState['chat:7'], undefined);
    assert.equal(sessionState['chat:8'], undefined);
    assert.equal(await history('save', { key, pageId, id, destination, conversation }), false);
    await a.ask('Attempt stale continuation');
    assert.equal(outgoing.length, 1);
    await a.ask('Start again');
    assert.equal(outgoing.length, 2);
    assert.deepEqual((await history('list')).flatMap((c) => c.turns.map((t) => t.question)), ['Start again']);
  });
}

// A rejected field must not silently change whether search is allowed.
for (const provider of ['perplexity', 'xai']) test(provider + ' preserves an explicit search opt-out on HTTP 400', async (t) => {
  t.after(() => { globalThis.fetch = noNetwork; });
  const requests = [];
  const profile = cfg.defaultProfile(provider);
  const field = provider === 'perplexity' ? 'disable_search' : 'search_parameters';
  globalThis.fetch = async (url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1
      ? new Response(JSON.stringify({ error: { message: 'Unknown field: ' + field } }), { status: 400 })
      : new Response(
          'data: {"choices":[{"delta":{"content":"Example"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200 },
        );
  };
  let last;
  try {
    await performLlmChat(
      {
        profile,
        key: 'fake-key',
        messages: [{ role: 'user', content: 'example' }],
        allowWebSearch: false,
      },
      (msg) => (last = msg),
    );
  } catch (err) {
    last = { type: 'error', message: err.message };
  }
  assert.ok(requests.length > 0, 'Provider did not make a request');
  const flags = requests.map((r) => r[field] ?? 'OMITTED');
  const guarded = flags.every((v) => (provider === 'perplexity' ? v === true : v?.mode === 'off'));
  assert.ok(guarded);
  assert.equal(requests.length, 1);
  assert.equal(last.type, 'error');
  assert.match(last.message, /web search disabled/i);
});

test('a compatible token-limit retry keeps search disabled on every attempt', async (t) => {
  const requests = [];
  t.after(() => { globalThis.fetch = noNetwork; });
  globalThis.fetch = async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) return new Response('max_tokens not supported. Use max_completion_tokens', { status: 400 });
    return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  };
  let last;
  await performLlmChat({
    profile: cfg.defaultProfile('perplexity'), key: 'fake-key', maxOutputTokens: 512,
    messages: [{ role: 'user', content: 'Example' }], allowWebSearch: false,
  }, (m) => { last = m; });
  assert.equal(last.type, 'done');
  assert.deepEqual(requests.map((r) => r.disable_search), [true, true]);
  assert.equal(requests[1].max_completion_tokens, 512);
});

// Only the operations used by export-store.mjs are implemented. This tests key
// selection and what is visible between commits, not native IDB durability.
function memoryDatabase() {
  const tables = new Map();
  const db = {
    objectStoreNames: { contains: (name) => tables.has(name) },
    createObjectStore(name, { keyPath }) {
      tables.set(name, { rows: new Map(), keyPath });
      return { createIndex: empty };
    },
    transaction() {
      let remaining = 0;
      const tx = {
        abort() { tx.onabort?.(); },
        objectStore(name) {
          const { rows, keyPath } = tables.get(name);
          const schedule = (fn) => {
            const request = {};
            remaining++;
            queueMicrotask(() => {
              request.result = structuredClone(fn());
              request.onsuccess?.();
              remaining--;
              if (remaining === 0) tx.oncomplete?.();
            });
            return request;
          };
          return {
            put: (val) =>
              schedule(() => {
                rows.set(val[keyPath], structuredClone(val));
                return val[keyPath];
              }),
            get: (k) => schedule(() => rows.get(k)),
            getAll: () => schedule(() => [...rows.values()]),
            getAllKeys: () => schedule(() => [...rows.keys()]),
            delete: (k) => schedule(() => rows.delete(k)),
            clear: () => schedule(() => rows.clear()),
            index: () => ({
              getAllKeys: (source) =>
                schedule(() => [...rows].filter(([, v]) => v.key === source).map(([k]) => k)),
            }),
          };
        },
      };
      return tx;
    },
  };
  return {
    tables,
    open() {
      const req = { result: db };
      queueMicrotask(() => {
        if (!tables.size) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}
const original = {
  stem: 'old',
  snapshot: {
    source: url,
    metadata: { title: 'before' },
    collection: { status: 'complete' },
    stats: { errors: [] },
    comments: Array.from({ length: 5001 }, (_, i) => ({ id: 'old' + i, text: 'old' })),
  },
};

const transfer = (transferId, action, data = {}) =>
  worker('tab-handoff-' + action, { key, pageId, transferId, ...data }, contentSender);
const chunk = { index: 0, comments: [{ i: 'replacement', t: 'New comment' }] };
const finish = { meta: { totalChunks: 1, totalComments: 1, collection: { status: 'complete' } } };
async function resetStorage(t, cacheEnabled) {
  const db = memoryDatabase();
  store.setIndexedDbForTests(db);
  t.after(() => store.setIndexedDbForTests(null));
  sessionState.visits = { [tabId]: { key, pageId } };
  localState.settings = { cacheEnabled };
  localState.cacheIndex = {};
  if (cacheEnabled) {
    const { generation } = await store.putExportChunked(key, original, { tabId, pageId, defer: true });
    await worker('cache-register', { key, pageId, generation });
  }
  return db.tables;
}

test('tab removal and startup clean pending and legacy orphan data with caching off', async (t) => {
  const tables = await resetStorage(t, false);
  await transfer('first', 'chunk', chunk);
  assert.equal(tables.get('chunks').rows.size, 1);
  removed(tabId);
  alarm({ name: 'maintenance' });
  await history('list');
  for (const { rows } of tables.values()) assert.equal(rows.size, 0);
  tables.get('chunks').rows.set(key + '#0', { key });
  tables.get('avatars').rows.set(key, { key });
  startup();
  await history('list');
  for (const { rows } of tables.values()) assert.equal(rows.size, 0);
});

test('interrupting a replacement after row 5000 preserves all 5001 original records', async (t) => {
  const tables = await resetStorage(t, true);
  await transfer('second', 'chunk', {
    index: 0, comments: Array.from({ length: 5000 }, (_, i) => ({ i: 'new' + i, t: 'new' })),
  });
  assert.equal(tables.get('chunks').rows.size, 3);
  removed(tabId);
  await history('list');
  const saved = await store.readExportEntry(key);
  assert.deepEqual(saved.snapshot.comments.map((c) => c.id), original.snapshot.comments.map((c) => c.id));
  assert.equal(tables.get('chunks').rows.size, 2);
});

test('reject missing, repeated, incomplete and cancelled handoffs, then publish a valid replacement', async (t) => {
  const tables = await resetStorage(t, true);
  await assert.rejects(transfer('missing', 'finish', finish), /Missing/);
  await assert.rejects(transfer('gap', 'chunk', { ...chunk, index: 1 }), /Missing/);
  await transfer('repeat', 'chunk', chunk);
  await assert.rejects(transfer('repeat', 'chunk', chunk), /sequence/);
  await transfer('badcount', 'chunk', chunk);
  await assert.rejects(transfer('badcount', 'finish', { meta: { ...finish.meta, totalComments: 2 } }), /Incomplete/);
  await transfer('abort', 'chunk', chunk);
  await transfer('abort', 'abort');
  await assert.rejects(transfer('abort', 'finish', finish), /Missing/);
  assert.equal(tables.get('chunks').rows.size, 2);
  await transfer('valid', 'chunk', chunk);
  const originalMeta = await store.getExportMeta(key);
  assert.equal(originalMeta.totalComments, 5001);
  await transfer('valid', 'finish', finish);
  assert.equal((await store.readExportEntry(key)).snapshot.comments[0].id, 'replacement');
  await assert.rejects(store.readExportEntry(key, { meta: originalMeta }), /incomplete/);
  assert.equal(tables.get('chunks').rows.size, 1);
  assert.equal(tables.get('meta').rows.size, 1);
});

test('temporary page data does not replace a saved copy, even after panel registration', async (t) => {
  await resetStorage(t, true);
  localState.settings.cacheEnabled = false;
  await transfer('temp', 'chunk', chunk);
  const result = await transfer('temp', 'finish', finish);
  assert.equal(result.saved, false);
  assert.notEqual(result.storageKey, key);
  assert.equal((await worker('cache-check', { key, pageId })).storageKey, result.storageKey);
  assert.equal((await worker('read-cache', { key, pageId })).snapshot.comments[0].id, 'replacement');
  const { generation } = await store.putExportChunked(key, { markdown: 'local only' }, { defer: true, tabId, pageId });
  await worker('cache-register', { key, pageId, generation });
  assert.equal((await worker('read-cache', { key, pageId })).markdown, 'local only');
  assert.equal((await worker('read-cache', { key, pageId, explicit: true })).snapshot.comments.length, 5001);
  removed(tabId);
  await history('list');
  assert.equal(await store.getExportMeta(result.storageKey), null);
  assert.equal((await store.getExportMeta(key)).totalComments, 5001);
});

test('legacy snapshots with skipped replies reopen as partial without changing their stored rows', async (t) => {
  const tables = await resetStorage(t, false);
  await store.openExportDb();
  tables.get('meta').rows.set(key, {
    key, chunkCount: 1, totalComments: 1, snapshotMeta: {
      collection: { status: 'complete' }, stats: { errors: ['Reply thread skipped: HTTP 400'] },
    },
  });
  tables.get('chunks').rows.set(key + '#0', { key, index: 0, comments: chunk.comments });
  const entry = await store.readExportEntry(key);
  assert.equal(entry.snapshot.collection.status, 'partial');
  assert.equal(entry.snapshot.comments[0].id, 'replacement');
  await store.putExportChunked(key, { markdown: 'new' });
  assert.equal(tables.get('chunks').rows.size, 0);
});

test('an over-budget panel write stays temporary and cannot evict the last complete export', async (t) => {
  await resetStorage(t, true);
  localState.settings.cacheMB = 1;
  const { generation } = await store.putExportChunked(key, { markdown: 'x'.repeat(1000001) }, { defer: true, tabId, pageId });
  const result = await worker('cache-register', { key, pageId, generation, bytes: 1 });
  assert.equal(result.saved, false);
  assert.match(result.reason, /limit/);
  assert.equal((await store.readExportEntry(key)).snapshot.comments.length, 5001);
  assert.equal((await store.readExportEntry(result.storageKey)).markdown.length, 1000001);
});

for (const format of ['markdown', 'json']) test('downloaded ' + format + ' includes final partial status and body', async () => {
  let onMessage;
  let blob;
  const port = {
    onDisconnect: event, onMessage: { addListener: (fn) => { onMessage = fn; } },
    postMessage: (msg) => assert.equal(msg.type, 'done'),
  };
  vm.runInNewContext(code('loopback-host.js'), {
    Blob, YTCT, setTimeout: empty,
    chrome: { runtime: { connect: () => port, onMessage: event } },
    URL: { createObjectURL: (value) => { blob = value; return 'blob:example'; } },
    document: { body: dom, createElement: () => ({ click: empty, remove: empty }) },
  });
  const source = { key, pageId, mounted: true };
  const activeDirectExports = new Map();
  const messages = [];
  const run = vm.runInNewContext(functionBody('content.js', 'directExport') + '\ndirectExport', {
    ...YTCT, crypto, source, activeDirectExports, refreshDownloads: empty, sendAll: (m) => messages.push(m),
    page: async (_, current, { exportId }) => {
      const listener = activeDirectExports.get(exportId);
      listener.onMeta({ source: url, metadata: { title: 'Test' } });
      listener.onBatch([{ top: { id: 'parent', author: 'tester', text: 'Original text' } }]);
      return { status: 'partial', reason: 'Missing replies', failedReplyParents: ['parent'], tops: 1, requests: 2 };
    },
    worker: async (message) => {
      onMessage({ id: 1, type: message.type.replace('direct-export-', 'export-stream-'), payload: { streamId: 'stream', ...message } });
      return { streamId: 'stream', format };
    },
  });
  assert.equal((await run(source)).status, 'partial');
  const file = await blob.text();
  assert.ok(messages.some((m) => m.event === 'notice' && m.text.includes('Partial')));
  if (format === 'json') {
    const doc = JSON.parse(file);
    assert.equal(doc.collection.status, 'partial');
    assert.deepEqual(doc.collection.failedReplyParents, ['parent']);
    assert.equal(doc.comments[0].text, 'Original text');
  } else {
    assert.match(file, /^# YouTube comments export/);
    assert.match(file, /Collection: partial \(Missing replies\)/);
    assert.match(file, /Original text/);
    assert.doesNotMatch(file, /Collection: complete/);
  }
});

// Exercise the original collector through its message port with two simulated pages.
{
  const source = code('youtube.js');
  const key = 'video:testfixture';
  const url = YTCT.sourceLink(key);
  const head = {
    commentThreadRenderer: {
      commentViewModel: { commentId: 'parent' },
      replies: { continuationCommand: { token: 'nextReply' } },
    },
  };
  function page(items, posts) {
    return {
      onResponseReceivedEndpoints: [
        { appendContinuationItemsAction: { targetId: 'comments-section', continuationItems: items } },
      ],
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: posts.map((id) => ({
            payload: {
              commentEntityPayload: {
                properties: {
                  commentId: id,
                  content: { content: 'test ' + id },
                  replyLevel: id === 'parent' ? 0 : 1,
                },
                author: { displayName: '@fixture' },
                toolbar: { replyCount: id === 'parent' ? '1' : '0' },
              },
            },
          })),
        },
      },
    };
  }
  async function run(action, fail) {
    const calls = [],
      messages = [];
    let init;
    const noop = () => {};
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener: noop,
      visibilityState: 'hidden',
      title: 'Example',
    };
    const window = {
      addEventListener: (k, f) => {
        if (k === 'message') init = f;
      },
      removeEventListener: noop,
      postMessage: noop,
      ytInitialData: {
        currentVideoEndpoint: { watchEndpoint: { videoId: 'testfixture' } },
        itemSectionRenderer: {
          targetId: 'comments-section',
          contents: [
            {
              continuationItemRenderer: {
                continuationEndpoint: { continuationCommand: { token: 'first' } },
              },
            },
          ],
        },
      },
      ytInitialPlayerResponse: {
        videoDetails: { videoId: 'testfixture', title: 'Test', author: 'Demo' },
      },
      ytcfg: { data_: { INNERTUBE_API_KEY: 'fake', INNERTUBE_CONTEXT: { client: {} } } },
      fetch: async (url, init) => {
        const request = JSON.parse(init.body);
        calls.push(request.continuation);
        if (request.continuation === 'first') return Response.json(page([head], ['parent']));
        if (request.continuation === 'nextReply') {
          if (fail) return new Response('bad continuation', { status: 400 });
          return Response.json(page([{ commentViewModel: { commentId: 'child' } }], ['child']));
        }
        throw Error('unexpected request');
      },
    };
    class Port {
      postMessage(m) {
        messages.push(m);
      }
    }
    const port = new Port();
    vm.runInNewContext(source, {
      document,
      window,
      location: url,
      URL,
      URLSearchParams,
      TextEncoder,
      AbortController,
      setTimeout,
      clearTimeout,
      crypto,
      console,
      MessagePort: Port,
    });
    init({ source: window, origin: url.origin, data: { channel: 'ytct-page-init' }, ports: [port] });
    port.onmessage({ data: { id: 'a', action, key, exportId: 'q', fresh: true } });
    for (let i = 0; i < 100 && !messages.find((m) => m.id === 'a'); i++)
      await new Promise((r) => setTimeout(r, 10));
    const result = messages.find((m) => m.id === 'a');
    assert.ok(result && !result.error, JSON.stringify(result));
    const out = result.value;
    const ids = messages.flatMap(
      (m) =>
        m.comments?.map((c) => c.i) ||
        m.threads?.flatMap((t) => [t.top?.id, ...t.replies.map((r) => r.id)]) ||
        [],
    );
    const status = out.meta?.collection?.status || out.status;
    assert.equal(status, fail ? 'partial' : 'complete');
    if (fail) assert.deepEqual(Array.from(out.meta?.collection?.failedReplyParents || out.failedReplyParents), ['parent']);
    assert.deepEqual(calls, ['first', 'nextReply']);
    assert.deepEqual(ids, fail ? ['parent'] : ['parent', 'child']);
    if (fail && action === 'collect') {
      const before = calls.length;
      fail = false;
      const current = {
        key,
        pageId: 'abc',
        entry: {
          snapshot: {
            ...out.meta,
            comments: messages
              .filter((m) => m.event === 'finalize-chunk')
              .flatMap((m) => m.comments.map(YTCT.unpackComment)),
          },
        },
      };
      let refresh;

      const collect = vm.runInNewContext(
        [
          functionBody('sidepanel.mjs', 'countBaseline'),
          functionBody('sidepanel.mjs', 'collect'),
          'collect',
        ].join('\n'),
        {
          state: current,
          YTCT,
          tab: async (action, v) => {
            refresh = { action, ...v };
          },
          notice: console.error,
        },
      );
      await collect();
      port.onmessage({ data: { id: 'b', key, ...refresh } });
      for (let i = 0; i < 100 && !messages.find((m) => m.id === 'b'); i++)
        await new Promise((r) => setTimeout(r, 10));
      const after = messages.find((m) => m.id === 'b');
      assert.ok(after && !after.error, JSON.stringify(after));
      assert.ok(calls.slice(before).includes('nextReply'));
      assert.equal(after.value.meta.totalComments, 2);
      assert.equal(after.value.meta.collection.status, 'complete');
    }
  }
  for (const action of ['collect', 'direct-export'])
    for (const fail of [false, true]) {
      test(action + (fail ? ' marks skipped replies partial and allows recovery' : ' includes healthy replies'), () => run(action, fail));
    }
}

// Review regressions: full behavioral coverage for refresh lifecycle, saved-export protection,
// large-collection accounting, stable Ask citations, sort preference, overlay clearance,
// filtered citation jumps, regex refresh, and documentation updates.
{
  const ytSource = code('youtube.js');

  function makeCommentMutation(id, author, text, likes = '0', published = '1 minute ago', replyLevel = 0) {
    return {
      payload: {
        commentEntityPayload: {
          properties: { commentId: id, content: { content: text }, publishedTime: published, replyLevel },
          author: { displayName: '@' + author, channelId: 'UC' + id.padEnd(22, '0').slice(0, 22) },
          toolbar: { likeCountNotliked: likes, replyCount: '0' },
        },
      },
    };
  }

  function makeCommentPage({ comments, countText = '', sortMenu = null, nextToken = '' }) {
    const items = [];
    if (countText || sortMenu) {
      items.push({
        commentsHeaderRenderer: {
          ...(countText ? { countText: { simpleText: countText } } : {}),
          ...(sortMenu ? { sortMenu: { sortFilterSubMenuRenderer: { subMenuItems: sortMenu } } } : {}),
        },
      });
    }
    for (const c of comments) {
      items.push({ commentThreadRenderer: { commentViewModel: { commentId: c.id } } });
    }
    if (nextToken) {
      items.push({
        continuationItemRenderer: {
          continuationEndpoint: { continuationCommand: { token: nextToken } },
        },
      });
    }
    return {
      onResponseReceivedEndpoints: [
        { appendContinuationItemsAction: { targetId: 'comments-section', continuationItems: items } },
      ],
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: comments.map((c) => makeCommentMutation(c.id, c.author, c.text, c.likes || '0', c.published || '1 minute ago')),
        },
      },
    };
  }

  function makeInitialNextData(videoId, seedToken) {
    return {
      currentVideoEndpoint: { watchEndpoint: { videoId } },
      itemSectionRenderer: {
        targetId: 'comments-section',
        contents: [
          {
            continuationItemRenderer: {
              continuationEndpoint: { continuationCommand: { token: seedToken } },
            },
          },
        ],
      },
    };
  }

  function bootCollector({ videoId, initialToken, fetchImpl }) {
    const vidKey = 'video:' + videoId;
    const vidUrl = YTCT.sourceLink(vidKey);
    const messages = [];
    let init;
    const noop = () => {};
    const document = {
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener: noop,
      visibilityState: 'hidden',
      title: 'Example',
    };
    const window = {
      addEventListener: (k, f) => { if (k === 'message') init = f; },
      removeEventListener: noop,
      postMessage: noop,
      ytInitialData: makeInitialNextData(videoId, initialToken),
      ytInitialPlayerResponse: { videoDetails: { videoId, title: 'Review Fixture', author: 'Creator' } },
      ytcfg: { data_: { INNERTUBE_API_KEY: 'fake', INNERTUBE_CONTEXT: { client: {} } } },
      fetch: fetchImpl,
    };
    class Port {
      postMessage(m) { messages.push(m); }
    }
    const port = new Port();
    vm.runInNewContext(ytSource, {
      document, window, location: vidUrl, URL, URLSearchParams, TextEncoder,
      AbortController, AbortSignal, setTimeout, clearTimeout, crypto, console, MessagePort: Port,
    });
    init({ source: window, origin: vidUrl.origin, data: { channel: 'ytct-page-init' }, ports: [port] });
    async function rpc(id, payload) {
      port.onmessage({ data: { id, key: vidKey, ...payload } });
      for (let i = 0; i < 200 && !messages.find((m) => m.id === id); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const reply = messages.find((m) => m.id === id);
      assert.ok(reply, 'Missing collector reply for ' + id);
      if (reply.error) throw new Error(reply.error);
      return reply.value;
    }
    function chunksFor(transferId) {
      return messages
        .filter((m) => m.event === 'finalize-chunk' && m.transferId === transferId)
        .sort((a, b) => a.index - b.index)
        .flatMap((m) => m.comments);
    }
    return { vidKey, window, rpc, chunksFor, messages };
  }

  function makeMergePanelContext({ current, tabNum = tabId, page = pageId, cacheEnabled = true, sender = panelSender, extra = {} }) {
    const notices = [];
    const toasts = [];
    const viewer = {
      list: { scrollTop: 0 },
      load: empty,
      ...extra.viewer,
    };
    const box = vm.createContext({
      YTCT,
      TextEncoder,
      normalizeEntry,
      hasIndexedDb: store.hasIndexedDb,
      putExportChunked: store.putExportChunked,
      deleteExport: store.deleteExport,
      getExportAvatars: store.getExportAvatars,
      readExportEntry: store.readExportEntry,
      loadEntryFromIdb: (storageKey) => store.readExportEntry(storageKey, { includeAvatars: false }),
      worker: (type, values) => worker(type, values, sender),
      tabId: tabNum,
      state: current,
      settings: { ...YTCT.settingsDefaults, cacheEnabled, autoRefreshEnabled: true, autoRefreshMinNew: 3, autoRefreshMinutes: 0 },
      viewer,
      newCommentsCount: 0,
      updatePageHeader: empty,
      startCountPolling: empty,
      notice: (msg) => notices.push(msg),
      showToast: (msg) => toasts.push(msg),
      adoptEntry: (entry, opts = {}) => {
        current.entry = entry;
        if (opts.savedGeneration !== undefined) current.savedGeneration = opts.savedGeneration || '';
        if (opts.savedAt !== undefined) current.savedAt = Number(opts.savedAt) || 0;
        viewer.load(entry, opts);
      },
      ...extra,
    });
    vm.runInContext(
      [
        'countBaseline',
        'canAutoRefresh',
        'maybeAutoRefresh',
        'persistEntryToStore',
        'buildMergedDeltaEntry',
        'mergeDeltaEntry',
        'receiveEntry',
      ].map((n) => functionBody('sidepanel.mjs', n)).join('\n'),
      box,
    );
    return { box, notices, toasts };
  }

  test('auto-refresh fetches fresh continuation tokens instead of reusing stale page-load tokens and recovers all new comments', async (t) => {
    await resetStorage(t, false);
    const initialSix = Array.from({ length: 6 }, (_, i) => ({
      id: 'c' + (6 - i), author: 'user' + (6 - i), text: 'Original ' + (6 - i), published: (i + 2) + ' minutes ago',
    }));
    const addedThree = [
      { id: 'c9', author: 'user9', text: 'Brand new 9', published: '1 second ago' },
      { id: 'c8', author: 'user8', text: 'Brand new 8', published: '2 seconds ago' },
      { id: 'c7', author: 'user7', text: 'Brand new 7', published: '3 seconds ago' },
    ];
    let liveHasNine = false;
    const requests = [];
    const sortMenuV1 = [
      { title: 'Top comments', selected: true, serviceEndpoint: { continuationCommand: { token: 'v1_top' } } },
      { title: 'Newest first', selected: false, serviceEndpoint: { continuationCommand: { token: 'v1_newest' } } },
    ];
    const sortMenuV2 = [
      { title: 'Top comments', selected: true, serviceEndpoint: { continuationCommand: { token: 'v2_top' } } },
      { title: 'Newest first', selected: false, serviceEndpoint: { continuationCommand: { token: 'v2_newest' } } },
    ];
    const collector = bootCollector({
      videoId: 'refresh1234',
      initialToken: 'v1_seed',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body.continuation || 'next:' + body.videoId);
        if (body.videoId) {
          return Response.json(makeInitialNextData(body.videoId, liveHasNine ? 'v2_seed' : 'v1_seed'));
        }
        if (body.continuation === 'v1_seed' || body.continuation === 'v1_newest') {
          return Response.json(makeCommentPage({ comments: initialSix, countText: '6 Comments', sortMenu: sortMenuV1 }));
        }
        if (body.continuation === 'v2_seed') {
          return Response.json(makeCommentPage({ comments: initialSix, countText: '9 Comments', sortMenu: sortMenuV2 }));
        }
        if (body.continuation === 'v2_newest') {
          return Response.json(makeCommentPage({
            comments: [...addedThree, ...initialSix],
            countText: '9 Comments',
            sortMenu: [
              { title: 'Top comments', selected: false, serviceEndpoint: { continuationCommand: { token: 'v2_top' } } },
              { title: 'Newest first', selected: true, serviceEndpoint: { continuationCommand: { token: 'v2_newest' } } },
            ],
          }));
        }
        throw new Error('Unexpected token: ' + JSON.stringify(body));
      },
    });

    // 1. Initial collection gets 6 comments.
    const initRes = await collector.rpc('init', { action: 'collect', fresh: true });
    const initComments = collector.chunksFor(initRes.transferId).map(YTCT.unpackComment);
    assert.equal(initComments.length, 6);
    assert.equal(initRes.meta.reportedCount, 6);

    // 2. Three new comments arrive on the live server. Count check detects 9.
    liveHasNine = true;
    const countRes = await collector.rpc('chk', { action: 'check-count' });
    assert.equal(countRes.count, 9);

    // 3. Auto-refresh triggers incremental collect -> must request fresh /next -> v2_seed -> v2_newest (NOT stale v1_seed!).
    const beforeRefreshIdx = requests.length;
    const current = {
      key: collector.vidKey,
      pageId,
      lastCollectWasAuto: true,
      pendingAutoRefreshTarget: 9,
      entry: {
        stem: 'refresh-test',
        snapshot: {
          ...initRes.meta,
          comments: initComments,
        },
      },
    };
    const refreshRes = await collector.rpc('ref', {
      action: 'collect',
      refresh: true,
      knownIds: initComments.map((c) => c.id),
      knownAllIds: initComments.map((c) => c.id),
      knownReplyCounts: {},
      baselineCount: 6,
    });
    const refreshRequests = requests.slice(beforeRefreshIdx);
    assert.equal(refreshRequests[0], 'next:refresh1234', 'incremental refresh must request a fresh live seed first');
    assert.ok(!refreshRequests.includes('v1_seed'), 'incremental refresh must never reuse stale page-load token');
    assert.ok(refreshRequests.includes('v2_newest'), 'incremental refresh must follow the fresh Newest token');

    const deltaComments = collector.chunksFor(refreshRes.transferId);
    assert.equal(deltaComments.length, 3);
    assert.equal(refreshRes.meta.reportedCount, 9);

    // 4. Merging delta saves all 9 comments and marks complete.
    sessionState.visits = { [tabId]: { key: collector.vidKey, pageId } };
    const { box } = makeMergePanelContext({
      current,
      cacheEnabled: false,
      extra: { document: { visibilityState: 'visible' } },
    });
    await box.mergeDeltaEntry(current, { ...refreshRes.meta, comments: deltaComments });
    assert.equal(current.entry.snapshot.comments.length, 9);
    assert.equal(current.entry.snapshot.reportedCount, 9);
    assert.equal(current.entry.snapshot.collection.status, 'complete');

    // 5. Safeguard: if a count-triggered auto-refresh ever gets a stale 0-addition response reporting 6 < 9,
    // it must NOT stamp reportedCount=9 or suppress future refreshes.
    const staleCurrent = {
      key: collector.vidKey,
      pageId,
      lastCollectWasAuto: true,
      pendingAutoRefreshTarget: 9,
      entry: structuredClone({
        stem: 'refresh-test',
        snapshot: { ...initRes.meta, reportedCount: 6, comments: initComments },
      }),
    };
    const stalePanel = makeMergePanelContext({
      current: staleCurrent,
      cacheEnabled: false,
      extra: { document: { visibilityState: 'visible' } },
    });
    await stalePanel.box.mergeDeltaEntry(staleCurrent, {
      ...initRes.meta,
      reportedCount: 6,
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      comments: [],
    });
    assert.equal(staleCurrent.entry.snapshot.reportedCount, 6, 'stale empty auto-refresh must not inflate reportedCount to 9');
    assert.equal(staleCurrent.lastAutoRefreshLiveCount || 0, 0, 'stale empty auto-refresh must not lock out future count-triggered refreshes');
    assert.equal(stalePanel.box.newCommentsCount, 3, 'pending +3 new comments indicator must remain visible');
  });

  test('persistent storage protects complete saved exports from failed refreshes and stale cross-tab empty refreshes', async (t) => {
    await resetStorage(t, false);
    const tab2Id = 8;
    const page2Id = 'p2';
    const tab2Sender = { id: 'demo', url: chrome.runtime.getURL('sidepanel.html?tab=' + tab2Id) };
    sessionState.visits = {
      [tabId]: { key, pageId },
      [tab2Id]: { key, pageId: page2Id },
    };
    localState.settings = { cacheEnabled: true, cacheMB: 100 };
    localState.cacheIndex = {};

    const makeSnap = (ids, exportedAt, status = 'complete') => ({
      stem: 'saved-test',
      snapshot: {
        source: url,
        metadata: { title: 'Saved test' },
        exportedAt,
        reportedCount: ids.length,
        collection: { status, reason: status === 'complete' ? 'done' : 'network error', pendingPages: 0, limitReached: false },
        stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
        comments: ids.map((id, i) => ({ id, author: 'u' + i, text: 'Body ' + id, likes: '1', seq: i })),
      },
    });

    // Save initial complete 6-comment export (G1).
    const base6 = makeSnap(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], '2026-12-15T10:00:00.000Z');
    const { generation: g1 } = await store.putExportChunked(key, base6, { defer: true, tabId, pageId });
    const reg1 = await worker('cache-register', { key, pageId, generation: g1 });
    assert.equal(reg1.saved, true);

    // Scenario A1: Failed refresh with 0 additions must neither downgrade in-memory entry nor saved IDB copy.
    const tab1State = {
      key,
      pageId,
      savedGeneration: reg1.generation,
      savedAt: reg1.savedAt,
      entry: structuredClone(base6),
    };
    const panel1 = makeMergePanelContext({ current: tab1State, tabNum: tabId, page: pageId, cacheEnabled: true, sender: panelSender });
    await panel1.box.mergeDeltaEntry(tab1State, {
      exportedAt: '2026-12-15T10:01:00.000Z',
      reportedCount: 6,
      collection: { status: 'partial', reason: 'HTTP 500 on /next', pendingPages: 1, limitReached: false },
      stats: { requests: 1, attempts: 2, sort: '', errors: ['HTTP 500'] },
      comments: [],
    });
    assert.equal(tab1State.entry.snapshot.collection.status, 'complete');
    assert.equal((await store.readExportEntry(key)).snapshot.collection.status, 'complete');

    // Scenario A2: Failed refresh with 1 new comment (partial) must NOT downgrade the complete saved export in IDB.
    await panel1.box.mergeDeltaEntry(tab1State, {
      exportedAt: '2026-12-15T10:02:00.000Z',
      reportedCount: 7,
      collection: { status: 'partial', reason: 'Reply thread skipped', pendingPages: 0, limitReached: false, failedReplyParents: ['c7'] },
      stats: { requests: 2, attempts: 2, sort: '', errors: ['Reply thread skipped: HTTP 400'] },
      comments: [{ i: 'c7', a: 'u7', t: 'Partial arrival' }],
    });
    const afterPartialSaved = await store.readExportEntry(key);
    assert.equal(afterPartialSaved.snapshot.collection.status, 'complete', 'partial refresh must never downgrade a complete saved export');
    assert.equal(afterPartialSaved.snapshot.comments.length, 6);

    // Scenario B1: Tab 2 refreshes and saves a newer 7-comment complete export (G2).
    const tab2State = {
      key,
      pageId: page2Id,
      savedGeneration: reg1.generation,
      savedAt: reg1.savedAt,
      entry: structuredClone(base6),
    };
    const panel2 = makeMergePanelContext({ current: tab2State, tabNum: tab2Id, page: page2Id, cacheEnabled: true, sender: tab2Sender });
    await panel2.box.mergeDeltaEntry(tab2State, {
      exportedAt: '2026-12-15T10:05:00.000Z',
      reportedCount: 7,
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
      comments: [{ i: 'c7', a: 'u7', t: 'Saved by tab 2' }],
    });
    const savedAfterTab2 = await store.readExportEntry(key);
    assert.equal(savedAfterTab2.snapshot.comments.length, 7);
    assert.ok(savedAfterTab2.snapshot.comments.some((c) => c.id === 'c7'));

    // Older Tab 1 (still on G1 with 6 comments) runs an empty refresh -> must NOT overwrite G2 or remove c7!
    tab1State.entry = structuredClone(base6);
    tab1State.savedGeneration = reg1.generation;
    tab1State.savedAt = reg1.savedAt;
    await panel1.box.mergeDeltaEntry(tab1State, {
      exportedAt: '2026-12-15T10:06:00.000Z',
      reportedCount: 6,
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
      comments: [],
    });
    const savedAfterTab1Empty = await store.readExportEntry(key);
    assert.equal(savedAfterTab1Empty.snapshot.comments.length, 7, 'older tab empty refresh must not remove comments saved by another tab');
    assert.ok(savedAfterTab1Empty.snapshot.comments.some((c) => c.id === 'c7'));
    assert.equal(tab1State.entry.snapshot.comments.length, 7, 'older tab should rebase onto the newer saved copy');

    // Scenario B2: Direct concurrent stale refresh where Tab 1 has an unseen comment c8 on stale base G1 ->
    // storage guard rejects stale overwrite and Tab 1 rebases onto G2 to save all 8 comments (c1..c8).
    tab1State.entry = structuredClone(base6);
    tab1State.savedGeneration = reg1.generation;
    tab1State.savedAt = reg1.savedAt;
    await panel1.box.mergeDeltaEntry(tab1State, {
      exportedAt: '2026-12-15T10:07:00.000Z',
      reportedCount: 8,
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
      comments: [{ i: 'c8', a: 'u8', t: 'Added in tab 1' }],
    });
    const savedUnion = await store.readExportEntry(key);
    const unionIds = new Set(savedUnion.snapshot.comments.map((c) => c.id));
    assert.equal(unionIds.size, 8);
    assert.ok(unionIds.has('c7') && unionIds.has('c8'), 'rebased refresh must keep comments from both tabs');
  });

  test('large 70,000-comment collection under 15 MiB compact limit validates and refreshes cleanly', async (t) => {
    await resetStorage(t, false);
    // Construct 70,000 comments (~14.7 MiB compact, >19 MiB expanded) matching the review reproduction.
    const body = 'x'.repeat(100);
    const comments = Array.from({ length: 70000 }, (_, i) => ({
      id: 'Ugw' + String(i).padStart(18, '0'),
      parent: null,
      author: 'author_' + (i % 500),
      authorChannelId: 'UC' + String(i % 500).padStart(22, '0'),
      text: body,
      published: '2 days ago',
      likes: String(i % 100),
      replyCount: '',
      seq: i,
    }));
    const rawEntry = {
      stem: 'large-70k',
      snapshot: {
        source: url,
        metadata: { title: 'Large Video', channel: 'BigChannel' },
        exportedAt: '2026-12-15T10:00:00.000Z',
        reportedCount: 70000,
        collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
        stats: { requests: 3500, attempts: 3500, sort: 'Newest first', errors: [] },
        comments,
      },
    };
    const compactBytes = YTCT.compactCommentsByteSize(comments);
    const expandedBytes = new TextEncoder().encode(JSON.stringify(rawEntry)).byteLength;
    assert.ok(compactBytes < 15 * 1024 * 1024, 'fixture must fit under 15 MiB compact (' + compactBytes + ')');
    assert.ok(expandedBytes > 19 * 1024 * 1024, 'fixture must exceed 19 MiB expanded (' + expandedBytes + ')');

    const normalized = normalizeEntry(key, rawEntry, { maxLimitMB: 15 });
    assert.equal(normalized.snapshot.comments.length, 70000);

    // Refresh with 0 additions succeeds cleanly without throwing a size-limit error.
    const current = { key, pageId, entry: normalized };
    const { box } = makeMergePanelContext({ current, cacheEnabled: false });
    await box.mergeDeltaEntry(current, {
      exportedAt: '2026-12-15T10:05:00.000Z',
      reportedCount: 70000,
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
      comments: [],
    });
    assert.equal(current.entry.snapshot.comments.length, 70000);
    assert.equal(current.entry.snapshot.collection.status, 'complete');
    assert.equal(current.entry.snapshot.collection.limitReached, false);

    // Additions that exceed the 15 MiB compact limit stop cleanly at limitReached without throwing.
    const bigAdditions = Array.from({ length: 2000 }, (_, i) => ({
      i: 'extra_' + i, a: 'extra', t: 'y'.repeat(500),
    }));
    await box.mergeDeltaEntry(current, {
      exportedAt: '2026-12-15T10:06:00.000Z',
      reportedCount: 72000,
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
      comments: bigAdditions,
    });
    assert.equal(current.entry.snapshot.collection.limitReached, true);
    assert.equal(current.entry.snapshot.collection.status, 'partial');
    assert.ok(current.entry.snapshot.comments.length > 70000 && current.entry.snapshot.comments.length < 72000);

    // Genuinely oversized compact snapshots (> 19 MiB compact) are still rejected.
    const giantComments = Array.from({ length: 1200 }, (_, i) => ({
      id: 'giant_' + i, author: 'g', text: 'z'.repeat(18000),
    }));
    assert.throws(() => normalizeEntry(key, {
      stem: 'too-big',
      snapshot: { ...rawEntry.snapshot, comments: giantComments },
    }, { maxLimitMB: 15 }), /19 MiB/);
  });

  test('Ask citations remain stable across refreshes and comment reorderings in follow-up prompts', async () => {
    const alice = { id: 'c_alice', author: 'Alice', text: 'Alice insight', likes: '50', published: '5 minutes ago', seq: 0 };
    const bob = { id: 'c_bob', author: 'Bob', text: 'Bob reply', likes: '10', published: '4 minutes ago', seq: 1 };
    const carol = { id: 'c_carol', author: 'Carol', text: 'Carol arrived later', likes: '90', published: '1 second ago', seq: 0 };

    // 1. Direct commentRows & buildAiContext stability even when Carol is prepended before Alice.
    const entry1 = { snapshot: { source: url, metadata: { title: 'Citations' }, collection: { status: 'complete' }, stats: { errors: [] }, comments: [alice, bob] } };
    const rows1 = YTCT.commentRows(entry1);
    const aliceRow1 = rows1.find((r) => r.comment.id === 'c_alice');
    assert.equal(aliceRow1.ref, 'C1');

    const entry2Prepended = { snapshot: { ...entry1.snapshot, comments: [carol, alice, bob] } };
    const turnHistory = [
      { role: 'user', content: 'Who gave the main insight?' },
      { role: 'assistant', content: 'Alice gave it in [C1].', comments: [['C1', 'c_alice']] },
    ];
    // Even if a caller passes freshly re-numbered commentRows without existingRefs, buildAiContext preserves history refs!
    const ctx = YTCT.buildAiContext(
      { entry: entry2Prepended, meta: entry2Prepended.snapshot.metadata, key, contextWindow: 32768, commentRows: YTCT.commentRows(entry2Prepended) },
      turnHistory,
      'What did Carol add?',
      YTCT.settingsDefaults,
    );
    const followUpPrompt = ctx.messages.at(-1).content;
    assert.match(followUpPrompt, /\[C1\] @Alice/);
    assert.doesNotMatch(followUpPrompt, /\[C1\] @Carol/);
    assert.equal(ctx.links.comments.get('C1'), 'c_alice');
    assert.notEqual(ctx.links.comments.get('C1'), 'c_carol');

    // 2. Full sidepanel ask() flow across Turn 1 -> refresh adding Carol -> Turn 2 follow-up.
    const panel = await resetChat(false);
    panel.state.entry = structuredClone(entry1);
    await panel.ask('Summarize Alice');
    const firstSent = outgoing.at(-1).messages.at(-1).content;
    assert.match(firstSent, /\[C1\] @Alice/);
    assert.match(firstSent, /\[C2\] @Bob/);

    // Simulate a refresh that prepends Carol or reorders comments.
    panel.state.entry = structuredClone(entry2Prepended);
    await panel.ask('Compare with Carol');
    const secondSent = outgoing.at(-1).messages.at(-1).content;
    assert.match(secondSent, /\[C1\] @Alice/, 'Alice must keep [C1] in follow-up turn');
    assert.match(secondSent, /\[C2\] @Bob/, 'Bob must keep [C2] in follow-up turn');
    assert.match(secondSent, /\[C3\] @Carol/, 'Carol must get a new citation number [C3]');
  });

  test('oversized collection honors Newest sort preference even after YouTube preloads Top comments before Collect starts', async () => {
    const topPage1 = Array.from({ length: 5 }, (_, i) => ({
      id: 'top1_' + i, author: 'topper' + i, text: 'Top page 1 #' + i, likes: String(5000 - i),
    }));
    const topPage2 = Array.from({ length: 5 }, (_, i) => ({
      id: 'top2_' + i, author: 'topper2_' + i, text: 'Top page 2 #' + i, likes: String(4000 - i),
    }));
    const newestPage1 = Array.from({ length: 5 }, (_, i) => ({
      id: 'new1_' + i, author: 'newer' + i, text: 'Newest page 1 #' + i, likes: '1', published: (i + 1) + ' seconds ago',
    }));
    const oversizedSortMenu = [
      { title: 'Top comments', selected: true, serviceEndpoint: { continuationCommand: { token: 'oversized_top_1' } } },
      { title: 'Newest first', selected: false, serviceEndpoint: { continuationCommand: { token: 'oversized_newest_1' } } },
    ];
    const requestedTokens = [];
    const collector = bootCollector({
      videoId: 'oversized99',
      initialToken: 'oversized_top_1',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        requestedTokens.push(body.continuation || 'next');
        if (body.continuation === 'oversized_top_1') {
          return Response.json(makeCommentPage({
            comments: topPage1,
            countText: '120,000 Comments',
            sortMenu: oversizedSortMenu,
            nextToken: 'oversized_top_2',
          }));
        }
        if (body.continuation === 'oversized_top_2') {
          return Response.json(makeCommentPage({ comments: topPage2 }));
        }
        if (body.continuation === 'oversized_newest_1') {
          return Response.json(makeCommentPage({
            comments: newestPage1,
            countText: '120,000 Comments',
            sortMenu: [
              { title: 'Top comments', selected: false, serviceEndpoint: { continuationCommand: { token: 'oversized_top_1' } } },
              { title: 'Newest first', selected: true, serviceEndpoint: { continuationCommand: { token: 'oversized_newest_1' } } },
            ],
          }));
        }
        throw new Error('Unexpected fetch: ' + JSON.stringify(body));
      },
    });

    // Simulate YouTube itself loading Top comments BEFORE Collect is clicked.
    await collector.window.fetch('https://www.youtube.com/youtubei/v1/next?key=fake', {
      method: 'POST',
      body: JSON.stringify({ continuation: 'oversized_top_1' }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // Now start collection with both preferences set to Newest (fresh: false, just like clicking Collect).
    const res = await collector.rpc('collect-newest', {
      action: 'collect',
      fresh: false,
      preferredSort: 'newest',
      oversizedCollectSort: 'newest',
      commentSizeLimitMB: 15,
    });
    const collectedIds = collector.chunksFor(res.transferId).map((c) => c.i);
    assert.ok(requestedTokens.includes('oversized_newest_1'), 'collector must switch to Newest continuation');
    assert.ok(!requestedTokens.includes('oversized_top_2'), 'collector must not continue paginating Top order');
    assert.deepEqual(collectedIds, newestPage1.map((c) => c.id));
    assert.equal(res.meta.stats.sort, 'Newest first');
  });

  test('Ask overlay clearance CSS, filtered reply citation jumps, regex auto-refresh, and updated docs', async () => {
    // 1. Ask overlay bottom clearance: CSS wires --overlay-inset into #comments bottom padding and scroll-padding-bottom.
    const css = code('sidepanel.css');
    assert.match(css, /\.feed-stage\s*\{[^}]*--overlay-inset:\s*0px;/);
    assert.match(css, /#comments\s*\{[^}]*padding:\s*5px 0 calc\(10px \+ var\(--overlay-inset,\s*0px\)\);/);
    assert.match(css, /#comments\s*\{[^}]*scroll-padding-bottom:\s*calc\(10px \+ var\(--overlay-inset,\s*0px\)\);/);

    // Verify syncOverlayInset sets --overlay-inset from #ask-overlay-stack height.
    const stageProps = new Map();
    const syncOverlayInset = vm.runInNewContext(functionBody('sidepanel.mjs', 'syncOverlayInset') + '\nsyncOverlayInset', {
      byId: (id) => id === 'feed-stage'
        ? { style: { setProperty: (k, v) => stageProps.set(k, v) } }
        : id === 'ask-overlay-stack'
          ? { getBoundingClientRect: () => ({ height: 245.4 }) }
          : null,
    });
    syncOverlayInset();
    assert.equal(stageProps.get('--overlay-inset'), '246px');

    // 2. Filtered citation navigation: clicking a citation for a filtered-out reply reveals it in full thread context.
    const prevDoc = globalThis.document;
    const prevRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = undefined;
    const makeNode = (tag) => {
      const classes = new Set();
      const attrs = new Map();
      const listeners = new Map();
      const node = {
        tagName: tag.toUpperCase(),
        children: [],
        parentElement: null,
        style: { setProperty() {} },
        dataset: {},
        textContent: '',
        hidden: false,
        checked: false,
        disabled: false,
        scrollTop: 0,
        clientHeight: 400,
        scrollHeight: 1000,
        clientWidth: 340,
        classList: {
          add: (...c) => c.forEach((x) => classes.add(x)),
          remove: (...c) => c.forEach((x) => classes.delete(x)),
          toggle: (c, f) => {
            const on = f === undefined ? !classes.has(c) : !!f;
            if (on) classes.add(c); else classes.delete(c);
            return on;
          },
          contains: (c) => classes.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.get(k) ?? null,
        append(...items) {
          for (const item of items) {
            if (item && typeof item === 'object') {
              if (item.tagName === 'FRAGMENT') this.append(...item.children);
              else { item.parentElement = this; this.children.push(item); }
            }
          }
        },
        prepend(...items) {
          for (const item of [...items].reverse()) {
            if (item && typeof item === 'object') { item.parentElement = this; this.children.unshift(item); }
          }
        },
        replaceChildren(...items) { this.children = []; this.append(...items); },
        closest: () => null,
        querySelector: () => null,
        remove: empty,
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        getBoundingClientRect() {
          if (this === list) return { top: 0, bottom: 400, left: 0, right: 340, height: 400 };
          return { top: 100, bottom: 160, left: 0, right: 340, height: 60 };
        },
      };
      return node;
    };
    let list;
    globalThis.document = {
      documentElement: makeNode('html'),
      createElement: (tag) => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
      createDocumentFragment: () => makeNode('fragment'),
    };
    try {
      list = makeNode('main');
      const view = new CommentsView({
        list, count: makeNode('span'), follow: makeNode('button'),
        timestampOnly: makeNode('input'), seek: async () => true,
      });
      view.reset(key);
      view.load({
        snapshot: {
          comments: [
            { id: 'root1', author: 'alice', text: 'needle root comment', likes: '50' },
            { id: 'rep_match', parent: 'root1', author: 'bob', text: 'needle reply', likes: '5' },
            { id: 'rep_hidden', parent: 'root1', author: 'carol', text: 'unrelated reply without keyword', likes: '0' },
          ],
        },
      });
      view.setSearchState({ query: 'needle', searchMode: 'exact', isRegex: false, filters: defaultFilters() });
      assert.equal(view.nodes.has('root1'), true);
      assert.equal(view.nodes.has('rep_hidden'), false, 'filtered-out reply starts hidden');

      // Non-citation jump to hidden reply must return false instead of pretending success.
      assert.equal(view.jump('rep_hidden', false), false);

      // Citation jump reveals rep_hidden via fullThreads and renders it in DOM!
      assert.equal(view.jump('rep_hidden', true), true);
      assert.equal(view.nodes.has('rep_hidden'), true, 'citation jump must render the filtered-out reply');
      assert.equal(view.fullThreads.has('root1'), true);

      // 3. Regex search results refresh automatically when adoptEntry loads new matching comments.
      view.reset(key);
      const initialRegexEntry = {
        snapshot: {
          exportedAt: '2026-12-15T10:00:00.000Z',
          comments: [
            { id: 'm1', author: 'a', text: 'token_1 match', likes: '10' },
            { id: 'm2', author: 'b', text: 'token_2 match', likes: '8' },
            { id: 'other', author: 'c', text: 'nothing here', likes: '5' },
          ],
        },
      };
      const refreshedRegexEntry = {
        snapshot: {
          exportedAt: '2026-12-15T10:01:00.000Z',
          comments: [
            ...initialRegexEntry.snapshot.comments,
            { id: 'm3', author: 'd', text: 'token_3 arrived on refresh', likes: '2' },
          ],
        },
      };
      const panelBox = vm.createContext({
        YTCT,
        viewer: view,
        state: { key, pageId, entry: null },
        settings: { ...YTCT.settingsDefaults },
        mode: 'search',
        query: { value: 'token_\\d+' },
        searchDraft: 'token_\\d+',
        searchMode: 'fuzzy',
        searchIsRegex: true,
        searchFilters: defaultFilters(),
        searchSort: 'likes',
        searchSortPinned: false,
        activeRegexReqId: 0,
        regexTimeoutError: '',
        newCommentsCount: 0,
        streamRenderTimer: null,
        streamPendingCompletedParents: new Set(),
        validateRegex,
        clearTimeout,
        updateSearchUi: empty,
        updatePageHeader: empty,
        updateComposer: empty,
        startCountPolling: empty,
        ensureSemanticIndexed: empty,
        renderSearchMetaAndDiagnostics: empty,
        killSearchWorker: empty,
        makeLazyAvatarLoader: () => null,
        postSearchWorker: async ({ pattern, items }) => {
          const re = new RegExp(pattern, 'i');
          return { hitIds: items.filter((it) => re.test(it.blob)).map((it) => it.id) };
        },
      });
      vm.runInContext(
        ['runWorkerRegexSearch', 'refreshActiveRegexSearch', 'adoptEntry']
          .map((n) => functionBody('sidepanel.mjs', n)).join('\n'),
        panelBox,
      );
      view.setSearchState({
        query: 'token_\\d+',
        searchMode: 'fuzzy',
        isRegex: true,
        filters: defaultFilters(),
        regexHitIds: new Set(['m1', 'm2']),
      });
      panelBox.adoptEntry(initialRegexEntry);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(view.visible.length, 2);

      // Refresh adds m3 -> adoptEntry automatically re-runs regex search and shows all 3 matches!
      panelBox.adoptEntry(refreshedRegexEntry, { preserveScroll: true, markNewComments: true });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(view.visible.length, 3, 'regex results must update automatically after refresh');
      assert.ok(view.visible.some((v) => v.thread.root.id === 'm3'));
    } finally {
      globalThis.document = prevDoc;
      globalThis.requestAnimationFrame = prevRaf;
    }

    // 4. Documentation updates: README and privacy policy reflect opt-in auto-refresh and Meta provider.
    const readme = fs.readFileSync(path.resolve(folder, '../README.md'), 'utf8');
    const privacy = code('privacy.html');
    assert.match(readme, /Auto-refresh comments/);
    assert.doesNotMatch(readme, /In \*\*Newest\*\* view, a complete collection can refresh automatically/);
    assert.match(readme, /Gemini, Meta, OpenRouter/);
    assert.match(privacy, /Auto-refresh comments/);
    assert.doesNotMatch(privacy, /automatic refresh of a complete collection in Newest view/);
    assert.match(privacy, /Google Gemini, Meta, OpenRouter/);
  });
}
