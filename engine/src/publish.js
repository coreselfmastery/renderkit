'use strict';

/**
 * publish.js — RenderKit v5: per-job GitHub Release upload, run INSIDE each
 * parallel render worker the moment the MP4 finishes.
 *
 * v5 additions:
 *   - S3 / Cloudflare R2 upload (pure-Node SigV4, zero deps) for huge
 *     4K / ProRes / long-form exports over the 2 GB release limit
 *   - HMAC-SHA256 signed webhooks (X-RK-Signature) for Z.ai pipelines
 *   - QA report embedded into the Release body + done/<id>.json
 *   - contact-sheet.jpg uploaded alongside the video
 *
 * Env: RK_PUBLISH_REPO, GITHUB_TOKEN, RK_RUN_ID (all provided by render.yml).
 * Optional: RK_S3_* / RK_R2_* env vars or job.publish.r2 / job.publish.s3.
 * Every failure here is logged and swallowed — finalize.js still acts as the
 * safety net (artifact + old release path) if this step fails.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeFetch } = require('./util');
const { fingerprintJob } = require('./score'); // v13 (D5): history fingerprints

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
/**
 * v13 (B4): restore SYMBOLIC audio srcs before persisting. The render pipeline
 * mutates audio.vo/bgm/sfx + timeline audio track srcs into absolute
 * out/<id>/.media/*.wav paths (expandJobSynth) — paths that only exist on the
 * rendering runner. done/<id>.json (and any queue JSON derived from it) must
 * stay portable: a job re-submitted under a new id has to re-render from the
 * symbolic source (bgm:dark, kokoro:…, tts:…), never from a dead path.
 */
function symbolicizeAudio(jobObj) {
  const walk = (tracks) => {
    for (const tr of tracks || []) {
      if (!tr || typeof tr !== 'object') continue;
      if (tr.__synth && typeof tr.src === 'string' && !/^(https?:|data:)/i.test(tr.src)) {
        tr.src = (/bgm/i.test(tr.src) || /sfx-bgm-/.test(tr.src) ? 'bgm:' : 'sfx:') + String(tr.__synth).toLowerCase();
      } else if (tr.__kokoro && tr.__script && typeof tr.src === 'string' && !/^(https?:|data:)/i.test(tr.src)) {
        tr.src = 'kokoro:' + String(tr.__voice || 'af_heart') + ':' + String(tr.__script);
      } else if (tr.__tts && tr.__script && typeof tr.src === 'string' && !/^(https?:|data:)/i.test(tr.src)) {
        tr.src = 'tts' + (tr.__speechLang && tr.__speechLang !== 'en' ? '-' + tr.__speechLang : '') + ':' + String(tr.__script);
      }
      delete tr.__synth;
      delete tr.__kokoro;
      delete tr.__tts;
      delete tr.__voice;
      delete tr.__script;
      delete tr.__speechLang;
      delete tr.__duration;
      delete tr.__origStart;
      delete tr.__chunkLocalStart;
      delete tr.__chunkSkip;
      delete tr.__chunkWindow;
      delete tr.__speechWindow;
    }
  };
  const a = jobObj.audio || {};
  ['vo', 'bgm', 'sfx'].forEach((k) => walk(a[k]));
  if (a.autoSfx && typeof a.autoSfx === 'object') walk([a.autoSfx]);
  if (jobObj.timeline && Array.isArray(jobObj.timeline.tracks)) {
    walk(jobObj.timeline.tracks.filter((t) => t && (t.type === 'audio' || t.type === 'bgm' || t.type === 'vo')));
    // video-embedded audio is a DERIVED artifact (prepareTimeline re-extracts it
    // from the video track on any re-render) — restore provenance, not the path.
    for (const t of jobObj.timeline.tracks) {
      if (t && t.__fromVideo) delete t.__fromVideo;
    }
  }
  if (a.vo) {
    a.vo = a.vo.filter((t) => {
      if (t && t.__fromVideo && typeof t.src === 'string' && !/^(https?:|data:)/i.test(t.src)) {
        // extracted-audio path from THIS runner: regenerated on re-render
        return false;
      }
      delete (t || {}).__fromVideo;
      return true;
    });
  }
  return jobObj;
}

