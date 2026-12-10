'use strict';

/**
 * publish.js — RenderKit v4: per-job GitHub Release upload, run INSIDE each
 * parallel render worker the moment the MP4 finishes.
 *
 * v3 bottleneck: all 10 renders finished, then finalize.js spent ~90s
 * sequentially downloading artifact zips and creating releases one by one.
 * v4: every worker publishes its own Release immediately when its file is
 * done — a 20-video batch saves ~90+ seconds, and `downloads` in
 * done/<id>.json is populated by the job that actually rendered it.
 *
 * Also does:
 *   - done/<id>.json with release URLs + heavy `html` stripped (keeps the
 *     main git history lean — clone stays fast after 1000+ scenes)
 *   - removes queue/<id>.json
 *   - final progress/<id>.json state (agents poll this)
 *   - optional completion webhook: job.webhook -> POST {id, status, mp4Url,
 *     thumbUrls, srtUrl, renderSeconds}
 *
 * Env: RK_PUBLISH_REPO, GITHUB_TOKEN, RK_RUN_ID (all provided by render.yml).
 * Every failure here is logged and swallowed — finalize.js still acts as the
 * safety net (artifact + old release path) if this step fails.
 */

const fs = require('fs');
const path = require('path');

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const RELEASE_MAX_BYTES = 1.5 * 1024 * 1024 * 1024;

const MEDIA_RE = /\.(mp4|webm|mov|gif|jpg|jpeg|png)$/i;
const STEM_RE = /\.(srt|vtt|wav)$/i;

function headers(token) {
  return {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'renderkit-publish'
  };
}

async function gh(token, p, init = {}, base) {
  const res = await fetch((base || API) + p, {
    ...init,
    headers: { ...headers(token), ...(init.headers || {}) }
  });
  if (res.status === 409) throw Object.assign(new Error('conflict 409'), { conflict: true });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(p + ' -> HTTP ' + res.status + ' ' + body.slice(0, 200));
  }
  if (res.status === 204) return null;
  return res.json();
}

async function withRetry(fn, label, log) {
  for (let i = 0; i < 3; i++) {
    try { return await fn(); }
    catch (e) {
      if (e.conflict && i < 2) {
        await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2500));
        continue;
      }
      log('publish: ' + label + ' failed: ' + e.message);
      return null;
    }
  }
}

async function getContents(token, repo, p) {
  try {
    const d = await gh(token, '/repos/' + repo + '/contents/' + encodeURIComponent(p).replace(/%2F/g, '/'));
    return { sha: d.sha, json: JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')) };
  } catch (e) {
    if (String(e.message).includes('HTTP 404')) return null;
    throw e;
  }
}

async function putContents(token, repo, p, content, message, sha) {
  const body = { message, content: Buffer.from(JSON.stringify(content, null, 2)).toString('base64') };
  if (sha) body.sha = sha;
  return gh(token, '/repos/' + repo + '/contents/' + encodeURIComponent(p).replace(/%2F/g, '/'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

async function deleteContents(token, repo, p, sha, message) {
  return gh(token, '/repos/' + repo + '/contents/' + encodeURIComponent(p).replace(/%2F/g, '/'), {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha })
  });
}

/** done/<id>.json payload: full metadata, heavy inline html stripped. */
function slimDone(job, extra) {
  const slim = JSON.parse(JSON.stringify(job));
  let htmlBytes = 0;
  if (typeof slim.html === 'string') {
    htmlBytes = Buffer.byteLength(slim.html);
    slim.html = undefined;
    slim.htmlOmitted = true;
    slim.htmlBytes = htmlBytes;
  }
  let out = JSON.stringify(slim);
  if (out.length > 150000) {
    if (slim.timeline) slim.timeline = { omitted: true, tracks: (job.timeline && job.timeline.tracks || []).length };
    if (slim.captions) slim.captions = String(slim.captions.length);
    out = JSON.stringify(slim);
  }
  return Object.assign(slim, extra);
}

async function createReleaseAndUpload({ token, repo, runId, job, outDir, log }) {
  const tag = 'rk-' + job.id;
  const notes = (job.notes || job.id).slice(0, 80);
  let rel;
  try {
    rel = await gh(token, '/repos/' + repo + '/releases/tags/' + tag);
  } catch (e) { /* 404 -> create below */ }
  if (!rel) {
    rel = await gh(token, '/repos/' + repo + '/releases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name: 'renderkit · ' + notes,
        body: '**RenderKit v4 render** — job `' + job.id + '`\n\n' +
          'Duration: ' + (job.duration || '?') + ' · ' + JSON.stringify(job.output || {}) + '\n' +
          'Public permanent download below — no token needed.\n',
        draft: false,
        prerelease: false
      })
    });
  }

  // upload local media (video first, then poster/thumbs, then stems) — skip logs/manifests
  const names = fs.readdirSync(outDir)
    .filter((f) => MEDIA_RE.test(f) || STEM_RE.test(f))
    .filter((f) => fs.statSync(path.join(outDir, f)).size > (/\.(srt|vtt)$/i.test(f) ? 40 : 1000))
    .filter((f) => fs.statSync(path.join(outDir, f)).size <= RELEASE_MAX_BYTES)
    .filter((f) => !/^(seg-|f0)/.test(f)) // skip intermediates
    .sort((a, b) => {
      const vid = (f) => (/\.(mp4|webm|mov|gif)$/i.test(f) ? 0 : /\.(srt|vtt|wav)$/i.test(f) ? 2 : 1);
      return vid(a) - vid(b);
    });

  const uploaded = [];
  const existing = new Map((rel.assets || []).map((a) => [a.name, a.id]));
  for (const f of names) {
    const p = path.join(outDir, f);
    const size = fs.statSync(p).size;
    if (existing.has(f)) {
      try { await gh(token, '/repos/' + repo + '/releases/assets/' + existing.get(f), { method: 'DELETE' }); } catch (e) {}
    }
    const body = fs.readFileSync(p);
    const asset = await gh(token, '/repos/' + repo + '/releases/' + rel.id + '/assets?name=' + encodeURIComponent(f), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
      body
    }, UPLOADS).catch((e) => { log('publish: asset upload failed (' + f + '): ' + e.message); return null; });
    if (asset) uploaded.push(asset.browser_download_url);
  }
  return { releaseUrl: rel.html_url, downloads: uploaded, tag };
}

