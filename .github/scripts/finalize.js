#!/usr/bin/env node
'use strict';

/**
 * finalize.js — runs after the render matrix (v4).
 *  - v4: jobs that already published their own Release inside the worker
 *    (done/<id>.json exists with release info) are SKIPPED — this step only
 *    acts as the safety net + cleanup. No more ~90s of sequential release
 *    creation at the end of every sweep.
 *  - job produced media but runner publish failed -> PUBLIC RELEASE from the
 *    uploaded artifact (the old v3 path, kept as fallback):
 *        https://github.com/<owner>/<repo>/releases/download/rk-<id>/<id>.mp4
 *    done/<id>.json records the URLs (with heavy `html` stripped — v4 keeps
 *    the git history lean).
 *  - job failed (no artifact)  -> attempts+1; >= 2 attempts => failed/<id>.json
 *  - cleanup: done/ failed/ progress/ entries older than 30 days
 * Uses the workflow GITHUB_TOKEN (contents: write).
 */

const fs = require('fs');

const API = 'https://api.github.com';
const UPLOADS = 'https://uploads.github.com';
const REPO = process.env.GITHUB_REPOSITORY;
const RUN_ID = process.env.RUN_ID;
const TOKEN = process.env.GH_TOKEN;
const MAX_ATTEMPTS = 2;
const RETENTION_DAYS = 30;
const RELEASE_MAX_BYTES = 1.5 * 1024 * 1024 * 1024; // keep clear of the 2GB asset cap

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

async function gh(path, init = {}, base) {
  const res = await fetch((base || API) + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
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

/* v11 (M26): a retry committed with GITHUB_TOKEN can NEVER trigger the render
 * workflow (GitHub never fires push events for GITHUB_TOKEN pushes) — v10's
 * auto-retry was an unreachable dead letter. When a PAT is available
 * (RK_DISPATCH_TOKEN / RK_PAT), re-dispatch the job immediately instead of
 * waiting for the 30-minute cron sweep. */
async function dispatchRetry(id) {
  const pat = process.env.RK_DISPATCH_TOKEN || process.env.RK_PAT || '';
  if (!pat) {
    console.log('[finalize] note: no RK_DISPATCH_TOKEN — retry waits for the cron sweep');
    return;
  }
  try {
    const res = await fetch('https://api.github.com/repos/' + REPO + '/dispatches', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + pat,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'renderkit-finalize'
      },
      body: JSON.stringify({ event_type: 'renderkit-render', client_payload: { job_id: id } })
    });
    if (res.status === 204 || res.ok) console.log('[finalize] re-dispatched ' + id + ' via repository_dispatch');
    else console.error('[finalize] re-dispatch for ' + id + ' failed: HTTP ' + res.status);
  } catch (e) {
    console.error('[finalize] re-dispatch for ' + id + ' failed: ' + e.message);
  }
}

/** v4: strip heavy inline html (and, if still huge, timeline) from done payloads. */
function slimDone(job, extra) {
  const slim = JSON.parse(JSON.stringify(job));
  if (typeof slim.html === 'string') {
    slim.htmlBytes = Buffer.byteLength(slim.html);
    slim.htmlOmitted = true;
    delete slim.html;
  }
  if (JSON.stringify(slim).length > 150000) {
    if (slim.timeline) slim.timeline = { omitted: true, tracks: (job.timeline && job.timeline.tracks || []).length };
    if (Array.isArray(slim.captions) && slim.captions.length > 200) slim.captions = slim.captions.length;
  }
  return Object.assign(slim, extra);
}

/* ---------------- releases (public tokenless downloads) ---------------- */
async function listArtifacts() {
  const all = [];
  for (let page = 1; page <= 3; page++) {
    const d = await gh('/repos/' + REPO + '/actions/runs/' + RUN_ID + '/artifacts?per_page=100&page=' + page);
    all.push(...(d.artifacts || []));
    if (!(d.artifacts || []).length || all.length >= d.total_count) break;
  }
  return all;
}