function slimDone(job, extra) {
  let slim = JSON.parse(JSON.stringify(job));
  symbolicizeAudio(slim); // v13 (B4): keep done JSON portable — symbolic srcs only
  let htmlBytes = 0;
  if (typeof slim.html === 'string') {
    htmlBytes = Buffer.byteLength(slim.html);
    slim.html = undefined;
    slim.htmlOmitted = true;
    slim.htmlBytes = htmlBytes;
  }
  // v11 (M14): strip giant base64 data: URLs (removeBg swaps asset urls for data:
  // URLs) — v10 done files could exceed GitHub's 1MB content limit and then became
  // PERMANENTLY un-updatable (every PUT 422'd against a stale sha).
  const stripDataUrls = (obj) => {
    let s = JSON.stringify(obj);
    s = s.replace(/"data:[^"]{200,}"/g, (m) => '"data:omitted-' + m.length + '-bytes"');
    return JSON.parse(s);
  };
  slim = stripDataUrls(slim);
  let out = JSON.stringify(slim);
  if (out.length > 150000) {
    if (slim.timeline) slim.timeline = { omitted: true, tracks: (job.timeline && job.timeline.tracks || []).length };
    if (slim.captions) slim.captions = String(slim.captions.length);
    out = JSON.stringify(slim);
  }
  return Object.assign(slim, extra);
}

