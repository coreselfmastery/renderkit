#!/usr/bin/env node
/* RenderKit v12 — Jobs static-index generator (queue / progress / done / failed).
 *
 * WHY: one Jobs-tab refresh used to cost up to 123 api.github.com calls
 * (4 dir listings + ~115 per-file metadata fetches). Unauthenticated = 60
 * req/hr per IP — the tab 403'd within a minute of polling. This script
 * snapshots each directory into a static JSON index the UI loads straight
 * from Pages (CDN, zero API calls, no rate limit), in the EXACT {name, meta}
 * shape listDirJson() already returns — static and API paths are
 * interchangeable.
 *
 * v12.4: shows ALL jobs, not the first 60. The contents API paginates at 100
 * per page (done/ crossed 160 entries long ago — the v12.1 caps silently hid
 * 100+ finished renders from the Jobs tab). Listings are now paginated up to
 * 500 files and `meta` is projected to the small field set the tables render,
 * so the whole 160+ job history stays well under ~100KB of Pages JSON.
 *
 * Freshness: runs after every Render workflow run, on every release, and on a
 * 10-minute schedule. Per-dir skip-if-unchanged: only fetches file contents
 * for directories whose listing SHA changed since the last index.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = process.env.GITHUB_REPOSITORY;
if (!REPO) { console.error('GITHUB_REPOSITORY not set'); process.exit(1); }
const DOCS = path.join(process.cwd(), 'docs');
const MAX_PER_DIR = 500; // hard safety cap — far above today's 160+

/* the exact fields the Jobs-tab tables render (docs/app.js refreshJobs) */
const PICK = {
  queue: (m) => ({
    id: m.id, createdAt: m.createdAt, duration: m.duration, attempts: m.attempts,
    output: m.output ? { aspect: m.output.aspect, resolution: m.output.resolution, fps: m.output.fps, format: m.output.format } : undefined
  }),
  done: (m) => ({
    id: m.id, status: m.status, renderedAt: m.renderedAt, runId: m.runId,
    release: m.release ? { url: m.release.url, downloads: m.release.downloads } : undefined,
    artifact: m.artifact ? { sizeBytes: m.artifact.sizeBytes } : undefined,
    downloads: m.downloads,
    // v12.6: videos count time — duration + wall-clock + realtime factor
    duration: m.duration, renderSec: m.renderSec, realtimeX: m.realtimeX,
    // v13 (C4): __look finally has a consumer — the gallery card + the creative
    // history read the look tokens (palette/type/motion/...) + recipe off the index
    look: m.__look ? { tokens: m.__look.tokens || null, names: m.__look.names || null } : (m.look || null),
    recipe: m.recipe || null,
    audio: m.__audioSummary || null
  }),
  failed: (m) => ({ id: m.id, attempts: m.attempts, runId: m.runId, failedAt: m.failedAt }),
  progress: (m) => m // progress files are small — keep everything the live table uses
};

const DIRS = [
  { dir: 'queue', file: 'queue-index.json' },
  { dir: 'progress', file: 'progress-index.json' },
  { dir: 'done', file: 'done-index.json' },
  { dir: 'failed', file: 'failed-index.json' }
];

function gh(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', endpoint], {
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8'
  }));
}

function unb64(s) { return Buffer.from(String(s), 'base64').toString('utf8'); }

/* v12.4: paginate the contents listing — one page stops at 100 files.
 * v12.6 FIX: the contents API IGNORES ?page= (it returns the same first
 * page every time, up to 1000 entries, no pagination), so the old loop
 * pushed the SAME 100 files five times — done-index.json shipped triple
 * duplicate rows. Dedup by name and stop as soon as a page repeats. */
function listDirFiles(dir) {
  const seen = new Set();
  const all = [];
  for (let page = 1; page <= 5; page++) {
    let files;
    try { files = gh('/repos/' + REPO + '/contents/' + dir + '?per_page=100&page=' + page); }
    catch (e) { break; }
    if (!Array.isArray(files) || !files.length) break;
    let fresh = 0;
    for (const f of files) {
      if (f && f.name && f.name.endsWith('.json') && !seen.has(f.name)) {
        seen.add(f.name);
        all.push(f);
        fresh++;
      }
    }
    if (fresh === 0) break; // page repeated (or all filtered) — the API has no more pages
    if (files.length < 100) break;
  }
  return all.slice(0, MAX_PER_DIR);
}

