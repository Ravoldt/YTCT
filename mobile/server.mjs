import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import { createJobs, check } from './jobs.mjs';
import { createAccess } from './pairing.mjs';

const files = new Map();
for (const path of ['index.html', 'app.mjs', 'video.mjs', 'app.css', 'app.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png']) {
  files.set('/' + path, new URL('./public/' + path, import.meta.url));
}
// Only the renderer and its static dependencies are shared with the phone.
for (const path of ['common.js', 'answer-view.mjs', 'comments-view.mjs', 'search-engine.mjs', 'vendor/markdown-it.min.js']) {
  files.set('/shared/' + path, new URL('../extension/' + path, import.meta.url));
}
const mime = { mjs: 'text/javascript', js: 'text/javascript', css: 'text/css', html: 'text/html',
  webmanifest: 'application/manifest+json', png: 'image/png' };

async function body(req) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    check(bytes <= 65536, 'Request too large.', 413);
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON.'), { status: 400 }); }
}
function secure(res, local = false) {
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src " + (local ? "'unsafe-inline'" : "'self'") +
    "; img-src 'self' data: https://i.ytimg.com; frame-src https://www.youtube-nocookie.com; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}
function json(res, data = {}, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function fail(res, error) {
  if (res.headersSent) return res.destroy();
  if (!error.status) console.error('YTCT helper error', error.code || error.name);
  json(res, { error: error.status ? error.message : 'The PC helper encountered an error.' }, error.status || 500);
}
function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve('127.0.0.1:' + server.address().port));
  });
}
const stream = (res, event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');

export async function start({ port = 47820, adminPort = 47821, origin = '', database = ':memory:' } = {}) {
  const preview = /^http:\/\/[a-z0-9.-]+\.ts\.net:47820$/i.test(origin);
  if (origin && !preview && !/^https:\/\/[a-z0-9.-]+\.ts\.net(?::\d{1,5})?$/i.test(origin)) throw new Error('Expected a private Tailscale origin.');
  const db = new DatabaseSync(database);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON');
  const access = createAccess(db, origin);
  const clients = new Map();
  const publish = (event, data) => {
    for (const [res, client] of clients) {
      if (event === 'info' || client.id === data.id) stream(res, event, data);
      if (event === 'chat' || event === 'removed') stream(res, 'history', {});
      if (res.writableLength > 8 * 1024 * 1024) res.destroy();
    }
  };
  const jobs = createJobs(db, publish, access.notify);
  function prune() { jobs.prune(access.days()); access.prune(); }
  prune();
  function revoke(key) {
    if (key) access.clear(key);
    else access.revoke();
    for (const [res, client] of clients) if (!key || client.key === key) res.end();
  }
  async function handle(req, res) {
    secure(res);
    const host = req.headers.host;
    const external = origin && host === new URL(origin).host;
    check(host === appHost || external, 'Unknown host.', 403);
    const site = external ? origin : 'http://' + appHost;
    const url = new URL(req.url, site);
    check(url.origin === site, 'Invalid URL.');
    const path = url.pathname;
    if (req.method === 'GET' && !path.startsWith('/api/')) {
      const file = files.get(['/', '/share'].includes(path) ? '/index.html' : path);
      check(file, 'Not found.', 404);
      const content = readFileSync(file);
      const type = mime[file.pathname.split('.').pop()];
      res.writeHead(200, { 'Content-Type': type + (type === 'image/png' ? '' : '; charset=utf-8') });
      return res.end(content);
    }
    check(!req.headers.origin || req.headers.origin === site, 'Cross-origin request rejected.', 403);
    check(!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']), 'Use the app directly.', 403);
    const post = req.method === 'POST';
    check(post || req.method === 'GET', 'Invalid method.', 405);
    if (post) check(req.headers.origin === site && req.headers['content-type'] === 'application/json', 'Invalid request origin or type.', 403);
    const cookie = '; HttpOnly; SameSite=Strict; Path=/' + (external && !preview ? '; Secure' : '');
    if (post && path === '/api/pair') {
      const key = access.pairPhone((await body(req)).code);
      res.setHeader('Set-Cookie', 'ytct=' + key + '; Max-Age=7776000' + cookie);
      return json(res);
    }
    const key = access.authorize(req);
    const id = url.searchParams.get('id') || '';
    if (!post) {
      if (path === '/api/state') return json(res, { ...jobs.info(), ...access.options(key), days: access.days(), history: jobs.history() });
      if (path === '/api/history') return json(res, jobs.history());
      if (path === '/api/chat') return json(res, jobs.get(id));
      if (path === '/api/source') return json(res, jobs.source(id, url.searchParams.get('turn') || '', url.searchParams.get('ref') || ''));
      if (path === '/api/events') {
        const chat = id ? jobs.get(id) : null;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' });
        clients.set(res, { id, key, req });
        res.once('close', () => clients.delete(res));
        stream(res, 'info', jobs.info());
        if (chat) stream(res, 'chat', chat);
        return;
      }
    } else {
      const input = await body(req);
      check(input && typeof input === 'object', 'Expected a JSON object.');
      if (path === '/api/prepare') return json(res, jobs.prepare(input));
      if (path === '/api/ask') return json(res, jobs.ask(input));
      if (path === '/api/stop') jobs.stop(input.id);
      else if (path === '/api/delete') jobs.delete(input.id);
      else if (path === '/api/retention') { access.retention(input.days); prune(); }
      else if (path === '/api/notifications') access.subscribe(key, input.subscription);
      else if (path === '/api/logout') {
        revoke(key);
        res.setHeader('Set-Cookie', 'ytct=; Max-Age=0' + cookie);
      } else check(false, 'Not found.', 404);
      return json(res);
    }
    check(false, 'Not found.', 404);
  }
  const app = createServer((req, res) => handle(req, res).catch(e => fail(res, e)));
  const appHost = await listen(app, port);
  // This second listener is never a Serve target. Both Host and WebSocket Origin are checked.
  const admin = createServer(async (req, res) => {
    secure(res, true);
    try {
      check(req.headers.host === adminHost, 'Local access only.', 403);
      if (req.method === 'POST' && req.url === '/revoke' && req.headers.origin === 'http://' + adminHost) {
        revoke();
        res.writeHead(303, { Location: '/' });
        return res.end();
      }
      check(req.method === 'GET' && req.url === '/', 'Not found.', 404);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(await access.dashboard(jobs.info().online));
    } catch (e) { fail(res, e); }
  });
  const adminHost = await listen(admin, adminPort);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 6 * 1024 * 1024 });
  let agent;
  admin.on('upgrade', (req, socket, head) => {
    const id = req.headers.origin;
    if (req.headers.host !== adminHost || req.url !== '/worker' || !/^chrome-extension:\/\/[a-p]{32}$/.test(id)) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, ws => {
      const send = data => ws.send(JSON.stringify(data));
      let last = Date.now();
      const timeout = setTimeout(() => { if (agent !== ws) ws.terminate(); }, 8000);
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        clearTimeout(timeout);
        if (agent === ws) { agent = null; jobs.disconnect(); }
      });
      ws.on('message', data => {
        try {
          const m = JSON.parse(data.toString());
          last = Date.now();
          if (agent !== ws) {
            check(!agent, 'Another browser is connected.', 409);
            if (m.type === 'pair') {
              send({ token: access.pairExtension(m.code, id) });
              return ws.close();
            }
            check(m.type === 'hello' && access.validExtension(m.token, id), 'Pair the PC extension again.', 403);
            agent = ws;
            send({ type: 'welcome' });
            jobs.connect(send, m.profiles);
          } else if (m.type === 'ping') send({ type: 'pong' });
          else if (m.type === 'profiles') jobs.connect(send, m.profiles);
          else jobs.receive(m);
        } catch (error) {
          send({ type: 'denied', message: error.status ? error.message : 'Invalid message.' });
          ws.close();
        }
      });
      ws.stale = () => Date.now() - last > 55000;
    });
  });
  const tick = setInterval(() => {
    if (agent?.stale()) agent.terminate();
    for (const [res, client] of clients) {
      try { access.authorize(client.req); res.write(': connected\n\n'); } catch { res.end(); }
    }
  }, 15000);
  const maintenance = setInterval(prune, 600000);
  return { appHost, adminHost, close: async () => {
    clearInterval(tick);
    clearInterval(maintenance);
    if (agent) jobs.disconnect();
    agent = null;
    for (const ws of sockets.clients) ws.terminate();
    for (const res of clients.keys()) res.end();
    await Promise.all([app, admin].map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
    db.close();
  } };
}