async function createReleaseAndUpload({ token, repo, runId, job, outDir, log, qa }) {
  const tag = 'rk-' + job.id;
  const notes = (job.notes || job.id).slice(0, 80);
  const qaLines = (qa && qa.checks)
    ? ['**QA report (v5 automated gate)**',
       '- duration: ' + (qa.checks.durationSeconds || '?') + 's (drift ' + (qa.checks.durationDrift || 0) + 's)',
       '- frozen frames: ' + (qa.checks.frozenPct != null ? qa.checks.frozenPct + '%' : 'n/a') +
       ' · black frames: ' + (qa.checks.blackPct != null ? qa.checks.blackPct + '%' : 'n/a'),
       '- audio peak: ' + (qa.checks.audioPeakDb != null ? qa.checks.audioPeakDb + ' dBFS' : 'n/a (silent)') +
       (qa.checks.audioClipped ? ' · clipped samples: ' + qa.checks.audioClipped : ''),
       '- status: ' + (qa.ok ? 'PASS' : 'CHECK FAILED — see render.log'),
       ''].join('\n')
    : '';
  const isGraphic = (job.output || {}).kind === 'graphic';
  const lookLine = (job.__look && job.__look.tokens)
    ? '\nLook: ' + Object.entries(job.__look.tokens).map(([axis, tok]) => axis + '=' + tok).join(' · ') + '\n' +
      '(' + Object.values(job.__look.names || {}).filter(Boolean).join(' / ') + ')\n'
    : ''; // v13 (C4): __look finally has a consumer — the gallery reads it from done/ too
  const headline = isGraphic
    ? '**RenderKit v8 graphic** — job `' + job.id + '`\n\n' +
      'Slides: ' + ((job.graphic && job.graphic.slides) || 1) + ' · ' + JSON.stringify(job.output || {}) + '\n\n' +
      'Public permanent download below — no token needed.\n'
    : '**RenderKit v8 render** — job `' + job.id + '`\n\n' +
      'Duration: ' + (job.duration || '?') + ' · ' + JSON.stringify(job.output || {}) + '\n' +
      (lookLine ? lookLine : '') +
      (qaLines ? qaLines + '\n' : '') +
      'Public permanent download below — no token needed.\n';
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
        body: headline,
        draft: false,
        prerelease: false
      })
    });
  } else if (qa && qa.checks && qaLines) {
    // v5.1: refresh the release body on re-renders so the QA report is current
    try {
      await gh(token, '/repos/' + repo + '/releases/' + rel.id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: '**RenderKit v8 render** — job `' + job.id + '`\n\n' +
            'Duration: ' + (job.duration || '?') + ' · ' + JSON.stringify(job.output || {}) + '\n' +
            qaLines + '\n' +
            'Public permanent download below — no token needed.\n'
        })
      });
    } catch (e) { log('publish: WARNING release body refresh failed: ' + e.message.slice(0, 120)); }
  }

  // upload local media (video first, then poster/thumbs, then stems) — skip logs/manifests
  let names = fs.readdirSync(outDir)
    .filter((f) => MEDIA_RE.test(f) || STEM_RE.test(f))
    .filter((f) => fs.statSync(path.join(outDir, f)).size > (/\.(srt|vtt)$/i.test(f) ? 40 : 1000))
    .filter((f) => fs.statSync(path.join(outDir, f)).size <= RELEASE_MAX_BYTES)
    .filter((f) => !/^(seg-|f0)/.test(f)) // skip intermediates
    .sort((a, b) => {
      const vid = (f) => (/\.(mp4|webm|mov|gif)$/i.test(f) ? 0 : /\.(srt|vtt|wav)$/i.test(f) ? 2 : 1);
      return vid(a) - vid(b);
    });
  // v12.6: when a video deliverable is present, page-audio.wav is redundant —
  // compose already muxed that exact master into the MP4. Skipping it saves a
  // full uncompressed-audio transfer on every page-audio job.
  const hasVideo = names.some((f) => /\.(mp4|webm|mov|gif)$/i.test(f));
  if (hasVideo) {
    const before = names.length;
    names = names.filter((f) => f !== 'page-audio.wav');
    if (names.length !== before) log('publish: skipping page-audio.wav (already muxed into the video)');
  }

  const existing = new Map((rel.assets || []).map((a) => [a.name, a.id]));
  // v12.6: bounded-parallel asset uploads. The sequential loop serialized the
  // poster/contact-sheet/srt transfers behind the multi-hundred-MB video
  // upload; four concurrent streams cut the publish tail latency substantially
  // and keep result ordering (video first) for the download URL.
  const results = new Array(names.length).fill(null);
  let cursor = 0;
  const uploadWorker = async () => {
    while (cursor < names.length) {
      const idx = cursor++;
      const f = names[idx];
      const p = path.join(outDir, f);
      const size = fs.statSync(p).size;
      const uploadOne = () => gh(token, '/repos/' + repo + '/releases/' + rel.id + '/assets?name=' + encodeURIComponent(f), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
        body: fs.readFileSync(p)
      }, UPLOADS);
      let asset = null;
      try {
        asset = await uploadOne();
      } catch (e) {
        const nameClash = /already_exists|422/i.test(String(e && e.message));
        if (nameClash && existing.has(f)) {
          // v11 (M15): only delete the old asset when the new upload is BLOCKED by the
          // name clash — v10 deleted BEFORE uploading, so one transient network error
          // destroyed BOTH the old and the new version while the job reported done.
          try { await gh(token, '/repos/' + repo + '/releases/assets/' + existing.get(f), { method: 'DELETE' }); } catch (e2) {}
          try { asset = await uploadOne(); } catch (e2) { log('publish: WARNING re-upload failed after replacing ' + f + ': ' + e2.message); }
        } else {
          // transient network failure: KEEP the old asset, never delete-then-fail
          log('publish: asset upload failed (' + f + '): ' + e.message + (existing.has(f) ? ' — previous version kept' : ''));
        }
      }
      if (asset) results[idx] = asset.browser_download_url;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(4, names.length)) }, uploadWorker));
  const uploaded = results.filter(Boolean);
  // v11 (M16): files above the GitHub release limit are silently skipped by the
  // filter above — surface it loudly instead of reporting 'done' with no URL.
  const skippedTooLarge = fs.readdirSync(outDir)
    .filter((f) => MEDIA_RE.test(f) && fs.statSync(path.join(outDir, f)).size > RELEASE_MAX_BYTES);
  if (skippedTooLarge.length) {
    log('publish: WARNING file(s) exceed the ' + (RELEASE_MAX_BYTES / 1024 / 1024 / 1024) + ' GB release limit and were NOT published: ' +
      skippedTooLarge.join(', ') + ' — configure R2/S3 (publish.r2) for a permanent public URL');
  }
  // v12.5: `download` must be the VIDEO, never the poster. When the video is
  // skipped for size, downloads[0] used to be the poster — agents asking the
  // relay for their result got a JPEG. Prefer a video asset explicitly.
  const videoRe = /\.(mp4|webm|mov|gif)$/i;
  const download = uploaded.find((u) => videoRe.test(u)) || null;
  return {
    releaseUrl: rel.html_url,
    download,
    downloads: uploaded,
    tag,
    tooLarge: skippedTooLarge.length || undefined,
    tooLargeNames: skippedTooLarge.length ? skippedTooLarge : undefined
  };
}

