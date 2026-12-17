// BlinkShare relay. Node 22.12+. Frames live in memory only; nothing is logged.
// Run: node server.js   (put it behind HTTPS, e.g. Cloudflare Tunnel; localhost also works for testing)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const positiveInt = (name, fallback) => {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) {
    console.error(`Invalid ${name}: expected a positive integer`);
    process.exit(1);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    console.error(`Invalid ${name}: expected a positive safe integer`);
    process.exit(1);
  }
  return parsed;
};

const PORT = positiveInt('PORT', 8787);
const IDLE_MS = positiveInt('IDLE_MS', 30 * 60e3);
const MAX_MS = positiveInt('MAX_MS', 2 * 3600e3);
const MAX_SESSIONS = positiveInt('MAX_SESSIONS', 100);
const MAX_FRAME = positiveInt('MAX_FRAME', 1.5 * 1024 * 1024);
const MIN_PUSH_GAP_MS = 150;
const VIEWER_TTL_MS = 25000, PENDING_TTL_MS = 12000, DENIED_TTL_MS = 60000;

const sessions = new Map();
const pages = {
  sharer: fs.readFileSync(path.join(__dirname, 'public', 'index.html')),
  viewer: fs.readFileSync(path.join(__dirname, 'public', 'viewer.html')),
};
const assets = {
  '/styles.css': ['text/css; charset=utf-8', 'public/styles.css'],
  '/index.js': ['application/javascript; charset=utf-8', 'public/index.js'],
  '/viewer.css': ['text/css; charset=utf-8', 'public/viewer.css'],
  '/viewer.js': ['application/javascript; charset=utf-8', 'public/viewer.js'],
};
const BASE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const PAGE = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; worker-src blob:; frame-ancestors 'none'; base-uri 'none'",
};

const token = (n = 16) => crypto.randomBytes(n).toString('base64url'); // 16 bytes = 128 bits
const bearer = req => (req.headers.authorization || '').replace(/^Bearer /i, '');
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const send = (res, code, body, h = {}) => { res.writeHead(code, { ...BASE, ...h }); res.end(body); };
const json = (res, code, o) => send(res, code, JSON.stringify(o), { 'Content-Type': 'application/json' });

// Frame headers let an agent tell "static screen" (alive, old frame) from "frozen share" (alive age grows).
const meta = s => {
  const now = Date.now();
  return {
    'X-Frame-Seq': s.seq, 'X-Frame-Width': s.w, 'X-Frame-Height': s.h,
    'X-Captured-At': s.capturedAt, // sharer's clock
    'X-Frame-Age-Ms': s.receivedAt ? now - s.receivedAt : -1,
    'X-Alive-Age-Ms': now - s.aliveAt, 'X-Paused': s.paused ? 1 : 0,
  };
};
const status = s => {
  const now = Date.now();
  return {
    seq: s.seq,
    viewerSeenAgoMs: s.lastViewAt ? now - s.lastViewAt : null,
    expiresInMs: Math.min(s.created + MAX_MS, s.lastActive + IDLE_MS) - now,
  };
};

const wake = s => { for (const w of [...s.waiters]) w(); };
function end(s) { s.dead = true; s.frame = null; sessions.delete(s.id); wake(s); }

const viewerIdOf = req => {
  const raw = String(req.headers['x-viewer-id'] || '');
  return /^[\w-]{1,64}$/.test(raw) ? raw : 'anonymous';
};
const viewerTtl = status => status === 'allowed' ? VIEWER_TTL_MS : status === 'pending' ? PENDING_TTL_MS : DENIED_TTL_MS;
function pruneViewers(s, now) {
  for (const [id, v] of s.viewers) if (now - v.seenAt > viewerTtl(v.status)) s.viewers.delete(id);
}
function viewerAccess(s, id, now) {
  if (!s.singleViewer) return 'allowed';
  pruneViewers(s, now);
  let v = s.viewers.get(id);
  if (!v) {
    const busy = [...s.viewers.values()].some(x => x.status === 'allowed');
    v = { status: busy ? 'pending' : 'allowed', at: now, seenAt: now };
    s.viewers.set(id, v);
  } else {
    v.seenAt = now;
  }
  return v.status;
}