async function postWebhook(url, payload, log) {
  if (!url || !/^https?:\/\//i.test(String(url))) return false;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000)
    });
    log('webhook: POST -> ' + res.status);
    return res.ok;
  } catch (e) {
    log('webhook: failed (best-effort): ' + e.message);
    return false;
  }
}

/**
 * publishJob — full v4 publish flow. Returns { releaseUrl, downloads, tag }
 * or null when it could not complete (finalize will fall back).
 */
async function publishJob({ job, outDir, result, log }) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.RK_PUBLISH_REPO;
  const runId = process.env.RK_RUN_ID;
  if (!token || !repo) { log('publish: RK_PUBLISH env not set — skipping (finalize will handle)'); return null; }

  let release = null;
  try {
    release = await createReleaseAndUpload({ token, repo, runId, job, outDir, log });
    log('publish: release ' + release.tag + ' — ' + release.downloads.length + ' public file(s): ' +
      release.downloads.slice(0, 3).join(' '));
  } catch (e) {
    log('publish: release creation failed — finalize fallback: ' + e.message);
    return null;
  }

  // done/<id>.json (html stripped, downloads populated — v3 bugfix)
  const done = slimDone(job, {
    status: 'rendered',
    renderedAt: new Date().toISOString(),
    runId: runId ? Number(runId) : undefined,
    release: { tag: release.tag, url: release.releaseUrl, downloads: release.downloads },
    downloads: release.downloads
  });
  const q = await getContents(token, repo, 'queue/' + job.id + '.json');
  const okDone = await withRetry(async () => {
    await putContents(token, repo, 'done/' + job.id + '.json', done, 'renderkit: done ' + job.id);
    if (q) await deleteContents(token, repo, 'queue/' + job.id + '.json', q.sha, 'renderkit: dequeue ' + job.id);
  }, 'done ' + job.id, log);

  // final progress state (agents poll this file for the download URL)
  const pp = await getContents(token, repo, 'progress/' + job.id + '.json');
  const finalState = Object.assign({}, (pp && pp.json) || {}, {
    stage: 'done', percent: 100, updatedAt: new Date().toISOString(),
    download: release.downloads[0],
    downloads: release.downloads,
    releaseUrl: release.releaseUrl
  });
  await withRetry(() => putContents(token, repo, 'progress/' + job.id + '.json', finalState, 'renderkit: progress done ' + job.id, pp && pp.sha), 'progress done ' + job.id, log);

  // completion webhook (Discord/Slack/n8n/own backend)
  if (job.webhook) {
    await postWebhook(job.webhook, {
      id: job.id, status: 'rendered',
      mp4Url: release.downloads[0] || null,
      thumbUrls: release.downloads.filter((u) => /\.(jpg|png)$/i.test(u)),
      srtUrl: release.downloads.find((u) => /\.srt$/i.test(u)) || null,
      releaseUrl: release.releaseUrl,
      renderSeconds: result && result.seconds
    }, log);
  }
  if (!okDone) log('publish: WARNING done/ bookkeeping incomplete — finalize may re-finalize');
  return release;
}

module.exports = { publishJob };