async function createRelease(job, art) {
  // fallback path: create the release and pull the media OUT of the
  // just-uploaded artifact zip via the archive endpoint.
  const tag = 'rk-' + job.id;
  const notes = (job.notes || job.id).slice(0, 80);
  let rel;
  try {
    rel = await gh('/repos/' + REPO + '/releases/tags/' + tag);
  } catch (e) { /* 404 = create */ }
  if (!rel) {
    rel = await gh('/repos/' + REPO + '/releases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name: 'renderkit · ' + notes,
        body: '**RenderKit v4 render** — job `' + job.id + '`\n\n' +
          'Duration: ' + (job.duration || '?') + ' · ' + JSON.stringify(job.output || {}) + '\n' +
          'Public permanent download below — no token needed.\n' +
          (job.script ? '\nScript:\n```\n' + String(job.script).slice(0, 4000) + '\n```' : ''),
        draft: false,
        prerelease: false
      })
    });
  }
  // v13 (F2): PARALLEL ranged download. The single-stream fetch took 8.1 min
  // for a 1.3 GB artifact; 8 concurrent Range parts cut it to ~2 min (blob
  // storage behind the redirect serves ranges). Falls back to the single
  // stream on any failure (small artifacts, no ranges, proxy interference).
  const zipUrl = art.archive_download_url;
  const tmpZip = '/tmp/' + tag + '.zip';
  const tmpParts = '/tmp/' + tag + '.parts';
  fs.rmSync(tmpParts, { recursive: true, force: true });
  try {
    const probe = await fetch(zipUrl, { headers: Object.assign({}, headers, { Range: 'bytes=0-1' }) });
    if (!probe.ok && probe.status !== 206) throw new Error('probe HTTP ' + probe.status);
    const contentRange = probe.headers.get('content-range') || '';
    const size = contentRange ? Number(contentRange.split('/')[1]) : 0;
    if (!probe.ok || probe.status !== 206 || !size || size < 16 * 1024 * 1024) throw new Error('ranged download unavailable (status ' + probe.status + ', size ' + size + ')');
    const STREAMS = 8;
    const part = Math.ceil(size / STREAMS);
    fs.mkdirSync(tmpParts, { recursive: true });
    await Promise.all(Array.from({ length: STREAMS }, async (_, i) => {
      const from = i * part;
      const to = Math.min(size - 1, from + part - 1);
      if (from > to) return;
      const r = await fetch(zipUrl, { headers: Object.assign({}, headers, { Range: 'bytes=' + from + '-' + to }) });
      if (!r.ok && r.status !== 206) throw new Error('part ' + i + ' HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length !== to - from + 1) throw new Error('part ' + i + ' short read: ' + buf.length + ' != ' + (to - from + 1));
      fs.writeFileSync(tmpParts + '/p' + i, buf);
    }));
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpZip);
      out.on('error', reject);
      out.on('finish', resolve);
      let i = 0;
      const writeNext = () => {
        if (i >= STREAMS) return out.end();
        fs.createReadStream(tmpParts + '/p' + (i++)).on('error', reject).on('end', writeNext).pipe(out, { end: false });
      };
      writeNext();
    });
    console.log('[finalize] artifact downloaded in ' + STREAMS + ' parallel parts (' + (size / 1048576).toFixed(0) + ' MB)');
  } catch (e) {
    console.log('[finalize] parallel download unavailable (' + String(e.message || e).slice(0, 120) + ') — single stream');
    const res = await fetch(zipUrl, { headers });
    if (!res.ok) throw new Error('artifact download HTTP ' + res.status);
    fs.writeFileSync(tmpZip, Buffer.from(await res.arrayBuffer()));
  } finally {
    fs.rmSync(tmpParts, { recursive: true, force: true });
  }
  const outDir = '/tmp/' + tag;
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const { spawnSync } = require('child_process');
  const uz = spawnSync('unzip', ['-o', tmpZip, '-d', outDir], { encoding: 'utf8' });
  if (uz.error || uz.status !== 0) throw new Error('unzip failed: ' + String(uz.stderr || uz.error || '').slice(0, 200));
  // upload media files (video first, then poster/thumbs) — skip logs/manifests
  const files = fs.readdirSync(outDir)
    .filter((f) => /\.(mp4|webm|mov|gif|jpg|jpeg|png|srt|vtt|wav)$/i.test(f) && fs.statSync(outDir + '/' + f).size > (/\.(srt|vtt)$/i.test(f) ? 40 : 1000))
    .filter((f) => fs.statSync(outDir + '/' + f).size <= RELEASE_MAX_BYTES)
    .filter((f) => !/^(seg-|f0)/.test(f))
    .sort((a, b) => (b.match(/\.(mp4|webm|mov|gif)$/) ? 1 : 0) - (a.match(/\.(mp4|webm|mov|gif)$/) ? 1 : 0));
  const uploaded = [];
  for (const f of files) {
    const size = fs.statSync(outDir + '/' + f).size;
    // Always send a Buffer body: stream bodies require duplex:'half' in
    // Node>=18 fetch and uploads.github.com rejects chunked transfer-encoding
    // anyway (it demands a Content-Length).
    const body = fs.readFileSync(outDir + '/' + f);
    const asset = await gh('/repos/' + REPO + '/releases/' + rel.id + '/assets?name=' + encodeURIComponent(f), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
      body
    }, UPLOADS).catch((e) => { console.error('[finalize] asset upload failed (' + f + '): ' + e.message); return null; });
    if (asset) uploaded.push(asset.browser_download_url);
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(tmpZip, { force: true });
  return { releaseUrl: rel.html_url, downloads: uploaded, tag };
}

