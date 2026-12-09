#!/usr/bin/env node
'use strict';

/**
 * finalize.js — runs after the render matrix.
 *  - job produced an artifact  -> queue/<id>.json  => done/<id>.json  (with status)
 *  - job failed (no artifact)  -> attempts+1; >= 2 attempts => failed/<id>.json,
 *                                 otherwise stays in queue/ for the next sweep
 *  - deletes done/ and failed/ entries older than 30 days
 * Uses the Contents API with the workflow's GITHUB_TOKEN (contents: write).
 */

const fs = require('fs');

const API = 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY;
const RUN_ID = process.env.RUN_ID;
const TOKEN = process.env.GH_TOKEN;
const MAX_ATTEMPTS = 2;
const RETENTION_DAYS = 30;

if (!REPO || !RUN_ID || !TOKEN) {
  console.error('[finalize] missing env (GH_TOKEN / GITHUB_REPOSITORY / RUN_ID)');
  process.exit(1);
}

const headers = {
  'Authorization': 'Bearer ' + TOKEN,
  'Accept': 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'renderkit-finalize'
};

async function gh(path, init = {}) {
  const res = await fetch(API + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  if (res.status === 409) throw Object.assign(new Error('conflict 409'), { conflict: true });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(path + ' -> HTTP ' + res.status + ' ' + body.slice(0, 200));
  }
  if (res.status === 204) return null;
  return res.json();
}

async function getContents(path) {
  try {
    const d = await gh('/repos/' + REPO + '/contents/' + encodeURIComponent(path).replace(/%2F/g, '/'));
    return { sha: d.sha, json: JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')) };
  } catch (e) {
    if (String(e.message).includes('HTTP 404')) return null;
    throw e;
  }
}

async function putContents(path, content, message, sha) {
  const body = { message, content: Buffer.from(JSON.stringify(content, null, 2)).toString('base64') };
  if (sha) body.sha = sha;
  return gh('/repos/' + REPO + '/contents/' + encodeURIComponent(path).replace(/%2F/g, '/'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function deleteContents(path, sha, message) {
  return gh('/repos/' + REPO + '/contents/' + encodeURIComponent(path).replace(/%2F/g, '/'), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha })
  });
}

async function withRetry(fn, label) {
  for (let i = 0; i < 3; i++) {
    try { return await fn(); }
    catch (e) {
      if (e.conflict && i < 2) {
        await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2500));
        continue;
      }
      console.error('[finalize] ' + label + ': ' + e.message);
      return null;
    }
  }
}

async function listArtifacts() {
  const all = [];
  for (let page = 1; page <= 3; page++) {
    const d = await gh('/repos/' + REPO + '/actions/runs/' + RUN_ID + '/artifacts?per_page=100&page=' + page);
    all.push(...(d.artifacts || []));
    if (!(d.artifacts || []).length || all.length >= d.total_count) break;
  }
  return all;
}

function epochFromId(id) {
  const m = /^rk-([a-z0-9]+)-/i.exec(String(id));
  if (!m) return null;
  const t = parseInt(m[1], 36);
  // sanity: must look like epoch MILLISECONDS (after 2001). Ids that don't
  // follow the rk-<epoch36>-<rand> convention are never auto-deleted.
  if (!isFinite(t) || t < 1e12) return null;
  return t;
}

async function cleanupOld(dir) {
  let entries;
  try {
    entries = await gh('/repos/' + REPO + '/contents/' + dir + '?per_page=100');
    if (!Array.isArray(entries)) return 0;
  } catch (e) { return 0; }
  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  let n = 0;
  for (const ent of entries) {
    if (!ent.name.endsWith('.json')) continue;
    const epoch = epochFromId(ent.name.replace(/\.json$/, ''));
    if (epoch === null || epoch >= cutoff) continue;
    await withRetry(() => deleteContents(dir + '/' + ent.name, ent.sha, 'renderkit: cleanup old ' + dir + '/' + ent.name), 'cleanup ' + ent.name);
    n++;
  }
  return n;
}

async function main() {
  const jobs = JSON.parse(process.env.MATRIX || '[]');
  if (!jobs.length) {
    console.log('[finalize] empty matrix, nothing to do');
    return;
  }
  const artifacts = await listArtifacts().catch((e) => { console.error('[finalize] artifacts list failed: ' + e.message); return []; });
  const artByName = new Map(artifacts.map((a) => [a.name, a]));
  const summary = ['### RenderKit sweep', '', '| job | status |', '|---|---|'];

  for (const j of jobs) {
    const id = j.id;
    const art = artByName.get('renderkit-' + id);
    const qpath = 'queue/' + id + '.json';
    const cur = await getContents(qpath);
    if (!cur) { console.log('[finalize] ' + id + ': queue file already gone, skip'); continue; }

    if (art && !art.expired) {
      const done = Object.assign({}, cur.json, {
        status: 'rendered',
        renderedAt: new Date().toISOString(),
        runId: Number(RUN_ID),
        artifact: { id: art.id, name: art.name, sizeBytes: art.size_in_bytes, url: art.archive_download_url }
      });
      const ok = await withRetry(async () => {
        await putContents('done/' + id + '.json', done, 'renderkit: done ' + id);
        await deleteContents(qpath, cur.sha, 'renderkit: dequeue ' + id);
      }, 'done ' + id);
      summary.push('| ' + id + ' | rendered (' + (art.size_in_bytes / 1048576).toFixed(1) + ' MB) |');
      console.log('[finalize] ' + id + ': rendered');
      if (!ok) summary.push('| ' + id + ' | rendered (bookkeeping partial — will re-finalize) |');
    } else {
      const attempts = (cur.json.attempts || 0) + 1;
      cur.json.attempts = attempts;
      cur.json.lastTriedAt = new Date().toISOString();
      if (attempts >= MAX_ATTEMPTS) {
        const failedJob = Object.assign({}, cur.json, { status: 'failed', failedAt: new Date().toISOString(), runId: Number(RUN_ID) });
        await withRetry(async () => {
          await putContents('failed/' + id + '.json', failedJob, 'renderkit: failed ' + id);
          await deleteContents(qpath, cur.sha, 'renderkit: dequeue failed ' + id);
        }, 'failed ' + id);
        summary.push('| ' + id + ' | FAILED (attempt ' + attempts + ') |');
        console.log('[finalize] ' + id + ': failed (moved to failed/)');
      } else {
        await withRetry(() => putContents(qpath, cur.json, 'renderkit: retry ' + id + ' (attempt ' + attempts + ')', cur.sha), 'retry ' + id);
        summary.push('| ' + id + ' | retry queued (attempt ' + attempts + ') |');
        console.log('[finalize] ' + id + ': retry pending');
      }
    }
  }

  const cleaned = (await cleanupOld('done')) + (await cleanupOld('failed'));
  if (cleaned) summary.push('', '_cleanup: removed ' + cleaned + ' file(s) older than ' + RETENTION_DAYS + ' days_');

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  }
}

main().catch((e) => { console.error('[finalize] fatal: ' + e.message); process.exit(1); });
