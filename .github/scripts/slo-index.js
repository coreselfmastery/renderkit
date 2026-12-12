#!/usr/bin/env node
'use strict';

/**
 * slo-index.js — RenderKit F9: SLO metrics index generator.
 *
 * Builds the static docs/slo-index.json that the zero-dep docs/slo.html
 * dashboard renders straight from Pages (zero API calls for visitors).
 *
 * Data path (adaptive — reads the ACTUAL index shape, never re-fetches what it
 * already has):
 *   - docs/done-index.json {generatedAt, count, files:[{name, sha, meta}]} via
 *     the Contents API in repo mode; `--local docs/done-index.json` reads it
 *     from disk (offline runs), with an automatic local fallback in repo mode.
 *   - SHAPE SURPRISE: the sha-cached metas are heterogeneous — only ~10/175
 *     embed renderSec/realtimeX; durationSec is NEVER in the index and
 *     `duration` is the raw job-spec value (16, 0.5, "1:30", "2m"), parsed
 *     with finalize.js's parseDurNum.
 *   - entries missing timing consult done/<id>.json: the local checkout's copy
 *     first (done/ is committed to the repo), the Contents API as fallback in
 *     repo mode; missing/404 tolerated — sparse buckets beat no buckets.
 *   - docs/failed-index.json (same {count} shape, same dir) for the done-rate.
 *
 * Buckets by durationSec: [0,15) [15,60) [60,180) [180,600) [600+); per bucket
 * count, p50/p95 renderSec, p50 realtimeX, mean capture (phaseSec) if present.
 * Output {generatedAt, buckets, summary, slowest} -> docs/slo-index.json,
 * committed with the IDENTICAL pushWithRetry rebase-retry as gallery-index.js
 * (v12.7: bare pushes lost the race with the render bots twice) and only when
 * the data changed (a generatedAt-only commit would loop Pages).
 *
 * Zero deps (Node >= 18 global fetch). Env: GITHUB_TOKEN or GH_TOKEN (repo
 * mode), RK_REPO / GITHUB_REPOSITORY (default coreselfmastery/renderkit).
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const localIdx = argv.indexOf('--local');
const LOCAL = localIdx !== -1;
const LOCAL_PATH = argv[localIdx + 1] || 'docs/done-index.json';
const REPO = process.env.RK_REPO || process.env.GITHUB_REPOSITORY || 'coreselfmastery/renderkit';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const OUT = path.join(process.cwd(), 'docs', 'slo-index.json');
const MAX_API_FETCH = 300; // per-run cap on per-job done/<id>.json API fetches

const BUCKETS = [
  { label: '0-14s', lo: 0, hi: 15 }, { label: '15-59s', lo: 15, hi: 60 },
  { label: '60-179s', lo: 60, hi: 180 }, { label: '180-599s', lo: 180, hi: 600 },
  { label: '600s+', lo: 600, hi: Infinity }
];

function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; }

/* finalize.js v12.6: "1:30" / "90" / "2m" / 16 / 0.5 — all OK */
function parseDurNum(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v !== 'string') return 0;
  const s = v.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
  const m = s.match(/^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+(?:\.\d+)?)s)?$/);
  if (m) return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
  const mm = s.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (mm) return Number(mm[1]) * 60 + parseFloat(mm[2]);
  return 0;
}

