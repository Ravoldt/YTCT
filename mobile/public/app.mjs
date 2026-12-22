import { parseVideo } from './video.mjs';
import { renderAnswer } from '/shared/answer-view.mjs';

const el = id => document.getElementById(id);
const make = (tag, text, cls) => {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (cls) item.className = cls;
  return item;
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
const initial = new URL(location.href);
const fragment = new URLSearchParams(initial.hash.slice(1));
const share = parseVideo(...['url', 'text', 'title'].map(key => initial.searchParams.get(key)));
const link = ({ video, seconds }) => 'https://www.youtube.com/watch?v=' + video + (seconds ? '&t=' + seconds + 's' : '');
let pending = share ? link(share) : sessionStorage.getItem('share');
if (share) sessionStorage.setItem('share', pending);
if (initial.search || initial.pathname === '/share' || fragment.has('pair')) history.replaceState(null, '', '/');
let paired = false, events, chat, online = false, profiles = [], vapid, sending = false, deferredInstall;
let selected = localStorage.getItem('profile') || '';
let transcript = localStorage.getItem('transcript') === 'true';
const defaults = ['What are the top reactions?', 'What do people disagree about?', 'What did viewers notice that I might have missed?'];
let presets = defaults.map((item, i) => localStorage.getItem('quick' + i) ?? item);
const reg = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').catch(() => null) : Promise.resolve(null);
const supportsPush = 'PushManager' in window && 'Notification' in window;
const idFromHash = () => new URLSearchParams(location.hash.slice(1)).get('chat');
function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // The private IP preview lacks secure-context APIs, but still has getRandomValues.
  return Array.from(crypto.getRandomValues(new Uint8Array(18)), n => n.toString(16).padStart(2, '0')).join('');
}
const busy = () => ['queued', 'preparing', 'asking'].includes(chat?.state);
const currentTurn = () => chat?.turns.at(-1);
const showError = error => {
  const message = error?.message || error || '';
  el('problem').textContent = message;
  el('problem').hidden = !message;
};
function run(action) {
  return async event => {
    event?.preventDefault();
    try { showError(''); await action(event); }
    catch (error) { showError(error); }
  };
}
function showPair() {
  paired = false;
  events?.close();
  for (const id of ['library', 'conversation', 'home', 'prefs']) el(id).hidden = true;
  el('pair').hidden = false;
  el('connection').textContent = 'Not paired';
  el('connection').removeAttribute('data-up');
}
async function api(path, input) {
  let response;
  try {
    response = await fetch('/api/' + path, {
      ...(input ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) } : {}),
      signal: AbortSignal.timeout(20000), cache: 'no-store',
    });
  } catch { throw new Error('Cannot reach the PC. Check Tailscale and refresh to reconnect.'); }
  if (response.status === 401) showPair();
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}
function confirm(title, text, action) {
  const dialog = el('confirm');
  el('confirmTitle').textContent = title;
  el('confirmText').textContent = text;
  el('confirmAction').textContent = action;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }));
}

