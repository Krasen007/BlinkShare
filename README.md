# BlinkShare

View-only screen sharing for AI agents. The sharer's browser captures the screen as periodic still images and sends them to a small relay; a viewer link lets an agent or browser fetch the latest frame. With `server.js`, sessions and frames live in process memory and only the newest frame is kept.
On Netlify, session metadata and the newest frame are stored in Netlify Blobs; restarting the function does not remove that data, but session expiry and deletion rules still apply.

Files:

- `server.js` — local Node 22.12+ relay and page server (`npm start`)
- `netlify/functions/api.mjs` — serverless relay for Netlify (Netlify Blobs storage)
- `public/index.html` — sharer page (`getDisplayMedia`)
- `public/viewer.html` — viewer page at `/v/<sid>`
- `netlify.toml` — Netlify build, headers, and `/v/*` rewrite

## Quick start

```sh
node server.js
```

Open `http://localhost:8787`:

1. Click **Start sharing** and pick a window/tab or screen in the browser prompt.
2. Copy the viewer link and share it, or open it in another tab/profile.
3. Click **Stop sharing** when done.

The viewer shows `Live`, `Paused`, or `No signal from the sharer` if the feed stops.

## Requirements

- Node.js 22.12+ (required by `@netlify/blobs`).
- Sharing browser on `http://localhost` or HTTPS (browsers block screen capture on plain HTTP elsewhere).
- To host remotely without your own server, deploy to Netlify: `netlify.toml` publishes `public/` and routes `/api/*` to the function, which stores sessions and frames in Netlify Blobs. Long-poll waits are capped at 4 seconds there (Netlify's function timeout) and clients simply reconnect. With `server.js`, sessions live in process memory; use HTTPS behind a reverse proxy/tunnel.

## Operations

- `GET /health` reports process/API health.
- `GET /ready` reports readiness.
- Local numeric settings can be overridden with `PORT`, `IDLE_MS`, `MAX_MS`, `MAX_FRAME`, and `MAX_SESSIONS`. Invalid values prevent startup.

Run the test suite with `npm test`.

## Agent API

The share link contains the viewer token in its URL fragment (`#t=<viewToken>`). Send that viewer token as a bearer header when calling the API:

```sh
curl -H "Authorization: Bearer <viewToken>" \
  "https://<host>/api/s/<sid>/frame?after=0&wait=15" \
  -o frame.jpg
```

Check status without downloading an image:

```sh
curl -H "Authorization: Bearer <viewToken>" \
  "https://<host>/api/s/<sid>/meta"
```

Create a session (no auth):

```sh
curl -X POST https://<host>/api/session
```

## Key defaults

| Setting | Default |
| --- | --- |
| Port | `8787` (`PORT` env var) |
| Send interval | 1 second (0.5 / 1 / 2 / 5 in the UI) |
| Max width | 1600 px (never upscaled) |
| Format / quality | JPEG / 70 |
| Idle expiry | 30 minutes after last frame/heartbeat |
| Absolute max lifetime | 2 hours |
| Max frame size | 1.5 MiB |
| Max long-poll wait | 25 seconds |

## Security

Anyone with the viewer link can see the screen. Treat viewer links and push/viewer tokens as bearer secrets—do not log or paste them. The viewer token in the URL fragment is not sent in the HTTP request line, but it is still visible to anyone who obtains or shares the link. Use HTTPS off localhost. This is view-only: no input injection or remote control. Local frames are not archived; restarting the local relay invalidates all sessions.

## Files

- `server.js` — local relay, API, page serving
- `netlify/functions/api.mjs` — Netlify Function relay (API)
- `public/index.html` — sharer page
- `public/viewer.html` — viewer page
- `netlify.toml` — Netlify config
- `package.json` — `npm start` runs `node server.js` (Node 22.12+)