/* ---------------------------------------------------------------------------
 * v5 S3 / Cloudflare R2 upload — AWS Signature V4 in pure Node (zero deps).
 * Works with any S3-compatible endpoint (R2: https://<account>.r2.cloudflarestorage.com).
 * ------------------------------------------------------------------------- */
function hmac(key, data) { return crypto.createHmac('sha256', key).update(data).digest(); }
function sha256hex(data) { return crypto.createHash('sha256').update(data).digest('hex'); }

async function s3Put({ accessKey, secretKey, endpoint, bucket, region, key, file, log }) {
  const host = new URL(endpoint).host;
  const payloadHash = sha256hex(fs.readFileSync(file));
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.[\d]+/g, ''); // 20260110T120000Z
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = '/' + bucket + '/' + key.split('/').map(encodeURIComponent).join('/');
  const canonicalHeaders = 'host:' + host + '\nx-amz-content-sha256:' + payloadHash + '\nx-amz-date:' + amzDate + '\n';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = dateStamp + '/' + (region || 'auto') + '/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region || 'auto');
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const url = 'https://' + host + canonicalUri;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': 'AWS4-HMAC-SHA256 Credential=' + accessKey + '/' + scope + ',SignedHeaders=' + signedHeaders + ',Signature=' + signature,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fs.statSync(file).size)
    },
    body: fs.readFileSync(file),
    signal: AbortSignal.timeout(300000)
  });
  if (!res.ok) throw new Error('S3/R2 upload HTTP ' + res.status + ' — ' + (await res.text().catch(() => '')).slice(0, 200));
  return url;
}

async function uploadToR2orS3(job, mediaFile, log) {
  const cfg = (job.publish && (job.publish.r2 || job.publish.s3)) || null;
  const envCfg = {
    endpoint: process.env.RK_R2_ENDPOINT || process.env.RK_S3_ENDPOINT,
    accessKey: process.env.RK_R2_ACCESS_KEY || process.env.RK_S3_ACCESS_KEY || process.env.RK_S3_ACCESS_KEY_ID,
    secretKey: process.env.RK_R2_SECRET_KEY || process.env.RK_S3_SECRET_KEY,
    bucket: process.env.RK_R2_BUCKET || process.env.RK_S3_BUCKET
  };
  const c = Object.assign({}, envCfg, cfg || {});
  if (!c.endpoint || !c.accessKey || !c.secretKey || !c.bucket) return null;
  const key = (c.prefix || 'renderkit') + '/' + job.id + '/' + path.basename(mediaFile);
  try {
    const url = await s3Put({
      accessKey: c.accessKey, secretKey: c.secretKey,
      endpoint: c.endpoint, bucket: c.bucket, region: c.region || 'auto',
      key, file: mediaFile, log
    });
    log('publish: S3/R2 upload OK -> ' + url);
    return url;
  } catch (e) {
    log('publish: WARNING S3/R2 upload failed: ' + e.message.slice(0, 200));
    return null;
  }
}

