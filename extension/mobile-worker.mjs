import { effectiveContextWindow, effectiveSystemPrompt, normalizeLlmConfig, profileDestination, providerSpecFor } from './llm-config.mjs';
import { normalizeTranscript } from './export-entry.mjs';
import { readExportEntry } from './export-store.mjs';
import { askRemote } from './remote.mjs';
import { askOllama } from './ollama.mjs';
import { streamBackgroundChat } from './llm-worker.mjs';
import { relayLoopback } from './loopback-worker.mjs';
import { extractCitedCommentPairs } from './answer-view.mjs';

const helper = 'ws://127.0.0.1:47821/worker';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const lifetime = 10 * 60000;

// Remote permission is separate from the side panel's first-use confirmation.
// Changing the provider, model, endpoint or tools revokes that permission.
export function sharedProfiles(config, access) {
  const allowed = [];
  for (const p of config.profiles) {
    if (!p.model) continue;
    let destination;
    try { destination = profileDestination(p); } catch { continue; }
    const grant = access?.profiles?.find(row => row.destination === destination && row.tools === !!p.allowWebSearch);
    if (grant) allowed.push({ id: grant.id, label: p.label || p.model, provider: p.provider, model: p.model, profile: p });
  }
  return allowed;
}

function untilAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  const failed = Promise.withResolvers();
  const abort = () => failed.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  return Promise.race([promise, failed.promise]).finally(() => signal.removeEventListener('abort', abort));
}

function excerpt(comment) {
  if (!comment) return null;
  const { id, author, published, likes, text, isCreator, hearted } = comment;
  return { id, author, published, likes, text, isCreator, hearted };
}

export function citedSources(text, links, byId, seen) {
  const pairs = extractCitedCommentPairs(text, links);
  // A provider may cite a YouTube permalink directly instead of writing [C#].
  for (const hit of text.matchAll(/https:\/\/www\.youtube\.com\/watch\?[^\s<>)]+/g)) {
    if (YTCT.sourceKey(hit[0]) !== links.key) continue;
    const id = new URL(hit[0]).searchParams.get('lc');
    const row = byId.get(id);
    if (row) pairs.push([row.ref, id]);
  }
  const sources = [];
  for (const [ref, id] of pairs) {
    const comment = byId.get(id)?.comment;
    if (!comment || seen.has(ref) || seen.size >= 1000) continue;
    seen.add(ref);
    sources.push({ ref, ...excerpt(comment), parent: excerpt(byId.get(comment.parent)?.comment) });
  }
  return sources;
}

