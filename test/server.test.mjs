import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import test from 'node:test';
import fs from 'node:fs';

const root = new URL('..', import.meta.url);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startServer(overrides = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), IDLE_MS: '2000', MAX_MS: '5000', MAX_FRAME: '100', ...overrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { port, child };
    } catch {}
    await sleep(50);
  }
  throw new Error('server did not start');
}

test('local relay auth, frames, polling, pause, expiry, and health', async t => {
  const { port, child } = await startServer();
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;

  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await fetch(base + '/ready')).status, 200);

  const created = await fetch(base + '/api/session', { method: 'POST' });
  assert.equal(created.status, 200);
  const session = await created.json();

  const frameUrl = `${base}/api/s/${session.sid}/frame`;
  assert.equal((await fetch(frameUrl, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

  const frame = await fetch(frameUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + session.pushToken, 'X-Width': '10', 'X-Height': '10' },
    body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  });
  assert.equal(frame.status, 200);
  await sleep(160);
  const tooLarge = await fetch(frameUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + session.pushToken },
    body: Buffer.alloc(101, 0xff),
  });
  assert.equal(tooLarge.status, 413);

  const viewer = await fetch(frameUrl + '?after=0&wait=0', {
    headers: { Authorization: 'Bearer ' + session.viewToken },
  });
  assert.equal(viewer.status, 200);
  assert.equal(viewer.headers.get('x-frame-seq'), '1');

  const paused = await fetch(`${base}/api/s/${session.sid}/ping`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + session.pushToken, 'X-Paused': '1' },
  });
  assert.equal(paused.status, 200);
  assert.equal((await fetch(frameUrl, { headers: { Authorization: 'Bearer ' + session.viewToken } })).status, 204);

});

test('local relay expires idle sessions', async t => {
  const { port, child } = await startServer({ IDLE_MS: '100', MAX_MS: '1000' });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  const created = await fetch(base + '/api/session', { method: 'POST' });
  const session = await created.json();
  await sleep(250);
  assert.equal((await fetch(`${base}/api/s/${session.sid}/meta`, {
    headers: { Authorization: 'Bearer ' + session.viewToken },
  })).status, 404);
});

test('Netlify function retains local API and health contracts', () => {
  const source = fs.readFileSync(new URL('../netlify/functions/api.mjs', import.meta.url), 'utf8');
  assert.match(source, /\/api\/health/);
  assert.match(source, /\/api\/ready/);
  assert.match(source, /\/api\/session/);
  assert.match(source, /what === 'frame'/);
  assert.match(source, /what === 'ping'/);
});

