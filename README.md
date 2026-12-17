# BlinkShare

Screen-sharing relay for showing a screen to an AI agent as periodic still images.

## Local run
```sh
node server.js
```
Open `http://localhost:8787`.

## Netlify (static + function demo)
This repo includes `netlify.toml` and `netlify/functions/api.js` so it can be deployed on Netlify.
- Publish dir: `.`
- Function handles `/api/*` via redirect.

**Important:** the Netlify function keeps sessions in memory (per-instance). This is only a demo; cold starts/multiple instances can drop sessions. For reliable use, run `server.js` on a persistent Node host (VM/container) behind HTTPS.

## Cloudflare Drop
Not supported for the full app because it needs a live backend (`/api/*`). Drop can host static files only.