export function createMobileWorker(models) {
  let socket, currentToken, reconnect, revision = 0, activeTab, lease, cached, lastUseTimer;
  let tail = Promise.resolve();
  const jobs = new Map();
  const owns = (tabId, key) => activeTab?.tabId === tabId && activeTab.key === key;
  const clear = () => { clearTimeout(lastUseTimer); cached = null; };
  const setStatus = message => chrome.storage.session.set({ mobileStatus: message }).catch(() => {});
  const abort = () => {
    for (const job of jobs.values()) job.abort(new Error('Mobile connection closed.'));
    clear();
  };

  async function collect(job, progress, signal) {
    const key = 'video:' + job.video;
    const reuse = cached?.key === key && cached.id === job.id && cached.expires > Date.now() ? cached : null;
    if (reuse && (!job.transcript || reuse.tried)) return reuse;
    const data = reuse || { key, id: job.id };
    signal.throwIfAborted();
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    const tabId = tab.id;
    activeTab = { tabId, key };
    const askTab = async (action, pageId) => {
      const response = await chrome.tabs.sendMessage(tabId, { type: 'ytct-mobile-tab', key, action, pageId }, { frameId: 0 });
      if (!response || response.error) throw new Error(response?.error || 'YouTube tab is no longer available.');
      return response.value;
    };
    let monitor;
    try {
      await chrome.tabs.update(tabId, { muted: true, autoDiscardable: false });
      signal.throwIfAborted();
      await chrome.tabs.update(tabId, { url: YTCT.sourceLink(key).href });
      const deadline = Date.now() + 45000;
      let state;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        state = await askTab('status').catch(() => null);
        if (state?.key === key && state.ready && state.pageId) break;
        await delay(300);
      }
      if (!state?.ready || state.key !== key || !state.pageId) throw new Error('YouTube did not load. Check sign-in, consent and network on the PC.');
      const { pageId } = state;
      progress({ title: state.title, message: reuse ? 'Fetching captions…' : 'Collecting comments…' });
      const captions = job.transcript ? askTab('transcript', pageId).catch(() => null) : null;
      if (!reuse) {
        monitor = setInterval(async () => {
          try {
            const s = await askTab('status');
            if (s?.pageId === pageId && owns(tabId, key)) progress({
              title: s.title, count: s.progress.count || 0,
              message: s.progress.phase === 'replies' ? 'Collecting replies…' : 'Collecting comments…',
            });
          } catch {}
        }, 1100);
        const result = await untilAbort(askTab('collect', pageId), signal);
        clearInterval(monitor);
        if (result.empty) {
          data.entry = { snapshot: { metadata: { title: state.title, kind: 'video' }, collection: { status: 'complete' }, comments: [] } };
          data.empty = result.reason || 'No comments available';
        } else {
          if (result.storageKey !== 'temporary:' + tabId + ':' + pageId + ':' + key) throw new Error('The comment export changed. Please retry.');
          data.entry = await readExportEntry(result.storageKey);
          if (!data.entry?.snapshot) throw new Error('Could not read the collected comments.');
        }
      }
      if (captions) {
        data.transcript = normalizeTranscript(await untilAbort(captions, signal));
        data.tried = true;
      }
      signal.throwIfAborted();
      return data;
    } finally {
      clearInterval(monitor);
      const now = await chrome.tabs.get(tabId).catch(() => null);
      if (now && !now.active && !now.pendingUrl && YTCT.sourceKey(now.url) === key) {
        await chrome.tabs.remove(tabId).catch(() => {});
      } else if (now) {
        await chrome.tabs.update(tabId, { muted: false, autoDiscardable: true }).catch(() => {});
      }
      activeTab = null;
    }
  }

  async function run(job, send, signal) {
    if (!/^[\w-]{11}$/.test(job.video) || !/^[a-f0-9-]{36}$/.test(job.id)) throw new Error('Invalid video request.');
    const progress = values => send({ type: 'progress', ...values });
    const data = await collect(job, progress, signal);
    signal.throwIfAborted();
    clear();
    cached = data;
    data.expires = Date.now() + lifetime;
    lastUseTimer = setTimeout(clear, lifetime);
    const { entry, key } = data;
    const snap = entry.snapshot;
    const notes = [];
    if (data.empty) notes.push(data.empty);
    if (snap.collection?.status !== 'complete' || snap.collection.limitReached) notes.push('Partial collection. ' + (snap.collection?.reason || 'Some comments may be missing.'));
    if (job.transcript && !data.transcript) notes.push('Captions unavailable. Using the video details and available comments.');
    const meta = { ...snap.metadata };
    if (job.seconds > 0) meta.text = 'Shared video position: ' + YTCT.formatDuration(job.seconds) + '\n' + (meta.text || '');
    progress({ notes, title: meta.title, count: snap.comments.length, message: job.question ? 'Preparing the prompt…' : 'Ready' });
    if (!job.question) return;

    const stored = await chrome.storage.local.get(['mobileAccess', 'llmConfig']);
    const config = normalizeLlmConfig(stored.llmConfig);
    const grant = sharedProfiles(config, stored.mobileAccess).find(p => p.id === job.profile);
    if (!grant || !stored.mobileAccess.enabled) throw new Error('Review this profile in YTCT → Mobile access.');
    const profile = grant.profile;
    const options = { shareTranscript: !!job.transcript, systemPrompt: effectiveSystemPrompt(config, profile) };
    const history = job.history || [];
    const rows = YTCT.commentRows(entry, history);
    const byId = new Map(rows.map(row => [row.comment.id, row]));
    const session = { entry: { ...entry, transcript: options.shareTranscript ? data.transcript : null }, key, meta,
      commentRows: rows, contextWindow: effectiveContextWindow(profile), maxOutputTokens: profile.maxOutputTokens };
    const sent = new Set();
    let last = '';
    const update = ({ content, status, links }) => {
      if (status) progress({ message: status });
      if (!content || !links || content === last || signal.aborted) return;
      if (!last) progress({ message: 'Answering…' });
      const reset = !content.startsWith(last);
      const sources = citedSources(content, links, byId, sent);
      // Bound each transport frame even when the final token contains many citations.
      for (const source of sources) send({ type: 'delta', text: '', sources: [source] });
      send({ type: 'delta', text: reset ? content : content.slice(last.length), reset });
      last = content;
    };
    const local = providerSpecFor(profile).local;
    const document = 'mobile-' + job.ticket;
    try {
      if (local) {
        lease = document;
        await models.acquire(document, profile);
      }
      signal.throwIfAborted();
      progress({ message: 'Waiting for ' + grant.label + '…' });
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(15 * 60000)]);
      const result = profile.provider === 'ollama'
        ? await askOllama(session, history, job.question, options, update, timeout, {
          model: profile.model, thinking: profile.thinking, idleUnloadSeconds: profile.idleUnloadSeconds, relay: relayLoopback,
        })
        : await askRemote(session, history, job.question, options, profile, update, timeout, streamBackgroundChat);
      update({ content: result.content, links: result.context.links });
      const context = result.context;
      if (context.truncated) notes.push('The prompt included ' + context.included + ' of ' + context.total + ' comments to fit the model.');
      if (context.transcriptTruncated) notes.push('Only part of the transcript fit the model.');
      progress({ notes, message: 'Finishing…' });
    } finally {
      if (local) {
        lease = null;
        await models.release(document).catch(() => {});
      }
    }
  }

  function start() {
    const rev = ++revision;
    connect(rev).catch(error => { if (rev === revision) setStatus(error.message); });
  }
  async function connect(rev) {
    const { mobileAccess: access, llmConfig } = await chrome.storage.local.get(['mobileAccess', 'llmConfig']);
    if (rev !== revision) return;
    if (!access?.enabled || !access.token) {
      if (socket) socket.close();
      clearTimeout(reconnect);
      abort();
      if (access) {
        await chrome.alarms.clear('mobile-reconnect');
        await setStatus('Disconnected');
      }
      return;
    }
    const profiles = sharedProfiles(normalizeLlmConfig(llmConfig), access).map(({ profile, ...publicFields }) => publicFields);
    if (currentToken === access.token && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'profiles', profiles }));
      return;
    }
    clearTimeout(reconnect);
    await chrome.alarms.create('mobile-reconnect', { periodInMinutes: 1 });
    if (rev !== revision) return;
    if (socket) { abort(); socket.close(); }
    currentToken = access.token;
    const ws = socket = new WebSocket(helper);
    const send = message => {
      if (ws === socket && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };
    const ping = setInterval(() => send({ type: 'ping' }), 20000);
    ws.onopen = () => send({ type: 'hello', token: access.token, profiles });
    ws.onclose = () => {
      clearInterval(ping);
      if (ws !== socket) return;
      socket = null;
      abort();
      setStatus('Waiting for PC helper');
      reconnect = setTimeout(start, 5000);
    };
    ws.onmessage = ({ data }) => {
      if (ws !== socket) return;
      const m = JSON.parse(data);
      if (m.type === 'welcome') setStatus('Connected');
      if (m.type === 'cancel') jobs.get(m.ticket)?.abort(new Error('Stopped.'));
      if (m.type === 'forget' && cached?.id === m.id) clear();
      if (m.type !== 'run' || jobs.has(m.ticket)) return;
      const control = new AbortController();
      const signal = AbortSignal.any([control.signal, AbortSignal.timeout(105 * 60000)]);
      jobs.set(m.ticket, control);
      const emit = value => send({ ticket: m.ticket, ...value });
      const task = async () => {
        try {
          signal.throwIfAborted();
          await run(m, emit, signal);
          emit({ type: 'done' });
        } catch (error) {
          emit({ type: 'error', message: error.message || 'Mobile request failed.' });
        } finally { jobs.delete(m.ticket); }
      };
      const previous = tail;
      tail = (async () => { await previous.catch(() => {}); await task(); })();
    };
  }
  return { start, owns, get lease() { return lease; } };
}
