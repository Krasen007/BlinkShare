# BlinkShare

View-only screen sharing for AI agents. The sharer's browser captures the screen as periodic still images (about once a second by default) and sends them to a small relay; a viewer link lets an agent or browser fetch the latest frame. Frames live in relay memory only, and only the newest one is kept.

BlinkShare is three files with no dependencies:

- `server.js` — Node 18+ relay and page server.
- `index.html` — sharer page (browser capture via `getDisplayMedia`).
- `viewer.html` — viewer page served at `/v/<sid>`.

## Requirements

- Node.js 18 or newer.
- A modern browser for sharing. The sharer page must be on `http://localhost` or HTTPS; browsers block `getDisplayMedia` on plain HTTP elsewhere.
- A modern browser or an HTTP client for viewing.

## Quick start

```sh
node server.js
```

Open `http://localhost:8787` and:

1. Pick the share mode and capture settings.
2. Click **Start sharing** and choose a window/tab or screen in the browser prompt.
3. Copy the viewer link and give it to your agent, or open it in another browser/profile.

To stop, click **Stop sharing** (or use the browser's own sharing indicator). The viewer then reports that the session has ended. If the sharer disappears without a clean stop (crash or network drop), the viewer shows a `No signal from the sharer` warning after about 20 seconds.

### Remote use

`getDisplayMedia` requires a secure context. For anything other than `http://localhost`, serve the relay over HTTPS with a TLS reverse proxy or tunnel in front of `node server.js`. No deployment manifests are included; run it as a persistent Node process.

A static host or stateless serverless function is not enough because sessions, frames, and long-poll waiters live in process memory. Set `TRUST_PROXY=1` only when running behind a trusted reverse proxy that sets `X-Forwarded-For`, so session-creation rate limiting uses the client address from that header.

## Sharer page

- **Share mode:** one window or browser tab (default, recommended) or the entire screen (opt-in; includes notifications, other windows, and password managers).
- **Send every:** 0.5, 1 (default), 2, or 5 seconds.
- **Max width:** 1280, 1600 (default), or 2000 pixels. Frames are never upscaled.
- **Format:** JPEG (default) or WebP. If the browser cannot encode the selected format, the page falls back to JPEG.
- **Quality:** 50–95 (default 70).
- **Pause / Resume:** while paused, the relay drops the stored frame and the viewer hides it.
- **Stop sharing:** stops capture and deletes the relay session. The `DELETE` is awaited with a timeout; failures are logged to the console.
- **Viewer link:** `http(s)://<host>/v/<sid>#t=<viewToken>`. The token is after `#`, so it is not sent to the server when the page loads. A ready-made `curl` command for agents appears under "For agents that call the API directly".
- **Copy:** copies the viewer link and briefly shows `Copied` on the button.
- **Stats:** image count, last image size, viewer activity, and idle-expiry countdown.
- **Change detection:** compares a 96×54 thumbnail against the last sent frame. A new frame is uploaded when the mean absolute RGB difference exceeds `CHANGE_THRESHOLD` (0.1 on a 0–255 scale), or when 10 seconds have passed since the last send. Otherwise it sends a heartbeat. Tiny changes may wait up to the 10-second force resend; lower `CHANGE_THRESHOLD` in `index.html` if a single typed character must arrive faster.
- **Background tabs:** the capture timer runs in a Web Worker to reduce browser timer throttling. Very long hidden-tab runs (many minutes) have not been exhaustively verified; check that frames continue if you rely on a hidden sharer tab.
- **Timing:** capture cadence is the selected interval, and the browser capture hint is 5 fps. Browser requests use a 10-second timeout. Transient failures show `Connection issue. Retrying...` and retry on the next tick; raw errors go to the console only.
- **Errors:** capture cancelled/blocked, rate-limited session creation, and unreachable relay show short user-facing messages on the page.

## Viewer page

The viewer is served at `/v/<sid>#t=<viewToken>` and:

- long-polls `/api/s/<sid>/frame` with `after=<last seq>` and `wait=15` (request timeout 20 seconds);
- renders the latest JPEG/WebP frame from a blob URL;
- shows `Live`, `Waiting for the first frame...`, `The sharer paused the share`, or `No signal from the sharer for N s. The share may have stopped.`;
- stops showing `Live` when the session ends (`The session has ended or does not exist.` / `The key in this link is wrong.`);
- shows frame age, dimensions, and frame number, computed from response headers;
- hides the frame while paused and when the session ends;
- asks for a complete link if the `#t=` fragment is missing.

## Agent API

The viewer token from the link is a bearer secret. If an agent opens the link in a browser, the fragment stays client-side. If it calls the API directly, send the token in the `Authorization` header.

Base URL is the relay origin. `sid` and `viewToken` come from the link `https://<host>/v/<sid>#t=<viewToken>`.

Fetch the current frame and wait up to 15 seconds for a newer one:

```sh
curl -H "Authorization: Bearer <viewToken>" \
  "https://<host>/api/s/<sid>/frame?after=0&wait=15" \
  -o frame.jpg -D -
```

Check status without downloading an image:

```sh
curl -H "Authorization: Bearer <viewToken>" \
  "https://<host>/api/s/<sid>/meta"
```

`/meta` returns JSON:

```json
{
  "seq": 4,
  "type": "image/jpeg",
  "width": 1600,
  "height": 900,
  "capturedAt": 1797492117927,
  "frameAgeMs": 312,
  "aliveAgeMs": 120,
  "paused": false,
  "hasFrame": true
}
```

### Fetching frames

`GET /api/s/<sid>/frame` (viewer token):

- `after=<seq>`: return only a frame newer than `seq`. Without `after`, returns the current frame.
- `wait=<seconds>`: long-poll up to 25 seconds (capped) until a newer frame exists, the pause state changes, the session ends, or the wait expires. The viewer uses 15.
- `If-None-Match: "<seq>"`: returns `304` when that sequence is still current (when `after` is not supplied).
- `200`: image body with headers and `ETag: "<seq>"`.
- `204`: no frame exists, or no newer frame appeared before the wait ended, or `after` was used and no newer frame exists. State headers are included when known.
- `401`: wrong token. `404`: unknown/deleted session. `410`: session ended while waiting.

Headers on frame and status responses:

| Header | Meaning |
| --- | --- |
| `X-Frame-Seq` | Monotonic frame sequence number (`0` before the first frame). |
| `X-Frame-Width`, `X-Frame-Height` | Frame dimensions in pixels. |
| `X-Captured-At` | Sharer's capture timestamp (epoch ms). |
| `X-Frame-Age-Ms` | Milliseconds since the relay received the current frame; `-1` if none. |
| `X-Alive-Age-Ms` | Milliseconds since the last frame upload or heartbeat from the sharer. |
| `X-Paused` | `1` while paused, otherwise `0`. |
| `ETag` | `"<seq>"` for the current frame. |

A small `X-Alive-Age-Ms` with a large `X-Frame-Age-Ms` means the sharer is alive but the screen is unchanged. A growing `X-Alive-Age-Ms` means heartbeats stopped (the share may have stopped or lost network). Paused means no frame is stored. The viewer computes its status from these headers plus elapsed time.

### Other endpoints

All `/api/s/<sid>/*` routes below require `Authorization: Bearer <pushToken>` (the sharer's token, not the viewer token) unless noted.

- `POST /api/session` — no auth. Creates a session and returns `{ sid, pushToken, viewToken }`. Limited to 10 creations per minute per IP and by `MAX_SESSIONS`.
- `GET /api/s/<sid>/frame`, `GET /api/s/<sid>/meta` — viewer token.
- `POST /api/s/<sid>/frame` — upload a JPEG or WebP body, max 1.5 MiB, minimum 150 ms between uploads. Optional headers `X-Captured-At`, `X-Width`, `X-Height`. Only JPEG/WebP magic bytes are accepted; anything else gets `415`. Returns `{ seq, viewerSeenAgoMs, expiresInMs }`. Uploading clears the paused state.
- `POST /api/s/<sid>/ping` — heartbeat. `X-Paused: 1` marks paused and drops the stored frame; `X-Paused: 0` resumes. Returns the same status JSON as frame upload.
- `DELETE /api/s/<sid>` — ends the session and wakes waiting viewers with `410`.
- Common errors: `401` bad key, `404` not found, `405` method not allowed, `413` frame too large, `415` unsupported image, `429` create limit/busy or frame uploads too fast.

## Relay behavior

- Sessions, frames, waiters, and rate-limit timestamps are in memory only; nothing is written to disk.
- Only one frame per session is kept (the latest).
- Idle expiry: a session ends 30 minutes after its last frame upload or heartbeat. Viewing does not extend it. Absolute maximum lifetime is 2 hours from creation. Expired sessions wake waiting viewers with `410`.
- `pushToken` and `viewToken` are independent 128-bit random tokens; `sid` is a random session id. Tokens are compared in constant time.
- Supported formats are sniffed from body bytes (JPEG, WebP).
- No request logging; request errors are written to stderr via `console.error`.
- Pages are served with a strict CSP, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`.
- `index.html` and `viewer.html` are read once at startup: restart the server after editing the pages.

## Configuration

Environment variables read by `server.js`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | HTTP listen port. |
| `MAX_SESSIONS` | `100` | Maximum concurrent sessions. |
| `TRUST_PROXY` | unset | When set, use the first `X-Forwarded-For` IP for session-create rate limiting. Only enable behind a trusted proxy. |

Fixed values in `server.js`: 30-minute idle expiry, 2-hour absolute expiry, 150 ms minimum frame gap, 1.5 MiB maximum frame size, 25-second maximum long-poll wait.

## Security and privacy

- Anyone with the viewer link can see the shared screen. Treat the link and `viewToken` as bearer secrets; do not put them in logs or shared transcripts.
- The viewer token is in the URL fragment on the viewer page, which browsers do not send to the server; direct API clients send it as a bearer header.
- Use HTTPS whenever the relay is not on localhost. `getDisplayMedia` itself requires a secure context.
- Window/tab sharing is the default. Full-screen sharing is opt-in and includes notifications, other windows, and password managers. There is no automatic password-field blanking; the app relies on the OS secure desktop (UAC, lock screen) rather than detection.
- The shared screen is input to an AI agent and may contain prompt injection text from web pages or documents. This version is view-only: it has no input injection or remote control.
- Frames remain in memory only and are replaced or dropped when paused/stopped; the relay does not archive them.
- No accounts or user authentication exist; access is possession of the link/token. Restarting the relay invalidates all sessions.
- The relay is single-process; do not run multiple instances without shared session storage (not implemented).

## Files

- `server.js` — relay, API, and page serving.
- `index.html` — sharer page.
- `viewer.html` — viewer page.
- `package.json` — `npm start` runs `node server.js`; requires Node 18+.

## Quick test checklist

1. Run `node server.js` and open `http://localhost:8787`.
2. Start sharing, allow capture, and open the viewer link in another tab; expect `Live`, a frame, and frame info.
3. Pause: the viewer says paused and hides the frame. Resume: frames return.
4. Stop: the viewer says the session ended, and the session is gone (`404` on the API).
5. For a remote agent, use an HTTPS link and call the frame or meta endpoint with the bearer token; use `?after=<seq>&wait=15` to wait for changes.