function epochFromId(id) {
  const m = /^rk-([a-z0-9]+)-/i.exec(String(id));
  if (!m) return null;
  const t = parseInt(m[1], 36);
  if (!isFinite(t) || t < 1e12) return null;
  return t;
}

/* v11 (M37): queue/ orphans — done/failed jobs leaked back into queue/ (stale
 * dequeues raced SHAs) and gw-* / plain ids never aged out. A queue entry whose
 * done/ or failed/ counterpart exists (or that exhausted its attempts) is a
 * dead letter and is removed. */
async function cleanupQueueOrphans() {
  let entries;
  try {
    entries = await gh('/repos/' + REPO + '/contents/queue?per_page=100');
    if (!Array.isArray(entries)) return 0;
  } catch (e) { return 0; }
  let n = 0;
  for (const ent of entries) {
    if (!ent.name.endsWith('.json')) continue;
    const id = ent.name.replace(/\.json$/, '');
    let dead = false;
    try {
      const d = await getContents('done/' + id + '.json');
      if (d) dead = true;
      else {
        const f = await getContents('failed/' + id + '.json');
        if (f) dead = true;
        else if (f === null && d === null) {
          const q = await getContents('queue/' + id + '.json');
          if (q && q.json && Number(q.json.attempts || 0) >= MAX_ATTEMPTS + 2) dead = true; // long-stuck
        }
      }
    } catch (e) { /* keep */ }
    if (dead) {
      await withRetry(() => deleteContents('queue/' + ent.name, ent.sha, 'renderkit: cleanup queue orphan ' + id), 'queue orphan ' + id);
      n++;
    }
  }
  return n;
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
    // v12.4: done/ history is ARCHIVED, not destroyed — one file keeps the
    // repo lean while the record survives (renderedAt, downloads, runId).
    if (dir === 'done') {
      await withRetry(async () => {
        const cur = await getContents('done/' + ent.name);
        if (!cur) return;
        let arch = null;
        try { arch = await getContents('done-archive.json'); } catch (e) {}
        const list = (arch && Array.isArray(arch.json.jobs)) ? arch.json.jobs : [];
        list.push({ name: ent.name.replace(/\.json$/, ''), archivedAt: new Date().toISOString(), job: cur.json });
        while (list.length > 2000) list.shift(); // bounded archive (~<5MB)
        const body = { updatedAt: new Date().toISOString(), count: list.length, jobs: list };
        await putContents('done-archive.json', body, 'renderkit: archive ' + ent.name,
          arch ? arch.sha : undefined);
      }, 'archive ' + ent.name);
    }
    await withRetry(() => deleteContents(dir + '/' + ent.name, ent.sha, 'renderkit: cleanup old ' + dir + '/' + ent.name), 'cleanup ' + ent.name);
    n++;
  }
  return n;
}

