#!/usr/bin/env node
/* RenderKit v12 CLI — zero dependencies, plain node (>=16).
 *   node rk.mjs validate job.json     # <1s: schema sanity + JS syntax + asset URLs
 *   node rk.mjs preview job.json      # 3 frames @ t=3,12,27s to Pages (~90s, needs a PAT)
 *   node rk.mjs submit job.json       # POST /submit via the relay (no token)
 *   node rk.mjs watch <id>            # poll /v1/jobs/<id>: stage, %, ETA
 *   node rk.mjs get <id>              # the download URL the moment it's done
 *   node rk.mjs doctor               # network + limits check
 * Every command accepts --json for machine-readable output.
 * Exit codes: 0 ok · 2 invalid job · 3 render failed · 4 rate limited · 5 timeout.
 *
 * PREVIEW (v12.4): works with NO relay — repository_dispatch [renderkit-preview]
 * straight to the repo's Actions (needs a PAT in RK_GH_TOKEN / GITHUB_TOKEN /
 * GH_TOKEN with repo access), then polls the Pages JPEGs. --at 3,12,27 picks
 * timestamps (max 12). Output: https://<owner>.github.io/renderkit/previews/<id>/
 */
import fs from 'node:fs';
import path from 'node:path';

const RELAY = process.env.RK_RELAY || 'https://renderkit-relay.coreselfmastery.workers.dev';
const PAGES = 'https://coreselfmastery.github.io/renderkit';
const REPO = process.env.RK_REPO || 'coreselfmastery/renderkit';
const args = process.argv.slice(2);
const cmd = args[0];
const jsonOut = args.includes('--json');
const flagValue = (name) => {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('-')) return args[i + 1];
  const p = args.find((x) => x.startsWith(name + '='));
  return p ? p.slice(name.length + 1) : undefined;
};
const positional = (n) => args.slice(1).filter((a) => !a.startsWith('-'))[n];
const say = (o) => jsonOut ? console.log(JSON.stringify(o)) : (typeof o === 'string' ? console.log(o) : console.log(JSON.stringify(o, null, 2)));

function die(code, msg) { say({ error: msg, code }); process.exit(code); }

function validateJob(job) {
  const errs = [];
  if (!job || typeof job !== 'object') return ['job is not an object'];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(job.id || ''))) errs.push('id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  if (job.duration !== 'auto' && !(Number(job.duration) > 0)) errs.push('duration must be > 0 or "auto"');
  if (!(job.html || job.htmlUrl || job.timeline)) errs.push('needs html, htmlUrl or timeline');
  if (String(job.html || '').length > 600000) errs.push('html > 600KB');
  if (job.timeline) {
    const dur = Number(job.duration) || 0;
    for (const t of job.timeline.tracks || []) {
      if (t.end != null && Number(t.end) > dur && job.duration !== 'auto')
        errs.push(`track "${t.type}" ends at ${t.end}s > duration ${dur}s`);
      if (/\.(mp4|webm|mov)(\?|$)/i.test(String(t.src || '')) && !/^https?:/i.test(String(t.src || '')))
        errs.push(`relative video src "${t.src}" — use https URLs`);
      if (/^(farm|gen):/i.test(String(t.src || '')) && process.env.RK_RELAY_KEY == null && !process.env.RK_HAS_KEY)
        errs.push('farm:/gen: assets require the keyed tier (RK_RELAY_KEY)');
    }
  }
  if (job.html && /<script[^>]*>/.test(job.html)) {
    try { new Function(job.html.replace(/^[\s\S]*?<script[^>]*>/i, '').replace(/<\/script>[\s\S]*$/i, '')); }
    catch (e) { errs.push('inline JS syntax error: ' + e.message); }
  }
  return errs;
}

