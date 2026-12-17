const $ = id => document.getElementById(id);
const FORCE_MS = 5000, CHANGE_THRESHOLD = 0.01, CLIPBOARD_TOAST_MS = 1500, REQUEST_TIMEOUT_MS = 10000, TW = 96, TH = 54;
const RETRY_STATUS = 'Connection issue. Retrying...';
const fetchWithTimeout = (url, opt = {}, ms = REQUEST_TIMEOUT_MS) => fetch(url, { ...opt, signal: AbortSignal.timeout(ms) });
let st = null;
let starting = false;
const canvas = document.createElement('canvas');
const thumb = document.createElement('canvas'); thumb.width = TW; thumb.height = TH;
const tctx = thumb.getContext('2d', { willReadFrequently: true });
// Timer lives in a Worker so Chrome doesn't throttle it when this tab is in the background.
const ticker = new Worker(URL.createObjectURL(new Blob(['let t;onmessage=e=>{clearInterval(t);if(e.data)t=setInterval(()=>postMessage(0),e.data)}'])));
ticker.onmessage = () => tick();

const fail = m => { $('err').textContent = m; };

async function start() {
  if (starting || st) return;
  starting = true;
  $('go').disabled = true;
  $('err').textContent = '';
  const win = document.querySelector('input[name=mode]:checked').value === 'window';
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: win ? 'window' : 'monitor', frameRate: 5 }, audio: false,
      selfBrowserSurface: 'exclude', monitorTypeSurfaces: win ? 'exclude' : 'include',
    });
  } catch (e) {
    fail('Screen capture was cancelled or blocked. Pick a window or screen to start.');
    starting = false; $('go').disabled = false;
    return;
  }
  let r;
  try {
    r = await fetchWithTimeout('/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ singleViewer: $('solo').checked }),
    });
  } catch (e) {
    console.error('session create failed:', e);
    stream.getTracks().forEach(t => t.stop());
    fail('Could not reach the relay.');
    starting = false; $('go').disabled = false;
    return;
  }
  if (!r.ok) {
    stream.getTracks().forEach(t => t.stop());
    fail(r.status === 429 ? 'Too many sessions started. Wait a minute and try again.' : 'Could not reach the relay.');
    starting = false; $('go').disabled = false;
    return;
  }
  let s;
  try {
    s = await r.json();
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    fail('The relay returned an invalid session response.');
    starting = false; $('go').disabled = false;
    return;
  }
  try {
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.srcObject = stream; await video.play();
    const session = { ...s, stream, video, paused: false, busy: false, prev: null, lastSent: 0, sent: 0, kb: 0, info: null,
      singleViewer: $('solo').checked, currentRequest: null, checkingViewers: false };
    st = session;
    stream.getVideoTracks()[0].onended = () => { if (st === session) stop('Sharing stopped.'); };
    $('pause').textContent = 'Pause';
    $('mode2').value = win ? 'window' : 'monitor';
    $('requests').hidden = true;
    $('link').value = location.origin + '/v/' + s.sid + '#t=' + s.viewToken;
    $('api').textContent = 'curl -H "Authorization: Bearer ' + s.viewToken + '" \\\n  "' + location.origin + '/api/s/' + s.sid + '/frame?after=0&wait=15" -o frame.jpg -D -';
    $('setup').hidden = true; $('live').hidden = false;
    ticker.postMessage(+$('every').value); tick();
  } catch (e) {
    console.error('session initialization failed:', e);
    stream.getTracks().forEach(t => t.stop());
    try {
      await fetchWithTimeout('/api/s/' + s.sid, { method: 'DELETE', headers: { Authorization: 'Bearer ' + s.pushToken }, keepalive: true });
    } catch {}
    fail('Could not initialize screen sharing.');
  } finally {
    starting = false;
    $('go').disabled = false;
  }
}

async function call(path, opt, session = st) {
  if (!session) return null;
  let r;
  try {
    r = await fetchWithTimeout('/api/s/' + session.sid + path, { ...opt, headers: { Authorization: 'Bearer ' + session.pushToken, ...(opt.headers || {}) } });
  } catch (e) {
    console.warn('relay request failed:', path, e);
    if (st === session) $('stat').textContent = RETRY_STATUS;
    return null;
  }
  if ([401, 404, 410].includes(r.status)) { if (st === session) stop('The session ended on the relay.'); return null; }
  if (!r.ok) { console.warn('relay request failed:', path, r.status); if (st === session) $('stat').textContent = RETRY_STATUS; return null; }
  try {
    return await r.json();
  } catch (e) {
    console.warn('relay response was not JSON:', path, e);
    if (st === session) $('stat').textContent = RETRY_STATUS;
    return null;
  }
}