function preferences() {
  const active = profiles.find(p => p.id === selected);
  for (const id of ['profile', 'defaultProfile']) {
    const select = el(id);
    select.replaceChildren();
    if (!active) select.add(new Option(profiles.length ? 'Choose a profile' : 'No profiles', ''));
    for (const p of profiles) select.add(new Option(p.label, p.id));
    select.value = active?.id || '';
    select.disabled = !profiles.length;
  }
  el('destination').textContent = active ? active.provider + ' · ' + active.model : 'Choose which profiles to share in Mobile access on your PC.';
  el('captions').checked = el('defaultCaptions').checked = transcript;
  controls();
}
function controls() {
  const pendingTurn = currentTurn()?.state === 'pending';
  const disabled = sending || pendingTurn || !online || !profiles.some(p => p.id === selected);
  el('send').disabled = disabled || !el('question').value.trim();
  el('stop').hidden = !busy();
  el('quick').querySelectorAll('button').forEach(b => b.disabled = disabled);
  const other = chat?.turns.some(turn => turn.state === 'done' && turn.profile !== selected);
  const note = !online ? 'Open the paired browser on your PC to ask a question.' :
    !profiles.length ? 'Share a profile in Mobile access on your PC.' :
    !profiles.some(p => p.id === selected) ? 'Choose a profile before sending.' :
    other ? 'Only earlier turns with the selected profile are sent.' : '';
  el('profileNote').textContent = note;
  el('profileNote').hidden = !note;
}
function info(state) {
  online = state.online;
  profiles = state.profiles;
  if (!selected && profiles.length) selected = profiles[0].id;
  el('connection').textContent = online ? 'PC online' : 'Browser offline';
  el('connection').toggleAttribute('data-up', online);
  el('connectHelp').hidden = online && profiles.length > 0;
  preferences();
}
for (const id of ['profile', 'defaultProfile']) el(id).onchange = event => {
  selected = event.target.value;
  localStorage.setItem('profile', selected);
  preferences();
};
for (const id of ['captions', 'defaultCaptions']) el(id).onchange = event => {
  transcript = event.target.checked;
  localStorage.setItem('transcript', transcript);
  preferences();
};
el('prefs').onclick = () => { el('prefError').textContent = ''; el('preferences').showModal(); };
el('days').onchange = async () => {
  try {
    const days = Number(el('days').value);
    const old = Number(el('days').dataset.saved);
    if (days && (!old || days < old) && !await confirm('Shorten history?', 'Chats older than ' + days + ' days will be deleted from this PC.', 'Delete older chats')) {
      el('days').value = String(old);
      return;
    }
    await api('retention', { days });
    el('days').dataset.saved = String(days);
    await refreshHistory();
  } catch (e) { el('days').value = el('days').dataset.saved; el('prefError').textContent = e.message; }
};
el('push').onchange = async () => {
  const enabled = el('push').checked;
  el('push').disabled = true;
  try {
    if (enabled && await Notification.requestPermission() !== 'granted') throw new Error('Allow notifications in browser settings.');
    if (!await reg) throw new Error('Install YTCT over HTTPS to enable notifications.');
    const registration = await navigator.serviceWorker.ready;
    let subscription = await registration.pushManager.getSubscription();
    if (enabled) {
      subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapid });
      await api('notifications', { subscription });
    } else {
      await api('notifications', { subscription: null });
      await subscription?.unsubscribe();
    }
    el('prefError').textContent = '';
  } catch (error) { el('push').checked = !enabled; el('prefError').textContent = error.message; }
  finally { el('push').disabled = false; }
};
el('logout').onclick = run(async () => {
  if (!await confirm('Unpair this device?', 'You’ll need another phone code to connect again.', 'Unpair')) return;
  await api('logout', {});
  sessionStorage.removeItem('share');
  location.replace('/');
});
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredInstall = event;
  el('install').hidden = false;
  el('installHint').textContent = 'Open Settings to install YTCT as a share target.';
});
el('install').onclick = async () => {
  await deferredInstall?.prompt();
  deferredInstall = null;
  el('install').hidden = true;
};
el('installHint').hidden = matchMedia('(display-mode: standalone)').matches;
if (!isSecureContext) el('installHint').textContent = 'Private preview. Open the HTTPS address to install YTCT and receive shares.';
window.addEventListener('appinstalled', () => { el('installHint').hidden = true; });

function historyList(items) {
  const list = el('recent');
  list.replaceChildren();
  el('empty').hidden = items.length > 0;
  for (const item of items) {
    const li = make('li');
    const open = make('button', null, 'recent');
    const when = new Date(item.updated).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const state = item.state === 'done' ? '' : ' · ' + item.state;
    open.append(make('span', item.question || 'Collecting comments…'), make('small', when + ' · ' + (item.title || item.video) + state));
    open.onclick = () => { location.hash = 'chat=' + item.id; };
    const del = make('button', null, 'icon');
    del.setAttribute('aria-label', 'Delete conversation');
    del.append(icon('trash'));
    del.onclick = run(async () => {
      if (await confirm('Delete conversation?', 'This stops any active question and deletes the answers and cited comments from the PC.', 'Delete')) {
        await api('delete', { id: item.id });
        await refreshHistory();
      }
    });
    li.append(open, del);
    list.append(li);
  }
}
async function refreshHistory() { historyList(await api('history')); }
async function source(turn, ref) {
  const dialog = el('source');
  el('sourceTitle').textContent = 'Source comment · ' + ref;
  el('comment').textContent = 'Loading from PC…';
  dialog.showModal();
  try {
    const params = new URLSearchParams({ id: chat.id, turn: turn.id, ref });
    const item = await api('source?' + params);
    el('comment').replaceChildren();
    for (const comment of [item.parent, item].filter(Boolean)) {
      const section = make('section');
      const author = '@' + (comment.author || 'unknown').replace(/^@/, '');
      section.append(make('strong', author + (comment.isCreator ? ' · Creator' : '')));
      section.append(make('small', [comment === item.parent ? 'Parent comment' : item.parent ? 'Reply' : '', comment.published,
        (comment.likes || '0') + ' likes', comment.hearted ? 'Liked by creator' : ''].filter(Boolean).join(' · ')));
      section.append(make('blockquote', comment.text));
      el('comment').append(section);
    }
  } catch (e) { el('comment').textContent = e.message; }
}

