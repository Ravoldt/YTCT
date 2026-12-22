import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { WebSocket } from '../mobile/node_modules/ws/wrapper.mjs';
import { createJobs } from '../mobile/jobs.mjs';
import { start } from '../mobile/server.mjs';
import { parseVideo } from '../mobile/public/video.mjs';
import '../extension/common.js';
import { sharedProfiles, citedSources } from '../extension/mobile-worker.mjs';
import { profileDestination, normalizeProfile } from '../extension/llm-config.mjs';
import { askOllama } from '../extension/ollama.mjs';

const video = 'foo_1234-56';
const url = 'https://youtu.be/' + video + '?si=drop&t=1m37s';
const profiles = [{ id: 'one', label: 'First', model: 'alpha' }, { id: 'two', label: 'Second', model: 'beta' }];
const question = id => ({ id, profile: 'one', question: 'Why?', requestId: crypto.randomUUID() });

test('canonicalizes Android text/url shares, preserving only video and timestamp', () => {
  for (const input of [url, 'title\n' + url + '.', 'https://m.youtube.com/watch?v=' + video + '&t=97',
    'https://www.youtube.com/shorts/' + video + '?start=97', 'https://youtube.com/live/' + video + '#t=97s']) {
    assert.deepEqual(parseVideo('', input), { video, seconds: 97 });
  }
  for (const bad of ['https://youtu.be.evil.test/' + video, 'https://youtube.com@evil.test/watch?v=' + video,
    'https://name@youtu.be/' + video, 'file:///secret', 'https://youtube.com/playlist?list=' + video,
    'https://youtube.com:8443/watch?v=' + video, 'https://youtu.be/abc']) assert.equal(parseVideo(bad), null);
});

test('remote approvals bind a profile to its exact destination and tool setting', () => {
  const p = normalizeProfile({ id: 'p', model: 'a', endpoint: 'https://example.org/v1', provider: 'cloud' });
  const access = { profiles: [{ id: 'ref', destination: profileDestination(p), tools: false }] };
  const get = override => sharedProfiles({ profiles: [{ ...p, ...override }] }, access);
  assert.equal(get({})[0].id, 'ref');
  for (const change of [{ endpoint: 'https://example.net/v1' }, { model: 'b' }, { allowWebSearch: true }, { id: 'other' }]) {
    assert.deepEqual(get(change), []);
  }
});

test('returns actual cited comments, parents, permalink hits and no unrelated text', () => {
  const rows = YTCT.commentRows({ snapshot: { comments: [
    { id: 'p', author: 'A', text: 'Parent' }, { id: 'a', parent: 'p', author: 'B', text: 'Reply', avatar: 'unshared' },
    { id: 'b', author: 'C', text: 'Unrelated' },
  ] } });
  const links = YTCT.citationLinks('video:' + video, 500, rows);
  const byId = new Map(rows.map(r => [r.comment.id, r]));
  const seen = new Set();
  const result = citedSources('Reported [C2], [C99]', links, byId, seen);
  assert.equal(result.length, 1);
  assert.equal(result[0].text, 'Reply');
  assert.equal(result[0].parent.text, 'Parent');
  assert(!JSON.stringify(result).includes('unshared'));
  assert.equal(citedSources('[C2]', links, byId, seen).length, 0);
  assert.equal(citedSources('https://www.youtube.com/watch?v=' + video + '&lc=p', links, byId, seen)[0].ref, 'C1');
});

test('Ollama uses the injected worker transport for real prompt construction and stream parsing', async () => {
  const entry = { snapshot: { collection: { status: 'complete' }, comments: [{ id: 'p', author: 'A', text: 'Parent' }] } };
  const session = { key: 'video:' + video, entry, meta: {}, contextWindow: 8192, commentRows: YTCT.commentRows(entry) };
  const result = await askOllama(session, [], 'Why?', {}, () => {}, new AbortController().signal, {
    model: 'demo', relay(path, payload, receive) {
      assert.equal(path, '/api/chat');
      assert.match(payload.messages.at(-1).content, /Parent/);
      receive({ type: 'head', status: 200 });
      receive({ type: 'chunk', text: '{"message":{"content":"Answer [C1]"},"done":true}\n' });
      receive({ type: 'end' });
      return () => {};
    },
  });
  assert.equal(result.content, 'Answer [C1]');
});

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sent = [], pushed = [];
  const open = () => createJobs(db, () => {}, (...args) => pushed.push(args));
  const jobs = open();
  const connect = (j = jobs) => j.connect(m => sent.push(m), profiles);
  const emit = (type, extra = {}) => jobs.receive({ ticket: sent.at(-1).ticket, type, ...extra });
  return { db, jobs, open, connect, sent, pushed, emit };
}
test('a question can arrive before preparation ends, then streams, persists and deletes with its source', t => {
  const { jobs, db, open, connect, sent, pushed, emit } = fixture(t);
  connect();
  const { id } = jobs.prepare({ url });
  const ask = question(id);
  jobs.ask(ask);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].question, undefined);
  emit('progress', { count: 15, title: 'Example' });
  emit('done');
  assert.equal(sent[1].question, 'Why?');
  emit('delta', { text: 'First ', sources: [{ ref: 'C1', id: 'a', text: 'Real text' }] });
  assert.equal(jobs.get(id).turns[0].answer, 'First ');
  emit('delta', { text: '[C1]' });
  emit('done');
  assert.deepEqual(pushed, [[id, 'done']]);
  assert.equal(jobs.ask(ask).turns.length, 1);
  const restored = open();
  const chat = restored.get(id);
  assert.equal(chat.turns[0].answer, 'First [C1]');
  assert.equal(restored.source(id, ask.requestId, 'C1').text, 'Real text');
  restored.delete(id);
  assert.equal(db.prepare('SELECT count(*) AS count FROM source').get().count, 0);
  assert.deepEqual(restored.history(), []);
});