async function tick() {
  if (!st || st.busy) return;
  const session = st;
  session.busy = true;
  try {
    if (st !== session) return;
    if (session.paused) return ingest(await call('/ping', { method: 'POST', headers: { 'X-Paused': '1' } }, session), session);
    const v = session.video; if (!v.videoWidth) return;
    const capturedAt = Date.now();
    // Cheap change detection on a small thumbnail, compared with the last frame actually sent.
    tctx.drawImage(v, 0, 0, TW, TH);
    const px = tctx.getImageData(0, 0, TW, TH).data;
    let d = 0;
    if (session.prev) for (let i = 0; i < px.length; i += 4) d += Math.abs(px[i] - session.prev[i]) + Math.abs(px[i + 1] - session.prev[i + 1]) + Math.abs(px[i + 2] - session.prev[i + 2]);
    const changed = !session.prev || d / (TW * TH * 3) > CHANGE_THRESHOLD || capturedAt - session.lastSent > FORCE_MS;
    if (!changed) return ingest(await call('/ping', { method: 'POST', headers: { 'X-Paused': '0' } }, session), session);
    const sc = Math.min(1, +$('maxw').value / v.videoWidth);
    canvas.width = Math.round(v.videoWidth * sc); canvas.height = Math.round(v.videoHeight * sc);
    canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
    const q = $('q').value / 100, enc = t => new Promise(r => canvas.toBlob(r, t, q));
    let blob = await enc($('fmt').value);
    if (blob.type !== $('fmt').value) blob = await enc('image/jpeg'); // browser can't encode WebP
    if (st !== session) return;
    const j = await call('/frame', { method: 'POST', headers: { 'X-Captured-At': capturedAt, 'X-Width': canvas.width, 'X-Height': canvas.height }, body: blob }, session);
    if (j && st === session) { session.prev = px; session.lastSent = capturedAt; session.sent++; session.kb = Math.round(blob.size / 1024); ingest(j, session); }
  } catch (e) { console.warn('capture tick failed:', e); if (st === session) $('stat').textContent = RETRY_STATUS; }
  finally { if (st === session) session.busy = false; }
}

function ingest(j, session = st) {
  if (!j || st !== session) return;
  const seen = j.viewerSeenAgoMs;
  const viewer = seen == null ? 'Nobody has opened the link yet. '
    : seen < 20000 ? '<span class="ok">A viewer is connected.</span> '
    : 'Last viewed ' + Math.round(seen / 1000) + ' s ago. ';
  $('stat').innerHTML = (session.paused ? 'Paused, nothing is being sent. ' : '') + 'Sent ' + session.sent + ' images (last one ' + session.kb + ' KB). ' +
    viewer + 'This session ends in ' + Math.max(0, Math.round(j.expiresInMs / 60000)) + ' min if idle.';
}

async function pollViewers() {
  const session = st;
  if (!session || !session.singleViewer || session.checkingViewers) return;
  session.checkingViewers = true;
  try {
    const j = await call('/viewers', {}, session);
    if (!j || st !== session) return;
    const pending = (j.viewers || []).filter(v => v.status === 'pending');
    session.currentRequest = pending.length ? pending[0].id : null;
    $('requests').hidden = !pending.length;
    if (pending.length) {
      $('reqText').textContent = pending.length > 1
        ? pending.length + ' viewers are asking to connect.'
        : 'Another viewer is asking to connect.';
    }
  } finally {
    if (st === session) session.checkingViewers = false;
  }
}

async function answerViewer(action) {
  const session = st;
  if (!session || !session.currentRequest) return;
  const j = await call('/viewers', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: session.currentRequest, action }),
  }, session);
  if (!j) return;
  session.currentRequest = null;
  $('requests').hidden = true;
  pollViewers();
}

async function changeSource() {
  const session = st;
  if (!session) return;
  $('change').disabled = true;
  try {
    const win = $('mode2').value === 'window';
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: win ? 'window' : 'monitor', frameRate: 5 }, audio: false,
        selfBrowserSurface: 'exclude', monitorTypeSurfaces: win ? 'exclude' : 'include',
      });
    } catch (e) {
      return;
    }
    if (st !== session) { stream.getTracks().forEach(t => t.stop()); return; }
    const video = session.video, old = session.stream, oldTrack = old.getVideoTracks()[0];
    if (oldTrack) oldTrack.onended = null;
    video.srcObject = stream;
    try { await video.play(); } catch (e) { console.warn('new capture play failed:', e); }
    if (st !== session) { stream.getTracks().forEach(t => t.stop()); return; }
    old.getTracks().forEach(t => t.stop());
    session.stream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) track.onended = () => { if (st === session) stop('Sharing stopped.'); };
    session.prev = null; session.lastSent = 0;
    $('err').textContent = '';
    tick();
  } finally {
    $('change').disabled = false;
  }
}

async function stop(msg) {
  if (!st) return;
  const s = st; st = null;
  ticker.postMessage(0);
  $('requests').hidden = true;
  s.stream.getTracks().forEach(t => t.stop());
  $('live').hidden = true; $('setup').hidden = false;
  if (msg) $('err').textContent = msg;
  try {
    const r = await fetchWithTimeout('/api/s/' + s.sid, { method: 'DELETE', headers: { Authorization: 'Bearer ' + s.pushToken }, keepalive: true });
    if (!r.ok && r.status !== 404) console.warn('session cleanup failed:', r.status);
  } catch (e) {
    console.warn('session cleanup failed:', e);
  }
}

$('go').onclick = start;
$('stop').onclick = () => stop('');
$('change').onclick = changeSource;
$('allow').onclick = () => answerViewer('allow');
$('deny').onclick = () => answerViewer('deny');
setInterval(pollViewers, 1000);
$('pause').onclick = () => { st.paused = !st.paused; st.lastSent = 0; $('pause').textContent = st.paused ? 'Resume' : 'Pause'; tick(); };
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('link').value);
    $('copy').textContent = 'Copied';
  } catch (e) {
    console.warn('clipboard write failed:', e);
  }
  setTimeout(() => $('copy').textContent = 'Copy', CLIPBOARD_TOAST_MS);
};
addEventListener('pagehide', () => stop(''));
