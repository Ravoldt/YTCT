import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import '../extension/common.js';
import {
  AUTO_SCROLL_EASING, CommentsView, classifyNewCommentMarks, computeExpandedCommentPauseMs,
  computeNewScrollbarMarkers, computeSteppedAutoScrollPlan, countVisibleWordsInElement, countWords,
  cubicBezierEase, parsePublishedAgeSeconds, visibleRootIds,
} from '../extension/comments-view.mjs';
import { extractCitedCommentIds, extractCitedCommentPairs, renderAnswer } from '../extension/answer-view.mjs';
import { normalizeEntry } from '../extension/export-entry.mjs';
import {
  clearAllExports, deleteEphemeralForTab, deleteExport, getExportAvatars, getExportChunk,
  getExportMeta, listExportMetas, putExportChunked, readExportEntry, setIndexedDbForTests,
} from '../extension/export-store.mjs';
import {
  IMMEDIATE_LOCAL_UNLOAD, MAX_SYSTEM_PROMPT_LENGTH, PROVIDER_GROUPS, PROVIDERS, assistantLabel, canonicalEndpoint,
  chatEndpoint, contextSteps, defaultLlmConfig, defaultProfile, effectiveContextWindow, effectiveSystemPrompt,
  formatContextLabel, isCloudManagedProvider, knownModelCapabilities, modelApprovalKey, modelsEndpoint,
  normalizeIdleUnloadSeconds, normalizeLlmConfig, normalizeProfile, normalizeSystemPrompt, rankModelChoices,
} from '../extension/llm-config.mjs';
import {
  estimatePromptCost, extractCacheReadTokens, isDeepSeekOffPeak, lookupModelPricing,
  pruneLiteLlmCatalog, spendRecordKey,
} from '../extension/pricing.mjs';
import {
  DEFAULT_TELEMETRY_PINS, buildPinnedPreviewItems, buildPrePromptTelemetry, buildTelemetryReport,
} from '../extension/telemetry.mjs';
import {
  deleteLlmProfile, getLlmConfig, listLlmModels, llamaCppUnloadEndpoint, parseModelCatalog,
  performLlmChat, providerError, saveLlmProfile, saveLlmSystemPrompt, testLlmConnection, unloadLocalServerModel,
} from '../extension/llm-worker.mjs';
import { parseOllamaShow, readChatStream } from '../extension/ollama.mjs';
import { askRemote, isContextError, messageTokens, parseReportedTokenLimit } from '../extension/remote.mjs';
import {
  computeDatasetStats, cosineInt8, defaultFilters, diagnoseFilters, fuseSearchResults,
  fuzzyMatchScore, patchWebGpuRequestAdapter, quantizeVector, recordPassesFilters,
  sanitizeWebGpuAdapterOptions, threadPassesThreadFilters, validateRegex,
} from '../extension/search-engine.mjs';

function fakeChrome(t, profiles, keys = {}) {
  const state = { llmConfig: { activeProfileId: profiles[0].id, profiles }, llmKeys: keys };
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network call'); });
  const previous = globalThis.chrome;
  globalThis.chrome = {
    storage: { local: {
      get: async () => structuredClone(state),
      set: async (values) => Object.assign(state, structuredClone(values)),
    } },
    permissions: { contains: async () => true },
  };
  t.after(() => { globalThis.chrome = previous; });
  return state;
}

test('endpoint normalization permits HTTPS and HTTP loopback only', () => {
  assert.equal(canonicalEndpoint('HTTPS://EXAMPLE.TEST:443/v1/'), 'https://example.test/v1');
  assert.equal(canonicalEndpoint('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  for (const endpoint of ['http://example.test/v1', 'https://user@example.test/v1',
    'https://example.test/v1?token=value', 'https://example.test/v1#key']) {
    assert.throws(() => canonicalEndpoint(endpoint));
  }
});

test('configured keys stay with their original endpoint, even when testing an unsaved edit', async (t) => {
  const profile = defaultProfile('openai');
  const state = fakeChrome(t, [profile], { [profile.id]: 'synthetic-key' });
  assert.equal((await getLlmConfig()).profiles[0].hasKey, true);
  const changed = { ...profile, endpoint: 'https://another-endpoint.test/v1' };
  await assert.rejects(listLlmModels({ profile: changed, profileId: profile.id }), /Add an API key/);
  assert.equal(fetch.mock.callCount(), 0);
  await saveLlmProfile({ profile: changed });
  assert.equal((await getLlmConfig()).profiles[0].hasKey, false);
  assert.deepEqual(state.llmKeys, {});
});

test('an old custom-endpoint key needs explicit re-entry after migration', async (t) => {
  const profile = { ...defaultProfile('cloud'), endpoint: 'https://fixture.test/v1', model: 'fixture' };
  const state = fakeChrome(t, [profile], { [profile.id]: 'old-custom-key' });
  assert.equal((await getLlmConfig()).profiles[0].hasKey, false);
  assert.deepEqual(state.llmKeys, {});
  await saveLlmProfile({ profile, key: 'new-custom-key' });
  assert.equal((await getLlmConfig()).profiles[0].hasKey, true);
});

test('serial profile edits preserve a key removal, and the last profile can be deleted', async (t) => {
  const first = defaultProfile('openai');
  const second = defaultProfile('groq');
  const state = fakeChrome(t, [first, second], { [first.id]: 'fixture-first', [second.id]: 'fixture-second' });
  await Promise.all([
    saveLlmProfile({ profile: first, clearKey: true }),
    saveLlmProfile({ profile: { ...second, model: 'fixture-model' } }),
  ]);
  assert.equal(Object.hasOwn(state.llmKeys, first.id), false);
  await deleteLlmProfile(first.id);
  const { config } = await deleteLlmProfile(second.id);
  assert.deepEqual(config.profiles, []);
  assert.equal(config.activeProfileId, '');
  assert.deepEqual(state.llmKeys, {});
});

test('a provider connection test calls the selected chat model with a sample prompt', async (t) => {
  const profile = { ...defaultProfile('openai'), model: 'fixture-selected-model' };
  const originalFetch = globalThis.fetch;
  fakeChrome(t, [profile]);
  const request = t.mock.fn(async (_url, options) => options.method === 'POST'
    ? Response.json({ choices: [{ message: { content: 'OK' } }] })
    : Response.json({ data: [{ id: 'fixture-different-model' }] }));
  globalThis.fetch = request;
  t.after(() => { globalThis.fetch = originalFetch; });
  const result = await testLlmConnection({ profile, key: 'fixture-key' });
  assert.equal(result.mode, 'chat');
  assert.deepEqual(request.mock.calls.map(({ arguments: [, options] }) => options.method || 'GET'), ['GET', 'POST']);
  const options = request.mock.calls[1].arguments[1];
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  assert.deepEqual(JSON.parse(options.body).messages, [{ role: 'user', content: 'Reply with OK.' }]);
  assert.equal(JSON.parse(options.body).model, profile.model);
});

test('remote streams require a completion marker and honor output bounds', async (t) => {
  const profile = defaultProfile('openai');
  const chunk = 'data: {"choices":[{"delta":{"content":"Fixture answer"}}]}\n\n';
  const stream = (raw) => new Response(raw, { headers: { 'content-type': 'text/event-stream' } });
  const payload = { profile, key: 'fixture-key', messages: [{ role: 'user', content: 'Question' }] };
  const request = t.mock.method(globalThis, 'fetch', async () => stream(chunk));
  await assert.rejects(performLlmChat(payload, () => {}), /ended before the model finished/);
  request.mock.mockImplementation(async () => stream(chunk + 'data: [DONE]\n\n'));
  const events = [];
  await performLlmChat(payload, (event) => events.push(event));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).content, 'Fixture answer');
  request.mock.mockImplementation(async () => stream('x'.repeat(4 * 1024 * 1024 + 1)));
  await assert.rejects(performLlmChat(payload, () => {}), /exceeded the size limit/);
});

test('exports allow only expected fields and remove incidental URL parameters', () => {
  const key = 'video:example1234';
  const source = 'https://www.youtube.com/watch?v=example1234&private_parameter=ignored';
  const entry = normalizeEntry(key, { snapshot: {
    source, metadata: { url: source, ignored: 'unused' }, collection: { status: 'complete' }, stats: { errors: [] },
    comments: [{ id: 'fixture-comment', text: 'Fixture comment', ignored: 'unused' }],
  } });
  assert.equal(entry.snapshot.source, YTCT.sourceLink(key).href);
  assert.equal(entry.snapshot.metadata.url, entry.snapshot.source);
  assert.equal(Object.hasOwn(entry.snapshot.metadata, 'ignored'), false);
  assert.equal(Object.hasOwn(entry.snapshot.comments[0], 'ignored'), false);
  assert.throws(() => normalizeEntry(key, { markdown: 'a'.repeat(YTCT.maxEntryBytes + 1) }), /19 MiB/);
  assert.throws(() => normalizeEntry(key, { ...entry, snapshot: {
    ...entry.snapshot, comments: [...entry.snapshot.comments, ...entry.snapshot.comments],
  } }), /duplicate/);
});

test('captions default off and prompt context is attached to the current question', () => {
  const entry = {
    snapshot: { comments: [{ id: 'fixture-comment', text: 'Fixture comment', author: 'Example' }] },
    transcript: { ok: true, text: 'Fixture caption' },
  };
  const session = { entry, key: 'video:example1234', contextWindow: 32768, meta: {}, commentRows: YTCT.commentRows(entry) };
  const history = [{ role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }];
  const current = YTCT.buildAiContext(session, history, 'Current question', YTCT.settingsDefaults);
  assert.equal(current.messages[1].content, 'Earlier question');
  assert(!current.messages.some((message) => message.content.includes('Fixture caption')));
  assert(current.messages.at(-1).content.includes('Fixture comment'));
  assert(messageTokens(current.messages) > 0);
  const optedIn = YTCT.buildAiContext(session, history, 'Current question', { ...YTCT.settingsDefaults, shareTranscript: true });
  assert(optedIn.messages.at(-1).content.includes('Fixture caption'));
  assert.equal(YTCT.settingsDefaults.autoCollect, false);
});

test('fresh LLM config has no preset local connection or model', () => {
  const fresh = defaultLlmConfig();
  assert.deepEqual(fresh.profiles, []);
  assert.equal(fresh.activeProfileId, '');
  assert.deepEqual(normalizeLlmConfig(null), fresh);
  assert.equal(PROVIDERS.ollama.defaultModel, '');
  assert.equal(assistantLabel(fresh), 'LLM');
});

test('explicit invalid endpoints do not fall back to default endpoints and unsafe profile IDs are rejected', () => {
  assert.equal(chatEndpoint({ provider: 'openai', endpoint: 'http://example.test/v1' }), '');
  assert.equal(modelsEndpoint({ provider: 'openai', endpoint: 'http://example.test/v1' }), '');
  const proto = normalizeProfile({ id: '__proto__', provider: 'openai' });
  assert.notEqual(proto.id, '__proto__');
  const ctor = normalizeProfile({ id: 'constructor', provider: 'openai' });
  assert.notEqual(ctor.id, 'constructor');
});

test('API keys with control characters are rejected and errors scrub encoded keys', async (t) => {
  const profile = defaultProfile('openai');
  fakeChrome(t, [profile]);
  await assert.rejects(saveLlmProfile({ profile, key: 'bad\r\nkey' }), /control characters/);
  const secret = 'sk-secret/key+123';
  globalThis.fetch = t.mock.fn(async () => { throw new Error('Failed with ' + encodeURIComponent(secret)); });
  await assert.rejects(
    listLlmModels({ profile, key: secret }),
    (error) => !error.message.includes(secret) && !error.message.includes(encodeURIComponent(secret)),
  );
});

test('filename sanitization strips bidi/control chars and Markdown parsing avoids ReDoS', () => {
  assert.equal(YTCT.sanitizeName('report\u202Egpj.exe\x00'), 'reportgpj.exe');
  assert.equal(YTCT.sanitizeName('..'), '');
  const adversarial = '# YouTube comments export\n\n- Source: https://www.youtube.com/watch?v=example1234\n\n'
    + '## @top — 1 day ago\n\nHello\n\n**Replies (1):**\n\n- **@user**' + ' '.repeat(50000) + '\n';
  const started = Date.now();
  const parsed = YTCT.commentsFromExport({ markdown: adversarial });
  assert(Date.now() - started < 1000);
  assert.equal(parsed.length, 1);
});

test('time-synced mode auto-scrolls off-screen highlighted comments without disabling sync', () => {
  const previousDocument = globalThis.document;
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 1200,
      clientHeight: 300,
      clientWidth: 300,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) { this.children.push(...items); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: this.clientHeight, left: 0, right: this.clientWidth, height: this.clientHeight };
      },
    };
    return node;
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    const list = makeNode('main');
    const count = makeNode('span');
    const follow = makeNode('button');
    const timestampOnly = makeNode('input');
    const view = new CommentsView({ list, count, follow, timestampOnly, seek: async () => true });
    view.reset('video:example1234');
    view.load({
      snapshot: {
        metadata: { lengthSeconds: 600 },
        comments: [
          { id: 'c1', author: 'a', text: '0:10 first comment', likes: '5' },
          { id: 'c2', author: 'b', text: '1:00 offscreen comment', likes: '3' },
        ],
      },
    });
    timestampOnly.checked = true;
    timestampOnly.dispatch('change');
    assert.equal(view.following, true);
    // Position c2 below the 300px viewport and simulate an expired initial scrollGuard.
    view.scrollGuard = 0;
    const row2 = view.nodes.get('c2').element;
    row2.getBoundingClientRect = () => ({ top: 620 - list.scrollTop, bottom: 700 - list.scrollTop, height: 80 });
    view.tick({ currentTime: 60, duration: 600 });
    // Fire the browser scroll event that results from programmatic auto-scroll.
    list.dispatch('scroll');
    assert.equal(view.following, true);
    assert.equal(row2.classList.contains('marked'), true);
    assert(list.scrollTop > 0);
    // Also verify delayed scroll event after scrollGuard expires matches expectedScrollTop.
    view.scrollGuard = 0;
    list.dispatch('scroll');
    assert.equal(view.following, true);
    // Wheel events or minor scrolling while the highlighted comment stays visible do not break sync.
    list.dispatch('wheel');
    assert.equal(view.following, true);
    // Scrolling the last highlighted comment completely off-screen breaks sync.
    list.scrollTop = 0;
    view.scrollGuard = 0;
    list.dispatch('scroll');
    assert.equal(view.following, false);
    view.clearHighlight();
  } finally {
    globalThis.document = previousDocument;
  }
});

test('exportTimestamp parses snapshot and Markdown export timestamps', () => {
  const iso = '2026-11-22T19:30:00.000Z';
  assert.equal(YTCT.exportTimestamp({ snapshot: { exportedAt: iso } })?.toISOString(), iso);
  const md = '# YouTube comments export\n\n- Source: https://www.youtube.com/watch?v=example1234\n- Exported: '
    + iso + '\n\n## @user — 1 day ago\n\n- Exported: 1999-01-01T00:00:00.000Z\n';
  assert.equal(YTCT.exportTimestamp({ markdown: md })?.toISOString(), iso);
  assert.equal(YTCT.exportTimestamp({}), null);
});

test('timestamp stacks highlight only the front comment and stay closed during sync', () => {
  const previousDocument = globalThis.document;
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 300,
      clientWidth: 300,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) { this.children.push(...items); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 80, left: 0, right: 300, height: 80 };
      },
    };
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    const list = makeNode('main');
    const playhead = makeNode('span');
    const view = new CommentsView({
      list, count: makeNode('span'), follow: makeNode('button'),
      timestampOnly: makeNode('input'), playhead, seek: async () => true,
    });
    view.reset('video:example1234');
    view.load({
      snapshot: {
        metadata: { lengthSeconds: 600 },
        comments: [
          { id: 'behind-early', author: 'a', text: '1:00 stacked earlier', likes: '2' },
          { id: 'front', author: 'b', text: '1:02 top of stack', likes: '50' },
          { id: 'behind-same', author: 'c', text: '1:02 stacked same time', likes: '5' },
        ],
      },
    });
    view.timestampOnly.checked = true;
    view.timestampOnly.dispatch('change');
    assert.equal(view.visible.length, 1);
    assert.equal(view.visible[0].kind, 'stack');
    assert.equal(view.visible[0].threads[0].root.id, 'front');
    // At 0:57 (3s before 1:00), behind-early is ignored and the stack stays closed.
    view.tick({ currentTime: 57, duration: 600, playbackRate: 1, paused: false });
    assert.equal(view.expandedStacks.size, 0);
    assert.equal(view.active.size, 0);
    assert.equal(playhead.hidden, false);
    assert.equal(playhead.textContent, '0:57');
    // At 0:59 (3s before 1:02), front is highlighted, stack stays closed, and behind-same is ignored even if expanded.
    view.tick({ currentTime: 59, duration: 600, playbackRate: 1, paused: false });
    assert.equal(view.expandedStacks.size, 0);
    assert.equal(view.nodes.get('front').element.classList.contains('marked'), true);
    view.expandedStacks.add(view.visible[0].key);
    view.render();
    assert.equal(view.nodes.get('front').element.classList.contains('marked'), true);
    assert.equal(view.nodes.get('behind-same').element.classList.contains('marked'), false);
    assert.equal(view.nodes.get('behind-early').element.classList.contains('marked'), false);
    // Turning stackComments off sorts by time then likes and highlights multiple comments simultaneously.
    view.setSettings({ ...YTCT.settingsDefaults, stackComments: false, highlightBefore: 3, highlightAfter: 3 });
    assert.equal(view.visible.length, 3);
    assert.deepEqual(view.visible.map((item) => item.thread.root.id), ['behind-early', 'front', 'behind-same']);
    view.tick({ currentTime: 61, duration: 600, playbackRate: 1, paused: false });
    assert.equal(view.active.size, 3);
    assert.equal(view.nodes.get('behind-early').element.classList.contains('marked'), true);
    assert.equal(view.nodes.get('front').element.classList.contains('marked'), true);
    assert.equal(view.nodes.get('behind-same').element.classList.contains('marked'), true);
    // Switching back to all comments hides playhead time.
    view.timestampOnly.checked = false;
    view.timestampOnly.dispatch('change');
    assert.equal(playhead.hidden, true);
    view.clearHighlight();
  } finally {
    globalThis.document = previousDocument;
  }
});

test('activeTimestamps scales pre/post highlight windows by playback speed for real-time invariance', () => {
  const timeline = YTCT.timelineFor([
    { id: 'c1', timestamps: [{ seconds: 60, label: '1:00', index: 0 }] },
    { id: 'c2', timestamps: [{ seconds: 62, label: '1:02', index: 0 }] },
  ]);
  // At 1x speed with before=3, after=3: 1:00 is active on [57, 63].
  assert.equal(YTCT.activeTimestamps(timeline, 56, 3, 3, 1).size, 0);
  assert.equal(YTCT.activeTimestamps(timeline, 57, 3, 3, 1).has('c1'), true);
  assert.equal(YTCT.activeTimestamps(timeline, 61, 3, 3, 1).size, 2);
  // At 2x speed with before=3, after=3: 3 real seconds = 6 video seconds, so 1:00 is active on [54, 66].
  assert.equal(YTCT.activeTimestamps(timeline, 53, 3, 3, 2).has('c1'), false);
  assert.equal(YTCT.activeTimestamps(timeline, 54, 3, 3, 2).has('c1'), true);
  assert.equal(YTCT.activeTimestamps(timeline, 66, 3, 3, 2).has('c1'), true);
  assert.equal(YTCT.activeTimestamps(timeline, 67, 3, 3, 2).has('c1'), false);
  // At 0.5x speed with before=3, after=3: 3 real seconds = 1.5 video seconds -> [58.5, 61.5].
  assert.equal(YTCT.activeTimestamps(timeline, 58, 3, 3, 0.5).has('c1'), false);
  assert.equal(YTCT.activeTimestamps(timeline, 59, 3, 3, 0.5).has('c1'), true);
  assert.equal(YTCT.activeTimestamps(timeline, 62, 3, 3, 0.5).has('c1'), false);
});

test('contextSteps builds power-of-two slider stops from 16k to 1M and effectiveContextWindow separates cloud vs local', () => {
  const defaultSteps = contextSteps(0, 7);
  assert.deepEqual(defaultSteps, [16384, 32768, 65536, 131072, 262144, 524288, 1048576]);
  assert.deepEqual(defaultSteps.map(formatContextLabel), ['16k', '32k', '64k', '128k', '256k', '512k', '1M']);
  const cappedSteps = contextSteps(262144, 7);
  assert.deepEqual(cappedSteps, [16384, 32768, 65536, 131072, 262144]);
  assert.deepEqual(cappedSteps.map(formatContextLabel), ['16k', '32k', '64k', '128k', '256k']);
  assert.equal(isCloudManagedProvider('openai'), true);
  assert.equal(isCloudManagedProvider('meta'), true);
  assert.equal(isCloudManagedProvider('ollama'), false);
  assert.equal(isCloudManagedProvider('cloud'), false);
  const cloudProfile = normalizeProfile({ provider: 'gemini', model: 'gemini-2.5-flash', contextWindow: 8192 });
  assert.equal(cloudProfile.contextWindow, 0);
  assert.equal(effectiveContextWindow(cloudProfile), 1048576);
  const localProfile = normalizeProfile({ provider: 'ollama', model: 'qwen3:8b', contextWindow: 65536, maxContext: 131072 });
  assert.equal(effectiveContextWindow(localProfile), 65536);
  const clampedLocal = normalizeProfile({ provider: 'ollama', model: 'small', contextWindow: 65536, maxContext: 8192 });
  assert.equal(effectiveContextWindow(clampedLocal), 8192);
});

test('parseOllamaShow and parseModelCatalog extract API context limits and thinking capabilities', () => {
  const ollama = parseOllamaShow({
    model_info: { 'qwen3.context_length': 40960 },
    capabilities: ['completion', 'tools', 'thinking'],
  });
  assert.equal(ollama.contextLength, 40960);
  assert.equal(ollama.thinking.supported, true);
  assert(ollama.thinking.levels.includes('on'));

  const ollamaPlain = parseOllamaShow({
    model_info: { 'llama.context_length': 8192 },
    capabilities: ['completion'],
  });
  assert.equal(ollamaPlain.contextLength, 8192);
  assert.equal(ollamaPlain.thinking.supported, false);

  const openrouter = parseModelCatalog('openrouter', {
    data: [
      { id: 'vendor/thinker', context_length: 200000, supported_parameters: ['temperature', 'reasoning'] },
      { id: 'vendor/plain', context_length: 32768, supported_parameters: ['temperature'] },
    ],
  });
  assert.equal(openrouter.modelMeta['vendor/thinker'].contextLength, 200000);
  assert.equal(openrouter.modelMeta['vendor/thinker'].thinking.supported, true);
  assert.equal(openrouter.modelMeta['vendor/plain'].contextLength, 32768);
  assert.equal(openrouter.modelMeta['vendor/plain'].thinking.supported, false);

  const anthropic = parseModelCatalog('anthropic', {
    data: [
      {
        id: 'claude-sonnet-4-6',
        max_input_tokens: 1000000,
        capabilities: {
          thinking: { supported: true },
          effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true } },
        },
      },
    ],
  });
  assert.equal(anthropic.modelMeta['claude-sonnet-4-6'].contextLength, 1000000);
  assert.equal(anthropic.modelMeta['claude-sonnet-4-6'].thinking.supported, true);
  assert.deepEqual(anthropic.modelMeta['claude-sonnet-4-6'].thinking.levels, ['default', 'off', 'low', 'medium', 'high']);
});

test('Read more hides when panel widens and reappears when panel shrinks, and replyBatch=0 loads all replies', () => {
  const previousDocument = globalThis.document;
  const previousRO = globalThis.ResizeObserver;
  const previousGCS = globalThis.getComputedStyle;
  let resizeCallback = null;
  globalThis.ResizeObserver = class {
    constructor(cb) { resizeCallback = cb; }
    observe() {}
    disconnect() {}
  };
  globalThis.getComputedStyle = () => ({ lineHeight: '20px', fontSize: '14px' });
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 80,
      clientHeight: 80,
      clientWidth: 320,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) { this.children.push(...items); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 80, left: 0, right: 320, height: 80 };
      },
    };
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    assert.equal(Object.hasOwn(YTCT.settingsDefaults, 'allReplies'), false);
    assert.equal(YTCT.settingsDefaults.replyBatch, 10);
    assert.equal(YTCT.settingsDefaults.linkTheater, false);

    const list = makeNode('main');
    const view = new CommentsView({
      list, count: makeNode('span'), follow: makeNode('button'), timestampOnly: makeNode('input'), seek: async () => true,
    });
    view.reset('video:example1234');
    view.load({
      snapshot: {
        metadata: { lengthSeconds: 600 },
        comments: [
          { id: 'root', author: 'a', text: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5', likes: '10' },
          { id: 'r1', parent: 'root', author: 'b', text: 'reply 1', likes: '1' },
          { id: 'r2', parent: 'root', author: 'c', text: 'reply 2', likes: '1' },
          { id: 'r3', parent: 'root', author: 'd', text: 'reply 3', likes: '1' },
        ],
      },
    });
    const row = view.nodes.get('root');
    // Narrow width: clamped text overflows 4 lines -> Read more is visible.
    row.text.clientHeight = 80;
    row.text.scrollHeight = 140;
    view.syncReadMore();
    assert.equal(row.more.hidden, false);
    assert.equal(row.more.textContent, 'Read more');

    // Widen panel on 32:9 monitor so comment fits in 1 line -> Read more hides via ResizeObserver.
    list.clientWidth = 1400;
    row.text.clientHeight = 20;
    row.text.scrollHeight = 20;
    resizeCallback();
    assert.equal(row.more.hidden, true);

    // Click Read more then Show less while wide, then shrink back down -> Read more must reappear!
    row.more.dispatch('click');
    row.more.dispatch('click');
    assert.equal(row.more.hidden, true);
    list.clientWidth = 320;
    row.text.clientHeight = 80;
    row.text.scrollHeight = 140;
    resizeCallback();
    assert.equal(row.more.hidden, false);
    assert.equal(row.more.textContent, 'Read more');

    // replyBatch: 0 loads all 3 replies on a single click.
    view.setSettings({ ...YTCT.settingsDefaults, replyBatch: 0 });
    const replyToggle = view.nodes.get('root').actions.children.find((node) => node.classList.contains('reply-toggle'));
    replyToggle.dispatch('click');
    assert.equal(view.nodes.has('r1'), true);
    assert.equal(view.nodes.has('r2'), true);
    assert.equal(view.nodes.has('r3'), true);
    view.clearHighlight();
  } finally {
    globalThis.document = previousDocument;
    globalThis.ResizeObserver = previousRO;
    globalThis.getComputedStyle = previousGCS;
  }
});

