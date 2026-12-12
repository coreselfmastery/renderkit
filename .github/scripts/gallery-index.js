#!/usr/bin/env node
/* RenderKit v11.1 — gallery releases-index generator.
 *
 * WHY: docs/gallery.js used to page the public REST API on every visit
 * (10+ unauthenticated calls). GitHub allows 60 unauthenticated requests
 * per hour per IP — a few gallery refreshes 403'd the whole IP and the
 * gallery showed NOTHING ("could not load releases: HTTP 403") even though
 * every render was safely published. This script regenerates a slim static
 * index (docs/releases-index.json) that the gallery loads straight from
 * Pages: zero API calls, zero rate limits, works for every anonymous
 * visitor. Runs in Actions with the repo's own GITHUB_TOKEN (1000 req/hr).
 *
 * Shape: { generatedAt, count, releases: [ { tag_name, name, published_at,
 * created_at, html_url, draft, prerelease, assets: [{ name, size,
 * browser_download_url }] } ] } — exactly the fields the gallery reads, in
 * the exact slimRelease() shape of gallery.js, so the static path and the
 * API path are interchangeable.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = process.env.GITHUB_REPOSITORY;
if (!REPO) { console.error('GITHUB_REPOSITORY not set'); process.exit(1); }
const DOCS = path.join(process.cwd(), 'docs', 'releases-index.json');
const MAX_PAGES = 20; // 20 x 100 = 2000 releases cap

function gh(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', endpoint], {
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8'
  }));
}

function slim(r) {
  return {
    tag_name: r.tag_name,
    name: r.name,
    published_at: r.published_at,
    created_at: r.created_at,
    html_url: r.html_url,
    draft: !!r.draft,
    prerelease: !!r.prerelease,
    assets: (r.assets || []).map((a) => ({
      name: a.name,
      size: a.size,
      browser_download_url: a.browser_download_url
    }))
  };
}

function main() {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const d = gh('/repos/' + REPO + '/releases?per_page=100&page=' + page);
    if (!Array.isArray(d) || !d.length) break;
    all.push(...d);
    if (d.length < 100) break;
  }
  const releases = all
    .filter((r) => /^rk-/i.test(r.tag_name || '') && !/^rk-farm-cache$/i.test(r.tag_name || '') && !(r.draft || r.prerelease))
    .map(slim);
  if (!releases.length) { console.log('no rk-* releases found — nothing to write'); return; }

  // Commit only when the release data actually changed (generatedAt alone
  // must never trigger a commit — that would loop Pages deploys forever).
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(DOCS, 'utf8') || 'null'); } catch (e) {}
  if (prev && Array.isArray(prev.releases) &&
      JSON.stringify(prev.releases) === JSON.stringify(releases)) {
    console.log('index unchanged — ' + releases.length + ' releases, nothing to commit');
    return;
  }

  const idx = { generatedAt: new Date().toISOString(), count: releases.length, releases };
  fs.mkdirSync(path.dirname(DOCS), { recursive: true });
  fs.writeFileSync(DOCS, JSON.stringify(idx, null, 2) + '\n');
  console.log('written docs/releases-index.json — ' + releases.length + ' releases, ' +
    releases.reduce((s, r) => s + r.assets.length, 0) + ' assets');

  execFileSync('git', ['config', 'user.name', 'renderkit-farm']);
  execFileSync('git', ['config', 'user.email', 'actions@github.com']);
  execFileSync('git', ['add', 'docs/releases-index.json']);
  execFileSync('git', ['commit', '-m', 'renderkit: gallery releases-index.json (' + releases.length + ' releases)']);
  pushWithRetry();
  console.log('committed — Pages will redeploy with the fresh index');
  // Signal the workflow step (GITHUB_TOKEN pushes never trigger on:push
  // workflows, so the workflow dispatches the Pages deploy itself).
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'committed=true\n');
  }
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