function main() {
  let anyCommitted = false;
  for (const { dir, file } of DIRS) {
    const jsons = listDirFiles(dir);
    const target = path.join(DOCS, file);

    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(target, 'utf8') || 'null'); } catch (e) {}
    const prevBySha = new Map((prev && Array.isArray(prev.files) ? prev.files : [])
      .filter((f) => f && f.sha && f.meta).map((f) => [f.sha, f]));

    const out = [];
    let fetched = 0;
    for (const f of jsons) {
      const cached = prevBySha.get(f.sha);
      if (cached) { out.push(cached); continue; }
      let meta = {};
      try { meta = JSON.parse(unb64(gh('/repos/' + REPO + '/contents/' + dir + '/' + f.name).content)); }
      catch (e) { /* keep {} — the UI renders degraded rows just fine */ }
      fetched++;
      out.push({ name: f.name.replace(/\.json$/, ''), sha: f.sha, meta: (PICK[dir] || ((m) => m))(meta) });
    }

    // Commit only when the data changed (generatedAt alone would loop Pages).
    const dataKey = JSON.stringify(out.map((x) => ({ n: x.name, s: x.sha })));
    const prevKey = prev && Array.isArray(prev.files)
      ? JSON.stringify(prev.files.map((x) => ({ n: x.name, s: x.sha }))) : null;
    const metaChanged = !prev || JSON.stringify(out.map((x) => x.meta)) !== JSON.stringify((prev.files || []).map((x) => x.meta));
    if (dataKey === prevKey && !metaChanged) {
      console.log(file + ' unchanged (' + out.length + ' entries) — skip');
      continue;
    }
    fs.mkdirSync(DOCS, { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ generatedAt: new Date().toISOString(), count: out.length, files: out }, null, 2) + '\n');
    execFileSync('git', ['add', 'docs/' + file]);
    console.log('written docs/' + file + ' — ' + out.length + ' entries (' + fetched + ' re-fetched)');
    anyCommitted = true;
  }
  if (!anyCommitted) { console.log('all jobs indexes unchanged — nothing to commit'); return; }
  execFileSync('git', ['config', 'user.name', 'renderkit-farm']);
  execFileSync('git', ['config', 'user.email', 'actions@github.com']);
  execFileSync('git', ['commit', '-m', 'renderkit: jobs static indexes (queue/progress/done/failed)']);
  pushWithRetry();
  console.log('committed — Pages will redeploy with fresh job indexes');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'committed=true\n');
}

/* v12.7: push with rebase-retry — bare `git push` lost the race with the
 * render bots' commits twice in one day (gallery index failed 2x). */
/* v13 (C13): the retry loop now survives rebase CONFLICTS, not just fetch
 * races. Live failure 2026-12-12T10:04Z: two index regenerations + render bots
 * raced, `git pull --rebase` could not apply the index commit, and the job
 * died mid-rebase. On conflict: abort, hard-reset to origin/main, signal the
 * caller to REGENERATE from fresh state (idempotent scripts) and retry. */
function pushWithRetry(tries = 5) {
  for (let i = 0; i < tries; i++) {
    try {
      execFileSync('git', ['push', '-q']);
      return true;
    } catch (e) {
      try {
        execFileSync('git', ['pull', '--rebase', '-q', 'origin', 'main']);
      } catch (re) {
        try { execFileSync('git', ['rebase', '--abort']); } catch (e2) {}
        try { execFileSync('git', ['reset', '--hard', 'origin/main', '-q']); } catch (e2) {}
        console.log('push race escalated to a rebase conflict — aborted; regenerating from origin/main');
        return false; // caller regenerates + retries (idempotent)
      }
      console.log('push race (attempt ' + (i + 1) + ') — pulled --rebase, retrying');
    }
  }
  return false;
}

try { main(); } catch (e) { console.error(e && e.message ? e.message : e); process.exit(1); }
