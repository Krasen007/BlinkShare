// BlinkShare relay for Netlify Functions (API only; pages are served statically from public/).
// Session metadata and the latest frame live in Netlify Blobs because function invocations are stateless.
import { Buffer } from 'node:buffer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';

export const config = { path: '/api/*' };

const IDLE_MS = 30 * 60e3, MAX_MS = 2 * 3600e3;
const VIEWER_TTL_MS = 25000, PENDING_TTL_MS = 12000, DENIED_TTL_MS = 60000;
const MAX_SESSIONS = +process.env.MAX_SESSIONS || 100;
const MAX_FRAME = 1.5 * 1024 * 1024;
const MIN_PUSH_GAP_MS = 150;
const MAX_WAIT_S = 4; // keep function runtime well under Netlify's 10s limit
const POLL_MS = 250;

const store = getStore({ name: 'blinkshare', consistency: 'strong' });
const BASE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const token = (n = 16) => randomBytes(n).toString('base64url');
const same = (a, b) => { const x = Buffer.from(a || ''), y = Buffer.from(b || ''); return x.length === y.length && timingSafeEqual(x, y); };
const send = (code, body, headers = {}) => new Response(body || null, { status: code, headers: { ...BASE, ...headers } });
const json = (code, o) => send(code, JSON.stringify(o), { 'Content-Type': 'application/json' });

const sKey = sid => 's/' + sid;
const fKey = sid => 'f/' + sid;
const frameKey = (sid, seq) => 'f/' + sid + '/' + seq;
const activityKey = sid => 'v/' + sid;
const viewerPrefix = sid => 'w/' + sid + '/';
const viewerKey = (sid, id) => viewerPrefix(sid) + id;
const viewerTtl = status => status === 'allowed' ? VIEWER_TTL_MS : status === 'pending' ? PENDING_TTL_MS : DENIED_TTL_MS;
const viewerIdOf = req => {
  const raw = String(req.headers.get('x-viewer-id') || '');
  return /^[\w-]{1,64}$/.test(raw) ? raw : 'anonymous';
};

async function loadViewers(sid, now) {
  const prefix = viewerPrefix(sid);
  const { blobs } = await store.list({ prefix });
  const out = new Map();
  for (const blob of blobs) {
    const v = await store.get(blob.key, { type: 'json' }).catch(() => null);
    if (!v || now - (v.seenAt || 0) > viewerTtl(v.status)) {
      if (v) await store.delete(blob.key);
      continue;
    }
    out.set(blob.key.slice(prefix.length), v);
  }
  return out;
}

async function viewerAccess(sid, id, now) {
  const lock = 'locks/viewers/' + sid;
  if (!(await acquireLock(lock, now))) return 'pending';
  try {
    const viewers = await loadViewers(sid, now);
    let v = viewers.get(id);
    if (!v) {
      const busy = [...viewers.values()].some(x => x.status === 'allowed');
      v = { status: busy ? 'pending' : 'allowed', at: now, seenAt: now };
    } else {
      v.seenAt = now;
    }
    await store.setJSON(viewerKey(sid, id), v);
    return v.status;
  } finally {
    await store.delete(lock);
  }
}

const frameHeaders = m => {
  const now = Date.now();
  return {
    'X-Frame-Seq': String(m.seq), 'X-Frame-Width': String(m.w), 'X-Frame-Height': String(m.h),
    'X-Captured-At': String(m.capturedAt),
    'X-Frame-Age-Ms': String(m.receivedAt ? now - m.receivedAt : -1),
    'X-Alive-Age-Ms': String(now - m.aliveAt), 'X-Paused': m.paused ? '1' : '0',
  };
};
const statusOf = (m, now, lastViewAt = 0) => ({
  seq: m.seq,
  viewerSeenAgoMs: lastViewAt ? now - lastViewAt : null,
  expiresInMs: Math.min(m.created + MAX_MS, m.lastActive + IDLE_MS) - now,
});

async function endSession(sid) {
  await store.delete(fKey(sid));
  const { blobs } = await store.list({ prefix: 'f/' + sid + '/' });
  for (const blob of blobs) await store.delete(blob.key);
  const { blobs: viewerBlobs } = await store.list({ prefix: viewerPrefix(sid) });
  for (const blob of viewerBlobs) await store.delete(blob.key);
  await store.delete(activityKey(sid));
  await store.delete(sKey(sid));
}

async function loadSession(sid, now) {
  const m = await store.get(sKey(sid), { type: 'json' });
  if (!m) return null;
  if (now - m.lastActive > IDLE_MS || now - m.created > MAX_MS) { await endSession(sid); return null; }
  return m;
}

