import { randomUUID } from 'node:crypto';
import { parseVideo } from './public/video.mjs';

export function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
const busy = chat => ['queued', 'preparing', 'asking'].includes(chat.state);
const day = 86400000;

export function createJobs(db, publish, notify) {
  db.exec('CREATE TABLE IF NOT EXISTS chat (id TEXT PRIMARY KEY, updated INTEGER, json TEXT);' +
    'CREATE TABLE IF NOT EXISTS source (chat TEXT REFERENCES chat(id) ON DELETE CASCADE, turn TEXT, ref TEXT, json TEXT, PRIMARY KEY(chat,turn,ref))');
  const read = db.prepare('SELECT json FROM chat WHERE id=?');
  const write = db.prepare('INSERT INTO chat VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,json=excluded.json');
  const insertSource = db.prepare('INSERT OR IGNORE INTO source VALUES(?,?,?,?)');
  const remove = db.prepare('DELETE FROM chat WHERE id=?');
  const list = db.prepare("SELECT id,updated,json_extract(json,'$.title') title,json_extract(json,'$.video') video," +
    "json_extract(json,'$.state') state,json_extract(json,'$.turns[0].question') question FROM chat ORDER BY updated DESC");
  let worker, profiles = [], current;
  const queue = [];
  const info = () => ({ online: !!worker, profiles });
  function save(chat, event = 'chat') {
    chat.updated = Date.now();
    write.run(chat.id, chat.updated, JSON.stringify(chat));
    publish(event, event === 'chat' ? chat : { id: chat.id });
  }
  function get(id) {
    if (current?.chat.id === id) return current.chat;
    const row = read.get(id);
    check(row, 'Conversation no longer available.', 404);
    return JSON.parse(row.json);
  }
  function complete(chat, state, message) {
    const t = chat.turns.at(-1);
    const pending = t?.state === 'pending';
    if (pending) t.state = state;
    chat.state = state;
    chat.message = message;
    save(chat);
    if (pending && ['done', 'error'].includes(state)) notify(chat.id, state);
  }
  // Never replay an interrupted model request automatically. It may already have been billed.
  for (const item of list.all()) {
    if (item.state === 'queued') queue.push(item.id);
    if (['preparing', 'asking'].includes(item.state)) complete(get(item.id), 'error', 'The PC helper restarted. Please retry.');
  }
  function pump() {
    if (!worker || current || !queue.length) return;
    const chat = get(queue.shift());
    const turn = chat.turns.at(-1);
    const asking = turn?.state === 'pending';
    if (asking && !profiles.some(p => p.id === turn.profile)) {
      complete(chat, 'error', 'This profile is no longer shared. Choose a profile and try again.');
      return pump();
    }
    const ticket = randomUUID();
    current = { ticket, chat, started: Date.now() };
    chat.state = asking ? 'asking' : 'preparing';
    chat.message = 'Opening YouTube on your PC…';
    save(chat);
    const history = [];
    for (const past of chat.turns) {
      if (past.state !== 'done' || past.profile !== turn.profile) continue;
      history.push({ role: 'user', content: past.question }, { role: 'assistant', content: past.answer, comments: past.refs });
    }
    worker({ type: 'run', ticket, id: chat.id, video: chat.video, seconds: chat.seconds,
      transcript: asking ? turn.transcript : chat.transcript,
      ...(asking ? { profile: turn.profile, question: turn.question, history: history.slice(-40) } : {}) });
  }
  function enqueue(chat) {
    if (current?.chat === chat || queue.includes(chat.id)) { save(chat); return; }
    check(queue.length < 20, 'The PC queue is full. Try again later.', 429);
    queue.push(chat.id);
    chat.state = 'queued';
    chat.message = 'Waiting for YTCT…';
    save(chat);
    pump();
  }
  function stop(chat) {
    if (!busy(chat)) return;
    const i = queue.indexOf(chat.id);
    if (i >= 0) queue.splice(i, 1);
    if (current?.chat === chat) {
      worker?.({ type: 'cancel', ticket: current.ticket });
      current = null;
    }
    complete(chat, 'stopped', 'Stopped');
    pump();
  }
  function disconnect() {
    worker = null;
    profiles = [];
    if (current) {
      complete(current.chat, 'error', 'YTCT disconnected. Check the PC browser, then retry.');
      current = null;
    }
    publish('info', info());
  }
  function receive(m) {
    if (!current || m.ticket !== current.ticket) return;
    const { chat } = current;
    const t = chat.turns.at(-1);
    const asking = chat.state === 'asking';
    if (m.type === 'progress') {
      chat.message = String(m.message || '').slice(0, 300);
      if (m.title) chat.title = String(m.title).slice(0, 300);
      if (Number.isSafeInteger(m.count)) chat.count = m.count;
      if (Array.isArray(m.notes)) chat.notes = m.notes.slice(0, 6).map(n => String(n).slice(0, 400));
      publish('progress', { id: chat.id, title: chat.title, message: chat.message, count: chat.count, notes: chat.notes });
    } else if (m.type === 'delta' && asking) {
      const text = String(m.text || '');
      const refs = [];
      for (const s of m.sources || []) {
        if (!/^C[1-9]\d*$/.test(s.ref) || !s.id || t.refs.length >= 1000) continue;
        if (insertSource.run(chat.id, t.id, s.ref, JSON.stringify(s)).changes) {
          t.refs.push([s.ref, s.id]);
          refs.push([s.ref, s.id]);
        }
      }
      t.answer = (m.reset ? '' : t.answer) + text;
      check(t.answer.length <= 4 * 1024 * 1024, 'Answer is too large.');
      publish('delta', { id: chat.id, turn: t.id, reset: !!m.reset, text, refs });
      if (!current.saved || Date.now() - current.saved > 1200) {
        write.run(chat.id, Date.now(), JSON.stringify(chat));
        current.saved = Date.now();
      }
    } else if (['done', 'error'].includes(m.type)) {
      current = null;
      if (m.type === 'error') complete(chat, 'error', String(m.message || 'Request failed.').slice(0, 600));
      else if (asking) {
        t.notes = chat.notes;
        complete(chat, t.answer.trim() ? 'done' : 'error', t.answer.trim() ? 'Answered' : 'The model returned no text.');
      } else if (t?.state === 'pending') {
        queue.unshift(chat.id);
        chat.state = 'queued';
        save(chat);
      } else complete(chat, 'ready', 'Ready');
      pump();
    }
  }
  return {
    info, get, disconnect, receive,
    connect(send, options) {
      worker = send;
      profiles = options.slice(0, 100).map(p => ({ id: p.id, label: p.label, provider: p.provider, model: p.model }));
      publish('info', info());
      pump();
    },
    history() { return list.all().filter(c => c.question || busy(c)); },
    prepare(input) {
      const video = parseVideo(input.url);
      check(video, 'Share or paste a YouTube video link.');
      const chat = { id: randomUUID(), ...video, title: '', count: 0, transcript: input.transcript === true, notes: [], turns: [] };
      enqueue(chat);
      return chat;
    },
    ask(input) {
      const chat = get(input.id);
      const profile = profiles.find(p => p.id === input.profile);
      const question = String(input.question || '').trim();
      check(question && question.length <= 12000, 'Ask a question of up to 12,000 characters.');
      check(profile, 'Connect YTCT and select a shared profile.');
      check(chat.turns.length < 80, 'Start a new chat to continue.');
      if (chat.turns.some(t => t.id === input.requestId)) return chat;
      check(/^[a-f0-9-]{36}$/.test(input.requestId), 'Invalid request ID.');
      check(chat.turns.at(-1)?.state !== 'pending', 'An answer is already in progress.', 409);
      chat.turns.push({ id: input.requestId, profile: profile.id, label: profile.label, transcript: input.transcript === true,
        question, answer: '', refs: [], state: 'pending' });
      enqueue(chat);
      return chat;
    },
    source(id, turn, ref) {
      const row = db.prepare('SELECT json FROM source WHERE chat=? AND turn=? AND ref=?').get(id, turn, ref);
      check(row, 'Source unavailable.', 404);
      return JSON.parse(row.json);
    },
    stop(id) { stop(get(id)); },
    delete(id) {
      stop(get(id));
      remove.run(id);
      worker?.({ type: 'forget', id });
      publish('removed', { id });
    },
    prune(days) {
      const now = Date.now();
      for (const c of list.all()) {
        if (busy(c)) continue;
        if ((!c.question && now - c.updated > 3600000) || (days && now - c.updated > day * days)) remove.run(c.id);
      }
    },
  };
}