test('search engine supports typo-tolerant fuzzy matching, regex validation, RRF fusion, and Int8 quantization', () => {
  // Fuzzy search handles transpositions & 1-2 char typos without noisy subsequence false positives.
  assert.equal(fuzzyMatchScore('I switched to Firefox today', 'firefox'), 1.0);
  assert(fuzzyMatchScore('I switched to Firefox today', 'friefox') >= 0.55);
  assert(fuzzyMatchScore('gashlight ppl deleting one O', 'gaslight') >= 0.55);
  assert.equal(fuzzyMatchScore('The creator wrote a comment about cats', 'xyz'), 0);
  assert.equal(fuzzyMatchScore('The creator wrote a comment about that', 'cat'), 0);

  // Regex validator catches syntax errors cleanly without throwing.
  assert.equal(validateRegex('waterfox|librewolf').ok, true);
  const bad = validateRegex('(waterfox|');
  assert.equal(bad.ok, false);
  assert(bad.error.length > 0 && !bad.error.includes('Invalid regular expression:'));

  // Reciprocal Rank Fusion promotes combined hits and respects minSemanticScore cutoff.
  const fused = fuseSearchResults({
    exactIds: ['c1'],
    fuzzyScores: new Map([['c1', 1.0], ['c2', 0.7]]),
    semanticScores: new Map([['c2', 0.85], ['c3', 0.78], ['c4', 0.2]]),
    likesById: new Map([['c1', 10], ['c2', 5], ['c3', 100], ['c4', 500]]),
    minSemanticScore: 0.36,
  });
  assert.equal(fused.has('c4'), false);
  assert.equal(fused.get('c1').matchType, 'exact');
  assert.equal(fused.get('c2').matchType, 'fuzzy+semantic');
  assert.equal(fused.get('c2').semanticPct, 85);
  assert.equal(fused.get('c3').matchType, 'semantic');
  assert.equal(fused.get('c3').semanticPct, 78);
  assert(fused.get('c1').score > fused.get('c3').score);

  // Int8 quantization preserves cosine similarity to > 0.999 accuracy.
  const vec = new Float32Array(384);
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    vec[i] = Math.sin(i * 0.37);
    normSq += vec[i] * vec[i];
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i++) vec[i] *= inv;
  const { q, scale } = quantizeVector(vec);
  const sim = cosineInt8(vec, q, scale);
  assert(sim > 0.999 && sim <= 1.001);
});

test('structured filters (creatorReplied, min/max bounds, hearted) and out-of-bounds diagnostics work accurately', () => {
  const threads = [
    {
      root: { id: 'c1', author: 'TheADHDGemini', authorChannelId: 'UCuser1', text: 'Original Title', likes: '3.7K', hearted: true },
      replies: [
        { id: 'r1', parent: 'c1', author: 'techlinked', authorChannelId: 'UCcreator', isCreator: true, text: 'Original and always', likes: '1.4K' },
        { id: 'r2', parent: 'c1', author: 'fan', authorChannelId: 'UCuser2', text: 'Hey @techlinked nice video', likes: '12', edited: true },
      ],
    },
    {
      root: { id: 'c2', author: 'omgitshim', authorChannelId: 'UCuser3', text: 'Built-in chatbot everywhere', likes: '2K' },
      replies: [],
    },
  ];
  const meta = { channel: 'TechLinked', channelId: 'UCcreator' };
  const stats = computeDatasetStats(threads, meta, false, YTCT.parseLikes);
  assert.equal(stats.maxLikes, 3700);
  assert.equal(stats.maxReplies, 2);
  assert.equal(stats.heartedCount, 1);
  assert.equal(stats.creatorCount, 1);
  assert.equal(stats.creatorRepliedCount, 1);

  // creatorReplied matches only thread c1.
  const crFilter = { ...defaultFilters(), creatorReplied: true };
  assert.equal(threadPassesThreadFilters(threads[0], crFilter, stats), true);
  assert.equal(threadPassesThreadFilters(threads[1], crFilter, stats), false);

  // Min/Max likes & replies bounds.
  const likeRange = { ...defaultFilters(), minLikes: '1000', maxLikes: '2500' };
  assert.equal(recordPassesFilters(threads[0].root, likeRange, stats, YTCT.parseLikes), false);
  assert.equal(recordPassesFilters(threads[1].root, likeRange, stats, YTCT.parseLikes), true);

  const replyRange = { ...defaultFilters(), minReplies: '1', maxReplies: '2' };
  assert.equal(threadPassesThreadFilters(threads[0], replyRange, stats), true);
  assert.equal(threadPassesThreadFilters(threads[1], replyRange, stats), false);

  // Mentions creator matches reply r2.
  const mentions = { ...defaultFilters(), mentionsCreator: true };
  assert.equal(recordPassesFilters(threads[0].replies[1], mentions, stats, YTCT.parseLikes), true);
  assert.equal(recordPassesFilters(threads[1].root, mentions, stats, YTCT.parseLikes), false);

  // Out-of-bounds and conflicting bounds diagnostics.
  assert.equal(diagnoseFilters({ ...defaultFilters(), minLikes: '5000' }, stats)?.code, 'oob-likes');
  assert.equal(diagnoseFilters({ ...defaultFilters(), minReplies: '10' }, stats)?.code, 'oob-replies');
  assert.equal(diagnoseFilters({ ...defaultFilters(), minLikes: '500', maxLikes: '100' }, stats)?.code, 'conflict-likes');
  assert.equal(diagnoseFilters({ ...defaultFilters(), minReplies: '5', maxReplies: '1' }, stats)?.code, 'conflict-replies');
  const legacyStats = computeDatasetStats(threads, meta, true, YTCT.parseLikes);
  assert.equal(diagnoseFilters({ ...defaultFilters(), hearted: true }, legacyStats)?.code, 'legacy-hearted');
});

test('CommentsView applies fuzzy, regex, semantic relevance badges, and creatorReplied filter', () => {
  const previousDocument = globalThis.document;
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 80,
      clientHeight: 80,
      clientWidth: 360,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) { this.children.push(...items); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: 80, left: 0, right: 360, height: 80 };
      },
    };
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    let summary = null;
    const view = new CommentsView({
      list: makeNode('main'), count: makeNode('span'), follow: makeNode('button'),
      timestampOnly: makeNode('input'), seek: async () => true,
      onFilterChange: (s) => { summary = s; },
    });
    view.reset('video:example1234');
    view.load({
      snapshot: {
        metadata: { channel: 'TechLinked', channelId: 'UCcreator', lengthSeconds: 600 },
        comments: [
          { id: 'c1', author: 'user1', text: 'Switched to Firefox because of ads', likes: '50', hearted: true },
          { id: 'r1', parent: 'c1', author: 'techlinked', authorChannelId: 'UCcreator', isCreator: true, text: 'Nice choice', likes: '10' },
          { id: 'c2', author: 'user2', text: 'Your browser and desktop both have a built-in chatbot now', likes: '2000' },
        ],
      },
    });
    // Fuzzy match on typo "friefox".
    view.setSearchState({ query: 'friefox', searchMode: 'fuzzy', isRegex: false });
    assert.equal(view.visible.length, 1);
    assert.equal(view.visible[0].thread.root.id, 'c1');

    // Semantic scores rank conceptual match c2 even without exact words, with relevance sort.
    view.setSearchState({
      query: 'AI bloat',
      searchMode: 'semantic',
      isRegex: false,
      semanticScores: new Map([['c2', 0.84]]),
    });
    assert.equal(view.visible.length, 1);
    assert.equal(view.visible[0].thread.root.id, 'c2');
    assert.equal(view.matchInfo.get('c2').semanticPct, 84);
    assert.equal(summary.effectiveSort, 'relevance');

    // Creator replied filter keeps only c1 and expands creator's reply r1.
    view.setSearchState({
      query: '',
      searchMode: 'fuzzy',
      isRegex: false,
      filters: { ...defaultFilters(), creatorReplied: true },
      semanticScores: null,
    });
    assert.equal(view.visible.length, 1);
    assert.equal(view.visible[0].thread.root.id, 'c1');
    assert.equal(view.nodes.has('r1'), true);
    view.clearHighlight();
  } finally {
    globalThis.document = previousDocument;
  }
});