async function allowCreate(ip, now) {
  const key = 'rl/' + (ip || 'unknown');
  let recent = await store.get(key, { type: 'json' }).catch(() => null);
  if (!Array.isArray(recent)) recent = [];
  recent = recent.filter(t => now - t < 60e3);
  if (recent.length >= 10) return false;
  recent.push(now);
  await store.setJSON(key, recent);
  return true;
}

async function acquireLock(key, now = Date.now()) {
  for (let i = 0; i < 40; i++) {
    const result = await store.setJSON(key, { at: now }, { onlyIfNew: true });
    if (result.modified) return true;
    const existing = await store.get(key, { type: 'json' }).catch(() => null);
    if (existing && now - (existing.at || 0) > 30e3) await store.delete(key);
    await sleep(25);
  }
  return false;
}

const activityFor = async sid => await store.get(activityKey(sid), { type: 'json' }).catch(() => null);

function sniff(b) { // accept only real JPEG/WebP so the relay can't be used as a generic file host
  if (b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
  if (b.length > 12) {
    const head = Buffer.from(b.buffer, b.byteOffset, 12).toString('latin1');
    if (head.slice(0, 4) === 'RIFF' && head.slice(8, 12) === 'WEBP') return 'image/webp';
  }
}

async function createSession(req, context, now) {
  const ip = (context && context.ip) || (req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
  const lock = 'locks/admission';
  if (!(await acquireLock(lock, now))) return json(503, { error: 'busy' });
  try {
    if (!(await allowCreate(ip, now))) return json(429, { error: 'busy' });
    const { blobs } = await store.list({ prefix: 's/' });
    let live = 0;
    for (const blob of blobs) {
      const sid = blob.key.slice(2);
      const session = await store.get(sKey(sid), { type: 'json' }).catch(() => null);
      if (!session || now - session.lastActive > IDLE_MS || now - session.created > MAX_MS) {
        if (session) await endSession(sid);
      } else live++;
    }
    if (live >= MAX_SESSIONS) return json(429, { error: 'busy' });
    const payload = await req.json().catch(() => null);
    const m = {
      id: token(9), pushToken: token(), viewToken: token(), created: now, lastActive: now, aliveAt: now,
      lastPushAt: 0, type: '', seq: 0, w: 0, h: 0, capturedAt: 0, receivedAt: 0,
      paused: false, hasFrame: false, frameKey: null, singleViewer: !!payload && payload.singleViewer === true,
    };
    await store.setJSON(sKey(m.id), m);
    return json(200, { sid: m.id, pushToken: m.pushToken, viewToken: m.viewToken });
  } finally {
    await store.delete(lock);
  }
}

async function serveFrame(req, url, sid, m) {
  const inm = req.headers.get('if-none-match'), hasAfter = url.searchParams.has('after');
  const after = hasAfter ? +url.searchParams.get('after') : inm ? parseInt(inm.replace(/\D/g, ''), 10) : -1;
  const wait = Math.max(+url.searchParams.get('wait') || 0, 0);
  const deadline = Date.now() + Math.min(wait, MAX_WAIT_S) * 1000;
  for (;;) {
    if (!m) return send(410, 'ended');
    if (!m.hasFrame) return send(204, null, frameHeaders(m));
    const h = { ...frameHeaders(m), ETag: '"' + m.seq + '"' };
    if (m.seq <= after) {
      if (!hasAfter) return send(304, null, h);
      const now = Date.now();
      if (now >= deadline) return send(204, null, h);
      await sleep(Math.min(POLL_MS, Math.max(50, deadline - now)));
      m = await store.get(sKey(sid), { type: 'json' });
      continue;
    }
    const frame = await store.get(m.frameKey || fKey(sid), { type: 'arrayBuffer' });
    if (!frame) { m.hasFrame = false; return send(204, null, frameHeaders(m)); }
    return send(200, frame, { ...h, 'Content-Type': m.type, 'Content-Length': String(frame.byteLength) });
  }
}

export default async (req, context) => {
  try {
    const url = new URL(req.url);
    const p = url.pathname.replace(/^\/\.netlify\/functions\/api/, '/api');
    const now = Date.now();

    if (req.method === 'GET' && p === '/api/health') return json(200, { status: 'ok' });
    if (req.method === 'GET' && p === '/api/ready') return json(200, { status: 'ready' });
    if (req.method === 'POST' && p === '/api/session') return createSession(req, context, now);

    const mm = p.match(/^\/api\/s\/([\w-]+)(?:\/(frame|ping|meta|viewers))?$/);
    if (!mm) return json(404, { error: 'not found' });
    const sid = mm[1], what = mm[2] || '';
    let m = await loadSession(sid, now);
    if (!m) return json(404, { error: 'not found' });
    const key = (req.headers.get('authorization') || '').replace(/^Bearer /i, '');

    if (req.method === 'GET' && (what === 'frame' || what === 'meta')) { // viewer key
      if (!same(key, m.viewToken)) return json(401, { error: 'bad key' });
      if (m.singleViewer) {
        const access = await viewerAccess(sid, viewerIdOf(req), now);
        if (access !== 'allowed') return json(403, { error: access });
      }
      await store.setJSON(activityKey(sid), { lastViewAt: now });
      if (what === 'frame') return serveFrame(req, url, sid, m);
      const fh = frameHeaders(m);
      return json(200, {
        seq: m.seq, type: m.type, width: m.w, height: m.h, capturedAt: m.capturedAt,
        frameAgeMs: +fh['X-Frame-Age-Ms'], aliveAgeMs: +fh['X-Alive-Age-Ms'], paused: m.paused, hasFrame: !!m.hasFrame,
      });
    }

    if (!same(key, m.pushToken)) return json(401, { error: 'bad key' }); // sharer key

    const mutationLock = 'locks/session/' + sid;
    if (!(await acquireLock(mutationLock, now))) return json(503, { error: 'busy' });
    try {
      m = await loadSession(sid, now);
      if (!m) return json(404, { error: 'not found' });
      if (!same(key, m.pushToken)) return json(401, { error: 'bad key' });

      if (req.method === 'GET' && what === 'viewers') {
        const viewers = await loadViewers(sid, now);
        return json(200, { singleViewer: !!m.singleViewer, viewers: [...viewers].map(([id, v]) => ({ id, status: v.status })) });
      }

      if (req.method === 'POST' && what === 'viewers') {
        const payload = await req.json().catch(() => null);
        if (!payload || typeof payload.id !== 'string' || !/^[\w-]{1,64}$/.test(payload.id) || !['allow', 'deny'].includes(payload.action)) return json(400, { error: 'bad request' });
        const lock = 'locks/viewers/' + sid;
        if (!(await acquireLock(lock, now))) return json(503, { error: 'busy' });
        try {
          const viewers = await loadViewers(sid, now);
          const v = viewers.get(payload.id);
          if (!v) return json(404, { error: 'not found' });
          v.status = payload.action === 'allow' ? 'allowed' : 'denied';
          v.at = v.seenAt = now;
          await store.setJSON(viewerKey(sid, payload.id), v);
          return json(200, { ok: true });
        } finally {
          await store.delete(lock);
        }
      }

      if (req.method === 'DELETE' && !what) {
        await endSession(sid);
        return json(200, { ok: true });
      }

      if (req.method === 'POST' && what === 'ping') { // heartbeat; X-Paused:1 also drops the stored frame
        const paused = req.headers.get('x-paused') === '1';
        m.aliveAt = m.lastActive = now; m.paused = paused;
        if (paused) {
          m.hasFrame = false;
          if (m.frameKey) await store.delete(m.frameKey);
          await store.delete(fKey(sid));
          m.frameKey = null;
        }
        await store.setJSON(sKey(sid), m);
        const activity = await activityFor(sid);
        return json(200, statusOf(m, now, activity?.lastViewAt || 0));
      }

      if (req.method === 'POST' && what === 'frame') {
        if (now - m.lastPushAt < MIN_PUSH_GAP_MS) return json(429, { error: 'too fast' });
        if (+req.headers.get('content-length') > MAX_FRAME) return json(413, { error: 'large' });
        const body = await req.arrayBuffer();
        if (body.byteLength > MAX_FRAME) return json(413, { error: 'large' });
        const type = sniff(new Uint8Array(body));
        if (!type) return json(415, { error: 'jpeg or webp only' });
        const seq = m.seq + 1;
        const publishedFrameKey = frameKey(sid, seq);
        await store.set(publishedFrameKey, body);
        Object.assign(m, {
          type, seq, w: +(req.headers.get('x-width') || 0), h: +(req.headers.get('x-height') || 0),
          capturedAt: +(req.headers.get('x-captured-at') || 0) || now, receivedAt: now, aliveAt: now, lastActive: now,
          lastPushAt: now, paused: false, hasFrame: true, frameKey: publishedFrameKey,
        });
        await store.setJSON(sKey(sid), m);
        const activity = await activityFor(sid);
        return json(200, statusOf(m, now, activity?.lastViewAt || 0));
      }
    } finally {
      await store.delete(mutationLock);
    }
    return json(405, { error: 'method not allowed' });
  } catch (e) {
    console.error('unhandled request error:', e);
    return json(500, { error: 'error' });
  }
};
