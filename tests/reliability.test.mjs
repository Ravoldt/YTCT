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
    get: async () => ({ id: tabId, url }),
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
