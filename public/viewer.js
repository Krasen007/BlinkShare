// The key lives in the URL fragment, so it is never sent to the server or written to access logs.
const sid = location.pathname.split('/').pop();
const key = new URLSearchParams(location.hash.slice(1)).get('t');
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const POLL_WAIT_S = 15, REQUEST_TIMEOUT_MS = (POLL_WAIT_S + 5) * 1000, STALE_MS = 20000, STATUS_TICK_MS = 500;
let seq = -1, blobUrl = null, ended = false, m = null;
const viewerKey = 'blinkshare-vid:' + sid;
let viewerId = '';
try { viewerId = sessionStorage.getItem(viewerKey) || ''; } catch {}
if (!viewerId) {
  viewerId = (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
  try { sessionStorage.setItem(viewerKey, viewerId); } catch {}
}

async function loop() {
  if (!key) return $('state').textContent = 'This link is incomplete. Ask the sharer to copy the full link.';
  while (!ended) {
    try {
      const r = await fetch('/api/s/' + sid + '/frame?after=' + seq + '&wait=' + POLL_WAIT_S, { headers: { Authorization: 'Bearer ' + key, 'X-Viewer-Id': viewerId }, cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if ([401, 404, 410].includes(r.status)) {
        ended = true; m = null;
        $('info').textContent = ''; $('f').hidden = true;
        return $('state').textContent = r.status === 401 ? 'The key in this link is wrong.' : 'This session has ended or does not exist.';
      }
      if (r.status === 403) {
        let reason = '';
        try { reason = (await r.json()).error || ''; } catch {}
        m = null; $('info').textContent = ''; $('f').hidden = true;
        if (reason === 'denied') {
          ended = true;
          return $('state').textContent = 'The sharer denied access to this link.';
        }
        $('state').textContent = 'Waiting for the sharer to allow this connection...';
        await sleep(1000);
        continue;
      }
      if (![200, 204, 304].includes(r.status)) {
        m = null; console.warn('viewer request returned unexpected status:', r.status);
        $('state').textContent = 'Connection lost, retrying...';
        await sleep(2000);
        continue;
      }
      const h = n => +r.headers.get(n);
      seq = h('X-Frame-Seq');
      m = { at: Date.now(), age: h('X-Frame-Age-Ms'), alive: h('X-Alive-Age-Ms'), paused: h('X-Paused') === 1, w: h('X-Frame-Width'), h: h('X-Frame-Height'), seq };
      if (r.status === 200) {
        const u = URL.createObjectURL(await r.blob());
        $('f').src = u; $('f').hidden = false;
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blobUrl = u;
      }
      if (m.paused) $('f').hidden = true;
    } catch (e) { m = null; console.warn('viewer request failed:', e); $('state').textContent = 'Connection lost, retrying...'; await sleep(2000); }
  }
}

setInterval(() => {
  if (!m || ended) return;
  const elapsed = Date.now() - m.at, alive = m.alive + elapsed, age = m.age < 0 ? -1 : m.age + elapsed;
  const waiting = age < 0;
  $('state').textContent = m.paused ? 'The sharer paused the share'
    : alive > STALE_MS ? 'No signal from the sharer for ' + Math.round(alive / 1000) + ' s. The share may have stopped.'
    : waiting ? 'Waiting for the first frame...' : 'Live';
  $('info').textContent = waiting || m.paused ? '' : 'Frame is ' + (age / 1000).toFixed(1) + ' s old, ' + m.w + 'x' + m.h + ', number ' + m.seq;
}, STATUS_TICK_MS);
loop();
