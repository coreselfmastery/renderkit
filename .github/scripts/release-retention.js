#!/usr/bin/env node
'use strict';

/**
 * release-retention.js — RenderKit C12: bounded GitHub Release retention.
 *
 * WHY: every render publishes a Release (rk-*) whose media assets are stored
 * against the repo forever — 180 releases already hold ~4.8 GB of assets and
 * nothing ever ages them out. Policy (a release is DELETED only when ALL hold):
 *   1. published_at older than RELEASE_TTL_DAYS (default 90), AND
 *   2. outside the newest KEEP_MIN (default 50) releases, AND
 *   3. tag NOT referenced by done/ or done-archive.json — a job record there
 *      owns its public download URL; deleting that release would 404 the docs.
 *
 * BEFORE any delete, the metadata {tag, name, publishedAt, assets, archivedAt}
 * is appended to docs/releases-archive.json (bounded at 3000 entries, oldest
 * trimmed) via the Contents API. If that archive PUT fails, NOTHING is deleted
 * — the archive is the contract that makes deletion reversible-by-record.
 * The git tag ref is then deleted best-effort (a release DELETE never touches
 * the tag itself, and accumulated tags would pollute /tags forever).
 *
 * DRY_RUN=1 reports only. Idempotent: re-runs skip already-deleted releases
 * and dedupe archive entries by tag. The archive PUT never rewrites content
 * for unchanged tags, so reruns are read-mostly.
 *
 * Zero deps (Node >= 18 global fetch). Env:
 *   GITHUB_TOKEN     required — token with contents write (releases + refs)
 *   RK_REPO          default coreselfmastery/renderkit
 *   RELEASE_TTL_DAYS default 90   KEEP_MIN default 50   DRY_RUN=1 report only
 */

const API = 'https://api.github.com';
const REPO = process.env.RK_REPO || 'coreselfmastery/renderkit';
const TOKEN = process.env.GITHUB_TOKEN;
const TTL_DAYS = Number(process.env.RELEASE_TTL_DAYS) > 0 ? Number(process.env.RELEASE_TTL_DAYS) : 90;
const KEEP_MIN = Number(process.env.KEEP_MIN) > 0 ? Number(process.env.KEEP_MIN) : 50;
const DRY_RUN = process.env.DRY_RUN === '1';
const TAG_RE = /^rk-[A-Za-z0-9._-]+$/;
const ARCHIVE_PATH = 'docs/releases-archive.json';
const ARCHIVE_MAX = 3000;
const MAX_PAGES = 20; // 20 x 100 = 2000 releases cap (same ceiling as gallery-index.js)
/* rk-farm-cache is the GPU-farm cache marker, not a render — gallery-index.js
 * excludes it from the public index; retention must not delete it either. */
const SKIP_TAGS = new Set(['rk-farm-cache']);

if (!TOKEN) {
  console.error('[retention] GITHUB_TOKEN not set — aborting (nothing was deleted)');
  process.exit(1);
}

const headers = {
  'Authorization': 'Bearer ' + TOKEN,
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'renderkit-retention'
};

async function gh(path, init = {}) {
  const res = await fetch(API + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(path + ' -> HTTP ' + res.status + ' ' + body.slice(0, 200));
  }
  if (res.status === 204) return null;
  return res.json();
}

/* list ALL releases — the /releases endpoint DOES paginate with ?page= */
async function listReleases() {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const d = await gh('/repos/' + REPO + '/releases?per_page=100&page=' + page);
    if (!Array.isArray(d) || !d.length) break;
    all.push(...d);
    if (d.length < 100) break;
  }
  return all;
}