test('vendored transformers.min.js is standalone with no bare ESM imports and search-worker avoids blob WASM factory', async () => {
  const bundleUrl = new URL('../extension/vendor/transformers/transformers.min.js', import.meta.url);
  const bundleSrc = fs.readFileSync(bundleUrl, 'utf8');
  // No bare module specifiers (e.g. `from "onnxruntime-web/webgpu"`) that fail in Chrome MV3 Web Workers.
  assert.equal(/\bimport\s*(?:[^"'`{;]*?from\s*)?["'][^./"'`][^"']*["']/.test(bundleSrc), false);
  assert.equal(bundleSrc.includes('onnxruntime-web/webgpu'), false);
  // Standalone bundle exports pipeline & env directly as ESM.
  const mod = await import(bundleUrl.href);
  assert.equal(typeof mod.pipeline, 'function');
  assert.equal(typeof mod.env, 'object');

  const workerSrc = fs.readFileSync(new URL('../extension/search-worker.mjs', import.meta.url), 'utf8');
  assert.match(workerSrc, /vendor\/transformers\/transformers\.min\.js/);
  assert.match(workerSrc, /env\.useWasmCache\s*=\s*false/);
  assert.doesNotMatch(workerSrc, /transformers\.web\.min\.js/);
  // Never use deleteDatabase() (which deadlocks on open IDB connections); use store.clear() and pause idle timer while active.
  assert.doesNotMatch(workerSrc, /deleteDatabase\s*\(/);
  assert.match(workerSrc, /clearVectorsStore/);
  assert.match(workerSrc, /semantic-clear-vectors/);
  assert.match(workerSrc, /semantic-clear-models/);
  assert.match(workerSrc, /pauseIdleTimer/);
  assert.match(workerSrc, /if\s*\(activeRunPromise\)\s*return;/);

  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  assert.match(htmlSrc, /id="cancel-embed"/);
  assert.match(htmlSrc, /id="clear-indexed-comments"/);
  assert.match(htmlSrc, /id="clear-downloaded-models"/);
  assert.match(htmlSrc, /id="telemetry-toggle"/);
  assert.match(htmlSrc, /id="telemetry-drawer"/);
  assert.match(htmlSrc, /id="llm-allow-web-search"/);
  assert.match(htmlSrc, /id="llm-cache-read-price"/);
  assert.match(htmlSrc, /id="llm-web-search-price"/);

  // Browser error fixes from extension_errors.md + ask.svg icon consistency.
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  assert.doesNotMatch(contentSrc, /mask:url\([^)]*comments\.svg/);
  assert.match(workerSrc, /env\.logLevel\s*=\s*50/);
  assert.match(workerSrc, /powerPreference\s*=\s*undefined/);
  assert.match(workerSrc, /\.webgpu\.adapter\s*=\s*adapter/);
  assert.equal(fs.existsSync(new URL('../extension/icons/ask.svg', import.meta.url)), true);
  assert.equal(fs.existsSync(new URL('../extension/icons/telemetry.svg', import.meta.url)), true);
});

test('automatic pricing catalog pruning, lookup, tiered/cache/search cost calculation, and custom overrides', () => {
  const pruned = pruneLiteLlmCatalog({
    sample_spec: { input_cost_per_token: 1 },
    'bedrock/unsupported': { litellm_provider: 'bedrock', input_cost_per_token: 0.001, output_cost_per_token: 0.002 },
    'deepseek/deepseek-reasoner': {
      litellm_provider: 'deepseek',
      mode: 'chat',
      input_cost_per_token: 2.8e-7,
      output_cost_per_token: 4.2e-7,
      cache_read_input_token_cost: 2.8e-8,
      max_input_tokens: 131072,
      max_output_tokens: 65536,
      supports_reasoning: true,
    },
    'perplexity/sonar-pro': {
      litellm_provider: 'perplexity',
      mode: 'chat',
      input_cost_per_token: 3e-6,
      output_cost_per_token: 1.5e-5,
      search_context_cost_per_query: { search_context_size_medium: 0.01 },
      max_input_tokens: 200000,
      max_output_tokens: 8000,
      supports_web_search: true,
    },
  });
  assert.equal(Object.hasOwn(pruned, 'bedrock/unsupported'), false);
  assert.equal(pruned['deepseek/deepseek-reasoner'].mo, 65536);

  const catalog = { fetchedAt: Date.now(), source: 'litellm', models: pruned };
  const entry = lookupModelPricing('deepseek', 'deepseek-reasoner', catalog);
  assert.equal(entry.maxOutputTokens, 65536);
  assert.equal(entry.cacheReadPerToken, 2.8e-8);

  // Auto cost uses cache-hit rate for cached tokens and regular input rate for uncached tokens (during DeepSeek peak UTC).
  const peakUtc = Date.UTC(2026, 10, 27, 2, 0, 0); // Friday 02:00 UTC (DeepSeek peak window 01:00–04:00)
  const autoProfile = normalizeProfile({ provider: 'deepseek', model: 'deepseek-reasoner', pricingMode: 'auto' });
  const cost = estimatePromptCost({
    profile: autoProfile,
    usage: { prompt_tokens: 20000, completion_tokens: 2000, prompt_tokens_details: { cached_tokens: 10000 } },
    catalogEntry: entry,
    now: peakUtc,
  });
  // 10k * 2.8e-7 + 10k * 2.8e-8 + 2k * 4.2e-7 = 0.0028 + 0.00028 + 0.00084 = 0.00392
  assert.ok(Math.abs(cost.total - 0.00392) < 1e-9);

  // Custom pricing uses ONLY relevant rates: webSearch ignored when webSearchCount === 0, applied when > 0.
  const customProfile = normalizeProfile({
    provider: 'perplexity',
    model: 'sonar-pro',
    pricingMode: 'custom',
    pricing: { input: 2, output: 10, cacheRead: 0.5, webSearch: 5 },
  });
  const noSearchCost = estimatePromptCost({
    profile: customProfile,
    usage: { prompt_tokens: 10000, completion_tokens: 1000 },
    webSearchCount: 0,
  });
  const withSearchCost = estimatePromptCost({
    profile: customProfile,
    usage: { prompt_tokens: 10000, completion_tokens: 1000 },
    webSearchCount: 2,
  });
  assert.equal(noSearchCost.searchCost, 0);
  assert.ok(Math.abs(withSearchCost.searchCost - 0.005) < 1e-9);
  assert.ok(Math.abs((withSearchCost.total - noSearchCost.total) - 0.005) < 1e-9);

  // Bundled offline pricing snapshot loads cleanly and includes popular models.
  const snapshot = JSON.parse(fs.readFileSync(new URL('../extension/pricing-snapshot.json', import.meta.url), 'utf8'));
  const snapEntry = lookupModelPricing('deepseek', 'deepseek-reasoner', null, snapshot);
  assert.equal(snapEntry?.maxOutputTokens, 65536);
});

test('telemetry builder dynamically collects response-specific and unexpected cloud metrics without discarding them', () => {
  const groqProfile = normalizeProfile({ provider: 'groq', model: 'llama-3.3-70b-versatile', allowWebSearch: true });
  const report = buildTelemetryReport({
    profile: groqProfile,
    contextWindow: 131072,
    allowWebSearch: true,
    response: {
      model: 'llama-3.3-70b-versatile',
      finish: 'stop',
      serviceTier: 'on_demand',
      usage: { prompt_tokens: 12000, completion_tokens: 500 },
      rawUsage: {
        prompt_tokens: 12000,
        completion_tokens: 500,
        prompt_time: 0.42,
        completion_time: 1.25,
        queue_time: 0.08,
        total_time: 1.75,
        prompt_tokens_details: { audio_tokens: 120 },
        custom_vendor_score: 99.5,
      },
      toolsInfo: {
        webSearchUsed: true,
        queries: ['youtube api limits'],
        sources: [{ url: 'https://developers.google.com/youtube', title: 'YouTube Data API' }],
        tools: ['web_search'],
      },
    },
  });
  const keys = new Map(report.items.map((item) => [item.key, item]));
  assert.equal(keys.has('vram'), false); // Cloud model never shows bogus Ollama VRAM row.
  assert.equal(keys.get('speed')?.value, '400.0 tok/s'); // Cloud tok/s computed from completion_time!
  assert.equal(keys.get('prompt_time')?.value, '0.42 s');
  assert.equal(keys.get('queue_time')?.value, '0.08 s');
  assert.equal(keys.get('web_search')?.value, 'Used (1 query)');
  assert.equal(keys.get('tools_called')?.value, 'web_search');
  assert.equal(keys.get('web_sources')?.sources?.length, 1);
  // Unexpected fields dynamically captured under extra:*!
  assert.equal(keys.get('extra:prompt_tokens_details.audio_tokens')?.value, '120');
  assert.equal(keys.get('extra:custom_vendor_score')?.value, '99.5');
});

test('performLlmChat respects full 64k output limit, wires web search permission, and captures citations/rawUsage', async (t) => {
  const profile = normalizeProfile({
    id: 'p-ds',
    provider: 'perplexity',
    endpoint: 'https://api.perplexity.ai',
    model: 'sonar-pro',
    maxOutputTokens: 65536,
    allowWebSearch: false,
  });
  let capturedBody = null;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    const body = [
      'data: {"model":"sonar-pro","choices":[{"delta":{"content":"Answer text"}}]}\n\n',
      'data: {"citations":["https://example.com/a"],"usage":{"prompt_tokens":1000,"completion_tokens":50,"tokens_per_second":88.4},"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const events = [];
  await performLlmChat({
    profile,
    key: 'pplx-secret',
    messages: [{ role: 'user', content: 'hi' }],
    thinking: 'default',
    allowWebSearch: false,
    maxOutputTokens: 65536,
    contextWindow: 200000,
  }, (ev) => events.push(ev));

  assert.equal(capturedBody.max_tokens, 65536); // Never artificially capped at 4096!
  assert.equal(capturedBody.disable_search, true); // Web search disallowed respected!
  const doneEv = events.find((e) => e.type === 'done');
  assert.equal(doneEv.rawUsage?.tokens_per_second, 88.4);
  assert.equal(doneEv.toolsInfo?.sources?.[0]?.url, 'https://example.com/a');
  assert.equal(modelApprovalKey(profile), JSON.stringify(['perplexity', 'https://api.perplexity.ai', 'sonar-pro']));
});

test('pre-prompt telemetry placeholders, default Context/Cost pins, Test probe return, and basic button polish', async (t) => {
  assert.deepEqual([...DEFAULT_TELEMETRY_PINS], ['context', 'cost', 'web_search']);

  const cloudProfile = normalizeProfile({
    id: 'p-cloud',
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    maxContext: 131072,
    allowWebSearch: true,
  });
  const ollamaProfile = normalizeProfile({
    id: 'p-local',
    provider: 'ollama',
    endpoint: 'http://127.0.0.1:11434',
    model: 'qwen3:8b',
    contextWindow: 32768,
  });

  // Untested profile produces empty drawer items, while pinned preview still shows Context, Cost & Search placeholders.
  const untested = buildPrePromptTelemetry({ profile: cloudProfile, contextWindow: 131072 });
  assert.equal(untested.live, false);
  assert.equal(untested.tested, false);
  assert.equal(untested.items.length, 0);

  const cloudPreview = buildPinnedPreviewItems({
    pins: DEFAULT_TELEMETRY_PINS,
    report: untested,
    profile: cloudProfile,
    contextWindow: 131072,
  });
  assert.deepEqual(cloudPreview.map((i) => [i.key, i.shortValue]), [
    ['context', '— / 128k'],
    ['cost', '—'],
    ['web_search', 'Ready'],
  ]);

  // Local Ollama pinned preview shows Context placeholder and omits cloud-only Cost.
  const localPreview = buildPinnedPreviewItems({
    pins: DEFAULT_TELEMETRY_PINS,
    report: { items: [], live: false },
    profile: ollamaProfile,
    contextWindow: 32768,
  });
  assert.deepEqual(localPreview.map((i) => [i.key, i.shortValue]), [
    ['context', '— / 32k'],
  ]);

  // Cached cloud Test probe populates real static metadata + '—' placeholders for dynamic fields.
  const preCloud = buildPrePromptTelemetry({
    profile: cloudProfile,
    contextWindow: 131072,
    allowWebSearch: true,
    cachedProbe: {
      kind: 'chat',
      testedAt: 1700000000000,
      sampleResponse: {
        model: 'gpt-4o-2024-08-06',
        finish: 'stop',
        serviceTier: 'default',
        rawUsage: {
          prompt_tokens: 12,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
          completion_time: 0.2,
          vendor_trace_score: 7,
        },
      },
    },
  });
  assert.equal(preCloud.live, false);
  assert.equal(preCloud.tested, true);
  const preMap = new Map(preCloud.items.map((i) => [i.key, i]));
  assert.equal(preMap.get('model')?.value, 'gpt-4o-2024-08-06');
  assert.equal(preMap.get('context')?.value, '— / 128k');
  assert.equal(preMap.get('cost')?.value, '—');
  assert.equal(preMap.get('speed')?.value, '—');
  assert.equal(preMap.get('cache_read')?.value, '—');
  assert.equal(preMap.get('reasoning_tokens')?.value, '—');
  assert.equal(preMap.get('extra:vendor_trace_score')?.value, '—');
  assert.equal(preMap.get('service_tier')?.value, 'default');

  // Cached Ollama probe produces local placeholders including VRAM and speed, without Cost.
  const preLocal = buildPrePromptTelemetry({
    profile: ollamaProfile,
    contextWindow: 32768,
    cachedProbe: { kind: 'ollama', testedAt: 1700000000000 },
  });
  const localMap = new Map(preLocal.items.map((i) => [i.key, i]));
  assert.equal(localMap.get('vram')?.value, '—');
  assert.equal(localMap.get('speed')?.value, '—');
  assert.equal(localMap.has('cost'), false);

  // testLlmConnection returns telemetryProbe for cloud chat and Ollama checks.
  fakeChrome(t, [cloudProfile, ollamaProfile], { [cloudProfile.id]: 'fixture-key' });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4o' }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      model: 'gpt-4o',
      service_tier: 'default',
      choices: [{ message: { role: 'assistant', content: 'OK.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const testRes = await testLlmConnection({ profileId: cloudProfile.id });
  assert.equal(testRes.telemetryProbe?.kind, 'chat');
  assert.equal(testRes.telemetryProbe?.sampleResponse?.model, 'gpt-4o');
  assert.equal(testRes.telemetryProbe?.sampleResponse?.rawUsage?.prompt_tokens, 10);

  // Telemetry button stays a basic button (no pin-count badge or blue .has-pins highlight).
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const jsSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(htmlSrc, /id="telemetry-pin-count"/);
  assert.doesNotMatch(cssSrc, /\.telemetry-toggle-btn\.has-pins/);
  assert.doesNotMatch(jsSrc, /telemetry-pin-count/);
  assert.doesNotMatch(jsSrc, /classList\.toggle\('has-pins'/);
  assert.match(jsSrc, /Live telemetry isn’t available\./);
  assert.match(jsSrc, /may incur minimal API cost/);
});

test('DeepSeek cache-hit extraction, UTC peak/off-peak discount, and service-tier cost accuracy', () => {
  // Zero in prompt_tokens_details.cached_tokens must NEVER mask prompt_cache_hit_tokens.
  const hitTokens = extractCacheReadTokens({
    prompt_tokens: 100000,
    prompt_tokens_details: { cached_tokens: 0 },
    prompt_cache_hit_tokens: 95000,
    prompt_cache_miss_tokens: 5000,
  }, null, 100000);
  assert.equal(hitTokens, 95000);

  // Peak vs off-peak schedule (UTC): Mon–Fri 01:00–04:00 & 06:00–10:00 are peak; rest & weekends are off-peak (-50%).
  const friPeak1 = Date.UTC(2026, 10, 27, 2, 30, 0);
  const friPeak2 = Date.UTC(2026, 10, 27, 7, 15, 0);
  const friOffPeak = Date.UTC(2026, 10, 27, 15, 0, 0);
  const satOffPeak = Date.UTC(2026, 10, 28, 2, 30, 0);
  assert.equal(isDeepSeekOffPeak(friPeak1), false);
  assert.equal(isDeepSeekOffPeak(friPeak2), false);
  assert.equal(isDeepSeekOffPeak(friOffPeak), true);
  assert.equal(isDeepSeekOffPeak(satOffPeak), true);

  const snapshot = JSON.parse(fs.readFileSync(new URL('../extension/pricing-snapshot.json', import.meta.url), 'utf8'));
  const flashEntry = lookupModelPricing('deepseek', 'deepseek-flash', null, snapshot);
  assert.equal(flashEntry?.inputPerToken, 3e-7);
  assert.equal(flashEntry?.cacheReadPerToken, 6e-9);
  assert.equal(flashEntry?.outputPerToken, 1.2e-6);

  const dsProfile = normalizeProfile({ id: 'p-ds', provider: 'deepseek', model: 'deepseek-flash', pricingMode: 'auto' });
  const usage = {
    prompt_tokens: 100000,
    completion_tokens: 1000,
    prompt_tokens_details: { cached_tokens: 0 },
    prompt_cache_hit_tokens: 95000,
    prompt_cache_miss_tokens: 5000,
  };
  const peakCost = estimatePromptCost({ profile: dsProfile, usage, catalogEntry: flashEntry, now: friPeak1 });
  const offPeakCost = estimatePromptCost({ profile: dsProfile, usage, catalogEntry: flashEntry, now: friOffPeak });
  // Peak: 5k * 3e-7 (0.0015) + 95k * 6e-9 (0.00057) + 1k * 1.2e-6 (0.0012) = 0.00327
  assert.ok(Math.abs(peakCost.total - 0.00327) < 1e-9);
  assert.ok(Math.abs(offPeakCost.total - 0.001635) < 1e-9);
  assert.equal(offPeakCost.period, 'off-peak');
  assert.match(offPeakCost.detail, /95%/);
  assert.match(offPeakCost.detail, /off-peak/);

  // OpenAI flex service tier applies flex pricing (50% off when flex fields absent).
  const oaiProfile = normalizeProfile({ provider: 'openai', model: 'gpt-4o', pricingMode: 'auto' });
  const oaiEntry = lookupModelPricing('openai', 'gpt-4o', null, snapshot);
  const stdCost = estimatePromptCost({ profile: oaiProfile, usage: { prompt_tokens: 10000, completion_tokens: 1000 }, catalogEntry: oaiEntry });
  const flexCost = estimatePromptCost({
    profile: oaiProfile, usage: { prompt_tokens: 10000, completion_tokens: 1000 }, catalogEntry: oaiEntry, serviceTier: 'flex',
  });
  assert.ok(Math.abs(flexCost.total - stdCost.total * 0.5) < 1e-9);
  assert.equal(spendRecordKey(dsProfile), JSON.stringify(['p-ds', 'deepseek', 'deepseek-flash']));
});

test('Gemini web search routes through native streamGenerateContent with google_search grounding and usageMetadata', async (t) => {
  const gemProfile = normalizeProfile({
    id: 'p-gem',
    provider: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-4-neon',
    allowWebSearch: true,
  });
  assert.equal(gemProfile.label, 'gemini-4-neon'); // Default profile label is model name.

  let capturedUrl = '';
  let capturedHeaders = null;
  let capturedBody = null;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    const sse = [
      'data: {"modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"text":"Thinking...","thought":true}]}}]}\n\n',
      'data: {"modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"text":"Latest news answer."}]},"finishReason":"STOP","groundingMetadata":{"webSearchQueries":["latest test query"],"groundingChunks":[{"web":{"uri":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc","title":"example.org"}}]}}],"usageMetadata":{"promptTokenCount":5000,"cachedContentTokenCount":3000,"candidatesTokenCount":120,"thoughtsTokenCount":280,"totalTokenCount":5400}}\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });

  const events = [];
  await performLlmChat({
    profile: gemProfile,
    key: 'gem-secret-key',
    messages: [
      { role: 'system', content: 'System instruction' },
      { role: 'user', content: 'Search the web for latest news' },
    ],
    thinking: 'medium',
    allowWebSearch: true,
    maxOutputTokens: 65536,
    contextWindow: 1048576,
  }, (ev) => events.push(ev));

  assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse');
  assert.equal(capturedHeaders['x-goog-api-key'], 'gem-secret-key');
  assert.deepEqual(capturedBody.tools, [{ google_search: {} }]);
  assert.equal(capturedBody.systemInstruction?.parts?.[0]?.text, 'System instruction');
  assert.equal(capturedBody.generationConfig?.thinkingConfig?.thinkingLevel, 'MEDIUM');

  const done = events.find((e) => e.type === 'done');
  assert.equal(done.content, 'Latest news answer.');
  assert.equal(done.thinking, true);
  assert.equal(done.finish, 'stop');
  assert.equal(done.usage.prompt_tokens, 5000);
  // Output tokens include thoughtsTokenCount (120 + 280 = 400) since Gemini bills thoughts as output.
  assert.equal(done.usage.completion_tokens, 400);
  assert.equal(done.rawUsage.prompt_tokens_details.cached_tokens, 3000);
  assert.equal(done.rawUsage.completion_tokens_details.reasoning_tokens, 280);
  assert.equal(done.toolsInfo.webSearchUsed, true);
  assert.deepEqual(done.toolsInfo.queries, ['latest test query']);

  const snapshot = JSON.parse(fs.readFileSync(new URL('../extension/pricing-snapshot.json', import.meta.url), 'utf8'));
  const gemEntry = lookupModelPricing('gemini', 'gemini-4-neon', null, snapshot);
  const report = buildTelemetryReport({
    profile: gemProfile,
    response: done,
    contextWindow: 1048576,
    pricingEntry: gemEntry,
    allowWebSearch: true,
    videoCost: { total: 0.045, prompts: 2 },
  });
  const byKey = new Map(report.items.map((i) => [i.key, i]));
  assert.equal(byKey.get('web_search')?.value, 'Used (1 query)');
  assert.equal(byKey.get('web_sources')?.sources?.[0]?.host, 'example.org'); // Redirect host replaced by clean title!
  assert.equal(byKey.get('cache_read')?.value, '3,000 (60%)');
  assert.equal(byKey.get('video_cost')?.shortValue, '$0.045');
});

test('LLM UI defaults profile name to model, removes Assistant Name, highlights Save only when dirty, and guards incomplete Ask', () => {
  assert.equal(defaultProfile('deepseek').label, 'deepseek-flash');
  assert.equal(normalizeProfile({ provider: 'openai', model: 'gpt-5-mini' }).label, 'gpt-5-mini');
  // Existing profiles that still carry the old default provider name auto-upgrade to the model name.
  assert.equal(normalizeProfile({ provider: 'gemini', label: 'Google Gemini', model: 'gemini-4-neon' }).label, 'gemini-4-neon');
  assert.equal(normalizeProfile({ provider: 'gemini', label: 'My Work Gemini', model: 'gemini-4-neon' }).label, 'My Work Gemini');

  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const jsSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');

  // Active profile selector and profile name input are merged into one Profile row with no key suffix.
  assert.match(htmlSrc, /class="profile-control"/);
  assert.match(htmlSrc, /id="llm-rename-btn"/);
  assert.doesNotMatch(htmlSrc, /<label>Profile name/);
  assert.doesNotMatch(jsSrc, /profileOptionLabel[\s\S]{0,240}maskKey/);

  // Assistant name settings removed from LLM tab.
  assert.doesNotMatch(htmlSrc, /id="llm-assistant-name"/);
  assert.doesNotMatch(htmlSrc, /<legend>Assistant name<\/legend>/);
  assert.doesNotMatch(jsSrc, /llm-assistant-name/);

  // Save button is NOT statically blue (`primary`); toggled dynamically via setLlmDirty/syncLlmDirty.
  assert.match(htmlSrc, /id="llm-save" class="pill"/);
  assert.doesNotMatch(htmlSrc, /id="llm-save" class="pill primary"/);
  assert.match(jsSrc, /byId\('llm-save'\)\?\.classList\.toggle\('primary',\s*llmDirty\)/);
  assert.match(jsSrc, /event\.target\?\.id === 'llm-profile-select'/);

  // Per-video cost reset + per-model total API spend UI & worker persistence.
  assert.match(htmlSrc, /id="llm-spend-box"/);
  assert.match(bgSrc, /case 'llm-spend':/);
  assert.match(jsSrc, /videoCost = \{ key: info\?\.key \|\| '', total: 0, prompts: 0 \}/);

  // Incomplete collection confirmation guard before Ask.
  assert.match(jsSrc, /async function confirmIncompleteCollection/);
  assert.match(jsSrc, /if \(!await confirmIncompleteCollection\(current, signal\)\) return;/);
});

test('Ask button always uses profile name, Ask/Telemetry clamp dynamically, local unload works, and telemetry pins are per-profile with client timings', async (t) => {
  // 1. Ask button always uses profile name (never truncated first word of local model).
  const localProfile = normalizeProfile({
    id: 'p-llama',
    provider: 'llamacpp',
    endpoint: 'http://localhost:8080/v1',
    model: 'qwen3-30b-a3b-q4_k_m.gguf',
    label: 'Local Qwen 30B',
  });
  assert.equal(assistantLabel({ activeProfileId: localProfile.id, profiles: [localProfile] }), 'Local Qwen 30B');
  const defaultLocal = normalizeProfile({
    id: 'p-ollama',
    provider: 'ollama',
    model: 'qwen3:8b',
  });
  assert.equal(assistantLabel({ activeProfileId: defaultLocal.id, profiles: [defaultLocal] }), 'qwen3:8b');
  assert.equal(localProfile.idleUnloadSeconds, 120);
  assert.equal(normalizeProfile({ provider: 'llamacpp', idleUnloadSeconds: 0 }).idleUnloadSeconds, 0);
  assert.equal(normalizeProfile({ provider: 'openai', model: 'gpt-4o', idleUnloadSeconds: 60 }).idleUnloadSeconds, 0);

  // 2. llama.cpp & LM Studio unload endpoints + LM Studio TTL.
  assert.equal(llamaCppUnloadEndpoint('http://localhost:8080/v1'), 'http://localhost:8080/models/unload');
  const lmsProfile = normalizeProfile({
    id: 'p-lms',
    provider: 'lmstudio',
    endpoint: 'http://localhost:1234/v1',
    model: 'openai/gpt-oss-20b',
    idleUnloadSeconds: 90,
  });
  fakeChrome(t, [localProfile, lmsProfile]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/api/v1/models')) {
      return Response.json({ models: [{ key: 'openai/gpt-oss-20b', loaded_instances: [{ id: 'inst-42' }] }] });
    }
    return Response.json({ ok: true });
  });
  const llamaRes = await unloadLocalServerModel({
    provider: 'llamacpp', endpoint: localProfile.endpoint, model: localProfile.model, profileId: localProfile.id,
  });
  assert.equal(llamaRes.ok, true);
  assert.equal(calls[0].url, 'http://localhost:8080/models/unload');
  assert.deepEqual(calls[0].body, { model: 'qwen3-30b-a3b-q4_k_m.gguf' });

  const lmsRes = await unloadLocalServerModel({
    provider: 'lmstudio', endpoint: lmsProfile.endpoint, model: lmsProfile.model, profileId: lmsProfile.id,
  });
  assert.equal(lmsRes.ok, true);
  const lmsUnloadCall = calls.find((c) => c.url.endsWith('/api/v1/models/unload'));
  assert.deepEqual(lmsUnloadCall?.body, { instance_id: 'inst-42' });

  // 3. Per-profile pins never show unavailable items & clientTimings populate prompt_time/total_time/speed fallback.
  const cloudProfile = normalizeProfile({
    id: 'p-oai',
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o',
    maxContext: 131072,
  });
  const untestedPreview = buildPinnedPreviewItems({
    pins: ['context', 'cost', 'vram', 'queue_time', 'prompt_time'],
    report: { items: [], live: false, tested: false },
    profile: cloudProfile,
    contextWindow: 131072,
  });
  // Unavailable local/provider-specific metrics (vram, queue_time) are hidden on cloud!
  assert.deepEqual(untestedPreview.map((i) => i.key), ['context', 'cost', 'prompt_time']);

  const clientTimedReport = buildTelemetryReport({
    profile: cloudProfile,
    contextWindow: 131072,
    response: {
      model: 'gpt-4o',
      finish: 'stop',
      usage: { prompt_tokens: 4000, completion_tokens: 150 },
      clientTimings: { promptSec: 0.85, generationSec: 3.0, totalSec: 3.85 },
    },
  });
  const cMap = new Map(clientTimedReport.items.map((i) => [i.key, i]));
  assert.equal(cMap.get('prompt_time')?.value, '0.85 s');
  assert.equal(cMap.get('prompt_time')?.detail, 'Measured time to first token');
  assert.equal(cMap.get('total_time')?.value, '3.85 s');
  assert.equal(cMap.get('speed')?.value, '50.0 tok/s');

  // 4. Ask/Telemetry resize clamping & per-profile pin storage wiring.
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const jsSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');
  assert.match(htmlSrc, /id="llm-idle-unload"/);
  assert.match(cssSrc, /footer\s*\{\s*flex:\s*0 0 auto;/);
  assert.doesNotMatch(cssSrc, /max-height:\s*calc\(100vh - 290px\)/);
  assert.match(jsSrc, /function reservedHeightOutsideAsk/);
  assert.match(jsSrc, /function clampAskPanel/);
  assert.match(jsSrc, /telemetryPinsByProfile/);
  assert.match(bgSrc, /telemetryPinsByProfile/);
  assert.match(bgSrc, /case 'model-idle':/);
  assert.match(bgSrc, /local-model-idle/);
});

test('Ask answers prioritize [C#] links without linking @usernames, and backtick timestamps become seek hyperlinks', async () => {
  // System prompt explicitly instructs plain @usernames with [C#] citations and plain timestamps without backticks.
  const built = YTCT.buildAiContext(
    {
      entry: { snapshot: { comments: [{ id: 'c1', author: 'alice', text: 'Check 8:05' }], collection: { status: 'complete' } } },
      meta: { title: 'Demo' },
      key: 'video:example1234',
      contextWindow: 32768,
      commentRows: YTCT.commentRows({ snapshot: { comments: [{ id: 'c1', author: 'alice', text: 'Check 8:05' }] } }),
    },
    [],
    'What did alice say?',
    YTCT.settingsDefaults,
  );
  const sysPrompt = built.messages[0].content;
  assert.match(sysPrompt, /\[C1\], \[C2\]/);
  assert.match(sysPrompt, /rather than linking to usernames or channels/i);
  assert.match(sysPrompt, /without backticks/i);

  // Render real Markdown through markdown-it + renderAnswer!
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const makeNode = (tag) => {
    const node = {
      tag: tag.toLowerCase(),
      children: [],
      attrs: {},
      listeners: {},
      href: '',
      _text: '',
      get textContent() {
        return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
      },
      set textContent(v) {
        this._text = String(v ?? '');
        this.children = [];
      },
      append(...items) {
        for (const item of items) {
          if (item === '' || item === null || item === undefined) continue;
          if (item.tag === 'fragment') this.children.push(...item.children);
          else this.children.push(item);
        }
      },
      replaceChildren(...items) {
        this._text = '';
        this.children = [];
        this.append(...items);
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(type, fn) { this.listeners[type] = fn; },
    };
    return node;
  };
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  const mdCode = fs.readFileSync(new URL('../extension/vendor/markdown-it.min.js', import.meta.url), 'utf8');
  const mod = { exports: {} };
  new Function('module', 'exports', mdCode)(mod, mod.exports);
  globalThis.window = { markdownit: mod.exports };

  try {
    const root = makeNode('div');
    const jumped = [];
    const sought = [];
    const links = {
      key: 'video:example1234',
      duration: 900,
      comments: new Map([['C2', 'comment-id-2']]),
      authors: new Map([['alice', 'https://www.youtube.com/@alice']]),
    };
    const md = '@alice says "great point" in [C2] and [@alice](https://www.youtube.com/@alice) mentions `8:05`, `8:10 - 8:25`, `[C2]`, and `const x = 1`.';
    renderAnswer(root, md, links, {
      jump: (id) => jumped.push(id),
      seek: (sec) => sought.push(sec),
    });

    const walk = (node, out = []) => {
      if (typeof node === 'string') return out;
      out.push(node);
      for (const ch of node.children) walk(ch, out);
      return out;
    };
    const allNodes = walk(root);
    const anchors = allNodes.filter((n) => n.tag === 'a');
    const codes = allNodes.filter((n) => n.tag === 'code');

    // No anchor should link to @alice or a YouTube channel!
    assert.equal(anchors.some((a) => a.textContent.includes('@alice') || a.href.includes('/@alice')), false);
    // [C2] (both plain and backtick-wrapped) renders as comment jump anchors!
    const commentAnchors = anchors.filter((a) => a.textContent === '[C2]');
    assert.equal(commentAnchors.length, 2);
    commentAnchors[0].listeners.click({ preventDefault() {} });
    assert.deepEqual(jumped, ['comment-id-2']);

    // Backtick timestamps `8:05` and range `8:10 - 8:25` become clickable seek anchors!
    const timeAnchors = anchors.filter((a) => ['8:05', '8:10', '8:25'].includes(a.textContent));
    assert.deepEqual(timeAnchors.map((a) => a.textContent), ['8:05', '8:10', '8:25']);
    timeAnchors[0].listeners.click({ preventDefault() {} });
    assert.deepEqual(sought, [485]);

    // Real inline code remains <code>!
    assert.deepEqual(codes.map((c) => c.textContent), ['const x = 1']);
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});

test('Telemetry separates Output vs Reasoning tokens, shows exact Total tokens, fixes stream speed, and shows manual Context ? hint', async (t) => {
  const snapshot = JSON.parse(fs.readFileSync(new URL('../extension/pricing-snapshot.json', import.meta.url), 'utf8'));
  const gemProfile = normalizeProfile({
    id: 'p-gem-dash',
    provider: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-4-neon',
    allowWebSearch: true,
  });
  const gemEntry = lookupModelPricing('gemini', 'gemini-4-neon', null, snapshot);

  // Exact Gemini AI Studio dashboard example: 8,258 cached input, 2,646 thought, 1,122 response output, 12,026 total.
  t.mock.method(globalThis, 'fetch', async () => {
    const sse = [
      'data: {"modelVersion":"gemini-4-neon","candidates":[{"content":{"role":"model","parts":[{"text":"Final response."}]},"finishReason":"STOP","groundingMetadata":{"webSearchQueries":["test"]}}],"usageMetadata":{"promptTokenCount":8258,"cachedContentTokenCount":8258,"candidatesTokenCount":1122,"thoughtsTokenCount":2646,"totalTokenCount":12026}}\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const events = [];
  await performLlmChat({
    profile: gemProfile,
    key: 'gem-key',
    messages: [{ role: 'user', content: 'hi' }],
    allowWebSearch: true,
  }, (ev) => events.push(ev));
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.rawUsage.response_tokens, 1122);
  assert.equal(done.rawUsage.completion_tokens, 3768);
  assert.equal(done.rawUsage.total_tokens, 12026);

  const report = buildTelemetryReport({
    profile: gemProfile,
    contextWindow: 1048576,
    pricingEntry: gemEntry,
    allowWebSearch: true,
    response: {
      ...done,
      clientTimings: { promptSec: 35.8, generationSec: 7.6, contentSec: 7.6, totalSec: 43.4 },
    },
  });
  const map = new Map(report.items.map((i) => [i.key, i]));
  assert.equal(map.get('output_tokens')?.shortValue, '1,122'); // Response-only, NOT 3,768!
  assert.equal(map.get('reasoning_tokens')?.value, '2,646');
  assert.equal(map.get('total_tokens')?.value, '12,026'); // Matches API dashboard total!
  assert.equal(map.get('cost')?.value, '$0.0718'); // Still bills full 3,768 output+reasoning + search!
  assert.equal(map.get('speed')?.value, '147.6 tok/s'); // 1122 / 7.6s, NOT 3768 / 7.6s!
  assert.equal(map.get('context')?.hint, undefined); // Cloud-managed context has no manual-limit hint.

  // OpenAI / DeepSeek chat completions where completion_tokens includes reasoning_tokens also splits cleanly.
  const dsProfile = normalizeProfile({ provider: 'deepseek', model: 'deepseek-flash', pricingMode: 'auto' });
  const dsReport = buildTelemetryReport({
    profile: dsProfile,
    contextWindow: 1048576,
    response: {
      model: 'deepseek-flash',
      finish: 'stop',
      rawUsage: {
        prompt_tokens: 5000,
        completion_tokens: 1500,
        total_tokens: 6500,
        completion_tokens_details: { reasoning_tokens: 1000 },
      },
    },
  });
  const dsMap = new Map(dsReport.items.map((i) => [i.key, i]));
  assert.equal(dsMap.get('output_tokens')?.shortValue, '500');
  assert.equal(dsMap.get('reasoning_tokens')?.value, '1,000');
  assert.equal(dsMap.get('total_tokens')?.value, '6,500');
  assert.equal(dsReport.outputTokens, 1500); // Billed completion tokens preserved.

  // Manual context limit on local/custom profiles attaches a `?` hint in live, pre-prompt, and pinned preview telemetry.
  const openWebUiProfile = normalizeProfile({
    id: 'p-owui',
    provider: 'openwebui',
    endpoint: 'http://127.0.0.1:18881/',
    model: 'qwen3:30b',
    contextWindow: 32768,
    maxContext: 131072,
  });
  const localLive = buildTelemetryReport({
    profile: openWebUiProfile,
    contextWindow: 32768,
    response: { model: 'qwen3:30b', finish: 'stop', usage: { prompt_tokens: 2000, completion_tokens: 100 } },
  });
  const localCtx = localLive.items.find((i) => i.key === 'context');
  assert.match(localCtx?.hint || '', /Settings → LLM/);
  assert.match(localCtx?.hint || '', /128k/);

  const localPre = buildPrePromptTelemetry({
    profile: openWebUiProfile,
    contextWindow: 32768,
    cachedProbe: { kind: 'chat', testedAt: Date.now(), sampleResponse: { model: 'qwen3:30b', rawUsage: { prompt_tokens: 5, completion_tokens: 2 } } },
  });
  assert.match(localPre.items.find((i) => i.key === 'context')?.hint || '', /Settings → LLM/);
  assert.ok(localPre.items.some((i) => i.key === 'total_tokens'));

  const localPinned = buildPinnedPreviewItems({
    pins: ['context'],
    report: { items: [], live: false, tested: false },
    profile: openWebUiProfile,
    contextWindow: 32768,
  });
  assert.match(localPinned[0]?.hint || '', /Settings → LLM/);
});

test('Local test handles DOMException timeout cleanly, Open WebUI unloads models, and DeepSeek web search works', async (t) => {
  // 1. DOMException with getter-only .message does NOT crash testLlmConnection.
  const owuiProfile = normalizeProfile({
    id: 'p-owui-test',
    provider: 'openwebui',
    endpoint: 'http://127.0.0.1:18881/',
    model: 'llama-3.3',
  });
  fakeChrome(t, [owuiProfile], { [owuiProfile.id]: { scope: JSON.stringify(['openwebui', 'http://127.0.0.1:18881']), value: 'owui-secret-key' } });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/api/models')) {
      return Response.json({ data: [{ id: 'llama-3.3' }] });
    }
    throw new DOMException('The operation was aborted due to timeout (owui-secret-key)', 'TimeoutError');
  });
  await assert.rejects(
    () => testLlmConnection({ profileId: owuiProfile.id }),
    (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.doesNotMatch(err.message, /getter/i);
      assert.doesNotMatch(err.message, /owui-secret-key/);
      assert.match(err.message, /timed out/i);
      return true;
    },
  );

  // 2. Open WebUI unload posts to /api/models/unload (and retries model_id on 422), and background.mjs tracks openwebui.
  const unloadCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    unloadCalls.push({ url: String(url), auth: init?.headers?.Authorization, body });
    if (body?.model) return new Response('validation error', { status: 422 });
    return Response.json({ ok: true });
  });
  const owuiUnload = await unloadLocalServerModel({
    provider: 'openwebui',
    endpoint: 'http://127.0.0.1:18881/',
    model: 'llama-3.3',
    profileId: owuiProfile.id,
  });
  assert.equal(owuiUnload.ok, true);
  assert.equal(unloadCalls[0].url, 'http://127.0.0.1:18881/api/models/unload');
  assert.equal(unloadCalls[0].auth, 'Bearer owui-secret-key');
  assert.deepEqual(unloadCalls[0].body, { model: 'llama-3.3' });
  assert.deepEqual(unloadCalls[1].body, { model_id: 'llama-3.3' });

  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');
  assert.match(bgSrc, /provider === 'openwebui'/);

  // 3. DeepSeek web search declares deepseek_web_search & deepseek_read_url (and web_search on deepseek-v4-pro), parses server_tool_use.
  const snapshot = JSON.parse(fs.readFileSync(new URL('../extension/pricing-snapshot.json', import.meta.url), 'utf8'));
  const dsFlashEntry = lookupModelPricing('deepseek', 'deepseek-flash', null, snapshot);
  assert.equal(dsFlashEntry?.supportsWebSearch, true);
  assert.equal(dsFlashEntry?.webSearchPerQuery, 0.00075);
  // Even if live LiteLLM omits sr/ws for deepseek-flash, lookupModelPricing backfills them from snapshot.
  const liveNoWsCatalog = { fetchedAt: Date.now(), source: 'litellm', models: { 'deepseek/deepseek-flash': { i: 3e-7, o: 1.2e-6, cr: 6e-9 } } };
  const dsMergedEntry = lookupModelPricing('deepseek', 'deepseek-flash', liveNoWsCatalog, snapshot);
  assert.equal(dsMergedEntry?.supportsWebSearch, true);
  assert.equal(dsMergedEntry?.webSearchPerQuery, 0.00075);

  const dsBodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const req = JSON.parse(init.body);
    dsBodies.push(req);
    const sse = [
      'data: {"model":"deepseek-flash","choices":[{"delta":{"content":"Found it."}}]}\n\n',
      'data: {"model":"deepseek-flash","sources":[{"url":"https://deepseek.com/news","title":"DeepSeek News"}],"usage":{"prompt_tokens":2000,"completion_tokens":400,"total_tokens":2400,"completion_tokens_details":{"reasoning_tokens":150},"server_tool_use":{"tool_search":2,"tool_fetch":1}},"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });

  const dsFlashProfile = normalizeProfile({ id: 'p-ds-ws', provider: 'deepseek', model: 'deepseek-flash', allowWebSearch: true });
  const dsEvents = [];
  await performLlmChat({
    profile: dsFlashProfile,
    key: 'ds-key',
    messages: [{ role: 'user', content: 'Latest news?' }],
    allowWebSearch: true,
  }, (ev) => dsEvents.push(ev));
  assert.deepEqual(dsBodies[0].tools, [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }]);
  const dsDone = dsEvents.find((e) => e.type === 'done');
  assert.equal(dsDone.toolsInfo.webSearchUsed, true);
  assert.equal(dsDone.toolsInfo.sources[0]?.url, 'https://deepseek.com/news');

  const dsTelemetry = buildTelemetryReport({
    profile: dsFlashProfile,
    contextWindow: 1048576,
    pricingEntry: dsFlashEntry,
    allowWebSearch: true,
    response: dsDone,
  });
  const dsMap = new Map(dsTelemetry.items.map((i) => [i.key, i]));
  assert.equal(dsMap.get('web_search')?.value, 'Used (3 calls)');
  assert.equal(dsMap.get('output_tokens')?.shortValue, '250');
  assert.equal(dsMap.get('reasoning_tokens')?.value, '150');
  assert.equal(dsMap.get('total_tokens')?.value, '2,400');
  assert.ok(dsTelemetry.costInfo.searchCost > 0);

  // deepseek-v4-pro declares [{ type: 'web_search' }]
  const dsProProfile = normalizeProfile({ id: 'p-ds-pro', provider: 'deepseek', model: 'deepseek-v4-pro', allowWebSearch: true });
  await performLlmChat({
    profile: dsProProfile,
    key: 'ds-key',
    messages: [{ role: 'user', content: 'Latest news?' }],
    allowWebSearch: true,
  }, () => {});
  assert.deepEqual(dsBodies[1].tools, [{ type: 'web_search' }]);
});

test('Web searches & links telemetry stays available for all search-capable models and parses DeepSeek server_tool_calls & inline links', async (t) => {
  const gemProfile = normalizeProfile({ id: 'p-g', provider: 'gemini', model: 'gemini-4-neon', allowWebSearch: true });
  const dsProfile = normalizeProfile({ id: 'p-d', provider: 'deepseek', model: 'deepseek-flash', allowWebSearch: true });

  // Pre-prompt & pinned previews always include web_sources for search-capable providers.
  const preGem = buildPrePromptTelemetry({
    profile: gemProfile,
    contextWindow: 1048576,
    allowWebSearch: true,
    cachedProbe: { kind: 'chat', testedAt: Date.now(), sampleResponse: { model: 'gemini-4-neon', rawUsage: { prompt_tokens: 10, completion_tokens: 2 } } },
  });
  assert.equal(preGem.items.find((i) => i.key === 'web_sources')?.value, '—');

  const pinnedSources = buildPinnedPreviewItems({
    pins: ['context', 'web_sources'],
    report: { items: [], live: false, tested: false },
    profile: dsProfile,
    contextWindow: 1048576,
  });
  assert.equal(pinnedSources.find((i) => i.key === 'web_sources')?.shortValue, '—');

  // Even when a live prompt doesn't trigger search, web_sources remains visible in Telemetry so it can be pinned.
  const noSearchReport = buildTelemetryReport({
    profile: gemProfile,
    contextWindow: 1048576,
    allowWebSearch: true,
    response: { model: 'gemini-4-neon', finish: 'stop', usage: { prompt_tokens: 100, completion_tokens: 20 } },
  });
  assert.equal(noSearchReport.items.find((i) => i.key === 'web_sources')?.value, 'None');

  // DeepSeek server_tool_calls + citations_delta extraction.
  t.mock.method(globalThis, 'fetch', async () => {
    const sse = [
      'data: {"model":"deepseek-flash","choices":[{"delta":{"server_tool_calls":[{"name":"deepseek_web_search","input":{"query":"ytct release notes"},"results":[{"url":"https://docs.example.com/notes","title":"Release Notes"}]}]}}]}\n\n',
      'data: {"model":"deepseek-flash","choices":[{"delta":{"content":"Here are the details.","citations_delta":{"type":"web_search_result_location","url":"https://blog.example.org/post","title":"Blog Post"}}}]}\n\n',
      'data: {"model":"deepseek-flash","usage":{"prompt_tokens":300,"completion_tokens":40,"total_tokens":340,"server_tool_use":{"tool_search":1}},"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const evs = [];
  await performLlmChat({ profile: dsProfile, key: 'ds-key', messages: [{ role: 'user', content: 'check' }], allowWebSearch: true }, (e) => evs.push(e));
  const done = evs.find((e) => e.type === 'done');
  assert.deepEqual(done.toolsInfo.queries, ['ytct release notes']);
  assert.equal(done.toolsInfo.sources.length, 2);
  const report = buildTelemetryReport({ profile: dsProfile, contextWindow: 1048576, allowWebSearch: true, response: done });
  const wsItem = report.items.find((i) => i.key === 'web_sources');
  assert.equal(wsItem?.value, '2 links');
  assert.equal(wsItem?.sources?.length, 2);

  // Fallback extracts inline external Markdown links when webSearchUsed is true without structured sources.
  t.mock.method(globalThis, 'fetch', async () => {
    const sse = [
      'data: {"model":"deepseek-flash","choices":[{"delta":{"content":"According to [Reuters](https://www.reuters.com/tech) and [Video](https://www.youtube.com/watch?v=abc)."}}]}\n\n',
      'data: {"model":"deepseek-flash","usage":{"prompt_tokens":200,"completion_tokens":30,"total_tokens":230,"server_tool_use":{"tool_search":1}},"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const fallbackEvs = [];
  await performLlmChat({ profile: dsProfile, key: 'ds-key', messages: [{ role: 'user', content: 'news' }], allowWebSearch: true }, (e) => fallbackEvs.push(e));
  const fallbackDone = fallbackEvs.find((e) => e.type === 'done');
  assert.deepEqual(fallbackDone.toolsInfo.sources, [{ url: 'https://www.reuters.com/tech', title: 'Reuters' }]);
});

test('Multi-citation comment hyperlinks, full commentRows resolution, infinite top/bottom auto-scroll, and cited comment loading', () => {
  // 1. buildAiContext includes ALL commentRows in links.comments even when context budgeting truncates rows sent to prompt.
  const manyComments = Array.from({ length: 120 }, (_, i) => ({
    id: 'cid-' + (i + 1),
    author: 'user' + (i + 1),
    likes: String(200 - i),
    text: 'Comment body number ' + (i + 1) + ' ' + 'word '.repeat(25),
  }));
  const entry = { snapshot: { metadata: { title: 'Big Video', lengthSeconds: 900 }, comments: manyComments, collection: { status: 'complete' } } };
  const built = YTCT.buildAiContext(
    { entry, meta: entry.snapshot.metadata, key: 'video:big12345678', contextWindow: 1500, commentRows: YTCT.commentRows(entry) },
    [],
    'Summarize',
    YTCT.settingsDefaults,
  );
  assert.ok(built.truncated);
  assert.equal(built.links.comments.size, 120); // Every comment in export is linkable!

  // 2. renderAnswer hyperlinks [C2, C5], [C1–C3], (C4), [**C6**], `[C7, C8]`, and extracts cited comment IDs.
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const makeNode = (tag) => {
    const node = {
      tag: tag.toLowerCase(),
      children: [],
      attrs: {},
      style: { setProperty() {} },
      classList: {
        _set: new Set(),
        add(...cs) { cs.forEach((c) => this._set.add(c)); },
        remove(...cs) { cs.forEach((c) => this._set.delete(c)); },
        toggle(c, on) { if (on === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (on) this._set.add(c); else this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      dataset: {},
      listeners: {},
      href: '',
      scrollTop: 0,
      clientHeight: 500,
      clientWidth: 360,
      get scrollHeight() { return this.children.length * 80; },
      _text: '',
      get textContent() {
        return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
      },
      set textContent(v) {
        this._text = String(v ?? '');
        this.children = [];
      },
      append(...items) {
        for (const item of items) {
          if (item === '' || item === null || item === undefined) continue;
          if (item.tag === 'fragment') this.children.push(...item.children);
          else this.children.push(item);
        }
      },
      prepend(...items) {
        const flat = [];
        for (const item of items) {
          if (item === '' || item === null || item === undefined) continue;
          if (item.tag === 'fragment') flat.push(...item.children);
          else flat.push(item);
        }
        this.children.unshift(...flat);
      },
      replaceChildren(...items) {
        this._text = '';
        this.children = [];
        this.append(...items);
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      dispatch(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); },
      getBoundingClientRect() { return { top: 100, bottom: 180, height: 80 }; },
      closest() { return null; },
    };
    return node;
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  const mdCode = fs.readFileSync(new URL('../extension/vendor/markdown-it.min.js', import.meta.url), 'utf8');
  const mod = { exports: {} };
  new Function('module', 'exports', mdCode)(mod, mod.exports);
  globalThis.window = { markdownit: mod.exports };

  try {
    const root = makeNode('div');
    const jumped = [];
    const md = 'See [C2, C5], [C1–C3], (C4), [**C6**], `[C7, C8]`, and [**C9**](https://example.com).';
    renderAnswer(root, md, built.links, { jump: (id) => jumped.push(id), seek: () => {} });
    const walk = (n, out = []) => {
      if (typeof n === 'string') return out;
      out.push(n);
      for (const ch of n.children) walk(ch, out);
      return out;
    };
    const anchors = walk(root).filter((n) => n.tag === 'a');
    for (const a of anchors) a.listeners.click?.[0]?.({ preventDefault() {} });
    assert.deepEqual(jumped, ['cid-2', 'cid-5', 'cid-1', 'cid-3', 'cid-4', 'cid-6', 'cid-7', 'cid-8', 'cid-9']);

    // Range C1–C3 expands intermediate C2 in extractCitedCommentIds / Pairs!
    const citedIds = extractCitedCommentIds('[C1–C3] and [C90]', built.links);
    assert.deepEqual(citedIds, ['cid-1', 'cid-2', 'cid-3', 'cid-90']);
    assert.deepEqual(extractCitedCommentPairs('[C1–C3]', built.links), [['C1', 'cid-1'], ['C2', 'cid-2'], ['C3', 'cid-3']]);

    // 3. CommentsView infinite auto-scroll (no Show more / Show earlier buttons), ensureCommentsLoaded, and filter-clearing jump().
    const list = makeNode('main');
    const count = makeNode('span');
    const follow = makeNode('button');
    const tsOnly = Object.assign(makeNode('input'), { checked: false });
    const view = new CommentsView({ list, count, follow, timestampOnly: tsOnly, seek: () => {} });
    view.reset('video:big12345678');
    view.load(entry);

    // No manual Show more / Show earlier buttons!
    assert.equal(walk(list).some((n) => n.tag === 'button' && /Show (more|earlier) comments/i.test(n.textContent)), false);
    assert.equal(view.first, 0);
    assert.equal(view.last, 45);
    assert.equal(view.nodes.has('cid-70'), false);

    // ensureCommentsLoaded automatically loads cited comment #70 without scrolling!
    assert.equal(view.ensureCommentsLoaded(['cid-70']), true);
    assert.equal(view.nodes.has('cid-70'), true);
    assert.ok(view.last >= 70);

    // Scrolling near bottom auto-loads the next batch!
    const beforeLast = view.last;
    list.scrollTop = list.scrollHeight - list.clientHeight - 50;
    view.checkAutoLoad();
    assert.ok(view.last > beforeLast);

    // Jumping to comment #115 while a filter hides it clears filters and jumps cleanly; scrolling near top auto-loads earlier comments!
    view.setSearchState({ filters: { ...defaultFilters(), minLikes: '195' } });
    assert.equal(view.visible.length, 6);
    assert.equal(view.jump('cid-115', true), true);
    assert.equal(view.nodes.has('cid-115'), true);
    assert.ok(view.first > 0);
    const prevFirst = view.first;
    view.scrollGuard = 0;
    list.scrollTop = 20;
    view.checkAutoLoad();
    assert.ok(view.first < prevFirst);
    view.clearHighlight();
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});

test('Ask history UI, non-YouTube side panel auto-close, and icon aria-hidden consistency are wired properly', () => {
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const jsSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');

  // Item 2: recents button next to clear-chat, history panel, ask-history worker handler, cross-model resume.
  assert.match(htmlSrc, /id="ask-history-btn"/);
  assert.match(htmlSrc, /id="ask-history-panel"/);
  assert.match(htmlSrc, /class="svg-icon icon-recents"/);
  assert.match(bgSrc, /case 'ask-history':/);
  assert.match(bgSrc, /async function askHistoryAction/);
  assert.match(jsSrc, /function loadPastConversation/);
  assert.match(jsSrc, /async function persistActiveConversation/);
  assert.doesNotMatch(jsSrc, /if \(historyDestination !== destination \|\| historyHasTranscript !== includeTranscript\)/);

  // Item 6: Auto-close side panel on non-YouTube / non-media pages.
  assert.match(bgSrc, /async function syncTabSidePanel/);
  assert.match(bgSrc, /chrome\.tabs\.onActivated\.addListener/);
  assert.match(bgSrc, /chrome\.sidePanel\.setOptions\(\{ tabId, enabled: false \}\)/);
  assert.match(bgSrc, /chrome\.runtime\.onStartup\.addListener\([\s\S]{0,120}chrome\.sidePanel\.setOptions\(\{ enabled: false \}\)/);
  assert.match(jsSrc, /if \(!tabInfo\?\.url \|\| !YTCT\.isMediaSource\(YTCT\.sourceKey\(tabInfo\.url\)\)\) \{\s*window\.close\(\);/);

  // Item 7: All decorative SVGs in extension/icons/ consistently declare aria-hidden="true", and sidepanel loads them dynamically.
  for (const name of ['ask.svg', 'comments.svg', 'list.svg', 'recents.svg', 'telemetry.svg', 'time_comment.svg']) {
    const svgSrc = fs.readFileSync(new URL('../extension/icons/' + name, import.meta.url), 'utf8');
    assert.match(svgSrc, /aria-hidden="true"/, `${name} should include aria-hidden="true"`);
  }
  assert.match(htmlSrc, /class="svg-icon icon-ask"/);
});

test('v4.6.3: zero-like reply export formatting and YouTube emote URL sanitization', () => {
  const raw = {
    snapshot: {
      source: 'https://www.youtube.com/watch?v=em0te123456',
      exportedAt: '2026-11-29T12:00:00.000Z',
      reportedCount: 2,
      metadata: { kind: 'video', title: 'Emote & Like Test', channel: 'TestChannel', lengthSeconds: 120 },
      collection: { status: 'complete', reason: 'continuations exhausted', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
      comments: [
        {
          id: 'c1',
          author: 'Alice',
          published: '2 hours ago',
          likes: '   ',
          replyCount: ' 1 ',
          text: 'Whoa :face-orange-biting-nails: and :evil:',
          seq: 0,
          emotes: {
            ':face-orange-biting-nails:': 'https://yt3.ggpht.com/emote123=w48-h48-c-k-nd',
            ':yt-emoji:': 'https://www.youtube.com/s/gaming/emoji/7ff574f2/emoji_u1f600.png',
            ':evil:': 'https://evil.example/tracker.png',
            ':bad-path:': 'https://www.youtube.com/watch?v=abc',
          },
        },
        {
          id: 'r1',
          parent: 'c1',
          author: 'Bob',
          published: '1 hour ago',
          likes: ' ',
          text: 'Zero-like reply with space string',
          seq: 1,
        },
      ],
    },
  };

  const entry = normalizeEntry('video:em0te123456', raw);
  assert.equal(entry.snapshot.comments[0].likes, '0');
  assert.equal(entry.snapshot.comments[0].replyCount, '1');
  assert.equal(entry.snapshot.comments[1].likes, '0');
  assert.deepEqual(entry.snapshot.comments[0].emotes, {
    ':face-orange-biting-nails:': 'https://yt3.ggpht.com/emote123=w48-h48-c-k-nd',
    ':yt-emoji:': 'https://www.youtube.com/s/gaming/emoji/7ff574f2/emoji_u1f600.png',
  });

  const md = YTCT.buildMarkdown(entry.snapshot);
  assert.doesNotMatch(md, /·\s+likes:/);
  assert.match(md, /^- \*\*@Bob\*\* · 1 hour ago: Zero-like reply with space string/m);
});

test('v4.6.3: CommentsView emotes, Top/Newest sorting, non-sticky highlights, stack badge, full thread context, look-ahead, auto-scroll, and priority replies', async () => {
  assert.equal(parsePublishedAgeSeconds('just now'), 0);
  assert.equal(parsePublishedAgeSeconds('3 minutes ago (edited)'), 180);
  assert.equal(parsePublishedAgeSeconds('2 hours ago'), 7200);
  assert.equal(parsePublishedAgeSeconds('1 day ago'), 86400);
  assert.ok(parsePublishedAgeSeconds('2 days ago') < parsePublishedAgeSeconds('3 weeks ago'));
  assert.ok(parsePublishedAgeSeconds('3 weeks ago') < parsePublishedAgeSeconds('2 months ago'));
  assert.ok(parsePublishedAgeSeconds('2 months ago') < parsePublishedAgeSeconds('1 year ago'));

  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const makeNode = (tag) => {
    const classes = new Set();
    const node = {
      tag,
      children: [],
      attrs: {},
      dataset: {},
      style: { setProperty(k, v) { this[k] = v; } },
      listeners: {},
      scrollTop: 0,
      clientWidth: 360,
      clientHeight: 300,
      _text: '',
      _parent: null,
      get parentNode() { return this._parent; },
      get nextElementSibling() {
        if (!this._parent) return null;
        const idx = this._parent.children.indexOf(this);
        if (idx < 0) return null;
        for (let i = idx + 1; i < this._parent.children.length; i++) {
          if (typeof this._parent.children[i] !== 'string') return this._parent.children[i];
        }
        return null;
      },
      get scrollHeight() { return Math.max(this._mockScrollHeight || 0, this.clientHeight, this.children.length * 90); },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
      classList: {
        add: (...list) => list.forEach((c) => classes.add(c)),
        remove: (...list) => list.forEach((c) => classes.delete(c)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      get textContent() {
        if (this.children.length) return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
        return this._text;
      },
      set textContent(v) {
        const str = String(v ?? '');
        this._text = str;
        this.children = str ? [str] : [];
      },
      append(...items) {
        for (const item of items) {
          if (item === '' || item === null || item === undefined) continue;
          if (item.tag === 'fragment') {
            for (const ch of item.children) {
              if (typeof ch !== 'string') ch._parent = this;
              this.children.push(ch);
            }
          } else {
            if (typeof item !== 'string') item._parent = this;
            this.children.push(item);
          }
        }
      },
      prepend(...items) {
        const flat = [];
        for (const item of items) {
          if (item === '' || item === null || item === undefined) continue;
          if (item.tag === 'fragment') flat.push(...item.children);
          else flat.push(item);
        }
        for (const ch of flat) if (typeof ch !== 'string') ch._parent = this;
        this.children.unshift(...flat);
      },
      replaceChildren(...items) {
        this._text = '';
        this.children = [];
        this.append(...items);
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      dispatch(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); },
      getBoundingClientRect() {
        if (this.tag === 'main') return { top: 0, bottom: this.clientHeight, height: this.clientHeight };
        const top = typeof this._mockTop === 'number' ? this._mockTop : 100;
        const height = typeof this._mockHeight === 'number' ? this._mockHeight : 80;
        return { top, bottom: top + height, height };
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === '.thread.stack-collapsed' && cur.classList.contains('thread') && cur.classList.contains('stack-collapsed')) return cur;
          if (sel === '.stack-group, .thread' && (cur.classList.contains('stack-group') || cur.classList.contains('thread'))) return cur;
          cur = cur._parent;
        }
        return null;
      },
    };
    return node;
  };
  const walk = (n, out = []) => {
    if (typeof n === 'string') return out;
    out.push(n);
    for (const ch of n.children) walk(ch, out);
    return out;
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
    createTextNode: (t) => String(t),
  };
  globalThis.window = { addEventListener() {} };

  try {
    const requestedReplies = [];
    const list = makeNode('main');
    const count = makeNode('span');
    const follow = makeNode('button');
    const tsOnly = Object.assign(makeNode('input'), { checked: false });
    const view = new CommentsView({
      list, count, follow, timestampOnly: tsOnly, seek: () => {},
      onRequestReplies: (id) => requestedReplies.push(id),
    });
    view.setSettings({ ...YTCT.settingsDefaults, highlightAfter: 0.03, stackComments: true, stackWindow: 15 });
    view.reset('video:v463test123');

    const comments = [
      {
        id: 'top-old', author: 'TopOld', published: '2 months ago', likes: '500', replyCount: '3', seq: 0,
        text: '0:10 Old top comment with :smile-emote: and lots of text to expand',
        emotes: { ':smile-emote:': 'https://yt3.ggpht.com/smile48=w48-h48-c-k-nd' },
      },
      { id: 'r-match', parent: 'top-old', author: 'ReplyHit', published: '1 month ago', likes: '12', text: 'needle in reply', seq: 1 },
      { id: 'r-other', parent: 'top-old', author: 'ReplySibling', published: '1 month ago', likes: '5', text: 'sibling context reply', seq: 2 },
      { id: 'new-low', author: 'NewLow', published: '5 minutes ago', likes: '1', replyCount: '2', seq: 3, text: '0:12 Brand new comment' },
      { id: 'stk3', author: 'Stk3', published: '1 day ago', likes: '20', text: '0:13 Third stacked comment', seq: 4 },
      { id: 'stk4', author: 'Stk4', published: '1 day ago', likes: '15', text: '0:14 Fourth stacked comment', seq: 5 },
      { id: 'stk5', author: 'Stk5', published: '1 day ago', likes: '10', text: '0:15 Fifth stacked comment', seq: 6 },
      { id: 'next-ts', author: 'NextTs', published: '1 day ago', likes: '8', text: '1:30 Later timestamp comment', seq: 7 },
    ];
    const entry = normalizeEntry('video:v463test123', {
      snapshot: {
        source: 'https://www.youtube.com/watch?v=v463test123',
        exportedAt: '2026-11-29T12:00:00.000Z',
        metadata: { kind: 'video', title: 'v463', lengthSeconds: 300 },
        collection: { status: 'complete', pendingPages: 0, limitReached: false },
        stats: { requests: 1, attempts: 1, sort: 'Newest first', errors: [] },
        comments,
      },
    });
    view.load(entry);

    // 1. Emotes render as <img class="yt-emote"> instead of literal shortcode text.
    const emoteImgs = walk(view.nodes.get('top-old').text).filter((n) => n.tag === 'img' && n.classList.contains('yt-emote'));
    assert.equal(emoteImgs.length, 1);
    assert.equal(emoteImgs[0].src, 'https://yt3.ggpht.com/smile48=w48-h48-c-k-nd');
    assert.equal(emoteImgs[0].alt, ':smile-emote:');

    // 2. Top vs Newest feed sorting outside timestamp mode.
    assert.equal(view.visible[0].thread.root.id, 'top-old');
    view.setFeedSort('newest');
    assert.equal(view.visible[0].thread.root.id, 'new-low');
    view.setFeedSort('top');
    assert.equal(view.visible[0].thread.root.id, 'top-old');

    // 3. Clicking "Read more" does NOT highlight comment (fixes sticky highlight bug).
    const readMoreBtn = view.nodes.get('top-old').more;
    readMoreBtn.listeners.click[0]();
    assert.equal(view.focused, null);
    assert.equal(view.nodes.get('top-old').element.classList.contains('marked'), false);

    // 4. Ask hyperlink jump() highlights and auto-clears after highlightAfter.
    assert.equal(view.jump('new-low', true), true);
    assert.equal(view.focused, 'new-low');
    assert.equal(view.nodes.get('new-low').element.classList.contains('marked'), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(view.focused, null);
    assert.equal(view.nodes.get('new-low').element.classList.contains('marked'), false);

    // 5. Full thread context toggle when search matches only a reply.
    view.setSearchState({ query: 'needle' });
    assert.equal(view.nodes.has('r-match'), true);
    assert.equal(view.nodes.has('r-other'), false);
    const fullThreadBtn = walk(list).find((n) => n.tag === 'button' && /Full thread/i.test(n.textContent));
    assert.ok(fullThreadBtn, 'Expected a Full thread button on filtered thread');
    fullThreadBtn.listeners.click[0]();
    assert.equal(view.nodes.has('r-other'), true, 'Full thread context should reveal non-matching sibling replies');
    const matchedOnlyBtn = walk(list).find((n) => n.tag === 'button' && /Matched only/i.test(n.textContent));
    assert.ok(matchedOnlyBtn, 'Expected Matched only button to collapse back to search matches');
    matchedOnlyBtn.listeners.click[0]();
    assert.equal(view.nodes.has('r-other'), false);
    view.setSearchState({ query: '' });

    // 6. Stack size badge on front card when stack has > 4 comments (5 comments in 0:10..0:15).
    tsOnly.checked = true;
    view.filter();
    assert.equal(view.visible[0].kind, 'stack');
    assert.equal(view.visible[0].threads.length, 5);
    const badge = walk(list).find((n) => n.classList.contains('stack-count-badge'));
    assert.ok(badge, 'Expected stack count badge for >4 comments');
    assert.equal(badge.textContent, '5');
    // Still renders at most 3 background stack-layers (+ 1 front card = max 4 cards).
    const layers = walk(list.children[0]).filter((n) => n.classList.contains('stack-layer'));
    assert.equal(layers.length, 3);

    // 7. Timestamp-mode look-ahead scroll keeps active comment second from bottom so next comment is visible.
    const topEl = view.nodes.get('top-old').element;
    const thread0 = list.children[0];
    const thread1 = list.children[1];
    thread0._mockTop = 210;
    thread0._mockHeight = 80; // bottom = 290, close to list bottom (300)
    thread1._mockTop = 290;
    thread1._mockHeight = 85;
    list._mockScrollHeight = 800;
    list.scrollTop = 100;
    view.scrollTo(topEl, { lookAhead: true });
    assert.ok(list.scrollTop > 100, 'Look-ahead scroll should advance so upcoming comment below is visible');
    list._mockScrollHeight = 0;
    tsOnly.checked = false;
    view.filter();

    // 8. Stepped per-comment auto-scroll advances scrollTop smoothly via rAF cubic-bezier easing (no transform layer) and calculates WPM pause.
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    const prevPerf = globalThis.performance;
    let fakeNow = 1000;
    const rafQueue = [];
    globalThis.performance = { now: () => fakeNow };
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    globalThis.cancelAnimationFrame = () => {};
    try {
      list._mockScrollHeight = 1200;
      list.scrollTop = 0;
      let yCursor = 20;
      for (const row of view.nodes.values()) {
        row.element._mockTop = yCursor;
        row.element._mockHeight = 90;
        yCursor += 90;
      }
      const stepPromise = view.stepOneCommentAutoScroll({ wpm: 200, durationMs: 450 });
      assert.equal(rafQueue.length, 1);
      // Mid-animation frame (225ms of 450ms) advances scrollTop smoothly partway.
      fakeNow = 1225;
      rafQueue.shift()(fakeNow);
      const midTop = list.scrollTop;
      assert.ok(midTop > 0, 'Mid-animation frame should advance scrollTop smoothly');
      assert.equal(rafQueue.length, 1);
      // Final frame (450ms) reaches the exact target.
      fakeNow = 1450;
      rafQueue.shift()(fakeNow);
      const stepRes = await stepPromise;
      assert.equal(stepRes.done, false);
      assert.equal(stepRes.cancelled, false);
      assert.ok(list.scrollTop > midTop);
      assert.ok(stepRes.pauseMs >= 630);
      assert.equal(AUTO_SCROLL_EASING, 'cubic-bezier(0.40, 0.00, 0.20, 1.00)');
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
      globalThis.performance = prevPerf;
      list._mockScrollHeight = 0;
    }

    // 8b. Merged setViewMode switches cleanly between top, newest, and timestamps.
    view.setViewMode('newest');
    assert.equal(view.getViewMode(), 'newest');
    assert.equal(view.visible[0].thread.root.id, 'new-low');
    view.setViewMode('timestamps');
    assert.equal(view.getViewMode(), 'timestamps');
    assert.equal(tsOnly.checked, true);
    assert.equal(view.following, true);
    view.setViewMode('top');
    assert.equal(view.getViewMode(), 'top');
    assert.equal(tsOnly.checked, false);
    assert.equal(view.following, false);

    // 9. Streaming top-level-first with on-demand priority reply request.
    const streamEntry = {
      streaming: true,
      snapshot: {
        source: 'https://www.youtube.com/watch?v=v463test123',
        metadata: { kind: 'video', title: 'v463', lengthSeconds: 300 },
        comments: [{ id: 'p-only', author: 'StreamUser', published: '1 hour ago', likes: '5', replyCount: '4', text: 'Top level only so far' }],
      },
    };
    view.reset('video:v463test123');
    view.load(streamEntry, { streaming: true });
    const replyBtn = walk(list).find((n) => n.tag === 'button' && /4 replies/.test(n.textContent));
    assert.ok(replyBtn, 'Should show uncollected reply count during streaming');
    replyBtn.listeners.click[0]();
    assert.deepEqual(requestedReplies, ['p-only']);
    assert.ok(walk(list).some((n) => n.tag === 'button' && /Loading replies/.test(n.textContent)));

    view.clearHighlight();
    view.clearFocused();
  } finally {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});

test('v4.6.3: manifest bump, streaming collector, two-way theater linking, toasts, background collection, and semantic default wiring', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const ytSrc = fs.readFileSync(new URL('../extension/youtube.js', import.meta.url), 'utf8');
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');
  const workerSrc = fs.readFileSync(new URL('../extension/search-worker.mjs', import.meta.url), 'utf8');
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');

  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:\.\d+)?$/);

  // Two-way theater mode linking closes panel when theater is toggled off.
  assert.match(contentSrc, /Two-way linking: toggling theater mode off closes the linked side panel/);
  assert.match(contentSrc, /Two-way linking: clicking the theater toggle button off closes the linked side panel/);
  assert.match(contentSrc, /sendAll\(\{ event: 'panel-close' \}\)/);

  // Background-tab auto-collection & pre-collection status & empty-comments status.
  assert.doesNotMatch(contentSrc, /if \(document\.visibilityState !== 'visible'\) return;/);
  assert.match(contentSrc, /status: 'scheduled', reason: 'Collection will begin soon…'/);
  assert.match(contentSrc, /status: 'empty'/);
  assert.match(ytSrc, /function paceDelay\(/);
  assert.match(ytSrc, /No comments available/);
  assert.match(ytSrc, /Comments are turned off/);

  // Streaming batches, top-level-first with priority replies, and concurrent reply fetching.
  assert.match(ytSrc, /const REPLY_CONCURRENCY = 4;/);
  assert.match(ytSrc, /function prioritizeReplies\(/);
  assert.match(ytSrc, /function flushStreamBatch\(/);
  assert.match(ytSrc, /function pickTopOrPriorityJob\(/);
  assert.match(ytSrc, /function pickReplyJob\(/);
  assert.match(ytSrc, /event: 'stream-batch'/);
  assert.match(contentSrc, /message\.action === 'prioritize-replies'/);
  assert.match(panelSrc, /function applyStreamBatch\(/);
  assert.match(panelSrc, /tab\('prioritize-replies'/);

  // Live background +NNN New Comments checks fresh /youtubei/v1/next before savedSeedToken.
  const checkFn = ytSrc.slice(ytSrc.indexOf('async function checkReportedCount()'), ytSrc.indexOf('function getConfig()'));
  assert.ok(checkFn.indexOf("youtubePost(cfg, 'next'") < checkFn.indexOf('const seed = savedSeedToken'));

  // Temporary refresh toast & connected stack avatar lines CSS.
  assert.match(htmlSrc, /id="toast"/);
  assert.match(cssSrc, /\.toast \{/);
  assert.match(cssSrc, /\.stack-group > \.thread:not\(:last-child\)::before \{/);
  assert.doesNotMatch(cssSrc, /\.stack-group \.thread \+ \.thread \{ border-top:/);
  assert.match(panelSrc, /function showToast\(/);
  assert.match(panelSrc, /showToast\(additions\.length === 1/);
  assert.match(panelSrc, /showToast\('No new comments found\.'\)/);

  // Incremental semantic indexing & Semantic default search mode & auto-scroll settings.
  assert.match(workerSrc, /msg\.append === true && activeRunPromise/);
  assert.match(htmlSrc, /<option value="semantic">Semantic<\/option>/);
  assert.match(htmlSrc, /name="autoScrollEnabled"/);
  assert.match(htmlSrc, /name="autoScrollWpm"/);
  assert.match(bgSrc, /autoScrollEnabled:/);
  assert.match(bgSrc, /autoScrollWpm:/);
  assert.match(bgSrc, /'semantic'/);
  assert.match(panelSrc, /function feedSemanticStreamBatch\(/);
  assert.match(panelSrc, /function pauseAutoScrollForInteraction\(/);
});

test('v4.6.4: stepped auto-scroll planner handles normal WPM, short-comment bursts, giant comments, and bottom clamping', () => {
  // 1. Normal 15-word comment at 200 WPM, 500ms duration => ideal cycle = 4500ms => pause = 4000ms.
  const normal = computeSteppedAutoScrollPlan({
    items: [
      { top: 10, bottom: 110, height: 100, words: 20 },
      { top: 110, bottom: 290, height: 180, words: 25 },
      { top: 290, bottom: 380, height: 90, words: 15 },
    ],
    viewportTop: 0,
    viewportBottom: 300,
    scrollTop: 0,
    maxScrollTop: 500,
    wpm: 200,
    durationMs: 500,
  });
  assert.equal(normal.done, false);
  assert.equal(normal.chunked, false);
  assert.equal(normal.bundledCount, 1);
  assert.equal(normal.deltaY, 88); // 380 - 300 + 8
  assert.equal(normal.pauseMs, 4000); // 4500 - 500

  // 2. Series of low word-count comments bundles multiple short comments into one smooth step so text stays still long enough.
  const shortBurst = computeSteppedAutoScrollPlan({
    items: [
      { top: 300, bottom: 355, height: 55, words: 1 },
      { top: 355, bottom: 410, height: 55, words: 2 },
      { top: 410, bottom: 465, height: 55, words: 2 },
      { top: 465, bottom: 520, height: 55, words: 2 },
    ],
    viewportTop: 0,
    viewportBottom: 300,
    scrollTop: 0,
    maxScrollTop: 1000,
    wpm: 200,
    durationMs: 500,
  });
  assert.equal(shortBurst.done, false);
  assert.equal(shortBurst.chunked, false);
  assert.ok(shortBurst.bundledCount >= 2, 'Should bundle consecutive 1-2 word comments into one readable step');
  assert.ok(shortBurst.pauseMs >= 700, 'Pause after step must remain comfortably readable');
  assert.ok(shortBurst.deltaY <= Math.floor(300 * 0.72), 'Bundled step must not overshoot viewport chunk cap');

  // 3. Single large comment taller than viewport chunks smoothly without jumping past unread text.
  const giant = computeSteppedAutoScrollPlan({
    items: [
      { top: 280, bottom: 980, height: 700, words: 200 },
    ],
    viewportTop: 0,
    viewportBottom: 400,
    scrollTop: 0,
    maxScrollTop: 1000,
    wpm: 200,
    durationMs: 500,
  });
  assert.equal(giant.done, false);
  assert.equal(giant.chunked, true);
  assert.equal(giant.deltaY, Math.floor(400 * 0.72));
  assert.ok(giant.pauseMs >= 700 && giant.pauseMs <= 25000);

  // 4. Remaining scroll at bottom clamps deltaY and signals done when exhausted.
  const nearEnd = computeSteppedAutoScrollPlan({
    items: [{ top: 290, bottom: 420, height: 130, words: 12 }],
    viewportTop: 0,
    viewportBottom: 300,
    scrollTop: 480,
    maxScrollTop: 500,
    wpm: 200,
    durationMs: 500,
  });
  assert.equal(nearEnd.done, false);
  assert.equal(nearEnd.deltaY, 20);

  const atEnd = computeSteppedAutoScrollPlan({
    items: [{ top: 290, bottom: 420, height: 130, words: 12 }],
    viewportTop: 0,
    viewportBottom: 300,
    scrollTop: 500,
    maxScrollTop: 500,
    wpm: 200,
    durationMs: 500,
  });
  assert.equal(atEnd.done, true);
});

test('v4.6.4: merged view/sort dropdown, unified sync/auto-scroll pill, duration setting, and icon parity audit', () => {
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');

  // Merged YouTube-style dropdown using list.svg asset; old separate toggles removed.
  assert.match(htmlSrc, /id="view-menu-btn"/);
  assert.match(htmlSrc, /id="view-menu"/);
  assert.match(htmlSrc, /class="svg-icon icon-list"/);
  assert.match(htmlSrc, /data-view-mode="top"/);
  assert.match(htmlSrc, /data-view-mode="newest"/);
  assert.match(htmlSrc, /data-view-mode="timestamps"/);
  assert.doesNotMatch(htmlSrc, /id="feed-sort-group"/);
  assert.doesNotMatch(htmlSrc, /id="auto-scroll-btn"/);

  // Unified #follow button serves both Sync to video time and Pause/Resume auto-scroll,
  // and viewer is initialized safely before CommentsView constructor callbacks run.
  assert.match(panelSrc, /let viewer = null;\s*\r?\nviewer = new CommentsView\(/);
  assert.match(panelSrc, /function updateFeedToolsUi\(\) \{\s*\r?\n\s*if \(!viewer\) return;/);
  assert.match(panelSrc, /Pause auto-scroll/);
  assert.match(panelSrc, /Resume auto-scroll/);
  assert.match(panelSrc, /Sync to video time/);
  assert.match(panelSrc, /stepOneCommentAutoScroll/);

  // Auto-scroll transition duration setting wired in common, background, and HTML.
  assert.equal(YTCT.settingsDefaults.autoScrollDurationMs, 500);
  assert.match(bgSrc, /autoScrollDurationMs:/);
  assert.match(htmlSrc, /name="autoScrollDurationMs"/);
  assert.match(htmlSrc, /id="comments-inner"/);

  // Dynamic /icons/*.svg loading across both content.js and sidepanel.css/html.
  assert.match(contentSrc, /chrome\.runtime\.getURL\('icons\/comments\.svg'\)/);
  assert.match(cssSrc, /\.icon-comments \{ --icon: url\('icons\/comments\.svg'\); \}/);
  assert.match(cssSrc, /\.icon-list \{ --icon: url\('icons\/list\.svg'\); \}/);
  assert.match(cssSrc, /\.icon-recents \{ --icon: url\('icons\/recents\.svg'\); \}/);
  assert.match(cssSrc, /\.icon-time-comment \{ --icon: url\('icons\/time_comment\.svg'\); \}/);
  assert.match(cssSrc, /\.icon-ask \{ --icon: url\('icons\/ask\.svg'\); \}/);
  assert.match(cssSrc, /\.icon-telemetry \{ --icon: url\('icons\/telemetry\.svg'\); \}/);
  assert.match(cssSrc, /svg:not\(\[stroke-width\]\) \{ stroke-width: 1\.65; \}/);
  const listSvg = fs.readFileSync(new URL('../extension/icons/list.svg', import.meta.url), 'utf8');
  assert.match(listSvg, /aria-hidden="true"/);
  assert.match(listSvg, /M3 6H21M3 12H15M3 18H9/);

  // Auto-scroll pauses whenever the tab is not in the foreground (tab switch, window blur, page hidden).
  assert.match(panelSrc, /!tabIsActive \|\| !tabWindowFocused \|\| !pageTabVisible \|\| document\.visibilityState === 'hidden'/);
  assert.match(panelSrc, /chrome\.tabs\.onActivated\?\.addListener/);
  assert.match(panelSrc, /chrome\.windows\?\.onFocusChanged\?\.addListener/);
  assert.match(contentSrc, /event: 'visibility', key: source\.key, visible: isVisible/);

  // Configurable auto-refresh collects new comments across all view modes (with loop guard & scroll anchoring).
  assert.match(panelSrc, /function canAutoRefresh\(/);
  assert.match(panelSrc, /function maybeAutoRefresh\(/);
  assert.match(panelSrc, /maybeAutoRefresh\(current, \{ liveCount: live \}\);/);
  assert.match(panelSrc, /const preserveScroll = wasAutoRefresh \|\| viewer\.list\.scrollTop > 24;/);
});

test('v4.6.5: immediate/custom unload delays, local Test unload, streamed thoughts (OpenAI/Gemini/Ollama), timestamp scroll animation, dark mode, toast fade, and history navigation', async (t) => {
  // 1. Immediate (-1) and custom unload delay normalization.
  assert.equal(normalizeIdleUnloadSeconds(-1, true), IMMEDIATE_LOCAL_UNLOAD);
  assert.equal(normalizeIdleUnloadSeconds('-1', true), -1);
  assert.equal(normalizeIdleUnloadSeconds(0, true), 0);
  assert.equal(normalizeIdleUnloadSeconds(45, true), 45);
  assert.equal(normalizeIdleUnloadSeconds(100000, true), 86400);
  assert.equal(normalizeIdleUnloadSeconds(-1, false), 0);
  const immediateProf = normalizeProfile({ provider: 'llamacpp', endpoint: 'http://127.0.0.1:8080/v1', model: 'qwen', idleUnloadSeconds: -1 });
  assert.equal(immediateProf.idleUnloadSeconds, -1);
  const customProf = normalizeProfile({ provider: 'ollama', model: 'qwen3:8b', idleUnloadSeconds: 75 });
  assert.equal(customProf.idleUnloadSeconds, 75);

  // 2. Local Test button unloads model after test when unloadAfterTest is set.
  const localProfile = normalizeProfile({ provider: 'llamacpp', endpoint: 'http://127.0.0.1:8080/v1', model: 'qwen-local' });
  fakeChrome(t, [localProfile]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'qwen-local' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).endsWith('/chat/completions')) {
      return new Response(JSON.stringify({
        model: 'qwen-local',
        choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).endsWith('/models/unload')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error('Unexpected fetch ' + url);
  });
  const testRes = await testLlmConnection({ profile: localProfile, profileId: localProfile.id, unloadAfterTest: true });
  assert.equal(testRes.ok, true);
  assert.ok(calls.some((u) => u.endsWith('/models/unload')), 'Local Test with unloadAfterTest should unload the model');

  // 3. Streamed model thoughts from performLlmChat (reasoning_content) and Ollama readChatStream (message.thinking).
  const sseBody = [
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"First, check comments. "}}]}',
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"Then summarize."}}]}',
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"content":"Final answer."},"finish_reason":"stop"}]}',
    'data: [DONE]',
    '',
  ].join('\n');
  t.mock.method(globalThis, 'fetch', async () => new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  const streamedEvents = [];
  await performLlmChat({
    profile: normalizeProfile({ provider: 'deepseek', model: 'deepseek-reasoner' }),
    key: 'synthetic-key',
    messages: [{ role: 'user', content: 'Hi' }],
  }, (msg) => streamedEvents.push(msg));
  const doneMsg = streamedEvents.find((m) => m.type === 'done');
  assert.equal(doneMsg.thinking, true);
  assert.equal(doneMsg.thinkingText, 'First, check comments. Then summarize.');
  assert.equal(doneMsg.content, 'Final answer.');

  const ollamaNdjson = [
    JSON.stringify({ message: { thinking: 'Step 1. ' }, done: false }),
    JSON.stringify({ message: { thinking: 'Step 2.' }, done: false }),
    JSON.stringify({ message: { content: 'Ollama answer.' }, done: false }),
    JSON.stringify({ done: true, eval_count: 10 }),
    '',
  ].join('\n');
  const ollamaUpdates = [];
  const ollamaRes = await readChatStream(
    new Response(ollamaNdjson, { status: 200 }),
    (u) => ollamaUpdates.push({ ...u }),
    new AbortController().signal,
  );
  assert.equal(ollamaRes.thinking, true);
  assert.equal(ollamaRes.thinkingText, 'Step 1. Step 2.');
  assert.equal(ollamaRes.content, 'Ollama answer.');
  assert.ok(ollamaUpdates.some((u) => u.thinkingText.includes('Step 1.')));

  // 4. Wiring checks for v4.6.5 UI & reliability improvements.
  const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const cvSrc = fs.readFileSync(new URL('../extension/comments-view.mjs', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');

  assert.deepEqual(manifest.web_accessible_resources, [{ resources: ['icons/*.svg'], matches: ['https://www.youtube.com/*'] }]);
  assert.match(cssSrc, /@media \(prefers-color-scheme: dark\)/);
  assert.match(cssSrc, /\.toast\.toast-exit \{ animation: toastFadeOut/);
  assert.doesNotMatch(cssSrc, /\.ask-history-btn\.has-history::after/);
  assert.doesNotMatch(panelSrc, /classList\.toggle\('has-history'/);
  assert.match(htmlSrc, /<option value="-1">Immediately after answering<\/option>/);
  assert.match(htmlSrc, /id="llm-idle-custom"/);
  assert.match(panelSrc, /function createThinkingBlock\(/);
  assert.match(panelSrc, /chrome\.tabs\.update\(tabId, \{ url: dest\.href \}\)/);
  assert.match(panelSrc, /Array\.isArray\(turn\?\.comments\)\s*\r?\n\s*\? new Map\(turn\.comments\)/);
  assert.match(panelSrc, /tabInfo = await chrome\.tabs\.get\(tabId\)/);
  assert.match(cvSrc, /if \(lookAhead\) \{\s*\r?\n\s*this\.animateScrollTopTo\(clamped, animDuration\);/);
  assert.match(bgSrc, /Math\.floor\(Number\(state\.leases\[markIdle\]\.idleUnloadSeconds\) \|\| 0\) === -1/);
});

test('Gemini 3.x search telemetry recovery (toolUsePromptTokenCount & new external links) and lh*/yt* emote CDN allowlist', async (t) => {
  const gemLite = normalizeProfile({
    id: 'p-gem-lite',
    provider: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.1-flash-lite-preview',
    allowWebSearch: true,
  });

  // 1a. Missing groundingMetadata, but toolUsePromptTokenCount > 0 + bare external URL in text.
  t.mock.method(globalThis, 'fetch', async () => {
    const sse = [
      'data: {"modelVersion":"gemini-3.1-flash-lite-preview","candidates":[{"content":{"role":"model","parts":[{"text":"Per https://example.org/report, sales rose."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1200,"toolUsePromptTokenCount":850,"candidatesTokenCount":40,"totalTokenCount":2090}}\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const evA = [];
  await performLlmChat({
    profile: gemLite,
    key: 'gem-key',
    messages: [{ role: 'user', content: 'Check latest sales.' }],
    allowWebSearch: true,
  }, (ev) => evA.push(ev));
  const doneA = evA.find((e) => e.type === 'done');
  assert.equal(doneA.toolsInfo.webSearchUsed, true);
  assert.equal(doneA.toolsInfo.sources[0]?.url, 'https://example.org/report');
  const repA = buildTelemetryReport({ profile: gemLite, response: doneA, contextWindow: 1048576, allowWebSearch: true });
  const mapA = new Map(repA.items.map((i) => [i.key, i]));
  assert.equal(mapA.get('web_search')?.value, 'Used');
  assert.equal(mapA.get('web_sources')?.value, '1 link');

  // 1b. Missing BOTH groundingMetadata and toolUsePromptTokenCount, but cites new external Markdown link (ignoring prompt URL & YouTube URL).
  t.mock.method(globalThis, 'fetch', async () => {
    const sse = [
      'data: {"modelVersion":"gemini-3.1-flash-lite-preview","candidates":[{"content":{"role":"model","parts":[{"text":"See [Existing](https://from-comment.example/a), [Video](https://www.youtube.com/watch?v=abc), and [MDN](https://developer.mozilla.org/en-US/)."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":900,"candidatesTokenCount":30,"totalTokenCount":930}}\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const evB = [];
  await performLlmChat({
    profile: gemLite,
    key: 'gem-key',
    messages: [{ role: 'user', content: 'Comment mentions https://from-comment.example/a — check MDN.' }],
    allowWebSearch: true,
  }, (ev) => evB.push(ev));
  const doneB = evB.find((e) => e.type === 'done');
  assert.equal(doneB.toolsInfo.webSearchUsed, true);
  assert.deepEqual(doneB.toolsInfo.sources.map((s) => s.url), ['https://developer.mozilla.org/en-US/']);

  // 1c. No groundingMetadata, no toolUsePromptTokenCount, and no new external links -> stays Not used (no false positive).
  t.mock.method(globalThis, 'fetch', async () => {
    const sse = [
      'data: {"modelVersion":"gemini-3.1-flash-lite-preview","candidates":[{"content":{"role":"model","parts":[{"text":"The commenter linked [their post](https://from-comment.example/a) in [C1]."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":900,"candidatesTokenCount":20,"totalTokenCount":920}}\n\n',
    ].join('');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  const evC = [];
  await performLlmChat({
    profile: gemLite,
    key: 'gem-key',
    messages: [{ role: 'user', content: 'Comment mentions https://from-comment.example/a' }],
    allowWebSearch: true,
  }, (ev) => evC.push(ev));
  const doneC = evC.find((e) => e.type === 'done');
  assert.equal(doneC.toolsInfo.webSearchUsed, false);
  assert.deepEqual(doneC.toolsInfo.sources, []);
  const repC = buildTelemetryReport({ profile: gemLite, response: doneC, contextWindow: 1048576, allowWebSearch: true });
  const mapC = new Map(repC.items.map((i) => [i.key, i]));
  assert.equal(mapC.get('web_search')?.value, 'Not used');
  assert.equal(mapC.get('web_sources')?.value, 'None');

  // 2. YouTube colon emotes on lh3.googleusercontent.com and member emotes on yt4.ggpht.com pass normalization and render as <img>.
  const lhUrl = 'https://lh3.googleusercontent.com/cktIaPxFwnrPwn-alHvnvedHLUJwbHi8HCK3AgbHpphrMAW99qw0bDfxuZagSY5ieE9BBrA=s16-w24-h24-c-k-nd';
  const yt4Url = 'https://yt4.ggpht.com/custom-member-emote=w48-h48-c-k-nd';
  const normalized = normalizeEntry('video:abc12345678', {
    stem: 'emotes',
    snapshot: {
      source: 'https://www.youtube.com/watch?v=abc12345678',
      metadata: { title: 'Emote Test', channel: 'Test', lengthSeconds: 60 },
      exportedAt: '2026-12-01T00:00:00Z',
      collection: { status: 'complete', reason: 'done', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: '', errors: [] },
      comments: [{
        id: 'c-emote-lh',
        parent: null,
        author: 'viewer',
        text: 'Hello :face-blue-smiling: :_member: :bad:',
        published: '1 minute ago',
        likes: '1',
        emotes: {
          ':face-blue-smiling:': lhUrl,
          ':_member:': yt4Url,
          ':bad:': 'https://evil.example/emote.png',
        },
      }],
    },
  });
  assert.deepEqual(normalized.snapshot.comments[0].emotes, {
    ':face-blue-smiling:': lhUrl,
    ':_member:': yt4Url,
  });

  const cvSrc = fs.readFileSync(new URL('../extension/comments-view.mjs', import.meta.url), 'utf8');
  assert.match(cvSrc, /\/\^lh\\d\+\\\.googleusercontent\\\.com\$\/\.test\(url\.hostname\)/);
  assert.match(cvSrc, /\/\^yt\\d\+\\\.ggpht\\\.com\$\/\.test\(url\.hostname\)/);
});

function createFakeIndexedDb() {
  const stores = new Map();
  const db = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name, { keyPath }) {
      const store = { keyPath, data: new Map(), indexes: new Map() };
      stores.set(name, store);
      return {
        createIndex(indexName, prop) { store.indexes.set(indexName, prop); },
      };
    },
    close() {},
    transaction(names) {
      const list = Array.isArray(names) ? names : [names];
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pendingOps = 0;
      let committed = false;
      const runOp = (fn) => {
        pendingOps++;
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            req.result = fn();
            req.onsuccess?.();
          } catch (err) {
            req.error = err;
            req.onerror?.();
          } finally {
            pendingOps--;
            if (pendingOps === 0 && !committed) {
              queueMicrotask(() => {
                if (pendingOps === 0 && !committed) {
                  committed = true;
                  tx.oncomplete?.();
                }
              });
            }
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        if (!list.includes(name)) throw new Error('Store not in transaction: ' + name);
        const store = stores.get(name);
        return {
          put(val) {
            return runOp(() => {
              store.data.set(val[store.keyPath], structuredClone(val));
              return val[store.keyPath];
            });
          },
          get(k) {
            return runOp(() => (store.data.has(k) ? structuredClone(store.data.get(k)) : undefined));
          },
          getAll() {
            return runOp(() => [...store.data.values()].map((v) => structuredClone(v)));
          },
          delete(k) {
            return runOp(() => { store.data.delete(k); });
          },
          clear() {
            return runOp(() => { store.data.clear(); });
          },
          index(idxName) {
            const prop = store.indexes.get(idxName);
            return {
              getAllKeys(matchVal) {
                return runOp(() => {
                  const keys = [];
                  for (const [k, v] of store.data.entries()) {
                    if (v?.[prop] === matchVal) keys.push(k);
                  }
                  return keys;
                });
              },
            };
          },
        };
      };
      return tx;
    },
  };
  return {
    stores,
    api: {
      open() {
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          if (!stores.size) req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    },
  };
}

test('large comment section scaling: compact codecs, deduped avatars, tier limits, chunked IndexedDB, lazy avatars, and streaming direct-export', async (t) => {
  // 1. Compact avatar URLs & comment key compaction + deduplication.
  const full88 = 'https://yt3.ggpht.com/ytc/AIdro_k123456=s88-c-k-c0x00ffffff-no-rj';
  const full48 = 'https://yt3.ggpht.com/custom-img=s48-c-k-c0x00ffffff-no-rj';
  const compact88 = YTCT.compactAvatarUrl(full88);
  const compact48 = YTCT.compactAvatarUrl(full48);
  assert.equal(compact88, 'g:ytc/AIdro_k123456');
  assert.equal(compact48, 'p:custom-img=s48-c-k-c0x00ffffff-no-rj');
  assert.equal(YTCT.expandAvatarUrl(compact88), full88);
  assert.equal(YTCT.expandAvatarUrl(compact48), full48);
  assert.equal(YTCT.compactAvatarUrl('https://evil.example/a.png'), '');
  assert.equal(YTCT.expandAvatarUrl('g:../escape'), '');

  const avatars = Object.create(null);
  const packed = YTCT.packComment({
    id: 'c1',
    parent: null,
    author: 'alice',
    authorChannelId: 'UC_ALICE',
    avatar: full88,
    text: 'Great video!',
    published: '2 days ago',
    likes: '42',
    replyCount: '3',
    seq: 7,
    hearted: true,
    isCreator: false,
    edited: true,
  }, avatars);
  assert.deepEqual(packed, {
    i: 'c1', a: 'alice', c: 'UC_ALICE', t: 'Great video!', d: '2 days ago', l: '42', r: '3', s: 7, h: 1, e: 1,
  });
  assert.equal(Object.hasOwn(packed, 'v'), false, 'Channel-backed avatar should be deduplicated into avatars map');
  assert.equal(avatars.UC_ALICE, 'g:ytc/AIdro_k123456');

  const unpacked = YTCT.unpackComment(packed);
  assert.equal(unpacked.id, 'c1');
  assert.equal(unpacked.author, 'alice');
  assert.equal(unpacked.authorChannelId, 'UC_ALICE');
  assert.equal(unpacked.likes, '42');
  assert.equal(unpacked.hearted, true);
  assert.equal(unpacked.edited, true);
  assert.equal(YTCT.resolveCommentAvatar(unpacked, avatars), full88);

  // Anonymous/channel-less comment keeps inline compact avatar.
  const packedNoChan = YTCT.packComment({ id: 'c2', author: 'anon', avatar: full48, text: 'hi' }, avatars);
  assert.equal(packedNoChan.v, compact48);
  assert.equal(YTCT.resolveCommentAvatar(YTCT.unpackComment(packedNoChan), avatars), full48);

  // 2. Tier limits scale byte envelopes, max comment caps, and oversized thresholds.
  assert.deepEqual(YTCT.COMMENT_LIMIT_TIERS, [15, 32, 48]);
  assert.equal(YTCT.DEFAULT_COMMENT_LIMIT_MB, 15);
  assert.equal(YTCT.settingsDefaults.commentSizeLimitMB, 15);
  assert.equal(YTCT.settingsDefaults.largeLimitWarned, false);
  assert.equal(YTCT.settingsDefaults.oversizedCollectSort, 'top');
  assert.equal(YTCT.normalizeCommentSizeLimitMB(15), 15);
  assert.equal(YTCT.normalizeCommentSizeLimitMB(32), 32);
  assert.equal(YTCT.normalizeCommentSizeLimitMB(48), 48);
  assert.equal(YTCT.normalizeCommentSizeLimitMB(999), 15);
  assert.equal(YTCT.maxCommentsForLimitMB(15), 75000);
  assert.equal(YTCT.maxCommentsForLimitMB(32), 160000);
  assert.equal(YTCT.maxCommentsForLimitMB(48), 240000);
  assert.equal(YTCT.maxEntryBytesForLimitMB(15), 19 * 1024 * 1024);
  assert.equal(YTCT.maxEntryBytesForLimitMB(32), 36 * 1024 * 1024);
  assert.equal(YTCT.maxEntryBytesForLimitMB(48), 52 * 1024 * 1024);
  assert.ok(YTCT.oversizedReportedThresholdForLimitMB(48) > YTCT.oversizedReportedThresholdForLimitMB(32));
  assert.ok(YTCT.oversizedReportedThresholdForLimitMB(32) > YTCT.oversizedReportedThresholdForLimitMB(15));

  // normalizeEntry deduplicates repeated author avatars into snapshot.avatars and respects maxLimitMB.
  const key = 'video:scale123456';
  const normalized = normalizeEntry(key, {
    stem: 'scale-test',
    snapshot: {
      source: 'https://www.youtube.com/watch?v=scale123456',
      metadata: { title: 'Scale Test', channel: 'Test', lengthSeconds: 120 },
      exportedAt: '2026-12-01T10:00:00Z',
      collection: { status: 'complete', reason: 'done', pendingPages: 0, limitReached: false },
      stats: { requests: 1, attempts: 1, sort: '', errors: [] },
      comments: [
        { id: 'c1', author: 'alice', authorChannelId: 'UC_ALICE', avatar: full88, text: 'First', likes: '10' },
        { id: 'c2', parent: 'c1', author: 'alice', authorChannelId: 'UC_ALICE', avatar: full88, text: 'Second', likes: '2' },
        { id: 'c3', author: 'bob', authorChannelId: 'UC_BOB', avatar: full48, text: 'Third', likes: '5' },
        { id: 'c4', author: 'carol', authorChannelId: 'UC_CAROL', avatar: full88, text: 'Fourth', likes: '1' },
        { id: 'c5', author: 'dave', text: 'Fifth', avatar: full48, likes: '0' },
      ],
    },
  }, { maxLimitMB: 32 });
  assert.equal(normalized.snapshot.avatars.UC_ALICE, compact88);
  assert.equal(normalized.snapshot.avatars.UC_BOB, compact48);
  assert.equal(Object.hasOwn(normalized.snapshot.comments[0], 'avatar'), false);
  assert.equal(normalized.snapshot.comments[4].avatar, compact48);

  // 3. Chunked IndexedDB store (5 comments split at chunkSize=2 -> 3 chunks, lazy avatars separate).
  const fakeDb = createFakeIndexedDb();
  setIndexedDbForTests(fakeDb.api);
  t.after(() => setIndexedDbForTests(null));

  const stored = await putExportChunked(key, normalized, { ephemeral: false, tabId: 7, pageId: 'p1', chunkSize: 2 });
  assert.equal(stored.chunkCount, 3);
  assert.equal(stored.totalComments, 5);
  assert.equal(stored.hasAvatars, true);
  assert.ok(stored.bytes > 0);
  const meta = await getExportMeta(key);
  assert.equal(meta.chunkCount, 3);
  assert.equal(meta.hasAvatars, true);
  assert.equal((await getExportChunk(key, 0)).comments.length, 2);
  assert.equal((await getExportChunk(key, 2)).comments.length, 1);

  // Default read omits avatars so search/metadata loads don't carry avatar strings.
  const lazyRead = await readExportEntry(key, { includeAvatars: false });
  assert.equal(lazyRead.snapshot.comments.length, 5);
  assert.equal(lazyRead.snapshot.hasAvatars, true);
  assert.equal(lazyRead.snapshot.avatars, undefined);
  assert.equal(lazyRead.snapshot.comments[0].id, 'c1');
  assert.equal(lazyRead.snapshot.comments[0].author, 'alice');

  // Avatars store lazy-loads separately and expands cleanly.
  const lazyAvatars = await getExportAvatars(key);
  assert.equal(lazyAvatars.UC_ALICE, compact88);
  assert.equal(YTCT.resolveCommentAvatar(lazyRead.snapshot.comments[0], lazyAvatars), full88);

  // Overwriting with a smaller export removes stale trailing chunks.
  const smaller = normalizeEntry(key, {
    ...normalized,
    snapshot: { ...normalized.snapshot, comments: [normalized.snapshot.comments[0]] },
  });
  await putExportChunked(key, smaller, { ephemeral: false, tabId: 7, pageId: 'p1', chunkSize: 2 });
  assert.equal(await getExportChunk(key, 1), null);
  assert.equal(await getExportChunk(key, 2), null);

  // Ephemeral cleanup deletes only ephemeral exports for the tab (preserving keepKey & persistent entries).
  const ephKeyA = 'video:ephA1234567';
  const ephKeyB = 'video:ephB1234567';
  await putExportChunked(ephKeyA, smaller, { ephemeral: true, tabId: 7, pageId: 'p2', chunkSize: 2 });
  await putExportChunked(ephKeyB, smaller, { ephemeral: true, tabId: 7, pageId: 'p3', chunkSize: 2 });
  await deleteEphemeralForTab(7, ephKeyB);
  assert.equal(await getExportMeta(ephKeyA), null);
  assert.notEqual(await getExportMeta(ephKeyB), null);
  assert.notEqual(await getExportMeta(key), null);

  await deleteExport(key);
  assert.equal(await getExportMeta(key), null);
  assert.equal(await getExportAvatars(key), null);
  await clearAllExports();
  assert.deepEqual(await listExportMetas(), []);

  // 4. CommentsView lazy avatar hydration populates rendered cards after async loadAvatars resolves.
  const previousDocument = globalThis.document;
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 300,
      clientWidth: 320,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) { this.children.push(...items); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      querySelector(sel) {
        if (sel === 'img') return this.children.find((c) => c?.tagName === 'IMG') || null;
        return null;
      },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: this.clientHeight, left: 0, right: this.clientWidth, height: this.clientHeight };
      },
    };
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    let avatarLoaderCalls = 0;
    const view = new CommentsView({
      list: makeNode('main'),
      count: makeNode('span'),
      follow: makeNode('button'),
      timestampOnly: makeNode('input'),
      seek: async () => true,
    });
    view.reset(key);
    view.load(lazyRead, {
      streaming: false,
      loadAvatars: async () => {
        avatarLoaderCalls++;
        return lazyAvatars;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(avatarLoaderCalls, 1, 'CommentsView should trigger lazy avatar fetch once on render');
    const aliceRow = view.nodes.get('c1');
    const aliceImg = aliceRow.avatarEl.querySelector('img');
    assert.ok(aliceImg, 'Lazy avatar loader should hydrate rendered comment card with <img>');
    assert.equal(aliceImg.src, full88);
  } finally {
    globalThis.document = previousDocument;
  }

  // 5. Architecture & wiring checks across collector, bridge, worker, offscreen, and side panel.
  const ytSrc = fs.readFileSync(new URL('../extension/youtube.js', import.meta.url), 'utf8');
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');
  const loopbackSrc = fs.readFileSync(new URL('../extension/loopback-host.js', import.meta.url), 'utf8');
  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');

  assert.match(ytSrc, /function clearRetainedComments\(/);
  assert.match(ytSrc, /function handoffFinalizedChunks\(/);
  assert.match(ytSrc, /clearRetainedComments\(\);/);
  assert.match(ytSrc, /state\.reported > state\.oversizedThreshold/);
  assert.match(ytSrc, /const wantTop = exceedsCap && state\.oversizedCollectSort !== 'newest';/);
  assert.match(ytSrc, /async function runDirectExport\(/);
  assert.match(contentSrc, /type: 'tab-handoff-chunk'/);
  assert.match(contentSrc, /type: 'tab-handoff-finish'/);
  assert.match(contentSrc, /event: 'export-ready'/);
  assert.match(contentSrc, /async function directExport\(/);
  assert.match(bgSrc, /case 'cache-check':/);
  assert.match(bgSrc, /case 'cache-register':/);
  assert.match(bgSrc, /case 'direct-export-start':/);
  assert.match(bgSrc, /async function streamCachedDownload\(/);
  assert.match(loopbackSrc, /stream\.pendingBytes >= 2 \* 1024 \* 1024/);
  assert.match(htmlSrc, /id="comment-size-limit"/);
  assert.match(htmlSrc, /id="comment-limit-warning"/);
  assert.match(htmlSrc, /id="oversized-collect-sort"/);
  assert.match(htmlSrc, /id="export-full"/);
  assert.match(htmlSrc, /id="export-full-settings"/);
  assert.match(panelSrc, /readExportEntry\(key, \{ includeAvatars: false \}\)/);
  assert.match(panelSrc, /getExportAvatars\(key\)/);
  assert.match(panelSrc, /values\.largeLimitWarned = true;/);
});

test('clamped visible-text word counting, Read more pause recalculation, rAF easing, SVG inline loader, Top->Newest fallback, live header count, and history title link', async () => {
  // 1. cubicBezierEase matches endpoints and monotonic easing curve for cubic-bezier(0.40, 0.00, 0.20, 1.00).
  assert.equal(cubicBezierEase(0), 0);
  assert.equal(cubicBezierEase(1), 1);
  const q1 = cubicBezierEase(0.25);
  const mid = cubicBezierEase(0.5);
  const q3 = cubicBezierEase(0.75);
  assert.ok(q1 > 0 && q1 < mid && mid < q3 && q3 < 1, 'cubicBezierEase should be strictly increasing');
  assert.ok(mid > 0.5, 'fast-out-slow-in easing should be past 0.5 at midpoint');

  // 2. countVisibleWordsInElement counts ONLY words inside the 4-line clamp box (no height-ratio heuristic or 5% floor).
  const longLines = [
    'Line one has four',
    'Line two has four',
    'Line three has four',
    'Line four ends here',
    ...Array.from({ length: 100 }, (_, i) => `Hidden overflow line ${i} with extra words`),
  ];
  const textNode = { nodeType: 3, nodeValue: longLines.join('\n') };
  const fakeEl = { childNodes: [textNode], textContent: textNode.nodeValue };
  // Assign each line a 20px vertical band starting at y=100; 4 lines visible => clipBottom = 180.
  const lineByWord = [];
  longLines.forEach((line, lineIdx) => {
    for (const _w of line.split(/\s+/)) lineByWord.push(lineIdx);
  });
  const exactClampedWords = countVisibleWordsInElement(fakeEl, {
    clipBottom: 180,
    measureWordRect: (_w, idx) => ({
      top: 100 + lineByWord[idx] * 20,
      bottom: 120 + lineByWord[idx] * 20,
      height: 20,
      width: 30,
    }),
  });
  assert.equal(exactClampedWords, 16, 'Exact visible word count for 4 lines x 4 words should be 16 (not skewed by 600+ hidden words)');
  assert.ok(countWords(textNode.nodeValue) > 600);

  // Viewport-bounded count skips words scrolled above clipTop AND below clipBottom.
  const viewportSlice = countVisibleWordsInElement(fakeEl, {
    clipTop: 120,
    clipBottom: 160,
    measureWordRect: (_w, idx) => ({
      top: 100 + lineByWord[idx] * 20,
      bottom: 120 + lineByWord[idx] * 20,
      height: 20,
      width: 30,
    }),
  });
  assert.equal(viewportSlice, 8, 'Lines 2 and 3 (y=120..160) should count exactly 8 visible words');

  // 3. computeExpandedCommentPauseMs recalculates pause based on newly revealed words at configured WPM.
  const pauseShort = computeExpandedCommentPauseMs({ newlyRevealedWords: 10, wpm: 200, durationMs: 500 });
  const pauseLong = computeExpandedCommentPauseMs({ newlyRevealedWords: 100, wpm: 200, durationMs: 500 });
  assert.equal(pauseShort, 2500); // (10/200)*60000 - 500 = 2500ms
  assert.equal(pauseLong, 29500); // (100/200)*60000 - 500 = 29500ms

  // 4. CommentsView fires onReadMoreToggle with exact word counts and uses rAF scrollTop (no transform animation).
  const prevDoc = globalThis.document;
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      childNodes: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 1000,
      clientHeight: 300,
      clientWidth: 320,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) {
        this.children.push(...items);
        this.childNodes.push(...items);
      },
      prepend(...items) {
        this.children.unshift(...items);
        this.childNodes.unshift(...items);
      },
      replaceChildren(...items) {
        this.children = [...items];
        this.childNodes = [...items];
      },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn(event);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: this.clientHeight, left: 0, right: this.clientWidth, height: this.clientHeight };
      },
    };
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    const toggleEvents = [];
    const view = new CommentsView({
      list: makeNode('main'),
      count: makeNode('span'),
      follow: makeNode('button'),
      timestampOnly: makeNode('input'),
      seek: async () => true,
      onReadMoreToggle: (info) => toggleEvents.push(info),
    });
    view.reset('video:readmore1234');
    view.load({
      snapshot: {
        comments: [{
          id: 'long-c',
          author: 'essayist',
          text: Array.from({ length: 60 }, (_, i) => 'word' + i).join(' '),
          likes: '50',
        }],
      },
    });
    const row = view.nodes.get('long-c');
    assert.match(row.more.className, /\bread-more-btn\b/);
    row.more.dispatch('click');
    assert.equal(toggleEvents.length, 1);
    assert.equal(toggleEvents[0].id, 'long-c');
    assert.equal(toggleEvents[0].expanded, true);
    assert.equal(toggleEvents[0].totalWords, 60);
    row.more.dispatch('click');
    assert.equal(toggleEvents.length, 2);
    assert.equal(toggleEvents[1].expanded, false);

    // showEmpty('') clears inner cleanly without adding an empty <p>.
    view.showEmpty('');
    assert.equal(view.inner.children.length, 0);
  } finally {
    globalThis.document = prevDoc;
  }

  // 5. Wiring checks for all 7 fixes across content.js, youtube.js, comments-view.mjs, sidepanel.mjs, and sidepanel.css.
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  const ytSrc = fs.readFileSync(new URL('../extension/youtube.js', import.meta.url), 'utf8');
  const cvSrc = fs.readFileSync(new URL('../extension/comments-view.mjs', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');

  // Unsorted #1: No CSS mask:url(...) pointing to chrome-extension:// in content.js; uses safe inline fetch loader.
  assert.doesNotMatch(contentSrc, /mask:url\(/);
  assert.match(contentSrc, /function mountOpenerIcon\(/);
  assert.match(contentSrc, /fetch\(iconUrl\)/);

  // Unsorted #8: Strip YouTube unread notification prefix (1) / (9+) from titles in content.js and youtube.js.
  assert.match(contentSrc, /function stripNotificationPrefix\(/);
  assert.match(contentSrc, /ytd-watch-metadata h1/);
  assert.match(ytSrc, /replace\(\/\^\\\(\\d\+\\\+\?\\\)\\s\*\//);

  // Unsorted #3: Oversized Top->Newest fallback pass + adaptive stream batching & viewer reload coalescing.
  assert.match(ytSrc, /state\.fallbackNewestToken = \{/);
  assert.match(ytSrc, /const canFallbackToNewest = pass === 0/);
  assert.match(ytSrc, /const flushIntervalMs = state\.comments\.size >= 20000 \? 3000/);
  assert.match(panelSrc, /function flushStreamViewer\(/);

  // Unsorted #4: Live top header count sync, no duplicate count in collection-status, no repeated empty/collecting text.
  assert.match(panelSrc, /function syncHeaderCount\(/);
  assert.doesNotMatch(panelSrc, /'Collecting' \+ phaseLabel \+ \(progress\.count/);
  assert.doesNotMatch(panelSrc, /viewer\.showEmpty\('Collecting comments…'\)/);
  assert.doesNotMatch(panelSrc, /viewer\.showEmpty\(.*No comments available/);

  // Past conversation video title link with unchanged color and hover underline.
  assert.match(panelSrc, /const vTitle = document\.createElement\(hasLink \? 'a' : 'div'\);/);
  assert.match(cssSrc, /a\.history-video-title:hover \{ text-decoration: underline; \}/);

  // Exact clamped visible-text measurement (no height ratio estimate or 5% floor) & rAF scrollTop animation (no inner.animate).
  assert.doesNotMatch(cvSrc, /row\.text\.clientHeight \/ row\.text\.scrollHeight/);
  assert.doesNotMatch(cvSrc, /this\.inner\.animate\(/);
  assert.match(cvSrc, /animateScrollTopTo\(/);
  assert.match(panelSrc, /function handleReadMoreAutoScroll\(/);
  assert.match(panelSrc, /event\.target\?\.closest\?\.\('\.read-more-btn'\)/);
});

test('per-mode scroll memory, background Ask with local unload & unread dot, and zero-comment Ask submission', async () => {
  // 1. CommentsView preserves scrollTop and rendered window independently for Top, Newest, and Timestamps.
  const prevDoc = globalThis.document;
  const makeNode = (tag = 'div') => {
    const listeners = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      childNodes: [],
      dataset: {},
      style: { setProperty() {} },
      attributes: new Map(),
      scrollTop: 0,
      scrollHeight: 4000,
      clientHeight: 300,
      clientWidth: 320,
      textContent: '',
      className: '',
      checked: false,
      disabled: false,
      hidden: false,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      append(...items) {
        this.children.push(...items);
        this.childNodes.push(...items);
      },
      prepend(...items) {
        this.children.unshift(...items);
        this.childNodes.unshift(...items);
      },
      replaceChildren(...items) {
        this.children = [...items];
        this.childNodes = [...items];
      },
      closest() { return null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      getBoundingClientRect() {
        return { top: 0, bottom: this.clientHeight, left: 0, right: this.clientWidth, height: this.clientHeight };
      },
    };
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    const listEl = makeNode('main');
    const view = new CommentsView({
      list: listEl,
      count: makeNode('span'),
      follow: makeNode('button'),
      timestampOnly: makeNode('input'),
      seek: async () => true,
    });
    const comments = Array.from({ length: 180 }, (_, idx) => ({
      id: 'c-' + idx,
      author: 'user' + idx,
      text: idx % 3 === 0 ? `${Math.floor(idx / 60)}:${String(idx % 60).padStart(2, '0')} Timestamp comment #${idx}` : `Regular comment #${idx}`,
      likes: String(200 - idx),
      published: `${idx + 1} minutes ago`,
      seq: idx,
    }));
    view.reset('video:scrollmem123');
    view.load({ snapshot: { metadata: { lengthSeconds: 600 }, comments } });

    // Scroll down in Top mode and expand window.
    const initialWindow = view.last;
    assert.equal(initialWindow, 45);
    view.loadMoreBottom();
    assert.equal(view.last, 90);
    listEl.scrollTop = 640;

    // First visit to Newest starts cleanly at top.
    view.setViewMode('newest');
    assert.equal(view.getViewMode(), 'newest');
    assert.equal(listEl.scrollTop, 0);
    assert.equal(view.last, initialWindow);
    view.loadMoreBottom();
    listEl.scrollTop = 1120;

    // First visit to Timestamps starts at 0 when no media playhead is active; scroll down in Timestamps.
    view.setViewMode('timestamps');
    assert.equal(view.getViewMode(), 'timestamps');
    assert.equal(listEl.scrollTop, 0);
    listEl.scrollTop = 210;

    // Switching back restores each mode's exact scrollTop and rendered window.
    view.setViewMode('top');
    assert.equal(listEl.scrollTop, 640);
    assert.equal(view.last, 90);

    view.setViewMode('newest');
    assert.equal(listEl.scrollTop, 1120);
    assert.equal(view.last, 90);

    view.setViewMode('timestamps');
    assert.equal(listEl.scrollTop, 210);

    // Direct setFeedSort switches also save/restore between top and newest.
    view.setViewMode('top');
    listEl.scrollTop = 780;
    view.setFeedSort('newest');
    assert.equal(listEl.scrollTop, 1120);
    view.setFeedSort('top');
    assert.equal(listEl.scrollTop, 780);

    // Resetting for a new video clears saved per-mode scroll memory.
    view.reset('video:othervid9999');
    assert.equal(view.modeScrollState.size, 0);
  } finally {
    globalThis.document = prevDoc;
  }

  // 2. YTCT.buildAiContext handles zero-comment complete & uncollected videos cleanly and allocates full budget to transcript.
  const emptyCompleteEntry = {
    snapshot: {
      source: 'https://www.youtube.com/watch?v=zero0000001',
      metadata: { title: 'Zero Comment Video', kind: 'video', lengthSeconds: 180 },
      collection: { status: 'complete', reason: 'No comments available' },
      comments: [],
    },
    transcript: { ok: true, text: '0:00 Welcome to this quiet video.' },
  };
  const ctxComplete = YTCT.buildAiContext({
    entry: emptyCompleteEntry,
    meta: emptyCompleteEntry.snapshot.metadata,
    key: 'video:zero0000001',
    contextWindow: 8192,
    commentRows: YTCT.commentRows(emptyCompleteEntry),
    images: [],
  }, [], 'What is this video about?', { shareTranscript: true });
  const userPromptComplete = ctxComplete.messages.at(-1).content;
  assert.match(userPromptComplete, /## Comments\n\(No comments available\.\)/);
  assert.doesNotMatch(userPromptComplete, /The export may be incomplete\./);
  assert.match(userPromptComplete, /## Video transcript\n0:00 Welcome to this quiet video\./);
  assert.equal(ctxComplete.included, 0);
  assert.equal(ctxComplete.total, 0);
  assert.equal(ctxComplete.transcriptIncluded, 1);

  const uncollectedEntry = {
    snapshot: {
      source: 'https://www.youtube.com/watch?v=uncol000001',
      metadata: { title: 'Uncollected Video', kind: 'video' },
      collection: { status: 'partial', reason: 'comments not collected' },
      comments: [],
    },
  };
  const ctxUncollected = YTCT.buildAiContext({
    entry: uncollectedEntry,
    meta: uncollectedEntry.snapshot.metadata,
    key: 'video:uncol000001',
    contextWindow: 8192,
    commentRows: YTCT.commentRows(uncollectedEntry),
    images: [],
  }, [], 'Summarize title', { shareTranscript: false });
  const userPromptUncollected = ctxUncollected.messages.at(-1).content;
  assert.match(userPromptUncollected, /The export may be incomplete\./);
  assert.match(userPromptUncollected, /## Comments\n\(No comments available\.\)/);

  // 3. Side panel wiring checks for background Ask, local model unload, blue unread dot, and zero-comment submission.
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');

  const setModeBlock = panelSrc.slice(panelSrc.indexOf('function setMode('), panelSrc.indexOf('function updateComposer('));
  assert.doesNotMatch(setModeBlock, /stopAsking\(\)/, 'Leaving Ask tab must not cancel an in-flight Ask job');
  assert.match(setModeBlock, /setUnreadAskAnswer\(false\)/);
  assert.match(setModeBlock, /if \(!job && !telemetryTesting && leaseRequested\) release\(\);/);

  assert.match(panelSrc, /const isCurrent = \(\) => job === task && state === current && !signal\.aborted;/);
  assert.match(panelSrc, /if \(mode !== 'ai'\) setUnreadAskAnswer\(true\);/);
  assert.match(panelSrc, /if \(mode !== 'ai' \|\| Number\(profile\?\.idleUnloadSeconds\) === IMMEDIATE_LOCAL_UNLOAD\)/);
  assert.match(cssSrc, /#ai-mode \{ max-width: 195px; position: relative; \}/);
  assert.match(cssSrc, /#ai-mode\.has-unread::after \{[\s\S]*background: var\(--accent\);/);

  assert.match(panelSrc, /byId\('send'\)\.disabled = !state \|\| !!job \|\| !value\.trim\(\);/);
  assert.match(panelSrc, /async function ask\(question\) \{\s*\r?\n\s*if \(!state \|\| job \|\| mode !== 'ai' \|\| !question\) return;/);
  assert.match(panelSrc, /'Ready \(no comments\)'/);
  assert.match(panelSrc, /'Ready \(comments not collected\)'/);
  assert.match(panelSrc, /const isEmptySource = !current\.entry && current\.progress\?\.status === 'empty';/);
});

test('v4.6.8: video type classification and theater exclusion only skip videos with an open live chat panel on page load', () => {
  const watchUrl = 'https://www.youtube.com/watch?v=testvid0001';
  const liveChatExpandedData = {
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: { liveChatRenderer: { isReplay: false, initialDisplayState: 'LIVE_CHAT_DISPLAY_STATE_EXPANDED' } },
      },
    },
  };
  const liveChatDefaultData = { contents: { twoColumnWatchNextResults: { conversationBar: { liveChatRenderer: { isReplay: false } } } } };
  const liveChatCollapsedData = {
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: { liveChatRenderer: { isReplay: false, initialDisplayState: 'LIVE_CHAT_DISPLAY_STATE_COLLAPSED' } },
      },
    },
  };
  const replayChatData = {
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: { liveChatRenderer: { isReplay: true, initialDisplayState: 'LIVE_CHAT_DISPLAY_STATE_COLLAPSED' } },
      },
    },
  };
  const replayChatExpandedData = {
    contents: {
      twoColumnWatchNextResults: {
        conversationBar: { liveChatRenderer: { isReplay: true, initialDisplayState: 'LIVE_CHAT_DISPLAY_STATE_EXPANDED' } },
      },
    },
  };
  const noChatData = { contents: { twoColumnWatchNextResults: {} } };

  const liveStream = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: true, isLiveContent: true },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } },
    },
    initialData: liveChatExpandedData,
  });
  assert.equal(liveStream.type, 'live-stream');
  assert.equal(liveStream.chat, 'live');
  assert.equal(liveStream.chatOpenOnLoad, true);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(liveStream), true);

  const liveStreamCollapsed = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: true, isLiveContent: true },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } },
    },
    initialData: liveChatCollapsedData,
  });
  assert.equal(liveStreamCollapsed.chatDisplayState, 'collapsed');
  assert.equal(liveStreamCollapsed.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(liveStreamCollapsed), false);

  const liveStreamNoChat = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: true, isLiveContent: true },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } },
    },
    initialData: noChatData,
  });
  assert.equal(liveStreamNoChat.chat, 'none');
  assert.equal(liveStreamNoChat.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(liveStreamNoChat), false);

  const livePremiere = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: true, isLiveContent: false },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } },
    },
    initialData: liveChatDefaultData,
  });
  assert.equal(livePremiere.type, 'live-premiere');
  assert.equal(livePremiere.isPremiere, true);
  assert.equal(livePremiere.chatOpenOnLoad, true);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(livePremiere), true);

  const upcomingStream = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isUpcoming: true, isLiveContent: true },
      playabilityStatus: { status: 'LIVE_STREAM_OFFLINE' },
    },
    initialData: liveChatExpandedData,
  });
  assert.equal(upcomingStream.type, 'upcoming-stream');
  assert.equal(upcomingStream.chatOpenOnLoad, true);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(upcomingStream), true);

  const upcomingStreamNoChat = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isUpcoming: true, isLiveContent: true },
      playabilityStatus: { status: 'LIVE_STREAM_OFFLINE' },
    },
    initialData: noChatData,
  });
  assert.equal(upcomingStreamNoChat.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(upcomingStreamNoChat), false);

  const upcomingPremiere = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isUpcoming: true, isLiveContent: false },
      playabilityStatus: { status: 'LIVE_STREAM_OFFLINE' },
    },
    initialData: liveChatDefaultData,
  });
  assert.equal(upcomingPremiere.type, 'upcoming-premiere');
  assert.equal(upcomingPremiere.chatOpenOnLoad, true);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(upcomingPremiere), true);

  const pastStreamWithReplay = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: false, isLiveContent: true, isUpcoming: false },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, endTimestamp: '2026-01-01T00:00:00Z' } } },
    },
    initialData: replayChatData,
  });
  assert.equal(pastStreamWithReplay.type, 'past-live-stream');
  assert.equal(pastStreamWithReplay.chat, 'replay');
  assert.equal(pastStreamWithReplay.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(pastStreamWithReplay), false);

  const pastStreamWithExpandedReplay = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: false, isLiveContent: true, isUpcoming: false },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, endTimestamp: '2026-01-01T00:00:00Z' } } },
    },
    initialData: replayChatExpandedData,
  });
  assert.equal(pastStreamWithExpandedReplay.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(pastStreamWithExpandedReplay), false);

  const pastStreamNoChat = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: false, isLiveContent: true, isUpcoming: false },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, endTimestamp: '2026-01-01T00:00:00Z' } } },
    },
    initialData: noChatData,
  });
  assert.equal(pastStreamNoChat.type, 'past-live-stream');
  assert.equal(pastStreamNoChat.chat, 'none');
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(pastStreamNoChat), false);

  const pastPremiereWithReplay = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: false, isLiveContent: false, isUpcoming: false },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, endTimestamp: '2026-01-01T00:00:00Z' } } },
    },
    initialData: replayChatData,
  });
  assert.equal(pastPremiereWithReplay.type, 'past-premiere');
  assert.equal(pastPremiereWithReplay.chat, 'replay');
  assert.equal(pastPremiereWithReplay.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(pastPremiereWithReplay), false);

  const pastPremiere = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: {
      videoDetails: { isLive: false, isLiveContent: false, isUpcoming: false },
      microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: false, endTimestamp: '2026-01-01T00:00:00Z' } } },
    },
    initialData: noChatData,
  });
  assert.equal(pastPremiere.type, 'past-premiere');
  assert.equal(pastPremiere.chatOpenOnLoad, false);
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(pastPremiere), false);

  const standardVideo = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: { videoDetails: { isLive: false, isLiveContent: false, isUpcoming: false } },
    initialData: noChatData,
  });
  assert.equal(standardVideo.type, 'standard');
  assert.equal(standardVideo.chat, 'none');
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(standardVideo), false);

  const missingInitialData = YTCT.classifyVideoType({
    url: watchUrl,
    playerResponse: { videoDetails: { isLive: false, isLiveContent: false, isUpcoming: false } },
    initialData: null,
  });
  assert.equal(missingInitialData.type, 'standard');
  assert.equal(missingInitialData.chat, 'unknown');
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(missingInitialData), false);

  const nonWatch = YTCT.classifyVideoType({ url: 'https://www.youtube.com/shorts/abc12345678' });
  assert.equal(nonWatch.type, 'unknown');
  assert.equal(YTCT.shouldExcludeFromTheaterAutoOpen(nonWatch), false);

  assert.equal(YTCT.settingsDefaults.excludeLiveTheater, false);
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');
  const ytSrc = fs.readFileSync(new URL('../extension/youtube.js', import.meta.url), 'utf8');
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  assert.match(bgSrc, /excludeLiveTheater:\s*s\.excludeLiveTheater === true/);
  assert.match(ytSrc, /event:\s*'video-type'/);
  assert.match(ytSrc, /chatOpenOnLoad/);
  assert.match(contentSrc, /hasOpenLiveChatInDom\(/);
  assert.match(contentSrc, /frame\.hasAttribute\('collapsed'\)/);
  assert.match(contentSrc, /live_chat_replay/);
  assert.match(contentSrc, /isExcludedFromTheater\(/);
  assert.match(contentSrc, /shouldExcludeFromTheaterAutoOpen/);
});

