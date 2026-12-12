#!/usr/bin/env node
'use strict';

/**
 * preview-server.js — v12.4 warm preview host (the 6-second preview layer).
 *
 * A single warm Chromium keeps pages ready; agents POST a job and get frames
 * back in ~1-3s (vs ~90s via preview.yml/Pages, which remains the zero-infra
 * fallback). Zero npm dependencies — plain node + playwright from the runner
 * image.
 *
 *   POST /preview        body: { job: <job JSON>, at?: [3, 12, 27], maxW?: 1280 }
 *     -> 200 { ok, id, frames: [{ t, jpgB64, bytes }], errors: [] }
 *   GET  /health         -> { ok, uptimeS, pages, rendered }
 *   GET  /               -> tiny HTML status page
 *
 * Deploy (Fly.io, ~$3-5/mo, see fly.toml):
 *   fly deploy --dockerfile Dockerfile.preview
 * Point `rk preview` at it: RK_PREVIEW_URL=https://rk-preview.<app>.fly.dev
 * (rk.mjs falls back to the repo workflow when RK_PREVIEW_URL is unset).
 *
 * Safety: job HTML runs under a dedicated browser context; /preview only
 * renders frames — no repo access, no tokens, nothing persisted.
 */

const http = require('http');

const PORT = Number(process.env.PORT) || 8788;
const KEEPALIVE_MS = Number(process.env.RK_PREVIEW_KEEPALIVE_MS) || 4 * 60 * 1000;
// v13 (F6): shared-secret gate. When RK_PREVIEW_SECRET is set, requests must
// carry x-rk-preview-secret (the relay forwards it automatically as
// PREVIEW_SECRET). Unset = open mode (local dev / private networks) and the
// status page says so. Anyone who learned the public URL used to bypass every
// rate limit — this is the front door lock.
const SECRET = process.env.RK_PREVIEW_SECRET || '';

let lib = null; // lazily-initialized warm browser pool
let rendered = 0;
const startedAt = Date.now();

async function handlePreview(body) {
  const job = body.job || body;
  const at = Array.isArray(body.at) ? body.at : (typeof body.at === 'string' ? body.at.split(',').map(Number) : [3, 12, 27]);
  const maxW = Number(body.maxW) || 1280;
  if (!lib) lib = require('./preview-lib').createPool({ maxW });
  const res = await lib.render(job, at, maxW);
  rendered += res.frames.length;
  return { ok: true, id: job.id || 'preview', frames: res.frames.map((f) => ({ t: f.t, jpgB64: f.buf.toString('base64'), bytes: f.buf.length })), report: res.report || null, errors: res.errors || [] };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-rk-preview-secret'
    });
    return res.end();
  }
  // v13 (F6): enforce the shared secret on the render path only (/health and /
  // stay open so monitors and humans can check liveness).
  if (SECRET && req.method === 'POST' && (url.pathname === '/preview' || url.pathname === '/')) {
    if (req.headers['x-rk-preview-secret'] !== SECRET) {
      return send(401, { ok: false, error: 'missing or wrong x-rk-preview-secret header (RK_PREVIEW_SECRET is configured on this host)' });
    }
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    return send(200, { ok: true, uptimeS: Math.round((Date.now() - startedAt) / 1000), rendered, auth: SECRET ? 'shared-secret (x-rk-preview-secret)' : 'open — set RK_PREVIEW_SECRET in production', pool: lib ? lib.stats() : null });
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><meta charset=utf-8><title>rk-preview</title><body style="font-family:monospace;background:#05060c;color:#7ef0c9;display:grid;place-items:center;height:100vh"><div><h1>RenderKit preview host</h1><p>POST /preview { job, at:[3,12,27] } &rarr; JPEG frames in ~1-3s</p><p>GET /health</p><p>auth: ' + (SECRET ? 'shared-secret required (x-rk-preview-secret)' : 'open (set RK_PREVIEW_SECRET in production)') + '</p></div></body>');
  }
  if (req.method === 'POST' && (url.pathname === '/preview' || url.pathname === '/')) {
    let data = '';
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { req.destroy(); send(413, { error: 'body > 2MB' }); return; }
      data += c;
    });
    req.on('end', async () => {
      try {
        const body = JSON.parse(data || '{}');
        const out = await handlePreview(body);
        send(200, out);
      } catch (e) {
        send(400, { ok: false, error: String((e && e.message) || e).slice(0, 300) });
      }
    });
    req.on('error', () => {});
    return;
  }
  send(404, { error: 'not found (POST /preview · GET /health)' });
});

server.listen(PORT, () => {
  console.log('[rk-preview] warm preview host on :' + PORT + ' (POST /preview {job, at}) — auth: ' +
    (SECRET ? 'shared-secret (x-rk-preview-secret)' : 'OPEN — set RK_PREVIEW_SECRET before exposing publicly'));
});

// v13 (F5): watchdog — a single warm Chromium with no health check silently
// degraded every preview to the ~90s Actions fallback. Now: self-check every
// 60s; a dead browser is recycled (lazy relaunch on the next request), and 3
// consecutive failures process.exit(1) so the supervisor (fly restart=always,
// instabox --restart unless-stopped, systemd, docker) brings a fresh one up.
let watchdogFails = 0;
setInterval(async () => {
  if (!lib) return; // never launched: nothing to check
  try {
    const st = lib.stats();
    if (st && st.browserUp) { watchdogFails = 0; return; }
    watchdogFails++;
    console.error('[rk-preview] watchdog: browser not connected (' + watchdogFails + '/3) — recycling');
    try { await lib.recycle(); } catch (e) {}
    if (watchdogFails >= 3) {
      console.error('[rk-preview] watchdog: 3 consecutive failures — exiting so the supervisor restarts a healthy host');
      try { await lib.close(); } catch (e) {}
      process.exit(1);
    }
  } catch (e) {
    watchdogFails++;
    if (watchdogFails >= 3) process.exit(1);
  }
}, 60000);

// keep the pool warm: nothing to do — pages are created per job but the
// BROWSER stays launched; recycle it on long idle to stay memory-bounded
setInterval(() => {
  if (lib && Date.now() - startedAt > 6 * 3600e3) {
    try { lib.recycle(); } catch (e) {}
  }
}, KEEPALIVE_MS);

process.on('SIGTERM', () => { try { lib && lib.close(); } catch (e) {} process.exit(0); });
process.on('SIGINT', () => { try { lib && lib.close(); } catch (e) {} process.exit(0); });
