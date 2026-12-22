import { randomBytes, randomInt, createHash } from 'node:crypto';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import QRCode from 'qrcode';
import { check } from './jobs.mjs';

const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
export function createAccess(db, origin) {
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);' +
    'CREATE TABLE IF NOT EXISTS session (hash TEXT PRIMARY KEY, expires INTEGER, push TEXT)');
  const get = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  const set = (key, value) => db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, String(value));
  if (!get('vapid')) set('vapid', JSON.stringify(generateVAPIDKeys()));
  const vapid = JSON.parse(get('vapid'));
  const codes = new Map();
  function code(type) {
    let entry = codes.get(type);
    if (!entry || Date.now() > entry.expires) {
      entry = { pin: String(randomInt(10000000, 100000000)), expires: Date.now() + 600000, attempts: 0 };
      codes.set(type, entry);
    }
    return entry.pin;
  }
  function redeem(type, pin) {
    const entry = codes.get(type);
    check(entry && Date.now() < entry.expires && ++entry.attempts <= 8 && entry.pin === pin,
      'Code expired or incorrect. Refresh the PC pairing page for a code.', 403);
    codes.delete(type);
    return token();
  }
  const session = key => db.prepare('SELECT * FROM session WHERE hash=? AND expires>?').get(key, Date.now());
  return {
    async dashboard(online) {
      for (const [type, entry] of codes) if (entry.attempts >= 8) codes.delete(type);
      const phone = code('phone');
      const qr = origin ? await QRCode.toDataURL(origin + '/#pair=' + phone, { width: 230, margin: 2 }) : '';
      return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Pair YTCT</title><style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font:16px/1.55 system-ui;max-width:36em;margin:6vh auto;padding:0 22px}h1{letter-spacing:-.035em}h2{font-size:18px;margin:28px 0 4px}code{font-size:26px;font-weight:bold;letter-spacing:.1em}p{margin:8px 0}button{padding:9px 14px;border-radius:20px;cursor:pointer}img{display:block;border-radius:14px;margin:16px 0}</style>' +
        '<main><h1>Pair YTCT</h1><p>Keep this page private. Each code works once for up to 10 minutes. Refresh for current status and codes.</p>' +
        '<h2>PC extension ' + (online ? '· Connected' : '· Offline') + '</h2>' +
        (online ? '<p>Your browser is connected. Disconnect it in Mobile access to pair another browser.</p>' :
          '<p>Reload YTCT 4.7.0 in your browser. In YTCT, open Settings → General → Mobile access, select profiles and enter this code.</p><code id="pc">' + code('extension') + '</code>') +
        '<h2>Phone</h2>' + (qr ? '<p>Scan with your phone on Tailscale to pair automatically, or visit <strong>' + origin + '</strong> and enter the phone code.</p><img src="' + qr + '" alt="One-time pairing QR code">' :
          '<p>Open the private mobile address in Chrome and enter this code.</p>') +
        '<code id="phone">' + phone + '</code><p>' + (origin.startsWith('http:') ? 'Private preview. Paste links to test now. Enable HTTPS for Android installation, sharing and notifications.' :
          'In Chrome, choose Add to Home screen → Install to receive YouTube shares.') + '</p>' +
        '<hr><form method="post" action="/revoke"><button>Disconnect all phones</button></form></main></html>';
    },
    pairExtension(pin, id) {
      const key = redeem('extension', pin);
      set('worker', hash(id + key));
      return key;
    },
    validExtension(key, id) { return !!key && hash(id + key) === get('worker'); },
    pairPhone(pin) {
      const key = redeem('phone', pin);
      db.prepare('INSERT INTO session VALUES(?,?,NULL)').run(hash(key), Date.now() + 90 * 86400000);
      return key;
    },
    authorize(req) {
      const cookie = /(?:^|;\s*)ytct=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      const key = hash(cookie || '');
      check(session(key), 'Pair this phone with your PC.', 401);
      return key;
    },
    days() { return Number(get('days') ?? 30); },
    retention(days) { check([0, 7, 30, 90, 365].includes(days), 'Invalid retention.'); set('days', days); },
    clear(key) { db.prepare('DELETE FROM session WHERE hash=?').run(key); },
    revoke() { db.exec('DELETE FROM session'); },
    prune() { db.prepare('DELETE FROM session WHERE expires<=?').run(Date.now()); },
    options(key) { return { vapid: vapid.publicKey, subscribed: !!session(key)?.push }; },
    subscribe(key, push) {
      if (push) {
        let url;
        try { url = new URL(push.endpoint); } catch {}
        check(url && !url.username && !url.password && ['https://fcm.googleapis.com', 'https://updates.push.services.mozilla.com',
          'https://web.push.apple.com'].includes(url.origin) && typeof push.keys?.auth === 'string' && typeof push.keys?.p256dh === 'string',
        'Unsupported push service. Try Chrome on Android.');
      }
      db.prepare('UPDATE session SET push=? WHERE hash=?').run(push ? JSON.stringify(push) : null, key);
    },
    notify(id, state) {
      for (const row of db.prepare('SELECT * FROM session WHERE expires>? AND push IS NOT NULL').all(Date.now())) {
        // Keep titles, URLs, questions and answers off push services.
        sendNotification(JSON.parse(row.push), JSON.stringify({ id, state }), {
          TTL: 3600, timeout: 15000, vapidDetails: { ...vapid, subject: origin || 'https://localhost' },
        }).catch(error => {
          if ([404, 410].includes(error.statusCode)) db.prepare('UPDATE session SET push=NULL WHERE hash=?').run(row.hash);
          else console.warn('Push delivery failed', error.statusCode || 'network');
        });
      }
    },
  };
}