test('v4.6.8: relative comment collection time rounds to nearest single unit', () => {
  const now = Date.UTC(2026, 6, 15, 12, 0, 0);
  const cases = [
    [0, 'Collected just now'],
    [29_000, 'Collected just now'],
    [30_000, 'Collected 1 minute ago'],
    [90_000, 'Collected 2 minutes ago'],
    [59 * 60_000, 'Collected 59 minutes ago'],
    [59 * 60_000 + 40_000, 'Collected 1 hour ago'],
    [60 * 60_000, 'Collected 1 hour ago'],
    [89 * 60_000, 'Collected 1 hour ago'],
    [90 * 60_000, 'Collected 2 hours ago'],
    [10 * 3600_000, 'Collected 10 hours ago'],
    [23 * 3600_000 + 40 * 60_000, 'Collected 1 day ago'],
    [24 * 3600_000, 'Collected 1 day ago'],
    [35 * 3600_000, 'Collected 1 day ago'],
    [36 * 3600_000, 'Collected 2 days ago'],
    [100 * 3600_000, 'Collected 4 days ago'],
    [-15_000, 'Collected just now'],
  ];
  for (const [elapsedMs, expected] of cases) {
    const out = YTCT.formatRelativeCollectedTime(new Date(now - elapsedMs), now);
    assert.equal(out.text, expected, `elapsed ${elapsedMs}ms`);
    assert.ok(out.full.length > 0);
  }
  assert.equal(YTCT.formatRelativeCollectedTime('not-a-date', now), null);

  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.match(panelSrc, /YTCT\.formatRelativeCollectedTime\(/);
  assert.match(panelSrc, /syncCollectedTimeRefresh/);
});

test('v4.6.8: editable LLM system prompt persists, overrides default prompt, and resets cleanly', async (t) => {
  assert.equal(typeof YTCT.AI_SYSTEM_PROMPT, 'string');
  assert.ok(YTCT.AI_SYSTEM_PROMPT.length > 100);
  assert.equal(normalizeSystemPrompt('  Custom prompt  '), 'Custom prompt');
  assert.equal(normalizeSystemPrompt('   '), '');
  assert.equal(normalizeSystemPrompt('x'.repeat(MAX_SYSTEM_PROMPT_LENGTH + 50)).length, MAX_SYSTEM_PROMPT_LENGTH);

  const cfg = normalizeLlmConfig({ ...defaultLlmConfig(), systemPrompt: '  Be concise and cite IDs.  ' });
  assert.equal(cfg.systemPrompt, 'Be concise and cite IDs.');

  const entry = {
    snapshot: {
      source: 'https://www.youtube.com/watch?v=sysprompt01',
      metadata: { title: 'Prompt Test', kind: 'video' },
      collection: { status: 'complete' },
      comments: [{ id: 'c1', author: '@alice', text: 'Great video!', likes: '5' }],
    },
  };
  const session = {
    entry,
    meta: entry.snapshot.metadata,
    key: 'video:sysprompt01',
    contextWindow: 8192,
    commentRows: YTCT.commentRows(entry),
    images: [],
  };
  const defaultCtx = YTCT.buildAiContext(session, [], 'Summarize', { systemPrompt: '' });
  assert.equal(defaultCtx.messages[0].content, YTCT.AI_SYSTEM_PROMPT);

  const customCtx = YTCT.buildAiContext(session, [], 'Summarize', { systemPrompt: 'Always reply in haiku.' });
  assert.equal(customCtx.messages[0].content, 'Always reply in haiku.');

  const profile = defaultProfile('openai');
  fakeChrome(t, [profile], { [profile.id]: 'fixture-key' });
  const savedOnly = await saveLlmSystemPrompt('Focus on technical feedback.');
  assert.equal(savedOnly.config.systemPrompt, 'Focus on technical feedback.');
  assert.equal((await getLlmConfig()).systemPrompt, 'Focus on technical feedback.');

  await saveLlmProfile({ profile, systemPrompt: 'Use bullet points.' });
  assert.equal((await getLlmConfig()).systemPrompt, 'Use bullet points.');

  await saveLlmSystemPrompt('');
  assert.equal((await getLlmConfig()).systemPrompt, '');

  const htmlSrc = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.match(htmlSrc, /id="llm-system-prompt"/);
  assert.match(htmlSrc, /id="llm-system-prompt-override"/);
  assert.match(htmlSrc, /id="llm-system-prompt-reset"/);
  assert.match(panelSrc, /llm-save-system-prompt/);
  assert.match(panelSrc, /systemPrompt:\s*effectiveSystemPrompt\(llm,\s*profile\)/);
});

test('v4.6.8: DeepSeek HTTP 400 32k token cap falls back from web tools and remote retry honors reported token limit', async (t) => {
  // 1. DeepSeek web-tool fallback on HTTP 400 user input too long.
  const dsProfile = {
    ...defaultProfile('deepseek'),
    model: 'deepseek-flash',
    allowWebSearch: true,
    maxContext: 1000000,
    maxOutputTokens: 393216,
  };
  const originalFetch = globalThis.fetch;
  fakeChrome(t, [dsProfile], { [dsProfile.id]: 'sk-deepseek-fixture' });
  const bodies = [];
  const sseChunk = 'data: {"choices":[{"delta":{"content":"Recovered without web tools"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  globalThis.fetch = t.mock.fn(async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (Array.isArray(body.tools) && body.tools.length) {
      return new Response(
        JSON.stringify({ error: { message: 'user input too long, 75467 tokens exceeds max 32768 tokens' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(sseChunk, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  const events = [];
  await performLlmChat(
    {
      profile: dsProfile,
      key: 'sk-deepseek-fixture',
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Analyze these comments.' },
      ],
      allowWebSearch: true,
      maxOutputTokens: 393216,
      contextWindow: 1000000,
    },
    (event) => events.push(event),
  );
  const doneEvent = events.find((e) => e.type === 'done');
  assert.ok(doneEvent, 'performLlmChat must emit a done event');
  assert.equal(doneEvent.content, 'Recovered without web tools');
  assert.match(doneEvent.fallbackNote, /without web search/i);
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0].tools.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url']);
  assert.deepEqual(bodies[1].tools.map((tool) => tool.type), ['deepseek_web_search']);
  assert.equal(bodies[2].tools, undefined);

  // 2. Context-error detection & reported token limit parsing.
  const dsErr = 'Deepseek returned HTTP 400. user input too long, 75467 tokens exceeds max 32768 tokens';
  assert.equal(isContextError(dsErr), true);
  assert.deepEqual(parseReportedTokenLimit(dsErr), { limit: 32768, actual: 75467 });
  assert.deepEqual(
    parseReportedTokenLimit("This model's maximum context length is 128,000 tokens. However, your messages resulted in 145,200 tokens."),
    { limit: 128000, actual: 145200 },
  );

  // 3. askRemote calibrates against the server-reported 32,768-token cap even on a 1M-context profile.
  const previousChrome = globalThis.chrome;
  const sentTokenCounts = [];
  let attempt = 0;
  globalThis.chrome = {
    runtime: {
      lastError: null,
      connect() {
        const listeners = [];
        return {
          onMessage: { addListener: (fn) => listeners.push(fn) },
          onDisconnect: { addListener: () => {} },
          disconnect() {},
          postMessage(msg) {
            attempt++;
            const est = messageTokens(msg.messages);
            sentTokenCounts.push(est);
            queueMicrotask(() => {
              if (attempt === 1) {
                for (const fn of listeners) fn({ type: 'error', error: dsErr });
              } else {
                for (const fn of listeners) {
                  fn({ type: 'done', content: 'Trimmed answer', thinking: false, thinkingText: '', finish: 'stop' });
                }
              }
            });
          },
        };
      },
    },
  };
  t.after(() => { globalThis.chrome = previousChrome; });

  const manyComments = Array.from({ length: 1800 }, (_, i) => ({
    id: 'cm-' + i,
    author: '@viewer' + i,
    text: `Comment #${i} discussing the video in substantial detail with extra commentary words to create a large prompt payload.`,
    likes: String(2000 - i),
  }));
  const bigEntry = {
    snapshot: {
      source: 'https://www.youtube.com/watch?v=deepseekbig1',
      metadata: { title: 'Long Discussion', kind: 'video' },
      collection: { status: 'complete' },
      comments: manyComments,
    },
  };
  const bigSession = {
    entry: bigEntry,
    meta: bigEntry.snapshot.metadata,
    key: 'video:deepseekbig1',
    contextWindow: 1000000,
    maxOutputTokens: 393216,
    commentRows: YTCT.commentRows(bigEntry),
    images: [],
  };
  const remoteReply = await askRemote(
    bigSession,
    [],
    'What are the main themes?',
    { shareTranscript: false },
    dsProfile,
    () => {},
    new AbortController().signal,
  );
  assert.equal(remoteReply.content, 'Trimmed answer');
  assert.equal(sentTokenCounts.length, 2);
  assert.ok(sentTokenCounts[0] > 32768, `expected first attempt (${sentTokenCounts[0]}) > 32768`);
  assert.ok(sentTokenCounts[1] < 32768, `expected retry attempt (${sentTokenCounts[1]}) < 32768`);
});

test('v4.6.8: provider errors preserve long API error text while scrubbing keys and stripping HTML', () => {
  const secret = 'sk-secret+key/12345';
  const longDetail = 'Request too large for gpt-5.4 in organization org-fixture on tokens per min (TPM): Limit 500000, Requested 645997. '
    + 'The input or output tokens must be reduced in order to run successfully. '
    + 'Visit https://platform.openai.com/account/rate-limits to learn more about rate limits, tier upgrades, and batch API options. '
    + 'Also echoed key ' + secret + ' and encoded ' + encodeURIComponent(secret) + ' at the end of a message exceeding 300 characters so nothing gets cut off unexpectedly.';
  assert.ok(longDetail.length > 350);

  const err = providerError(429, JSON.stringify({ error: { message: longDetail } }), { label: 'OpenAI' }, 'https://api.openai.com/v1/chat/completions', secret);
  assert.match(err.message, /Visit https:\/\/platform\.openai\.com\/account\/rate-limits to learn more/);
  assert.match(err.message, /nothing gets cut off unexpectedly\./);
  assert.doesNotMatch(err.message, /sk-secret/);
  assert.doesNotMatch(err.message, /sk-secret%2Bkey/);
  assert.match(err.message, /\[API key\]/);

  const htmlErr = providerError(502, '<!DOCTYPE html><html><head><style>body{color:red}</style></head><body><h1>502 Bad Gateway</h1><p>Upstream timeout</p></body></html>', { label: 'Custom' }, 'https://api.example.test/v1/chat/completions', '');
  assert.match(htmlErr.message, /502 Bad Gateway Upstream timeout/);
  assert.doesNotMatch(htmlErr.message, /<html|<style|color:red/);

  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  assert.match(panelSrc, /function renderErrorContent\(/);
  assert.match(cssSrc, /\.bubble\.error\s*\{[^}]*white-space:\s*pre-wrap;/);
});

test('v4.6.8: settings menu removes inline helper text and wires hover info tooltips', () => {
  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const dialogMatch = /<dialog id="settings"[\s\S]*?<\/dialog>/.exec(html);
  assert.ok(dialogMatch, 'settings dialog must exist');
  const dialogHtml = dialogMatch[0];

  assert.doesNotMatch(dialogHtml, /\bclass="[^"]*\bhint\b/, 'Settings dialog must not contain inline .hint helper paragraphs');

  // Collect all element IDs inside Settings.
  const ids = new Set([...dialogHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  // Verify every .info-tip-btn pairs cleanly with a matching popover="hint" tooltip.
  const tipButtons = [...dialogHtml.matchAll(/<button\b[^>]*class="[^"]*\binfo-tip-btn\b[^"]*"[^>]*>/g)].map((m) => m[0]);
  assert.ok(tipButtons.length >= 15, `expected info tooltip triggers, found ${tipButtons.length}`);
  for (const tag of tipButtons) {
    const interest = /\binterestfor="([^"]+)"/.exec(tag)?.[1];
    const target = /\bpopovertarget="([^"]+)"/.exec(tag)?.[1];
    const action = /\bpopovertargetaction="([^"]+)"/.exec(tag)?.[1];
    assert.ok(interest, `missing interestfor on ${tag}`);
    assert.equal(target, interest, `popovertarget must match interestfor on ${tag}`);
    assert.equal(action, 'show', `popovertargetaction must be show on ${tag}`);
    assert.ok(ids.has(interest), `missing tooltip popover element #${interest}`);
    const popRe = new RegExp(`<div\\b[^>]*id="${interest}"[^>]*class="info-tip-pop"[^>]*popover="hint"[^>]*role="tooltip"`);
    assert.match(dialogHtml, popRe, `popover #${interest} must declare class="info-tip-pop" popover="hint" role="tooltip"`);
  }

  // Verify no info-tip-btn is nested inside a <label>.
  for (const labelMatch of dialogHtml.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/g)) {
    assert.doesNotMatch(labelMatch[1], /class="[^"]*\binfo-tip-btn\b/, 'info-tip-btn must not be nested inside a <label>');
  }

  // Verify every explicit <label for="..."> in Settings points to an existing control ID.
  for (const match of dialogHtml.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)) {
    assert.ok(ids.has(match[1]), `<label for="${match[1]}"> references missing element ID`);
  }

  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.match(panelSrc, /function initInfoTooltips\(\)/);
  assert.match(panelSrc, /initInfoTooltips\(\);/);
});