async function getContents(p) {
  try {
    const d = await gh('/repos/' + REPO + '/contents/' + encodeURIComponent(p).replace(/%2F/g, '/'));
    return { sha: d.sha, json: JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')) };
  } catch (e) {
    if (String(e.message).includes('HTTP 404')) return null;
    throw e;
  }
}

async function putContents(p, content, message, sha) {
  const body = { message, content: Buffer.from(JSON.stringify(content, null, 2)).toString('base64') };
  if (sha) body.sha = sha;
  return gh('/repos/' + REPO + '/contents/' + encodeURIComponent(p).replace(/%2F/g, '/'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

/* done/ listing — the contents API IGNORES ?page= (returns the same first page
 * every time, jobs-index.js v12.6 note), so dedup by name and stop on repeat. */
async function listDirFiles(dir) {
  const seen = new Set();
  const all = [];
  for (let page = 1; page <= 5; page++) {
    let files;
    try { files = await gh('/repos/' + REPO + '/contents/' + dir + '?per_page=100&page=' + page); }
    catch (e) { break; } // missing dir (404) or transient error — protect nothing extra
    if (!Array.isArray(files) || !files.length) break;
    let fresh = 0;
    for (const f of files) {
      if (f && f.name && f.name.endsWith('.json') && !seen.has(f.name)) { seen.add(f.name); all.push(f); fresh++; }
    }
    if (fresh === 0 || files.length < 100) break;
  }
  return all;
}

/* Tags still owned by a live job record: done/<id>.json (+ the 30d-cleanup
 * archive done-archive.json). Their public downloads must never 404. */
async function protectedTags() {
  const tags = new Set();
  for (const f of await listDirFiles('done')) tags.add('rk-' + f.name.replace(/\.json$/, ''));
  const arch = await getContents('done-archive.json'); // tolerate 404 (null)
  const jobs = (arch && Array.isArray(arch.json.jobs)) ? arch.json.jobs : [];
  for (const j of jobs) {
    if (j && j.name) tags.add('rk-' + String(j.name).replace(/\.json$/, ''));
    const t = j && j.job && j.job.release && j.job.release.tag;
    if (t) tags.add(t);
  }
  return tags;
}

function relDate(r) { return Date.parse(r.published_at || r.created_at || 0) || 0; }

async function main() {
  const t0 = Date.now();
  const releases = await listReleases();
  const rk = releases.filter((r) => TAG_RE.test(r.tag_name || '') && !SKIP_TAGS.has(r.tag_name));
  console.log('[retention] repo ' + REPO + ': ' + releases.length + ' release(s), ' + rk.length + ' matching ' + TAG_RE);
  if (!rk.length) { console.log('[retention] nothing matching — done'); return; }

  const protectedSet = await protectedTags();
  console.log('[retention] ' + protectedSet.size + ' protected tag(s) from done/ + done-archive.json');

  const cutoff = t0 - TTL_DAYS * 86400000;
  const sorted = rk.slice().sort((a, b) => relDate(b) - relDate(a)); // newest first
  const toDelete = [];
  let keptNewest = 0, keptTtl = 0, keptProtected = 0;
  sorted.forEach((r, i) => {
    if (i < KEEP_MIN) { keptNewest++; return; }         // newest KEEP_MIN always kept
    if (protectedSet.has(r.tag_name)) { keptProtected++; return; } // never delete job-backed tags
    if (relDate(r) >= cutoff) { keptTtl++; return; }    // fresh enough
    toDelete.push(r);
  });

  /* dedupe against what a previous run already archived */
  const prevArchive = await getContents(ARCHIVE_PATH);
  const archivedTags = new Set(((prevArchive && prevArchive.json && prevArchive.json.releases) || []).map((e) => e && e.tag));
  const batch = toDelete
    .filter((r) => !archivedTags.has(r.tag_name))
    .map((r) => ({
      tag: r.tag_name,
      name: r.name,
      publishedAt: r.published_at || r.created_at || null,
      assets: (r.assets || []).map((a) => ({ name: a.name, size: a.size })),
      archivedAt: new Date().toISOString()
    }));

  /* ---- archive BEFORE deleting; a failed PUT aborts every delete ---- */
  if (batch.length && !DRY_RUN) {
    const list = ((prevArchive && prevArchive.json && prevArchive.json.releases) || []).concat(batch);
    while (list.length > ARCHIVE_MAX) list.shift(); // oldest trimmed — array is chronological
    await putContents(ARCHIVE_PATH,
      { generatedAt: new Date().toISOString(), count: list.length, releases: list },
      'renderkit: archive ' + batch.length + ' release(s) before retention delete',
      prevArchive && prevArchive.sha);
    console.log('[retention] archived ' + batch.length + ' entr(y/ies) into ' + ARCHIVE_PATH);
  }

  let deleted = 0, freed = 0;
  const failed = [];
  for (const r of toDelete) {
    const bytes = (r.assets || []).reduce((s, a) => s + (a.size || 0), 0);
    if (DRY_RUN) { console.log('[retention] DRY_RUN would delete ' + r.tag_name + ' (' + (bytes / 1048576).toFixed(1) + ' MB)'); continue; }
    try {
      await gh('/repos/' + REPO + '/releases/' + r.id, { method: 'DELETE' });
    } catch (e) { failed.push(r.tag_name + ': ' + e.message); continue; }
    deleted++; freed += bytes;
    console.log('[retention] deleted ' + r.tag_name + ' (' + (bytes / 1048576).toFixed(1) + ' MB, ' + (r.assets || []).length + ' asset(s))');
    try { await gh('/repos/' + REPO + '/git/refs/tags/' + encodeURIComponent(r.tag_name), { method: 'DELETE' }); }
    catch (e) { console.log('[retention] tag ref ' + r.tag_name + ' kept (best-effort failed: ' + String(e.message).slice(0, 120) + ')'); }
  }

  const wouldFree = toDelete.reduce((s, r) => s + (r.assets || []).reduce((x, a) => x + (a.size || 0), 0), 0);
  const rows = [
    ['total releases', releases.length],
    ['rk-* matching', rk.length],
    ['kept (newest ' + KEEP_MIN + ')', keptNewest],
    ['kept (within ' + TTL_DAYS + 'd)', keptTtl],
    ['kept (job-protected)', keptProtected],
    [DRY_RUN ? 'WOULD delete' : 'deleted', DRY_RUN ? toDelete.length : deleted],
    ['archived (new entries)', batch.length],
    [DRY_RUN ? 'would free (est.)' : 'storage freed (est.)', ((DRY_RUN ? wouldFree : freed) / 1048576).toFixed(1) + ' MB']
  ];
  const w = Math.max(...rows.map((x) => x[0].length));
  console.log('\n' + rows.map((x) => '  ' + x[0].padEnd(w) + '  ' + x[1]).join('\n'));
  if (DRY_RUN) console.log('\n[retention] DRY_RUN=1 — report only, nothing was deleted');
  if (failed.length) { console.error('[retention] ' + failed.length + ' delete(s) failed:'); for (const f of failed) console.error('  - ' + f); }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = ['### Release retention', '', '| metric | value |', '|---|---|']
      .concat(rows.map((x) => '| ' + x[0] + ' | ' + x[1] + ' |'));
    if (DRY_RUN) md.push('', '_DRY_RUN=1 — report only_');
    require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join('\n') + '\n');
  }
}

main().catch((e) => { console.error('[retention] fatal: ' + e.message); process.exit(1); });