async function apiContents(p) {
  const res = await fetch('https://api.github.com/repos/' + REPO + '/contents/' + encodeURIComponent(p).replace(/%2F/g, '/'), {
    headers: {
      'Authorization': 'Bearer ' + TOKEN, 'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'renderkit-slo'
    }
  });
  if (!res.ok) throw new Error(p + ' -> HTTP ' + res.status);
  const d = await res.json();
  return JSON.parse(Buffer.from(d.content, 'base64').toString('utf8'));
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

async function loadDoneIndex() {
  if (LOCAL) return { index: readJson(LOCAL_PATH), src: LOCAL_PATH };
  if (TOKEN) {
    try { return { index: await apiContents('docs/done-index.json'), src: 'the API' }; }
    catch (e) { console.log('[slo] API read of docs/done-index.json failed (' + e.message + ')'); }
  }
  if (fs.existsSync('docs/done-index.json')) {
    console.log('[slo] falling back to the local checkout docs/done-index.json');
    return { index: readJson('docs/done-index.json'), src: 'docs/done-index.json (local)' };
  }
  throw new Error('cannot read docs/done-index.json (no API access, no local file)');
}

/* failed-index count — same dir as the done-index source */
async function failedCount() {
  const p = LOCAL ? path.join(path.dirname(LOCAL_PATH), 'failed-index.json') : 'docs/failed-index.json';
  if (fs.existsSync(p)) { try { return readJson(p).count || 0; } catch (e) { return null; } }
  if (!LOCAL && TOKEN) { try { return (await apiContents('docs/failed-index.json')).count || 0; } catch (e) { return null; } }
  return null;
}

let apiFetches = 0;
async function jobDetail(id) {
  const local = path.join(process.cwd(), 'done', id + '.json'); // done/ is committed to the repo
  if (fs.existsSync(local)) { try { return readJson(local); } catch (e) { return null; } }
  if (LOCAL || !TOKEN || apiFetches >= MAX_API_FETCH) return null;
  apiFetches++;
  return apiContents('done/' + id + '.json').catch(() => null);
}

/* one timing record per done job — index meta first, done/<id>.json fallback */
async function timing(entry) {
  const m = (entry && entry.meta) || {};
  const id = m.id || entry.name;
  let renderSec = num(m.renderSec), realtimeX = num(m.realtimeX), durationSec = num(m.durationSec), phaseSec = num(m.phaseSec);
  let renderedAt = m.renderedAt || null;
  if (durationSec == null && m.duration != null) durationSec = parseDurNum(m.duration) || null;
  if (renderSec == null || realtimeX == null || durationSec == null || phaseSec == null) {
    const j = await jobDetail(id);
    if (j) {
      if (renderSec == null) renderSec = num(j.renderSec);
      if (realtimeX == null) realtimeX = num(j.realtimeX);
      if (phaseSec == null) phaseSec = num(j.phaseSec);
      if (durationSec == null) durationSec = num(j.durationSec) || (j.duration != null ? parseDurNum(j.duration) || null : null);
      if (!renderedAt) renderedAt = j.renderedAt || null;
    }
  }
  if (realtimeX == null && renderSec && durationSec) realtimeX = Number((durationSec / renderSec).toFixed(2));
  return { id, renderedAt, durationSec, renderSec, realtimeX, phaseSec };
}

function pct(sorted, p) { // nearest-rank percentile over an ASC-sorted array
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function mean(a) { return a.length ? Number((a.reduce((s, v) => s + v, 0) / a.length).toFixed(2)) : null; }

async function main() {
  const { index, src } = await loadDoneIndex();
  const files = (index && Array.isArray(index.files)) ? index.files : [];
  if (!files.length) { console.log('[slo] done-index is empty — nothing to compute'); return; }
  console.log('[slo] ' + files.length + ' done job(s) from ' + src);

  const jobs = [];
  for (const f of files) jobs.push(await timing(f));
  const fc = await failedCount();

  const buckets = BUCKETS.map((b) => {
    const inB = jobs.filter((j) => j.durationSec != null && j.durationSec >= b.lo && j.durationSec < b.hi);
    const rs = inB.map((j) => j.renderSec).filter((v) => v != null).sort((a, c) => a - c);
    const rx = inB.map((j) => j.realtimeX).filter((v) => v != null).sort((a, c) => a - c);
    const cap = inB.map((j) => j.phaseSec).filter((v) => v != null);
    return {
      label: b.label, from: b.lo, to: isFinite(b.hi) ? b.hi : null, count: inB.length, timedCount: rs.length,
      p50RenderSec: pct(rs, 50), p95RenderSec: pct(rs, 95), p50RealtimeX: pct(rx, 50), meanCaptureSec: mean(cap)
    };
  });

  const wall = jobs.map((j) => j.renderSec).filter((v) => v != null).sort((a, c) => a - c);
  const summary = {
    done: files.length, failed: fc,
    doneRate: fc != null ? Number((files.length / (files.length + fc)).toFixed(4)) : null,
    p50WallSec: pct(wall, 50), p95WallSec: pct(wall, 95),
    jobsWithWall: wall.length, jobsWithDuration: jobs.filter((j) => j.durationSec != null).length
  };
  const slowest = jobs.filter((j) => j.renderSec != null)
    .sort((a, b) => b.renderSec - a.renderSec).slice(0, 5)
    .map((j) => ({ id: j.id, renderedAt: j.renderedAt, durationSec: j.durationSec, renderSec: j.renderSec, realtimeX: j.realtimeX }));
  if (apiFetches) console.log('[slo] ' + apiFetches + ' per-job fetch(es) from the API (rest resolved locally)');

  /* commit only when the data changed — a generatedAt-only commit would loop Pages */
  const out = { generatedAt: new Date().toISOString(), buckets, summary, slowest };
  const dataKey = JSON.stringify({ buckets, summary, slowest });
  let prev = null;
  try { prev = readJson(OUT); } catch (e) {}
  if (prev && JSON.stringify({ buckets: prev.buckets, summary: prev.summary, slowest: prev.slowest }) === dataKey) {
    console.log('[slo] slo-index unchanged (' + files.length + ' jobs) — nothing to commit');
    return;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log('[slo] written ' + OUT + ' — ' + buckets.map((b) => b.label + ':' + b.count).join(' '));
  if (LOCAL) { console.log('[slo] local mode — file written, not committed'); return; }

  execFileSync('git', ['config', 'user.name', 'renderkit-farm']);
  execFileSync('git', ['config', 'user.email', 'actions@github.com']);
  execFileSync('git', ['add', 'docs/slo-index.json']);
  execFileSync('git', ['commit', '-m', 'renderkit: slo-index.json (' + files.length + ' done jobs)']);
  pushWithRetry();
  console.log('[slo] committed — Pages will redeploy with the fresh index');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'committed=true\n');
}

/* v12.7: push with rebase-retry — IDENTICAL to gallery-index.js (bare git push
 * lost the race with the render bots' commits twice in one day). */
function pushWithRetry(tries = 5) {
  for (let i = 0; i < tries; i++) {
    try {
      execFileSync('git', ['push', '-q']);
      return true;
    } catch (e) {
      try {
        execFileSync('git', ['pull', '--rebase', '-q', 'origin', 'main']);
      } catch (re) {
        // v13 (C13): rebase CONFLICT with the render bots — abort + reset,
        // signal regenerate (idempotent) instead of dying mid-rebase
        try { execFileSync('git', ['rebase', '--abort']); } catch (e2) {}
        try { execFileSync('git', ['reset', '--hard', 'origin/main', '-q']); } catch (e2) {}
        console.log('push race escalated to a rebase conflict — aborted; regenerating');
        return false;
      }
      console.log('push race (attempt ' + (i + 1) + ') — pulled --rebase, retrying');
    }
  }
  return false;
}

main().catch((e) => { console.error('[slo] fatal: ' + (e && e.message ? e.message : e)); process.exit(1); });