test('Meta API provider, local label cleanup, per-profile system prompt overrides, and fuzzy model dropdown', async (t) => {
  // 1. Meta provider preset, capabilities, pricing snapshot, and Responses API web search routing.
  assert.equal(PROVIDERS.meta.label, 'Meta');
  assert.equal(PROVIDERS.meta.defaultEndpoint, 'https://api.meta.ai/v1');
  assert.equal(PROVIDERS.meta.defaultModel, 'muse-spark-1.3');
  assert.equal(PROVIDERS.meta.webSearchCapable, true);
  assert.equal(PROVIDERS.meta.signupUrl, 'https://dev.meta.ai/');
  assert.ok(PROVIDER_GROUPS[0].ids.includes('meta'));
  assert.equal(chatEndpoint(defaultProfile('meta')), 'https://api.meta.ai/v1/chat/completions');
  assert.equal(modelsEndpoint(defaultProfile('meta')), 'https://api.meta.ai/v1/models');

  const museCaps = knownModelCapabilities('meta', 'muse-spark-1.3');
  assert.equal(museCaps.contextLength, 1048576);
  assert.equal(museCaps.maxOutputTokens, 131072);
  assert.equal(museCaps.thinking.supported, true);
  assert.ok(museCaps.thinking.levels.includes('minimal'));
  assert.ok(museCaps.thinking.levels.includes('xhigh'));
  assert.ok(museCaps.thinking.levels.includes('max'));
  assert.equal(museCaps.thinking.levels.includes('off'), false);

  const snapshot = JSON.parse(fs.readFileSync(new URL('../extension/pricing-snapshot.json', import.meta.url), 'utf8'));
  const musePrice = lookupModelPricing('meta', 'muse-spark-1.3', null, snapshot);
  assert.ok(musePrice);
  assert.equal(musePrice.inputPerToken, 0.00000125);
  assert.equal(musePrice.outputPerToken, 0.00000425);
  assert.equal(musePrice.webSearchPerQuery, 0.0025);

  // Meta web search routes through /v1/responses and parses Responses SSE events.
  const metaProfile = { ...defaultProfile('meta'), model: 'muse-spark-1.3', allowWebSearch: true, thinking: 'high' };
  const originalFetch = globalThis.fetch;
  fakeChrome(t, [metaProfile], { [metaProfile.id]: 'LLM_fixture_key' });
  const requests = [];
  const responsesSse = [
    'event: response.reasoning_summary_text.delta',
    'data: {"type":"response.reasoning_summary_text.delta","delta":"Checking latest facts..."}',
    '',
    'event: response.web_search_call.searching',
    'data: {"type":"response.web_search_call.searching","item_id":"ws_1"}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"Meta Muse answer."}',
    '',
    'event: response.output_text.annotation.added',
    'data: {"type":"response.output_text.annotation.added","annotation":{"type":"url_citation","url":"https://example.test/source","title":"Example Source"}}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"model":"muse-spark-1.3","usage":{"input_tokens":120,"output_tokens":45,"total_tokens":165,"input_tokens_details":{"cached_tokens":40},"output_tokens_details":{"reasoning_tokens":15}},"output":[{"type":"web_search_call","action":{"query":"meta muse spark"}}]}}',
    '',
  ].join('\n');
  const chatSse = 'data: {"choices":[{"delta":{"content":"Chat completions reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  globalThis.fetch = t.mock.fn(async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    if (String(url).endsWith('/responses')) {
      return new Response(responsesSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(chatSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  const webEvents = [];
  await performLlmChat(
    {
      profile: metaProfile,
      key: 'LLM_fixture_key',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Summarize.' },
      ],
      thinking: 'high',
      allowWebSearch: true,
    },
    (evt) => webEvents.push(evt),
  );
  const webDone = webEvents.find((e) => e.type === 'done');
  assert.ok(webDone);
  assert.equal(requests[0].url, 'https://api.meta.ai/v1/responses');
  assert.equal(requests[0].body.instructions, 'Be brief.');
  assert.deepEqual(requests[0].body.tools, [{ type: 'web_search' }]);
  assert.deepEqual(requests[0].body.reasoning, { effort: 'high' });
  assert.equal(webDone.content, 'Meta Muse answer.');
  assert.equal(webDone.thinking, true);
  assert.match(webDone.thinkingText, /Checking latest facts/);
  assert.equal(webDone.usage.prompt_tokens, 120);
  assert.equal(webDone.usage.completion_tokens, 45);
  assert.equal(webDone.rawUsage.prompt_tokens_details.cached_tokens, 40);
  assert.equal(webDone.rawUsage.completion_tokens_details.reasoning_tokens, 15);
  assert.equal(webDone.toolsInfo.webSearchUsed, true);
  assert.equal(webDone.toolsInfo.sources[0].url, 'https://example.test/source');

  // Meta without web search uses /v1/chat/completions and never sends reasoning_effort: "none".
  const chatEvents = [];
  await performLlmChat(
    {
      profile: { ...metaProfile, allowWebSearch: false },
      key: 'LLM_fixture_key',
      messages: [{ role: 'user', content: 'Hi' }],
      thinking: 'off',
      allowWebSearch: false,
    },
    (evt) => chatEvents.push(evt),
  );
  assert.equal(requests[1].url, 'https://api.meta.ai/v1/chat/completions');
  assert.equal(requests[1].body.reasoning_effort, undefined);
  assert.equal(chatEvents.find((e) => e.type === 'done')?.content, 'Chat completions reply');

  // 2. Local providers no longer end with "(local)".
  assert.equal(PROVIDERS.ollama.label, 'Ollama');
  assert.equal(PROVIDERS.openwebui.label, 'Open WebUI');
  assert.equal(PROVIDERS.llamacpp.label, 'llama.cpp server');
  assert.equal(PROVIDERS.lmstudio.label, 'LM Studio');
  for (const spec of Object.values(PROVIDERS)) {
    assert.doesNotMatch(spec.label, /\(local\)\s*$/i, `${spec.id} label must not end with (local)`);
  }

  // 3. Global system prompt with optional per-profile overrides.
  const profA = defaultProfile('openai');
  const profB = defaultProfile('meta');
  fakeChrome(t, [profA, profB], {});
  await saveLlmSystemPrompt('Global rule: cite timestamps.');
  let cfg = await getLlmConfig();
  assert.equal(effectiveSystemPrompt(cfg, cfg.profiles[0]), 'Global rule: cite timestamps.');
  assert.equal(effectiveSystemPrompt(cfg, cfg.profiles[1]), 'Global rule: cite timestamps.');

  // Override profB without touching global prompt.
  await saveLlmProfile({
    profile: { ...profB, systemPromptOverride: true, systemPrompt: 'Meta profile custom prompt.' },
  });
  cfg = await getLlmConfig();
  const savedA = cfg.profiles.find((p) => p.id === profA.id);
  const savedB = cfg.profiles.find((p) => p.id === profB.id);
  assert.equal(cfg.systemPrompt, 'Global rule: cite timestamps.');
  assert.equal(savedB.systemPromptOverride, true);
  assert.equal(savedB.systemPrompt, 'Meta profile custom prompt.');
  assert.equal(effectiveSystemPrompt(cfg, savedA), 'Global rule: cite timestamps.');
  assert.equal(effectiveSystemPrompt(cfg, savedB), 'Meta profile custom prompt.');

  // Per-profile override reset to empty uses built-in default (not global).
  await saveLlmProfile({
    profile: { ...profB, systemPromptOverride: true, systemPrompt: '' },
  });
  cfg = await getLlmConfig();
  assert.equal(effectiveSystemPrompt(cfg, cfg.profiles.find((p) => p.id === profB.id)), '');
  assert.equal(effectiveSystemPrompt(cfg, cfg.profiles.find((p) => p.id === profA.id)), 'Global rule: cite timestamps.');

  // Turning override back off inherits global again.
  await saveLlmProfile({
    profile: { ...profB, systemPromptOverride: false, systemPrompt: 'stale' },
  });
  cfg = await getLlmConfig();
  assert.equal(cfg.profiles.find((p) => p.id === profB.id).systemPrompt, '');
  assert.equal(effectiveSystemPrompt(cfg, cfg.profiles.find((p) => p.id === profB.id)), 'Global rule: cite timestamps.');

  // 4. Fuzzy model ranking always keeps ALL available models visible and re-ranks by fuzzy relevance.
  const catalog = [
    'anthropic/claude-opus-4.5',
    'anthropic/claude-sonnet-4.5',
    'deepseek/deepseek-v4-flash',
    'google/gemini-3-flash-preview',
    'meta/muse-spark-1.3',
    'openai/gpt-4o-mini',
    'openai/gpt-5.4-mini',
  ];
  const emptyRank = rankModelChoices(catalog, '');
  assert.deepEqual(emptyRank.map((r) => r.id), catalog);

  const typoRank = rankModelChoices(catalog, 'claud snnet');
  assert.equal(typoRank.length, catalog.length, 'must never hide non-matching models');
  assert.equal(typoRank[0].id, 'anthropic/claude-sonnet-4.5');
  assert.equal(typoRank[0].matched, true);

  const compactRank = rankModelChoices(catalog, 'gpt4o');
  assert.equal(compactRank.length, catalog.length);
  assert.equal(compactRank[0].id, 'openai/gpt-4o-mini');

  const subseqRank = rankModelChoices(catalog, 'ms13');
  assert.equal(subseqRank.length, catalog.length);
  assert.equal(subseqRank[0].id, 'meta/muse-spark-1.3');

  const unknownRank = rankModelChoices(catalog, 'zzzz-manual-entry-999');
  assert.equal(unknownRank.length, catalog.length, 'manual text that matches nothing must still keep all models listed');

  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="llm-model-options"/, 'native datalist must be replaced by custom fuzzy listbox');
  assert.match(html, /id="llm-model"[^>]*role="combobox"[^>]*aria-controls="llm-model-menu"/);
  assert.match(html, /id="llm-model-menu"[^>]*popover="manual"[^>]*role="listbox"/);
  assert.match(panelSrc, /rankModelChoices\(/);
  assert.match(panelSrc, /function openModelMenu\(/);
});

test('Item 4: WebGPU requestAdapter patch strips powerPreference on Windows and undefined options', async () => {
  // 1. Direct option sanitization checks.
  const winNav = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', userAgentData: { platform: 'Windows' } };
  const macNav = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', userAgentData: { platform: 'macOS' } };
  assert.equal(sanitizeWebGpuAdapterOptions({ powerPreference: 'high-performance' }, winNav), undefined);
  assert.deepEqual(
    sanitizeWebGpuAdapterOptions({ featureLevel: 'core', powerPreference: 'high-performance', forceFallbackAdapter: false }, winNav),
    { featureLevel: 'core', forceFallbackAdapter: false },
  );
  assert.deepEqual(
    sanitizeWebGpuAdapterOptions({ powerPreference: 'high-performance' }, macNav),
    { powerPreference: 'high-performance' },
  );
  assert.equal(sanitizeWebGpuAdapterOptions({ powerPreference: undefined }, macNav), undefined);

  // 2. Patching navigator.gpu.requestAdapter (including idempotency and prototype fallback).
  const receivedArgs = [];
  const winGpuNav = {
    ...winNav,
    gpu: {
      requestAdapter(...args) {
        receivedArgs.push(args);
        return Promise.resolve({ name: 'mock-adapter' });
      },
    },
  };
  assert.equal(patchWebGpuRequestAdapter(winGpuNav), true);
  assert.equal(patchWebGpuRequestAdapter(winGpuNav), true); // Idempotent
  await winGpuNav.gpu.requestAdapter({ powerPreference: 'low-power' });
  await winGpuNav.gpu.requestAdapter({ featureLevel: 'core', powerPreference: 'high-performance', forceFallbackAdapter: false });
  assert.deepEqual(receivedArgs, [
    [],
    [{ featureLevel: 'core', forceFallbackAdapter: false }],
  ]);

  // Prototype-only GPU object (non-writable own property simulation via getter-less prototype).
  const protoCalls = [];
  class FakeGPU {
    requestAdapter(...args) {
      protoCalls.push(args);
      return Promise.resolve({ ok: true });
    }
  }
  const protoGpu = Object.preventExtensions(new FakeGPU());
  const protoNav = { ...winNav, gpu: protoGpu };
  assert.equal(patchWebGpuRequestAdapter(protoNav), true);
  await protoGpu.requestAdapter({ powerPreference: 'high-performance', forceFallbackAdapter: true });
  assert.deepEqual(protoCalls, [[{ forceFallbackAdapter: true }]]);

  // 3. search-worker.mjs patches requestAdapter before importing transformers.min.js.
  const workerSrc = fs.readFileSync(new URL('../extension/search-worker.mjs', import.meta.url), 'utf8');
  assert.match(workerSrc, /import \{[^}]*patchWebGpuRequestAdapter[^}]*\} from '\.\/search-engine\.mjs'/);
  assert.ok(
    workerSrc.indexOf('patchWebGpuRequestAdapter()') < workerSrc.indexOf("import('./vendor/transformers/transformers.min.js')"),
    'patchWebGpuRequestAdapter() must run before transformers.min.js loads',
  );
});