function play(seconds) {
  const frame = make('iframe');
  frame.title = 'YouTube video';
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  frame.allowFullscreen = true;
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.src = 'https://www.youtube-nocookie.com/embed/' + chat.video + '?playsinline=1&autoplay=1&start=' + seconds;
  el('watch').hidden = true;
  el('media').querySelector('iframe')?.remove();
  el('media').append(frame);
  mediaVisible(true);
  window.scrollTo(0, 0);
  return true;
}
function mediaVisible(show) {
  el('media').hidden = !show;
  el('collapse').textContent = show ? 'Hide video' : 'Show video';
  if (!show) {
    el('media').querySelector('iframe')?.remove();
    el('watch').hidden = false;
  }
}
el('watch').onclick = () => play(chat.seconds);
el('collapse').onclick = () => mediaVisible(el('media').hidden);
function status() {
  el('title').href = link(chat);
  el('title').replaceChildren(document.createTextNode(chat.title || 'YouTube video' + (chat.seconds ? ' · ' + YTCT.formatDuration(chat.seconds) : '')), icon('out'));
  const count = chat.count === 1 ? '1 comment' : chat.count.toLocaleString() + ' comments';
  el('status').textContent = (chat.count ? count + ' · ' : '') + chat.message;
  el('status').toggleAttribute('data-busy', busy());
  el('status').classList.toggle('failed', chat.state === 'error');
  el('notes').textContent = chat.notes.join(' ');
  el('notes').hidden = !chat.notes.length;
  controls();
}
function drawTurn(turn, article) {
  const answer = article.querySelector('.answer');
  const comments = new Map(turn.refs);
  const jump = id => {
    const ref = turn.refs.find(pair => pair[1] === id)?.[0];
    if (ref) source(turn, ref);
  };
  renderAnswer(answer, turn.answer, { key: 'video:' + chat.video, comments, authors: new Map() }, { jump, seek: play });
  const refs = article.querySelector('.refs');
  refs.replaceChildren();
  if (turn.refs.length) refs.append(make('span', 'Sources'));
  for (const [ref] of turn.refs) {
    const button = make('button', ref);
    button.onclick = () => source(turn, ref);
    refs.append(button);
  }
  if (['error', 'stopped'].includes(turn.state)) {
    const retry = make('button', 'Retry');
    retry.onclick = run(() => send(turn.question));
    retry.disabled = busy();
    refs.append(retry);
  }
}
function quick() {
  el('quick').replaceChildren();
  if (!chat || chat.turns.length) return;
  for (const prompt of presets.filter(Boolean)) {
    const button = make('button', prompt);
    button.type = 'button';
    button.onclick = run(() => send(prompt));
    el('quick').append(button);
  }
  controls();
}
presets.forEach((prompt, i) => {
  const input = make('input');
  input.maxLength = 150;
  input.value = prompt;
  input.placeholder = 'Quick question ' + (i + 1);
  input.setAttribute('aria-label', input.placeholder);
  input.onchange = () => {
    presets[i] = input.value.trim();
    localStorage.setItem('quick' + i, presets[i]);
    quick();
  };
  el('presets').append(input);
});

