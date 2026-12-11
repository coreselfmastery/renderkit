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
const DIRS = [
  { dir: 'queue', file: 'queue-index.json', max: 60 },
  { dir: 'progress', file: 'progress-index.json', max: 40 },
  { dir: 'done', file: 'done-index.json', max: 60 },
  { dir: 'failed', file: 'failed-index.json', max: 60 }
];

function gh(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', endpoint], {
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8'
  }));
}

function unb64(s) { return Buffer.from(String(s), 'base64').toString('utf8'); }

function main() {
  let anyCommitted = false;
  for (const { dir, file, max } of DIRS) {
    let files = [];
    try {
      files = gh('/repos/' + REPO + '/contents/' + dir + '?per_page=100');
      if (!Array.isArray(files)) files = [];
    } catch (e) { files = []; }
    const jsons = files.filter((f) => f.name.endsWith('.json')).slice(0, max);
    const target = path.join(DOCS, file);

    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(target, 'utf8') || 'null'); } catch (e) {}
    const prevBySha = new Map((prev && Array.isArray(prev.files) ? prev.files : [])
      .filter((f) => f && f.sha && f.meta).map((f) => [f.sha, f]));

    const out = [];
    for (const f of jsons) {
      const cached = prevBySha.get(f.sha);
      if (cached) { out.push(cached); continue; }
      let meta = {};
      try { meta = JSON.parse(unb64(gh('/repos/' + REPO + '/contents/' + dir + '/' + f.name).content)); }
      catch (e) { /* keep {} — the UI renders degraded rows just fine */ }
      out.push({ name: f.name.replace(/\.json$/, ''), sha: f.sha, meta });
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
    console.log('written docs/' + file + ' — ' + out.length + ' entries');
    anyCommitted = true;
  }
  if (!anyCommitted) { console.log('all jobs indexes unchanged — nothing to commit'); return; }
  execFileSync('git', ['config', 'user.name', 'renderkit-farm']);
  execFileSync('git', ['config', 'user.email', 'actions@github.com']);
  execFileSync('git', ['commit', '-m', 'renderkit: jobs static indexes (queue/progress/done/failed)']);
  execFileSync('git', ['push']);
  console.log('committed — Pages will redeploy with fresh job indexes');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'committed=true\n');
}

try { main(); } catch (e) { console.error(e && e.message ? e.message : e); process.exit(1); }