test('no earlier answers cross profile boundaries, including after cancellation', t => {
  const { jobs, connect, sent, emit } = fixture(t);
  connect();
  const { id } = jobs.prepare({ url });
  emit('done');
  jobs.ask(question(id));
  emit('delta', { text: 'Private' });
  emit('done');
  jobs.ask(question(id));
  assert.equal(sent.at(-1).history[1].content, 'Private');
  const ticket = sent.at(-1).ticket;
  jobs.stop(id);
  jobs.ask({ ...question(id), profile: 'two' });
  jobs.receive({ type: 'delta', text: 'late', ticket });
  assert.deepEqual(sent.at(-1).history, []);
  assert.equal(jobs.get(id).turns.at(-1).answer, '');
  assert.throws(() => jobs.ask({ ...question(id), profile: 'unknown' }), /shared profile/);
  jobs.disconnect();
  assert.equal(jobs.get(id).state, 'error');
});
test('queued work survives restart, in-flight requests require explicit retry, and history expires', t => {
  const { jobs, open, sent, connect, db } = fixture(t);
  const { id } = jobs.prepare({ url });
  const resumed = open();
  connect(resumed);
  assert.equal(sent[0].video, video);
  resumed.receive({ type: 'done', ticket: sent[0].ticket });
  resumed.ask(question(id));
  const restarted = open();
  connect(restarted);
  assert.equal(restarted.get(id).state, 'error');
  assert.equal(sent.length, 2);
  db.exec('UPDATE chat SET updated=1');
  restarted.prune(0);
  assert.equal(restarted.history().length, 1);
  restarted.prune(30);
  assert.equal(restarted.history().length, 0);
});

test('loopback pairing, one-time codes, session revocation, origin and WebSocket checks', async t => {
  const service = await start({ port: 0, adminPort: 0, origin: 'https://pc.example.ts.net' });
  t.after(() => service.close());
  const site = 'http://' + service.appHost, local = 'http://' + service.adminHost;
  const page = await (await fetch(local)).text();
  const code = page.match(/id="phone">(\d{8})/)[1];
  const pc = page.match(/id="pc">(\d{8})/)[1];
  const post = (route, payload, cookie = '', origin = site) => fetch(site + '/api/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie, origin }, body: JSON.stringify(payload),
  });
  assert.equal((await fetch(site + '/api/state')).status, 401);
  assert.equal((await post('pair', { code }, '', 'https://untrusted.test')).status, 403);
  const paired = await post('pair', { code });
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  assert.match(paired.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await post('pair', { code })).status, 403);
  assert.equal((await post('prepare', { url }, cookie, 'https://untrusted.test')).status, 403);
  assert.equal((await post('prepare', { url: 'https://example.com' }, cookie)).status, 400);
  assert.equal((await post('notifications', { subscription: { endpoint: 'http://localhost/secret' } }, cookie)).status, 400);
  assert.equal((await fetch(site + '/shared/background.mjs')).status, 404);
  assert.equal((await fetch(site + '/data/ytct.sqlite')).status, 404);
  const socket = origin => new WebSocket('ws://' + service.adminHost + '/worker', { origin });
  await assert.rejects(once(socket('https://attacker.test'), 'open'));
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const setup = socket(origin);
  await once(setup, 'open');
  setup.send(JSON.stringify({ type: 'pair', code: pc }));
  const { token } = JSON.parse((await once(setup, 'message'))[0]);
  assert.ok(token);
  const ws = socket(origin);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', token, profiles: [{ ...profiles[0], apiKey: 'never', endpoint: 'never' }] }));
  assert.equal(JSON.parse((await once(ws, 'message'))[0]).type, 'welcome');
  const state = await (await fetch(site + '/api/state', { headers: { cookie } })).text();
  assert.equal(JSON.parse(state).online, true);
  assert(!state.includes('never'));
  assert(!state.includes(token));
  const incoming = once(ws, 'message');
  assert.equal((await post('prepare', { url }, cookie)).status, 200);
  const run = JSON.parse((await incoming)[0]);
  assert.equal(run.video, video);
  assert.equal(run.seconds, 97);
  await post('logout', {}, cookie);
  assert.equal((await fetch(site + '/api/state', { headers: { cookie } })).status, 401);
  ws.close();
});