function render(data) {
  if (idFromHash() !== data.id) return;
  const first = chat?.id !== data.id;
  const follow = first || document.documentElement.scrollHeight - scrollY - innerHeight < 100;
  chat = data;
  el('library').hidden = true;
  el('conversation').hidden = el('home').hidden = false;
  if (first) {
    el('question').value = '';
    el('poster').src = 'https://i.ytimg.com/vi/' + chat.video + '/hqdefault.jpg';
    mediaVisible(true);
    el('question').placeholder = 'Ask about the comments…';
  }
  el('turns').replaceChildren();
  for (const turn of chat.turns) {
    const article = make('article');
    article.append(make('p', turn.question, 'question'), make('small', turn.label + (turn.transcript ? ' · Transcript requested' : '')),
      make('div', null, 'answer'), make('div', null, 'refs'));
    if (turn.notes?.length && turn !== currentTurn()) article.append(make('div', turn.notes.join(' '), 'warning'));
    el('turns').append(article);
    drawTurn(turn, article);
  }
  if (chat.turns.length) el('question').placeholder = 'Ask a follow-up…';
  quick();
  status();
  if (follow && chat.turns.length) window.scrollTo(0, document.documentElement.scrollHeight);
}
function subscribe(id) {
  events?.close();
  const feed = events = new EventSource('/api/events?id=' + encodeURIComponent(id || ''));
  const on = (name, fn) => feed.addEventListener(name, event => {
    if (feed === events) fn(JSON.parse(event.data));
  });
  on('info', info);
  on('chat', render);
  on('history', () => { if (!id) refreshHistory().catch(showError); });
  on('removed', data => { if (data.id === id) location.hash = ''; });
  on('progress', data => { if (chat?.id === data.id) { Object.assign(chat, data); status(); } });
  on('delta', data => {
    const turn = currentTurn();
    if (chat?.id !== data.id || turn?.id !== data.turn) return;
    const follow = document.documentElement.scrollHeight - scrollY - innerHeight < 110;
    turn.answer = (data.reset ? '' : turn.answer) + data.text;
    turn.refs.push(...data.refs);
    drawTurn(turn, el('turns').lastElementChild);
    if (follow) window.scrollTo(0, document.documentElement.scrollHeight);
  });
  feed.onerror = () => {
    if (events !== feed) return;
    el('connection').textContent = 'Reconnecting…';
    el('connection').removeAttribute('data-up');
    if (feed.readyState === EventSource.CLOSED) setTimeout(() => { if (events === feed && paired) run(route)(); }, 3000);
  };
}
async function route() {
  if (!paired) return;
  const id = idFromHash();
  events?.close();
  if (chat?.id !== id) { chat = null; mediaVisible(false); window.scrollTo(0, 0); }
  if (id) {
    try { render(await api('chat?id=' + encodeURIComponent(id))); }
    catch (e) { history.replaceState(null, '', '/'); await route(); throw e; }
  } else {
    el('library').hidden = false;
    el('home').hidden = el('conversation').hidden = true;
    await refreshHistory();
  }
  if (id === idFromHash()) subscribe(id);
}
window.addEventListener('hashchange', run(route));
el('home').onclick = () => { location.hash = ''; };
window.addEventListener('pageshow', event => { if (event.persisted) run(route)(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && paired) run(route)();
});
async function prepare(url) {
  const video = parseVideo(url);
  if (!video) throw new Error('Paste a valid YouTube video link.');
  const data = await api('prepare', { url: link(video), transcript });
  sessionStorage.removeItem('share');
  pending = null;
  el('url').value = '';
  history.pushState(null, '', '/#chat=' + data.id);
  render(data);
  subscribe(data.id);
}
el('linkForm').onsubmit = run(async () => {
  const button = el('linkForm').querySelector('button');
  button.disabled = true;
  try { await prepare(el('url').value); }
  finally { button.disabled = false; }
});
async function send(question) {
  if (sending || !chat || currentTurn()?.state === 'pending' || !question.trim()) return;
  sending = true;
  controls();
  const id = chat.id;
  try {
    const updated = await api('ask', { id, profile: selected, transcript, question, requestId: requestId() });
    if (chat?.id !== id) return;
    if (el('question').value.trim() === question.trim()) el('question').value = '';
    el('question').blur();
    if (currentTurn()?.id !== updated.turns.at(-1)?.id) render(updated);
  } finally { sending = false; controls(); }
}
el('ask').onsubmit = run(() => send(el('question').value));
el('question').oninput = controls;
el('question').onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    el('ask').requestSubmit();
  }
};
el('stop').onclick = run(() => api('stop', { id: chat.id }));

async function init() {
  const state = await api('state');
  paired = true;
  el('pair').hidden = true;
  el('prefs').hidden = false;
  info(state);
  vapid = state.vapid;
  el('days').value = el('days').dataset.saved = String(state.days);
  el('push').checked = state.subscribed;
  el('push').disabled = !supportsPush;
  if (!supportsPush) el('pushHint').textContent = 'Notifications need a supported browser over HTTPS.';
  historyList(state.history);
  if (pending) await prepare(pending);
  else {
    await route();
    if (initial.pathname === '/share' && !share) showError('No YouTube link found. Paste the link below.');
  }
}
async function pair(code) {
  await api('pair', { code });
  el('pin').value = '';
  await init();
}
el('pairForm').onsubmit = run(() => pair(el('pin').value.trim()));
try {
  if (fragment.has('pair')) await pair(fragment.get('pair'));
  else await init();
} catch (e) {
  if (!paired) showPair();
  if (e.message !== 'Pair this phone with your PC.') showError(e);
}
