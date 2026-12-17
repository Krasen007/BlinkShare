# BlinkShare

View-only screen sharing for AI agents. The sharer's browser captures the screen as periodic still images and sends them to a small relay; a viewer link lets an agent or browser fetch the latest frame. Frames live in memory only, and only the newest one is kept.

Three files, no dependencies:

- `server.js` — Node 18+ relay and page server
- `index.html` — sharer page (`getDisplayMedia`)
- `viewer.html` — viewer page at `/v/<sid>`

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

- Node.js 18+.
- Sharing browser on `http://localhost` or HTTPS (browsers block screen capture on plain HTTP elsewhere).
- HTTPS with a TLS reverse proxy/tunnel for remote use. Sessions live in process memory, so a stateless host won't work.

## Agent API

Send the viewer token (`#t=<viewToken>` from the link) as a bearer header:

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

Anyone with the viewer link can see the screen. Treat the link and tokens as bearer secrets — don't log them. Use HTTPS off localhost. This is view-only: no input injection or remote control. Frames are not archived; restarting the relay invalidates all sessions.

## Files

- `server.js` — relay, API, page serving
- `index.html` — sharer page
- `viewer.html` — viewer page
- `package.json` — `npm start` runs `node server.js` (Node 18+)