test('Items 1 & 2: Ask overlay keeps comments stationary, scrollTo respects obstruction, and Read more / replies auto-reveal into view', () => {
  // 1. Structural & CSS overlay verification.
  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  const stageMatch = /<div id="feed-stage" class="feed-stage">[\s\S]*?<main id="comments"[\s\S]*?<div id="ask-overlay-stack" class="ask-overlay-stack">[\s\S]*?<section id="ai"[\s\S]*?<section id="telemetry-drawer"[\s\S]*?<\/div>\s*<\/div>/.exec(html);
  assert.ok(stageMatch, '#comments and #ask-overlay-stack (#ai + #telemetry-drawer) must be inside #feed-stage');
  assert.match(css, /\.feed-stage\s*\{[^}]*position:\s*relative;/);
  assert.match(css, /\.ask-overlay-stack\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*0;/);
  const setModeBlock = panelSrc.slice(panelSrc.indexOf('function setMode('), panelSrc.indexOf('function updateComposer('));
  assert.match(setModeBlock, /const savedScrollTop = viewer\?\.list \? viewer\.list\.scrollTop : 0;/);
  assert.doesNotMatch(setModeBlock, /viewer\.setSearchState\(\{\s*query:\s*''\s*\}\)/, 'entering Ask must not reset search query or scroll feed');
  assert.match(panelSrc, /getBottomObstruction:/);

  // 2. Behavioral CommentsView test with simulated layout geometry.
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = undefined;

  const rowTopMap = new Map();
  const rowHeightMap = new Map();
  let obstructionPx = 0;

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
      scrollHeight: 1600,
      clientWidth: 340,
      get className() {
        return [...classes].join(' ');
      },
      set className(val) {
        classes.clear();
        for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
      },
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
            if (item.tagName === 'FRAGMENT') {
              this.append(...item.children);
            } else {
              item.parentElement = this;
              this.children.push(item);
            }
          }
        }
      },
      prepend(...items) {
        for (const item of [...items].reverse()) {
          if (item && typeof item === 'object') {
            item.parentElement = this;
            this.children.unshift(item);
          }
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
      closest(sel) {
        let cur = this;
        const cls = sel.startsWith('.') ? sel.slice(1) : '';
        while (cur) {
          if (cls && cur.classList?.contains(cls)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : '';
        const walk = (el) => {
          for (const ch of el.children || []) {
            if (cls && ch.classList?.contains(cls)) return ch;
            const found = walk(ch);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {}, stopPropagation() {} });
      },
      getBoundingClientRect() {
        if (this === list) return { top: 0, bottom: 400, left: 0, right: 340, height: 400 };
        if (this.classList.contains('thread')) {
          const articles = [];
          const collect = (el) => {
            for (const ch of el.children || []) {
              if (ch.dataset?.commentId) articles.push(ch);
              collect(ch);
            }
          };
          collect(this);
          if (!articles.length) return { top: 0, bottom: 0, left: 0, right: 340, height: 0 };
          const tops = articles.map((a) => a.getBoundingClientRect().top);
          const bots = articles.map((a) => a.getBoundingClientRect().bottom);
          const top = Math.min(...tops);
          const bottom = Math.max(...bots);
          return { top, bottom, left: 0, right: 340, height: bottom - top };
        }
        const cid = this.dataset?.commentId;
        if (cid && rowTopMap.has(cid)) {
          const top = rowTopMap.get(cid) - list.scrollTop;
          const h = rowHeightMap.get(cid) ?? 80;
          return { top, bottom: top + h, left: 0, right: 340, height: h };
        }
        return { top: 0, bottom: 80, left: 0, right: 340, height: 80 };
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
      list,
      count: makeNode('span'),
      follow: makeNode('button'),
      timestampOnly: makeNode('input'),
      seek: async () => true,
      getBottomObstruction: () => obstructionPx,
    });
    view.setSettings({ ...YTCT.settingsDefaults, replyBatch: 2 });
    view.reset('video:revealtest1');
    view.load({
      snapshot: {
        comments: [
          { id: 'c1', author: 'a', text: 'First comment', likes: '50' },
          { id: 'c2', author: 'b', text: 'Near bottom comment that expands when Read more is clicked', likes: '40' },
          { id: 'r1', parent: 'c2', author: 'r1', text: 'First reply', likes: '5' },
          { id: 'r2', parent: 'c2', author: 'r2', text: 'Second reply', likes: '4' },
          { id: 'r3', parent: 'c2', author: 'r3', text: 'Third reply', likes: '3' },
          { id: 'c3', author: 'c', text: 'Comment lower down for overlay scrollTo test', likes: '30' },
        ],
      },
    });

    // Place c2 near the bottom (top=320, expanded height=180 -> bottom=500 > 400 - 8).
    rowTopMap.set('c1', 20); rowHeightMap.set('c1', 80);
    rowTopMap.set('c2', 320); rowHeightMap.set('c2', 180);
    rowTopMap.set('c3', 700); rowHeightMap.set('c3', 70);
    list.scrollTop = 0;

    // Clicking Read more on c2 scrolls it up so bottom lands at 400 - 8 = 392 (delta = 500 - 392 = 108).
    view.nodes.get('c2').more.dispatch('click');
    assert.equal(list.scrollTop, 108, 'Read more expansion near bottom must scroll full comment into view');

    // Tall Read more comment (height=600 > viewport 400) caps scroll so comment top stays at margin 8 (never off top).
    list.scrollTop = 0;
    view.full.delete('c2');
    rowTopMap.set('c2', 320); rowHeightMap.set('c2', 600);
    view.nodes.get('c2').more.dispatch('click');
    assert.equal(list.scrollTop, 312, 'giant Read more comment must stop with top at viewport top + 8');

    // Opening replies on c2 pushes c2 up to reveal newly opened replies (r1, r2).
    list.scrollTop = 0;
    rowTopMap.set('c2', 300); rowHeightMap.set('c2', 70);
    rowTopMap.set('r1', 370); rowHeightMap.set('r1', 60);
    rowTopMap.set('r2', 430); rowHeightMap.set('r2', 60);
    rowTopMap.set('r3', 490); rowHeightMap.set('r3', 60);
    const replyToggle = view.nodes.get('c2').actions.children.find((b) => b.classList?.contains('reply-toggle'));
    assert.ok(replyToggle, 'reply toggle must exist');
    replyToggle.dispatch('click');
    // Thread bottom is 490, visibleBottom - 8 = 392 => delta = 98 (c2 stays visible at 300 - 98 = 202).
    assert.equal(list.scrollTop, 98, 'opening replies must push parent up to show newly revealed replies');

    // Clicking "Show 1 more reply" reveals r3 even if parent c2 is scrolled off top!
    list.scrollTop = 330; // c2 top is now -30, r2 bottom is 160, r3 will sit at 490-330=160..220; push lower to test scroll:
    rowTopMap.set('r3', 680); rowHeightMap.set('r3', 90); // r3 at 350..440 (overflows bottom 392 by 48)
    const threadEl = view.nodes.get('c2').element.closest('.thread');
    const replyList = threadEl.querySelector('.reply-list');
    const showMoreBtn = replyList.children[replyList.children.length - 1];
    assert.match(showMoreBtn.textContent, /Show 1 more reply/);
    showMoreBtn.dispatch('click');
    assert.equal(list.scrollTop, 378, 'Show more replies must scroll newly revealed reply into view using new reply as anchor');

    // Ask overlay obstruction (220px at bottom -> visibleBottom = 180): scrollTo places c3 above the overlay!
    obstructionPx = 220;
    list.scrollTop = 0;
    rowTopMap.set('c3', 260); rowHeightMap.set('c3', 60); // 260..320 sits behind Ask overlay (bottom 180)
    assert.equal(view.isVisibleInList('c3'), false, 'comment hidden behind Ask overlay is not visible');
    view.scrollTo(view.nodes.get('c3').element);
    // visibleBottom - margin = 180 - 8 = 172 => scrollTop = 320 - 172 = 148
    assert.equal(list.scrollTop, 148, 'scrollTo must reveal cited comment above the Ask overlay');
    assert.equal(view.isVisibleInList('c3'), true, 'comment is visible after scrolling above Ask overlay');
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test('Item 3: auto-refresh settings, default sort, seen-comment New badges (top-down & bottom-up), non-jumping collection, and sort-matched first page', () => {
  // 1. Settings defaults & wiring.
  assert.equal(YTCT.settingsDefaults.defaultViewMode, 'top');
  assert.equal(YTCT.settingsDefaults.autoRefreshEnabled, false);
  assert.equal(YTCT.settingsDefaults.autoRefreshMinNew, 5);
  assert.equal(YTCT.settingsDefaults.autoRefreshMinutes, 5);

  // 2. Pure seen-comment New badge classification across all reading patterns.
  // Initial load: nothing marked.
  assert.deepEqual([...classifyNewCommentMarks({ visibleIds: ['a', 'b', 'c'], prevIds: new Set(), seenIds: new Set(['a']) })], []);
  assert.deepEqual([...classifyNewCommentMarks({ visibleIds: ['a', 'b', 'c'], prevIds: new Set(['a', 'b']), seenIds: new Set() })], []);

  // Top-down reading: viewed [a, b, c], unread [d, e].
  // Insert topNew above a, midNew between a and c, belowNew below c.
  const topDownMarks = classifyNewCommentMarks({
    visibleIds: ['topNew', 'a', 'b', 'midNew', 'c', 'd', 'belowNew', 'e'],
    prevIds: new Set(['a', 'b', 'c', 'd', 'e']),
    seenIds: new Set(['a', 'b', 'c']),
  });
  assert.deepEqual([...topDownMarks].sort(), ['midNew', 'topNew']);
  assert.equal(topDownMarks.has('belowNew'), false, 'comments sorted below last seen must not be marked');

  // Bottom-up reading: prev was [a, b, c, d, e, f], user jumped to bottom and read [d, e, f].
  // upperNew lands in unread upper area [a..c] -> NOT marked; betweenNew lands between d & f -> MARKED; belowNew below f -> NOT marked.
  const bottomUpMarks = classifyNewCommentMarks({
    visibleIds: ['a', 'upperNew', 'b', 'c', 'd', 'betweenNew', 'e', 'f', 'belowNew'],
    prevIds: new Set(['a', 'b', 'c', 'd', 'e', 'f']),
    seenIds: new Set(['d', 'e', 'f']),
  });
  assert.deepEqual([...bottomUpMarks], ['betweenNew']);
  assert.equal(bottomUpMarks.has('upperNew'), false, 'bottom-up unread upper region must not be marked');
  assert.equal(bottomUpMarks.has('belowNew'), false);

  // 3. CommentsView defaultViewMode + scroll anchoring at scrollTop === 0 + New badge rendering during streaming/refresh.
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = undefined;
  const heightById = new Map();
  let list;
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
      clientHeight: 300,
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
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) { for (const fn of listeners.get(type) || []) fn({ target: this }); },
      getBoundingClientRect() {
        if (this === list) return { top: 0, bottom: 300, left: 0, right: 340, height: 300 };
        const cid = this.dataset?.commentId;
        if (cid) {
          // Compute cumulative top based on current DOM order inside list.
          let y = 0;
          for (const thread of list.children) {
            const art = thread.children?.[0];
            const id = art?.dataset?.commentId;
            const h = heightById.get(id) ?? 100;
            if (id === cid) return { top: y - list.scrollTop, bottom: y + h - list.scrollTop, left: 0, right: 340, height: h };
            y += h;
          }
        }
        return { top: 0, bottom: 100, left: 0, right: 340, height: 100 };
      },
    };
    return node;
  };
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
    // Default view mode applies cleanly on video vs post.
    view.setSettings({ ...YTCT.settingsDefaults, defaultViewMode: 'timestamps' });
    view.reset('video:abc12345678');
    assert.equal(view.getViewMode(), 'timestamps');
    view.reset('post:UgkxPost123');
    assert.equal(view.getViewMode(), 'top', 'posts must fall back from timestamps to top');

    view.setSettings({ ...YTCT.settingsDefaults, defaultViewMode: 'top' });
    view.reset('video:abc12345678');
    assert.equal(view.getViewMode(), 'top');

    // Initial streaming batch 1 at scrollTop = 0: c1 (likes=50) and c2 (likes=20) visible (0..200), c3 (likes=10) at 200..300, c4 (likes=5) below viewport (300..400).
    for (const id of ['streamTop', 'topNew', 'c1', 'midNew', 'c2', 'c3', 'c4', 'lowNew']) heightById.set(id, 100);
    view.load({
      streaming: true,
      snapshot: {
        comments: [
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth (off screen)', likes: '5' },
        ],
      },
    }, { streaming: true, preserveScroll: true, markNewComments: false });
    assert.equal(list.scrollTop, 0);
    assert.equal(view.seenIds.has('c1'), true);
    assert.equal(view.seenIds.has('c2'), true);
    assert.equal(view.seenIds.has('c3'), true);
    assert.equal(view.seenIds.has('c4'), false, 'off-screen c4 must not be marked seen yet');
    assert.equal(view.newCommentIds.size, 0, 'initial batch must not mark anything New');

    // Initial streaming batch 2 inserts streamTop above c1: scroll position stays anchored (no jump),
    // and NO "New" badges are applied during initial collection.
    view.load({
      streaming: true,
      snapshot: {
        comments: [
          { id: 'streamTop', author: 's1', text: 'Streamed top comment', likes: '80' },
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth (off screen)', likes: '5' },
        ],
      },
    }, { streaming: true, preserveScroll: true, markNewComments: false });
    assert.equal(list.scrollTop, 100, 'scrollTop must shift by inserted height during initial streaming even from scrollTop=0');
    assert.equal(view.nodes.get('c1').element.getBoundingClientRect().top, 0, 'anchored comment c1 must stay stationary during streaming');
    assert.equal(view.newCommentIds.size, 0, 'initial streaming collection must not label comments as New');

    // Reset to a completed snapshot at scrollTop=0 to verify auto-refresh scroll anchoring + New badges.
    view.reset('video:abc12345678');
    view.load({
      snapshot: {
        comments: [
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth (off screen)', likes: '5' },
        ],
      },
    });
    assert.equal(list.scrollTop, 0);

    // Auto-refresh arrives while user is still at scrollTop = 0 reading c1:
    // topNew (likes=99) sorts ABOVE c1, midNew (likes=30) sorts between c1 & c2, lowNew (likes=1) sorts below c4.
    view.load({
      snapshot: {
        comments: [
          { id: 'topNew', author: 'n1', text: 'New top comment', likes: '99' },
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'midNew', author: 'n2', text: 'New middle comment', likes: '30' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
          { id: 'lowNew', author: 'n3', text: 'New low comment', likes: '1' },
        ],
      },
    }, { preserveScroll: true, markNewComments: true });

    // c1 was at top=0 before refresh; inserting topNew (height=100) above it must shift scrollTop to 100 so c1 stays at pixel 0!
    assert.equal(list.scrollTop, 100, 'scrollTop must shift by inserted height even when originally at scrollTop=0');
    assert.equal(view.nodes.get('c1').element.getBoundingClientRect().top, 0, 'anchored comment c1 must stay stationary');
    assert.equal(view.newCommentIds.has('topNew'), true);
    assert.equal(view.newCommentIds.has('midNew'), true);
    assert.equal(view.newCommentIds.has('lowNew'), false);
    assert.equal(view.nodes.get('topNew').element.classList.contains('is-new-comment'), true);
    assert.equal(view.nodes.get('topNew').newBadge?.textContent, 'New');
    assert.equal(view.seenIds.has('topNew'), false, 'off-screen topNew above viewport must stay marked New until scrolled into view');
    assert.equal(view.nodes.get('lowNew').newBadge, null);
    assert.deepEqual(visibleRootIds(view.visible), ['topNew', 'c1', 'midNew', 'c2', 'c3', 'c4', 'lowNew']);
    view.clearNewCommentState();
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  }

  // 4. Wiring checks for sort-matched first-page collection, auto-refresh triggers, and default sort propagation.
  const bgSrc = fs.readFileSync(new URL('../extension/background.mjs', import.meta.url), 'utf8');
  const contentSrc = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
  const ytSrc = fs.readFileSync(new URL('../extension/youtube.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.match(bgSrc, /defaultViewMode:/);
  assert.match(bgSrc, /autoRefreshEnabled:/);
  assert.match(bgSrc, /autoRefreshMinNew:/);
  assert.match(bgSrc, /autoRefreshMinutes:/);
  assert.match(html, /name="defaultViewMode"/);
  assert.match(html, /name="autoRefreshEnabled"/);
  assert.match(html, /name="autoRefreshMinNew"/);
  assert.match(html, /name="autoRefreshMinutes"/);
  assert.match(panelSrc, /preferredSortForActiveView/);
  assert.match(panelSrc, /syncPreferredSortToTab/);
  assert.match(contentSrc, /message\.action === 'set-view-mode'/);
  assert.match(contentSrc, /preferredSort:\s*resolvedPreferredSort/);
  assert.match(ytSrc, /preferredSort:\s*options\.preferredSort === 'newest' \? 'newest' : 'top'/);
  assert.match(ytSrc, /wantFirstPageTop/);
  assert.match(ytSrc, /wantFirstPageNewest/);
  assert.match(ytSrc, /skipInitialTopPage/);
  assert.match(ytSrc, /thenSwitchTo:\s*topOpt/);
});

test('Scrollbar markers track every New comment, cluster nearby ticks, jump on click, and clear with New badges', () => {
  // 1. Pure clustering & clamping helper tests.
  assert.deepEqual(computeNewScrollbarMarkers({ items: [] }), []);
  const clustered = computeNewScrollbarMarkers({
    items: [
      { id: 'c2', author: 'bob', ratio: 0.5 },
      { id: 'c1', author: 'alice', ratio: 0.0 },
      { id: 'c1b', author: 'carl', ratio: 0.012 }, // ~3.6px from c1 at 300px height -> merges with c1
      { id: 'c3', author: 'dave', ratio: 1.0 },
    ],
    trackHeight: 300,
    minGapPx: 5,
  });
  assert.equal(clustered.length, 3);
  assert.equal(clustered[0].commentId, 'c1');
  assert.equal(clustered[0].count, 2);
  assert.deepEqual(clustered[0].ids, ['c1', 'c1b']);
  assert.equal(clustered[0].ratio, 0.008); // clamped off exact 0 edge
  assert.equal(clustered[1].commentId, 'c2');
  assert.equal(clustered[1].count, 1);
  assert.equal(clustered[1].ratio, 0.5);
  assert.equal(clustered[2].commentId, 'c3');
  assert.equal(clustered[2].ratio, 0.992); // clamped off exact 1 edge

  // 2. Behavioral CommentsView scrollbar marker rendering, jump-on-click, and badge clearing.
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = undefined;
  const heightById = new Map();
  let list;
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
      title: '',
      hidden: false,
      checked: false,
      disabled: false,
      scrollTop: 0,
      clientHeight: 300,
      scrollHeight: 700,
      clientWidth: 340,
      get className() { return [...classes].join(' '); },
      set className(val) {
        classes.clear();
        for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
      },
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
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn({ target: this, preventDefault() {}, stopPropagation() {} });
      },
      getBoundingClientRect() {
        if (this === list) return { top: 0, bottom: 300, left: 0, right: 340, height: 300 };
        const cid = this.dataset?.commentId;
        if (cid) {
          let y = 0;
          for (const thread of list.children) {
            const art = thread.children?.[0];
            const id = art?.dataset?.commentId;
            const h = heightById.get(id) ?? 100;
            if (id === cid) return { top: y - list.scrollTop, bottom: y + h - list.scrollTop, left: 0, right: 340, height: h };
            y += h;
          }
        }
        return { top: 0, bottom: 100, left: 0, right: 340, height: 100 };
      },
    };
    return node;
  };
  globalThis.document = {
    documentElement: makeNode('html'),
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode('fragment'),
  };
  try {
    list = makeNode('main');
    const scrollMarkers = makeNode('div');
    scrollMarkers.hidden = true;
    const view = new CommentsView({
      list, scrollMarkers, count: makeNode('span'), follow: makeNode('button'),
      timestampOnly: makeNode('input'), seek: async () => true,
    });
    view.reset('video:markers1234');
    for (const id of ['topNew', 'c1', 'midNew', 'c2', 'c3', 'c4', 'lowNew']) heightById.set(id, 100);

    // Initial streaming collection + final handoff mark comments "New" without adding scrollbar markers.
    view.load({
      streaming: true,
      snapshot: {
        comments: [
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
        ],
      },
    }, { streaming: true, preserveScroll: true, markNewComments: true });
    assert.equal(scrollMarkers.hidden, true);
    assert.equal(scrollMarkers.children.length, 0);

    // Streaming batch 2 inserts streamTop above c1 -> neither New badge nor scrollbar markers during initial collection.
    heightById.set('streamTop', 100);
    view.load({
      streaming: true,
      snapshot: {
        comments: [
          { id: 'streamTop', author: 'initUser', text: 'Arrived during initial stream', likes: '80' },
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
        ],
      },
    }, { streaming: true, preserveScroll: true, markNewComments: true });
    assert.equal(view.newCommentIds.size, 0, 'initial streaming collection must not add New labels');
    assert.equal(scrollMarkers.hidden, true, 'initial streaming collection must skip scrollbar markers');
    assert.equal(scrollMarkers.children.length, 0);

    // Final handoff of initial collection (wasStreaming -> false) also skips New labels and scrollbar markers.
    view.load({
      snapshot: {
        comments: [
          { id: 'streamTop', author: 'initUser', text: 'Arrived during initial stream', likes: '80' },
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
        ],
      },
    }, { streaming: false, preserveScroll: true, markNewComments: true });
    assert.equal(view.newCommentIds.size, 0, 'finalizing initial collection must not add New labels');
    assert.equal(scrollMarkers.hidden, true, 'finalizing initial collection must not sprout scrollbar markers');
    assert.equal(scrollMarkers.children.length, 0);

    // Reset back to a clean completed snapshot to verify auto-refresh scrollbar markers & tooltips.
    view.reset('video:markers1234');
    view.load({
      snapshot: {
        comments: [
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
        ],
      },
    });
    assert.equal(scrollMarkers.hidden, true);

    // Auto-refresh inserts topNew above c1 and midNew between c1 & c2 (lowNew below c4 is unread -> unmarked).
    view.load({
      snapshot: {
        comments: [
          { id: 'topNew', author: 'alice', text: 'Top arrival', likes: '99' },
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'midNew', author: 'bob', text: 'Middle arrival', likes: '30' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
          { id: 'lowNew', author: 'zoe', text: 'Low arrival', likes: '1' },
        ],
      },
    }, { preserveScroll: true, markNewComments: true });

    // Scrollbar rail shows 2 distinct markers with count-only hover labels (no usernames!).
    assert.equal(scrollMarkers.hidden, false);
    assert.equal(scrollMarkers.children.length, 2);
    assert.equal(scrollMarkers.children[0].dataset.commentId, 'topNew');
    assert.equal(scrollMarkers.children[0].style.top, '7.14%');
    assert.equal(scrollMarkers.children[0].title, '1 new comment');
    assert.doesNotMatch(scrollMarkers.children[0].title, /@alice|alice/i);
    assert.equal(scrollMarkers.children[1].dataset.commentId, 'midNew');
    assert.equal(scrollMarkers.children[1].style.top, '35.71%');
    assert.equal(scrollMarkers.children[1].title, '1 new comment');

    // Currently anchored at scrollTop=100 (so topNew at y=0..100 is off-screen above viewport).
    // Clicking the topNew scrollbar marker jumps directly to topNew (scrollTop = 0)!
    assert.equal(list.scrollTop, 100);
    scrollMarkers.children[0].dispatch('click');
    assert.equal(list.scrollTop, 0, 'clicking a scrollbar marker must scroll directly to that New comment');

    // Clustered refresh markers show "2 new comments" without usernames.
    heightById.set('topNew2', 4);
    heightById.set('topNew', 4);
    list.scrollTop = 100;
    view.load({
      snapshot: {
        comments: [
          { id: 'topNew2', author: 'charlie', text: 'Adjacent top arrival', likes: '120' },
          { id: 'topNew', author: 'alice', text: 'Top arrival', likes: '99' },
          { id: 'c1', author: 'a', text: 'First', likes: '50' },
          { id: 'midNew', author: 'bob', text: 'Middle arrival', likes: '30' },
          { id: 'c2', author: 'b', text: 'Second', likes: '20' },
          { id: 'c3', author: 'c', text: 'Third', likes: '10' },
          { id: 'c4', author: 'd', text: 'Fourth', likes: '5' },
          { id: 'lowNew', author: 'zoe', text: 'Low arrival', likes: '1' },
        ],
      },
    }, { preserveScroll: true, markNewComments: true });
    assert.equal(scrollMarkers.children[0].dataset.count, '2');
    assert.equal(scrollMarkers.children[0].title, '2 new comments');
    assert.doesNotMatch(scrollMarkers.children[0].title, /@/);

    // Clearing badges removes their corresponding markers, hiding the rail once all New badges clear.
    view.clearNewBadge('topNew2');
    view.clearNewBadge('topNew');
    assert.equal(scrollMarkers.hidden, false);
    assert.equal(scrollMarkers.children.length, 1);
    assert.equal(scrollMarkers.children[0].dataset.commentId, 'midNew');

    view.clearNewBadge('midNew');
    assert.equal(scrollMarkers.hidden, true);
    assert.equal(scrollMarkers.children.length, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  }

  // 3. HTML/CSS/JS wiring verification.
  const html = fs.readFileSync(new URL('../extension/sidepanel.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../extension/sidepanel.css', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../extension/sidepanel.mjs', import.meta.url), 'utf8');
  assert.match(html, /id="new-scroll-markers"[^>]*class="new-scroll-markers"/);
  assert.match(css, /\.new-scroll-markers\s*\{[^}]*pointer-events:\s*none;/);
  assert.match(css, /\.new-scroll-marker\s*\{[^}]*pointer-events:\s*auto;/);
  assert.match(css, /@media \(prefers-contrast: more\)/);
  assert.match(panelSrc, /scrollMarkers:\s*byId\('new-scroll-markers'\)/);
});
