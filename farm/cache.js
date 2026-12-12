'use strict';
/**
 * cache.js — Content-addressed cross-job cache for Kaggle GPU farm outputs.
 *
 * Keys outputs strictly by task parameters (modality + model + prompt +
 * negative_prompt + dimensions + steps + guidance + seed + duration + audio opts),
 * NEVER by jobId — so repeated prompts, retries, and chunked slices reuse
 * previously generated SDXL/MMAudio/ACE-Step assets in <1s without booting
 * a Kaggle kernel.
 *
 * Two-tier lookup:
 *   1. Local runner cache (.rk-cache/farm/<key>.<ext>, persisted by actions/cache)
 *   2. Public GitHub Release cache (tag: rk-farm-cache, keyless HTTP GET)
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CACHE_RELEASE_TAG = 'rk-farm-cache';

const MODALITY_EXTS = {
  image: ['.png', '.jpg', '.webp'],
  sfx: ['.flac', '.wav'],
  bgm: ['.flac', '.wav']
};

function canonicalTaskPayload(modality, t) {
  const base = {
    v: 1,
    modality: String(modality || ''),
    prompt: String((t && t.prompt) || '').trim(),
    negative_prompt: String((t && (t.negative_prompt || t.negativePrompt)) || '').trim(),
    seed: Number.isFinite(Number(t && t.seed)) ? Number(t.seed) : 42
  };
  if (modality === 'image') {
    base.model = String((t && t.model) || 'sdxl').trim().toLowerCase();
    base.w = Number(t && t.w) || 1920;
    base.h = Number(t && t.h) || 1080;
    base.steps = Number(t && t.steps) || (base.model === 'zimage-turbo' ? 8 : base.model === 'sdxl-fast' ? 14 : 24);
    base.guidance = (t && t.guidance != null) ? Number(t.guidance) : (base.model === 'zimage-turbo' ? 0 : 6);
    base.count = Number(t && t.count) || 1;
    if (t && t.no_default_neg) base.no_default_neg = true;
  } else if (modality === 'sfx') {
    base.seconds = Number(t && t.seconds) || 6;
    base.steps = Number(t && t.steps) || 18;
    base.cfg = Number(t && t.cfg) || 4.5;
  } else if (modality === 'bgm') {
    base.seconds = Number(t && t.seconds) || 60;
    base.instrumental = (t && t.instrumental !== false);
    if (t && t.bpm) base.bpm = Number(t.bpm);
    if (t && t.lyrics) base.lyrics = String(t.lyrics);
    if (t && t.lang) base.lang = String(t.lang);
  }
  return base;
}

function taskCacheKey(modality, task) {
  const payload = JSON.stringify(canonicalTaskPayload(modality, task));
  return modality[0] + '-' + crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function defaultCacheDir(tmpDir) {
  return process.env.RK_FARM_CACHE_DIR || path.join(process.cwd(), '.rk-cache', 'farm') || path.join(tmpDir || '.', 'farm-cache');
}

function lookupLocalCache(cacheDir, key, modality) {
  if (process.env.RK_FARM_CACHE === '0') return null;
  if (!cacheDir || !key) return null;
  const exts = MODALITY_EXTS[modality] || ['.png', '.flac'];
  for (const ext of exts) {
    const p = path.join(cacheDir, key + ext);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 128) return p;
    } catch (e) { /* miss */ }
  }
  return null;
}

function saveLocalCache(cacheDir, key, srcPath) {
  if (process.env.RK_FARM_CACHE === '0') return null;
  if (!cacheDir || !key || !srcPath) return null;
  try {
    if (!fs.existsSync(srcPath) || fs.statSync(srcPath).size <= 128) return null;
    fs.mkdirSync(cacheDir, { recursive: true });
    const ext = path.extname(srcPath) || '.bin';
    const dest = path.join(cacheDir, key + ext);
    if (path.resolve(srcPath) !== path.resolve(dest)) {
      fs.copyFileSync(srcPath, dest);
    }
    return dest;
  } catch (e) {
    return null;
  }
}

async function lookupReleaseCache(repo, key, modality, destDir, cacheDir) {
  if (process.env.RK_FARM_CACHE === '0' || process.env.RK_FARM_REMOTE_CACHE === '0') return null;
  if (!repo || !key) return null;
  const exts = MODALITY_EXTS[modality] || ['.png', '.flac'];
  for (const ext of exts) {
    const name = key + ext;
    const url = 'https://github.com/' + repo + '/releases/download/' + CACHE_RELEASE_TAG + '/' + name;
    try {
      const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(4500) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length <= 128) continue;
      fs.mkdirSync(destDir, { recursive: true });
      const outPath = path.join(destDir, name);
      fs.writeFileSync(outPath, buf);
      saveLocalCache(cacheDir, key, outPath);
      return outPath;
    } catch (e) { /* miss or timeout */ }
  }
  return null;
}

async function publishFarmCacheAssets({ token, repo, files, log }) {
  if (process.env.RK_FARM_CACHE === '0' || !token || !repo || !files || !files.length) return 0;
  const api = 'https://api.github.com';
  const uploads = 'https://uploads.github.com';
  const hdrs = {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'renderkit-farm-cache'
  };
  let rel = null;
  try {
    const r = await fetch(api + '/repos/' + repo + '/releases/tags/' + CACHE_RELEASE_TAG, { headers: hdrs, signal: AbortSignal.timeout(10000) });
    if (r.ok) rel = await r.json();
    else if (r.status === 404) {
      const c = await fetch(api + '/repos/' + repo + '/releases', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, hdrs),
        body: JSON.stringify({
          tag_name: CACHE_RELEASE_TAG,
          name: 'renderkit · farm asset cache',
          body: 'Content-addressed Kaggle GPU farm output cache (auto-managed).',
          draft: false,
          prerelease: false
        }),
        signal: AbortSignal.timeout(10000)
      });
      if (c.ok) rel = await c.json();
    }
  } catch (e) {
    if (log) log('farm-cache: release lookup skipped: ' + e.message);
    return 0;
  }
  if (!rel || !rel.id) return 0;
  const existing = new Set((rel.assets || []).map((a) => a.name));
  let uploaded = 0;
  for (const item of files) {
    if (!item || !item.key || !item.file || !fs.existsSync(item.file)) continue;
    const ext = path.extname(item.file) || '.bin';
    const name = item.key + ext;
    if (existing.has(name)) continue;
    try {
      const buf = fs.readFileSync(item.file);
      const up = await fetch(uploads + '/repos/' + repo + '/releases/' + rel.id + '/assets?name=' + encodeURIComponent(name), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) }, hdrs),
        body: buf,
        signal: AbortSignal.timeout(30000)
      });
      if (up.ok) {
        existing.add(name);
        uploaded++;
      }
    } catch (e) { /* best-effort cache write */ }
  }
  if (uploaded && log) log('farm-cache: uploaded ' + uploaded + ' new asset(s) to ' + CACHE_RELEASE_TAG);
  return uploaded;
}

module.exports = {
  CACHE_RELEASE_TAG,
  canonicalTaskPayload,
  taskCacheKey,
  defaultCacheDir,
  lookupLocalCache,
  saveLocalCache,
  lookupReleaseCache,
  publishFarmCacheAssets
};