function ghToken() {
  return process.env.RK_GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

async function main() {
  if (!cmd || cmd === 'help') { say(fs.readFileSync(new URL('./docs/llms.txt', import.meta.url), 'utf8')); return; }

  if (cmd === 'validate') {
    const file = positional(0);
    if (!file || file.startsWith('-')) die(2, 'usage: rk validate job.json');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    say({ ok: true, id: job.id, duration: job.duration, tracks: job.timeline?.tracks?.length || 0 });
    return;
  }

  if (cmd === 'preview') {
    const file = positional(0);
    const at = flagValue('--at') || '3,12,27';
    if (!file) die(2, 'usage: rk preview job.json [--at 3,12,27] [--open]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    const token = ghToken();
    const warm = process.env.RK_PREVIEW_URL || '';
    if (warm) {
      // warm host (engine/preview-server.js on Fly) — ~1-3s frames
      const r = await fetch(warm.replace(/\/$/, '') + '/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job, at: at.split(',').map(Number).filter(Number.isFinite) }),
        signal: AbortSignal.timeout(30000)
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok && out.ok) {
        const dir = path.resolve('previews-' + job.id);
        fs.mkdirSync(dir, { recursive: true });
        const files = (out.frames || []).map((f) => {
          const file = path.join(dir, 'f-' + String(f.t).replace('.', '_') + 's.jpg');
          fs.writeFileSync(file, Buffer.from(f.jpgB64, 'base64'));
          return file;
        });
        say({ ok: true, id: job.id, warm: true, frames: files, errors: out.errors || [] });
        return;
      }
      if (!jsonOut) console.log('warm host failed (HTTP ' + r.status + ') — falling back to the repo workflow');
    }
    if (!token) die(2, 'preview needs a PAT (set RK_GH_TOKEN / GITHUB_TOKEN) — or use `rk submit` for the tokenless relay path');
    if (JSON.stringify(job).length > 60000) {
      say('NOTE: job payload > 60KB — repository_dispatch may reject it; consider htmlUrl or rk submit');
    }
    // 1) fire the preview workflow
    const res = await fetch(`https://api.github.com/repos/${REPO}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ event_type: 'renderkit-preview', client_payload: { job, at } })
    });
    if (res.status === 422) die(2, 'dispatch rejected (422) — job too large for a payload? use htmlUrl');
    if (!res.ok && res.status !== 204) die(5, 'dispatch failed: HTTP ' + res.status + ' ' + (await res.text().catch(() => '')).slice(0, 200));
    const base = `${PAGES}/previews/${encodeURIComponent(job.id)}`;
    if (!jsonOut) process.stdout.write(`preview dispatched — polling ${base}/ `);
    // 2) poll the Pages JPEGs (index.json lands with the frames)
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > 300e3) die(5, 'preview timeout after 5 min — check https://github.com/' + REPO + '/actions (Preview workflow)');
      await new Promise((r) => setTimeout(r, 6000));
      if (!jsonOut) process.stdout.write('.');
      let idx = null;
      try { idx = await (await fetch(`${base}/index.json?t=${Date.now()}`, { cache: 'no-store' })).json(); } catch (e) {}
      if (idx && Array.isArray(idx.frames) && idx.frames.length) {
        const urls = idx.frames.map((f) => `${base}/${f.file}`);
        if (jsonOut) { say({ ok: true, id: job.id, preview: base + '/', frames: urls, errors: idx.errors || [] }); }
        else {
          console.log('\npreviews ready in ' + Math.round((Date.now() - t0) / 1000) + 's:');
          urls.forEach((u) => console.log('  ' + u));
        }
        return;
      }
    }
  }

  if (cmd === 'submit') {
    const file = positional(0);
    if (!file) die(2, 'usage: rk submit job.json');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    const res = await fetch(RELAY + '/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(process.env.RK_RELAY_KEY ? { 'x-relay-key': process.env.RK_RELAY_KEY } : {}) },
      body: JSON.stringify({ job, ...(process.env.RK_RELAY_KEY ? { key: process.env.RK_RELAY_KEY } : {}) })
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 429) die(4, body.error || 'rate limited');
    if (!res.ok) die(2, body.error || 'submit failed: HTTP ' + res.status);
    say(body);
    return;
  }

  if (cmd === 'watch' || cmd === 'get') {
    const id = positional(0);
    if (!id) die(2, 'usage: rk ' + cmd + ' <id>');
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > 3600e3) die(5, 'timeout after 60 min watching ' + id + ' — poll again later or check the Actions run');
      let d = null;
      try { d = await (await fetch(RELAY + '/v1/jobs/' + id)).json(); } catch (e) {}
      if (!d) { if (cmd === 'get') die(5, 'unreachable'); say({ state: 'unknown', id }); if (jsonOut) process.exit(5); process.exit(0); }
      if (cmd === 'get') {
        if (d.state === 'done') { say({ ok: true, id, download: d.download }); return; }
        if (d.state === 'failed') die(3, 'render failed: ' + (d.note || 'see progress'));
        if (Date.now() - t0 > 3600e3) die(5, 'timeout after 60 min');
      } else if (jsonOut) { say(d); if (d.state === 'done' || d.state === 'failed') process.exit(d.state === 'done' ? 0 : 3); }
      else process.stdout.write(`\r${id}: ${d.stage || '?'} ${Math.round(d.percent || 0)}%${d.etaSec ? ' ~' + d.etaSec + 's' : ''}   `);
      if ((d.state === 'done' || d.state === 'failed') && cmd === 'watch') { if (!jsonOut) process.stdout.write('\n'); process.exit(d.state === 'done' ? 0 : 3); }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  if (cmd === 'doctor') {
    const out = { node: process.version, relay: null, pages: null, indexes: null, token: null, preview: null };
    try { const r = await fetch(RELAY + '/health'); out.relay = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.relay = 'unreachable'; }
    try { const r = await fetch(RELAY + '/v1/limits'); out.limits = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.limits = 'unreachable'; }
    try { const r = await fetch(PAGES + '/done-index.json'); out.indexes = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.indexes = 'unreachable'; }
    try { const r = await fetch(PAGES + '/gallery.html'); out.pages = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.pages = 'unreachable'; }
    out.token = ghToken() ? 'set (rk preview available)' : 'unset (relay-only: submit/watch/get)';
    out.preview = ghToken() ? 'rk preview -> ' + REPO + ' Actions' : 'needs RK_GH_TOKEN';
    say(out);
    if (out.relay !== 'ok' || out.indexes !== 'ok') process.exit(1);
    return;
  }

  die(2, 'unknown command: ' + cmd + ' (validate|preview|submit|watch|get|doctor)');
}
main().catch((e) => die(5, e.message));