/* v12.6: duration seconds for the realtime factor ("1:30"/"90"/"2m" all OK) */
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

async function main() {
  const jobs = JSON.parse(process.env.MATRIX || '[]');
  if (!jobs.length) {
    console.log('[finalize] empty matrix, nothing to do');
    return;
  }
  const artifacts = await listArtifacts().catch((e) => { console.error('[finalize] artifacts list failed: ' + e.message); return []; });
  const artByName = new Map(artifacts.map((a) => [a.name, a]));
  const summary = ['### RenderKit sweep (v4)', '', '| job | status | downloads |', '|---|---|---|'];

  for (const j of jobs) {
    const id = j.id;
    // v5: chunk-slice entries (j.chunks set) are owned by the stitch job —
    // never fallback-publish a partial video from a chunk artifact here.
    if (j.chunks) {
      // v11 (H9): a chunked job whose STITCH failed must not re-render forever.
      // v10 skipped chunk entries unconditionally, so queue/<id>.json was never
      // dequeued and the sweep re-ran the whole job every 30 minutes, quadruple-
      // burning CI minutes on the buggiest path.
      try {
        const stProg = await getContents('progress/' + id + '.json');
        const stage = stProg && stProg.json && stProg.json.stage;
        if (stage === 'failed') {
          const q1 = await getContents('queue/' + id + '.json');
          if (q1) {
            const attempts = (q1.json.attempts || 0) + 1;
            q1.json.attempts = attempts;
            q1.json.lastTriedAt = new Date().toISOString();
            if (attempts >= MAX_ATTEMPTS) {
              const failedJob = slimDone(q1.json, { status: 'failed', failedAt: new Date().toISOString(), runId: Number(RUN_ID), failure: 'chunked stitch failed (see progress/' + id + '.json)' });
              await withRetry(async () => {
                await putContents('failed/' + id + '.json', failedJob, 'renderkit: failed ' + id + ' (chunked stitch)');
                await deleteContents('queue/' + id + '.json', q1.sha, 'renderkit: dequeue failed ' + id);
              }, 'failed-chunked ' + id);
              console.log('[finalize] ' + id + ': chunked stitch FAILED — moved to failed/');
              summary.push('| ' + id + ' | FAILED — chunked stitch (attempt ' + attempts + ') | |');
            } else {
              await withRetry(() => putContents('queue/' + id + '.json', q1.json, 'renderkit: retry ' + id + ' (chunked stitch failure, attempt ' + attempts + ')', q1.sha), 'retry-chunked ' + id);
              console.log('[finalize] ' + id + ': chunked stitch failure — retry queued (attempt ' + attempts + ')');
              summary.push('| ' + id + ' | retry — chunked stitch failure (attempt ' + attempts + ') | |');
            }
          }
        } else {
          console.log('[finalize] ' + id + ': chunk slice (stitch owns it) — skip');
        }
      } catch (e) { console.error('[finalize] chunk check for ' + id + ' failed: ' + e.message); }
      continue;
    }
    const art = artByName.get('renderkit-' + id);
    const qpath = 'queue/' + id + '.json';
    const cur = await getContents(qpath);
    if (!cur) { console.log('[finalize] ' + id + ': queue file already gone, skip'); continue; }

    // ---- v4: already published by the render worker? skip entirely -------
    const alreadyDone = await getContents('done/' + id + '.json');
    if (alreadyDone && alreadyDone.json && (alreadyDone.json.release || alreadyDone.json.downloads)) {
      console.log('[finalize] ' + id + ': already published by the runner — nothing to do');
      summary.push('| ' + id + ' | runner-published ✓ | [' + ((alreadyDone.json.release || {}).downloads || []).length + ' public file(s)](' + ((alreadyDone.json.release || {}).url || alreadyDone.json.downloads[0]) + ') |');
      continue;
    }

    if (art && !art.expired) {
      // ---- public release fallback (v3 path, for runner-publish failures) ----
      let release = null;
      try {
        release = await createRelease(cur.json, art);
        console.log('[finalize] ' + id + ': release ' + (release ? release.tag + ' — ' + release.downloads.length + ' file(s)' : 'skipped'));
      } catch (e) {
        console.error('[finalize] ' + id + ': release creation failed — artifacts still downloadable: ' + e.message);
      }
      // v4 guard: an artifact with NO media (log-only zip from a FAILED render)
      // must not be marked done — treat it as a failed attempt and retry/failed it.
      if (!release || !release.downloads.length) {
        const attempts = (cur.json.attempts || 0) + 1;
        cur.json.attempts = attempts;
        cur.json.lastTriedAt = new Date().toISOString();
        if (attempts >= MAX_ATTEMPTS) {
          const failedJob = slimDone(cur.json, { status: 'failed', failedAt: new Date().toISOString(), runId: Number(RUN_ID), failure: 'render produced no media (see run logs)' });
          await withRetry(async () => {
            await putContents('failed/' + id + '.json', failedJob, 'renderkit: failed ' + id);
            await deleteContents(qpath, cur.sha, 'renderkit: dequeue failed ' + id);
          }, 'failed ' + id);
          summary.push('| ' + id + ' | FAILED — no media in artifact (attempt ' + attempts + ') | |');
          console.log('[finalize] ' + id + ': no media in artifact — moved to failed/');
        } else {
          await withRetry(() => putContents(qpath, cur.json, 'renderkit: retry ' + id + ' (attempt ' + attempts + ' — no media in artifact)', cur.sha), 'retry ' + id);
          summary.push('| ' + id + ' | retry queued — no media in artifact (attempt ' + attempts + ') | |');
          console.log('[finalize] ' + id + ': retry queued (no media in artifact)');
        }
        try {
          const pp = await getContents('progress/' + id + '.json');
          const fs2 = Object.assign({}, (pp && pp.json) || {}, { stage: 'failed', percent: 100, updatedAt: new Date().toISOString() });
          await withRetry(() => putContents('progress/' + id + '.json', fs2, 'renderkit: progress failed ' + id, pp && pp.sha), 'progress failed ' + id);
        } catch (e) {}
        await dispatchRetry(id); // v11 (M26)
        continue;
      }

      // v12.6: videos COUNT TIME — renderSec is the honest wall clock from
      // the claim line (claimedAt) when available; else the runner-reported
      // seconds; else createdAt->now.
      const ppPrev = await getContents('progress/' + id + '.json');
      const claimedAtMs = (ppPrev && ppPrev.json && ppPrev.json.claimedAt) ? Date.parse(ppPrev.json.claimedAt) : 0;
      const renderSec = (claimedAtMs > 0 && Math.max(1, Math.round((Date.now() - claimedAtMs) / 1000))) ||
        (ppPrev && ppPrev.json && Number(ppPrev.json.seconds)) ||
        (cur.json.createdAt ? Math.max(1, Math.round((Date.now() - Date.parse(cur.json.createdAt)) / 1000)) : undefined);
      const durationSecFallback = parseDurNum(cur.json.duration);
      const done = slimDone(cur.json, {
        status: 'rendered',
        renderedAt: new Date().toISOString(),
        runId: Number(RUN_ID),
        renderSec,
        durationSec: durationSecFallback || undefined,
        realtimeX: renderSec && durationSecFallback ? Number((durationSecFallback / renderSec).toFixed(2)) : undefined,
        artifact: { id: art.id, name: art.name, sizeBytes: art.size_in_bytes, url: art.archive_download_url },
        release: release ? { tag: release.tag, url: release.releaseUrl, downloads: release.downloads } : undefined,
        downloads: release ? release.downloads : []
      });
      const ok = await withRetry(async () => {
        await putContents('done/' + id + '.json', done, 'renderkit: done ' + id);
        await deleteContents(qpath, cur.sha, 'renderkit: dequeue ' + id);
      }, 'done ' + id);
      summary.push('| ' + id + ' | rendered (' + (art.size_in_bytes / 1048576).toFixed(1) + ' MB)' +
        (release ? ' | [' + release.downloads.length + ' public file(s)](' + release.releaseUrl + ')' : ' | (artifact only)') + ' |');
      console.log('[finalize] ' + id + ': rendered' + (release ? ' + released (fallback)' : ''));
      if (!ok) summary.push('| ' + id + ' | rendered (bookkeeping partial — will re-finalize) | |');

      // final progress state with download URLs (agents poll this file)
      try {
        const pp = await getContents('progress/' + id + '.json');
        const prevState = (pp && pp.json) || {};
        // v11 (M36): done files used to carry the last CAPTURE snapshot's stale
        // framesDone (134/480 at 100%). A done job is complete by definition.
        if (prevState.framesTotal) prevState.framesDone = prevState.framesTotal;
        const finalState = Object.assign({}, prevState, {
          stage: 'done', percent: 100, updatedAt: new Date().toISOString(),
          download: release ? (release.download || release.downloads[0]) : undefined,
          downloads: release ? release.downloads : [],
          releaseUrl: release ? release.releaseUrl : undefined,
          renderSec: done.renderSec, // v12.6: count time — same numbers the done file carries
          realtimeX: done.realtimeX
        });
        await withRetry(() => putContents('progress/' + id + '.json', finalState, 'renderkit: progress done ' + id, pp && pp.sha), 'progress done ' + id);
      } catch (e) { /* best-effort */ }
    } else {
      const attempts = (cur.json.attempts || 0) + 1;
      cur.json.attempts = attempts;
      cur.json.lastTriedAt = new Date().toISOString();
      if (attempts >= MAX_ATTEMPTS) {
        const failedJob = slimDone(cur.json, { status: 'failed', failedAt: new Date().toISOString(), runId: Number(RUN_ID) });
        await withRetry(async () => {
          await putContents('failed/' + id + '.json', failedJob, 'renderkit: failed ' + id);
          await deleteContents(qpath, cur.sha, 'renderkit: dequeue failed ' + id);
        }, 'failed ' + id);
        summary.push('| ' + id + ' | FAILED (attempt ' + attempts + ') | |');
        console.log('[finalize] ' + id + ': failed (moved to failed/)');
        try {
          const pp = await getContents('progress/' + id + '.json');
          const fs2 = Object.assign({}, (pp && pp.json) || {}, { stage: 'failed', percent: 100, updatedAt: new Date().toISOString() });
          await withRetry(() => putContents('progress/' + id + '.json', fs2, 'renderkit: progress failed ' + id, pp && pp.sha), 'progress failed ' + id);
        } catch (e) {}
      } else {
        await withRetry(() => putContents(qpath, cur.json, 'renderkit: retry ' + id + ' (attempt ' + attempts + ')', cur.sha), 'retry ' + id);
        summary.push('| ' + id + ' | retry queued (attempt ' + attempts + ') | |');
        console.log('[finalize] ' + id + ': retry pending');
        await dispatchRetry(id); // v11 (M26)
      }
    }
  }

  const cleaned = (await cleanupOld('done')) + (await cleanupOld('failed')) + (await cleanupOld('progress')) + (await cleanupQueueOrphans());
  if (cleaned) summary.push('', '_cleanup: removed ' + cleaned + ' file(s) older than ' + RETENTION_DAYS + ' days (incl. queue orphans)_');

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  }
}

main().catch((e) => { console.error('[finalize] fatal: ' + e.message); process.exit(1); });