const createLog = new Map();
function allowCreate(ip) {
  const now = Date.now(), recent = (createLog.get(ip) || []).filter(t => now - t < 60e3);
  if (recent.length >= 10) return false;
  recent.push(now); createLog.set(ip, recent); return true;
}

function sniff(b) { // accept only real JPEG/WebP so the relay can't be used as a generic file host
  if (b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (+req.headers['content-length'] > limit) return reject(Object.assign(new Error('large'), { code: 413 }));
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// GET frame. ?after=N&wait=15 long-polls until a frame newer than N exists (or paused/ended).
function serveFrame(req, res, s, url) {
  const inm = req.headers['if-none-match'], hasAfter = url.searchParams.has('after');
  const after = hasAfter ? +url.searchParams.get('after') : inm ? parseInt(inm.replace(/\D/g, ''), 10) : -1;
  const wait = Math.min(+url.searchParams.get('wait') || 0, 25) * 1000;
  const respond = () => {
    if (s.dead) return send(res, 410, 'ended');
    if (!s.frame) return send(res, 204, '', meta(s));
    const h = { ...meta(s), ETag: '"' + s.seq + '"' };
    if (s.seq <= after) return send(res, hasAfter ? 204 : 304, '', h);
    send(res, 200, s.frame, { ...h, 'Content-Type': s.type, 'Content-Length': s.frame.length });
  };
  if (!wait || s.dead || (s.frame && s.seq > after)) return respond();
  let t;
  const w = () => { clearTimeout(t); s.waiters.delete(w); respond(); };
  t = setTimeout(w, wait);
  s.waiters.add(w);
  res.on('close', () => { clearTimeout(t); s.waiters.delete(w); });
}

async function createSession(req, res) {
  const ip = (process.env.TRUST_PROXY && req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (!allowCreate(ip) || sessions.size >= MAX_SESSIONS) return json(res, 429, { error: 'busy' });
  let singleViewer = false;
  try {
    const raw = await readBody(req, 1024);
    if (raw.length) { const o = JSON.parse(raw.toString('utf8')); singleViewer = !!o && o.singleViewer === true; }
  } catch {}
  const now = Date.now();
  const s = {
    id: token(9), pushToken: token(), viewToken: token(), created: now, lastActive: now, aliveAt: now,
    lastPushAt: 0, lastViewAt: 0, frame: null, type: '', seq: 0, w: 0, h: 0, capturedAt: 0, receivedAt: 0,
    paused: false, dead: false, singleViewer, viewers: new Map(), waiters: new Set(),
  };
  sessions.set(s.id, s);
  json(res, 200, { sid: s.id, pushToken: s.pushToken, viewToken: s.viewToken });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost'), p = url.pathname;
    if (req.method === 'GET' && p === '/health') return json(res, 200, { status: 'ok', sessions: sessions.size });
    if (req.method === 'GET' && p === '/ready') return json(res, 200, { status: 'ready' });
    const asset = assets[p];
    if (req.method === 'GET' && asset) {
      const [contentType, file] = asset;
      return send(res, 200, fs.readFileSync(path.join(__dirname, file)), { ...PAGE, 'Content-Type': contentType });
    }
    if (req.method === 'GET' && p === '/') return send(res, 200, pages.sharer, PAGE);
    if (req.method === 'GET' && /^\/v\/[\w-]+$/.test(p)) return send(res, 200, pages.viewer, PAGE);
    if (req.method === 'POST' && p === '/api/session') return await createSession(req, res);

    const m = p.match(/^\/api\/s\/([\w-]+)(?:\/(frame|ping|meta|viewers))?$/);
    const s = m && sessions.get(m[1]);
    if (!s) return json(res, 404, { error: 'not found' });
    const what = m[2] || '', key = bearer(req), now = Date.now();
    if (now - s.lastActive > IDLE_MS || now - s.created > MAX_MS) {
      end(s);
      return json(res, 404, { error: 'not found' });
    }

    if (req.method === 'GET' && (what === 'frame' || what === 'meta')) { // viewer key
      if (!same(key, s.viewToken)) return json(res, 401, { error: 'bad key' });
      const access = viewerAccess(s, viewerIdOf(req), now);
      if (access !== 'allowed') return json(res, 403, { error: access });
      s.lastViewAt = now;
      if (what === 'frame') return serveFrame(req, res, s, url);
      const h = meta(s);
      return json(res, 200, { seq: s.seq, type: s.type, width: s.w, height: s.h, capturedAt: s.capturedAt,
        frameAgeMs: h['X-Frame-Age-Ms'], aliveAgeMs: h['X-Alive-Age-Ms'], paused: s.paused, hasFrame: !!s.frame });
    }

    if (!same(key, s.pushToken)) return json(res, 401, { error: 'bad key' }); // sharer key

    if (req.method === 'GET' && what === 'viewers') {
      pruneViewers(s, now);
      return json(res, 200, { singleViewer: s.singleViewer, viewers: [...s.viewers].map(([id, v]) => ({ id, status: v.status })) });
    }

    if (req.method === 'POST' && what === 'viewers') {
      let o;
      try { o = JSON.parse((await readBody(req, 1024)).toString('utf8')); } catch { return json(res, 400, { error: 'bad request' }); }
      if (!o || typeof o.id !== 'string' || !/^[\w-]{1,64}$/.test(o.id) || !['allow', 'deny'].includes(o.action)) return json(res, 400, { error: 'bad request' });
      pruneViewers(s, now);
      const v = s.viewers.get(o.id);
      if (!v) return json(res, 404, { error: 'not found' });
      v.status = o.action === 'allow' ? 'allowed' : 'denied';
      v.at = v.seenAt = now;
      return json(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && !what) { end(s); return json(res, 200, { ok: true }); }

    if (req.method === 'POST' && what === 'ping') { // heartbeat; X-Paused:1 also drops the stored frame
      const paused = req.headers['x-paused'] === '1', changed = paused !== s.paused;
      s.aliveAt = s.lastActive = now; s.paused = paused;
      if (paused) s.frame = null;
      if (changed) wake(s);
      return json(res, 200, status(s));
    }

    if (req.method === 'POST' && what === 'frame') {
      if (now - s.lastPushAt < MIN_PUSH_GAP_MS) return json(res, 429, { error: 'too fast' });
      s.lastPushAt = now;
      const body = await readBody(req, MAX_FRAME), type = sniff(body);
      if (!type) return json(res, 415, { error: 'jpeg or webp only' });
      Object.assign(s, {
        frame: body, type, seq: s.seq + 1, w: +req.headers['x-width'] || 0, h: +req.headers['x-height'] || 0,
        capturedAt: +req.headers['x-captured-at'] || now, receivedAt: now, aliveAt: now, lastActive: now, paused: false,
      });
      wake(s);
      return json(res, 200, status(s));
    }
    json(res, 405, { error: 'method not allowed' });
  } catch (e) {
    console.error('unhandled request error:', e);
    if (!res.headersSent) json(res, e.code === 413 ? 413 : 500, { error: 'error' });
  }
});

setInterval(() => { // expire idle/old sessions and stale rate-limit entries
  const now = Date.now();
  for (const s of [...sessions.values()]) if (now - s.lastActive > IDLE_MS || now - s.created > MAX_MS) end(s);
  for (const [ip, ts] of createLog) if (ts.every(t => now - t > 60e3)) createLog.delete(ip);
}, 30e3).unref();

server.listen(PORT, () => console.log('BlinkShare relay listening on : http://localhost:' + PORT));