async function postWebhook(url, payload, log, secret) {
  if (!url || !/^https?:\/\//i.test(String(url))) return false;
  try {
    const body = JSON.stringify(payload);
    const headers = { 'Content-Type': 'application/json' };
    if (secret) {
      headers['X-RK-Signature'] = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    }
    const res = await safeFetch(url, {
      method: 'POST',
      headers,
      body,
      timeoutMs: 10000,
      maxBytes: 1024 * 1024,
      maxRedirects: 2
    });
    log('webhook: POST -> ' + res.status + (secret ? ' (HMAC signed)' : ''));
    return res.ok;
  } catch (e) {
    log('webhook: failed (best-effort): ' + e.message);
    return false;
  }
}

/**
 * publishJob — full v5 publish flow. Returns { releaseUrl, downloads, tag, mirrors }
 * or null when it could not complete (finalize will fall back).
 */
async function publishJob({ job, outDir, result, log, qa }) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.RK_PUBLISH_REPO;
  const runId = process.env.RK_RUN_ID;
  if (!token || !repo) { log('publish: RK_PUBLISH env not set — skipping (finalize will handle)'); return null; }

  let release = null;
  try {
    release = await createReleaseAndUpload({ token, repo, runId, job, outDir, log, qa });
    log('publish: release ' + release.tag + ' — ' + release.downloads.length + ' public file(s): ' +
      release.downloads.slice(0, 3).join(' '));
  } catch (e) {
    log('publish: release creation failed — finalize fallback: ' + e.message);
    return null;
  }

  // ---- v5: S3 / Cloudflare R2 mirror for files over the release cap ------
  const mirrors = [];
  try {
    const big = fs.readdirSync(outDir)
      .filter((f) => /\.(mp4|webm|mov)$/i.test(f))
      .map((f) => path.join(outDir, f))
      .filter((f) => fs.statSync(f).size > RELEASE_MAX_BYTES)
      .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    for (const f of big) {
      const url = await uploadToR2orS3(job, f, log);
      if (url) mirrors.push({ file: path.basename(f), url });
    }
    if (!big.length && (job.publish && (job.publish.r2 || job.publish.s3))) {
      const main = path.join(outDir, release.downloads[0] ? path.basename(release.downloads[0]) : (job.id + '.mp4'));
      if (fs.existsSync(main)) {
        const url = await uploadToR2orS3(job, main, log);
        if (url) mirrors.push({ file: path.basename(main), url });
      }
    }
  } catch (e) { log('publish: WARNING mirror pass failed: ' + e.message.slice(0, 160)); }

  // done/<id>.json (html stripped, downloads populated — v3 bugfix)
  // v12.6: videos COUNT TIME — renderSec is the HONEST wall clock: measured
  // from the farm's claim line (progress/<id>.json claimedAt, written by
  // plan.js and preserved through every chunk update) so chunked 20-runner
  // jobs report the full render, not just the stitch phase. phaseSec keeps
  // the publishing runner's own time (stitch / single-runner capture).
  const pp = await getContents(token, repo, 'progress/' + job.id + '.json');
  const claimedAtMs = (pp && pp.json && pp.json.claimedAt) ? Date.parse(pp.json.claimedAt) : 0;
  const phaseSec = Number(result && result.seconds) || 0;
  const durationSec = Number(result && result.durationSec) || 0;
  const wallSec = claimedAtMs > 0 ? Math.max(1, Math.round((Date.now() - claimedAtMs) / 1000)) : 0;
  const renderSec = wallSec || phaseSec;
  const timing = renderSec > 0 ? {
    renderSec,
    durationSec: durationSec || undefined,
    realtimeX: durationSec > 0 ? Number((durationSec / renderSec).toFixed(2)) : undefined
  } : {};
  const done = slimDone(job, Object.assign({
    status: 'rendered',
    renderedAt: new Date().toISOString(),
    runId: runId ? Number(runId) : undefined,
    release: { tag: release.tag, url: release.releaseUrl, downloads: release.downloads },
    downloads: release.downloads,
    mirrors: mirrors.length ? mirrors : undefined,
    qa: qa || undefined
  }, timing));
  const q = await getContents(token, repo, 'queue/' + job.id + '.json');
  // v5.1: done/<id>.json may already exist (re-render of the same id) — fetch
  // its sha so the contents PUT updates instead of 422ing.
  const donePrev = await getContents(token, repo, 'done/' + job.id + '.json').catch(() => null);
  const okDone = await withRetry(async () => {
    await putContents(token, repo, 'done/' + job.id + '.json', done, 'renderkit: done ' + job.id, donePrev && donePrev.sha);
    if (q) await deleteContents(token, repo, 'queue/' + job.id + '.json', q.sha, 'renderkit: dequeue ' + job.id);
  }, 'done ' + job.id, log);

  // final progress state (agents poll this file for the download URL)
  // (pp already read above for the claim line — reuse it)
  const finalState = Object.assign({}, (pp && pp.json) || {}, {
    stage: 'done', percent: 100, updatedAt: new Date().toISOString(),
    download: release.downloads[0] || (mirrors[0] && mirrors[0].url),
    downloads: release.downloads,
    releaseUrl: release.releaseUrl,
    mirrors: mirrors.length ? mirrors.map((m) => m.url) : undefined,
    qa: qa ? { ok: qa.ok, checks: qa.checks } : undefined,
    renderSec: timing.renderSec, // v12.6: full wall clock + realtime factor
    realtimeX: timing.realtimeX,
    phaseSec: phaseSec || undefined // the publishing runner's own time (stitch / single-runner capture)
  });
  await withRetry(() => putContents(token, repo, 'progress/' + job.id + '.json', finalState, 'renderkit: progress done ' + job.id, pp && pp.sha), 'progress done ' + job.id, log);

  // ---- v13 (D5): creative history — the anti-sameness engine ----------------
  // Append this job's fingerprint to creative/history.json (rolling 50).
  // score.js novelty checks read this; rk create penalizes look-alikes.
  try {
    const hPrev = await getContents(token, repo, 'creative/history.json');
    const hist = (hPrev && hPrev.json && Array.isArray(hPrev.json.recent)) ? hPrev.json.recent : [];
    hist.push({
      id: job.id, at: new Date().toISOString(),
      look: (job.__look && job.__look.tokens) || null,
      recipe: job.recipe || null,
      devices: (job.timeline && job.timeline.tracks || []).filter((t) => t).map((t) => t.type).reduce((acc, ty) => { acc[ty] = (acc[ty] || 0) + 1; return acc; }, {}),
      palette: (job.__look && job.__look.tokens && job.__look.tokens.palette) || (job.timeline && job.timeline.background) || null,
      duration: Number(job.duration) || null,
      fingerprint: fingerprintJob(job)
    });
    while (hist.length > 50) hist.shift();
    await withRetry(() => putContents(token, repo, 'creative/history.json', { v: 1, note: 'rolling 50 fingerprints — consumed by engine/src/score.js novelty gate', recent: hist },
      'renderkit: creative history ' + job.id, hPrev && hPrev.sha), 'creative history', log);
  } catch (e) { log('publish: WARNING creative history append failed (non-fatal): ' + String(e.message || e).slice(0, 120)); }

  // completion webhook (Discord/Slack/n8n/Z.ai) — v5: HMAC-SHA256 signed
  if (job.webhook) {
    const secret = job.webhookSecret || process.env.RK_WEBHOOK_SECRET || null;
    await postWebhook(job.webhook, {
      id: job.id, status: 'rendered',
      mp4Url: release.downloads[0] || null,
      mirrors: mirrors.length ? mirrors : undefined,
      thumbUrls: release.downloads.filter((u) => /\.(jpg|png)$/i.test(u)),
      srtUrl: release.downloads.find((u) => /\.srt$/i.test(u)) || null,
      releaseUrl: release.releaseUrl,
      qa: qa ? { ok: qa.ok, checks: qa.checks } : undefined,
      renderSeconds: timing.renderSec || (result && result.seconds), // v12.6: honest wall clock
      realtimeX: timing.realtimeX
    }, log, secret);
  }
  if (!okDone) log('publish: WARNING done/ bookkeeping incomplete — finalize may re-finalize');
  return Object.assign({}, release, { mirrors });
}

module.exports = { publishJob, s3Put, postWebhook, symbolicizeAudio, slimDone }; // v13: symbolicizeAudio/slimDone exported for the T6 portability test
