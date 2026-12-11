'use strict';

/**
 * assets.js — src resolution, download and ffprobe (shared by compose + media).
 * v5: sfx://<name> resolves to the baked studio pack at /opt/rk-sfx/<name>.wav
 * (80-150 synthesized foley sounds baked into the runner image — instant,
 * zero downloads, zero 404s).
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { fetchWithRetry, isPollinationsUrl } = require('./util');

const MAX_ASSET_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const RK_SFX_DIR = fs.existsSync('/opt/rk-sfx') ? '/opt/rk-sfx' : path.resolve(__dirname, '../../sfx-pack');

/** v5: resolve sfx://names to baked pack files (returns local path or null). */
function resolveSfxUrl(url) {
  const m = /^sfx:\/\/([a-z0-9][a-z0-9-]{0,63})$/i.exec(String(url).trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  const dir = RK_SFX_DIR;
  const file = path.join(dir, name + '.wav');
  if (fs.existsSync(file)) return file;
  const all = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.(wav|mp3|ogg)$/i.test(f)).sort() : [];
  const fuzzy = all.find((f) => f.replace(/\.[^.]+$/, '').toLowerCase().startsWith(name)) || null;
  if (fuzzy) return path.join(dir, fuzzy);
  throw new Error('sfx://"' + name + '" not in the baked pack (' + all.length + ' sounds) — list: ' +
    all.slice(0, 40).map((f) => f.replace(/\.[^.]+$/, '')).join(', '));
}

function probe(file) {
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    throw new Error('ffprobe failed for ' + file + ': ' +
      (r.error ? r.error.code + ' (is ffprobe installed and on PATH?)' : (r.stderr || '').slice(0, 400)));
  }
  const data = JSON.parse(r.stdout);
  const v = (data.streams || []).find((s) => s.codec_type === 'video');
  const a = (data.streams || []).find((s) => s.codec_type === 'audio');
  const hasAlpha = !!(v && (v.pix_fmt || '').includes('a')); // yuva/rgba/argb...
  return {
    w: v ? parseInt(v.width, 10) : 0,
    h: v ? parseInt(v.height, 10) : 0,
    hasAudio: !!a,
    hasAlpha,
    duration: parseFloat((data.format || {}).duration || '0') || 0
  };
}

function resolveSrc(src, job) {
  if (typeof src !== 'string' || !src.trim()) throw new Error('empty src');
  const asset = (job.assets || []).find((a) => a.id === src);
  return asset ? asset.url : src;
}

async function downloadAsset(src, tmpDir, jobDir, job) {
  const url = resolveSrc(src, job);
  // v5: baked studio SFX pack (sfx://whoosh-whip, sfx://sub-boom, …)
  if (/^sfx:\/\//i.test(url)) {
    const local = resolveSfxUrl(url);
    if (local) return local;
  }
  if (url.startsWith('data:')) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
    if (!m) throw new Error('bad data: URL');
    const ext = '.' + ((m[1] || 'application/octet-stream').split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
    const file = path.join(tmpDir, 'asset-' + Math.random().toString(36).slice(2, 10) + ext);
    fs.writeFileSync(file, m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3])));
    return file;
  }
  if (/^https?:\/\//i.test(url)) {
    // v9.0.2: throttle-proof download — keyless CDNs (pollinations) burst-limit
    // parallel farm jobs with 429/402/5xx; retry with exp backoff + jitter.
    const isPoll = isPollinationsUrl(url);
    const res = await fetchWithRetry(url, {
      timeoutMs: 600000,
      attempts: isPoll ? 6 : 3,
      baseDelayMs: isPoll ? 5000 : 2000,
      firstAttemptJitterMs: isPoll ? 6000 : 0,
    });
    if (!res.ok) throw new Error('asset download failed HTTP ' + res.status + ': ' + url.slice(0, 200));
    const len = parseInt(res.headers.get('content-length') || '0', 10);
    if (len > MAX_ASSET_BYTES) throw new Error('asset too large: ' + url.slice(0, 200));
    let ext = path.extname(new URL(url).pathname).slice(0, 8) || '.bin';
    const file = path.join(tmpDir, 'asset-' + Math.random().toString(36).slice(2, 10) + ext);
    const { Readable } = require('stream');
    const { pipeline } = require('stream/promises');
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
    const st = fs.statSync(file);
    if (st.size > MAX_ASSET_BYTES) throw new Error('asset too large (>2GB): ' + url.slice(0, 200));
    return file;
  }
  // local path: repo-relative or job-relative — walk up from the job file
  const pAbs = path.isAbsolute(url) ? url : path.resolve(jobDir, url);
  const candidates = [pAbs];
  if (!path.isAbsolute(url)) {
    let dir = path.resolve(jobDir);
    for (let i = 0; i < 5; i++) {
      dir = path.dirname(dir);
      candidates.push(path.resolve(dir, url));
    }
    candidates.push(path.resolve(process.cwd(), url));
  }
  const hit = candidates.find((c) => fs.existsSync(c));
  if (!hit) throw new Error('asset not found (tried ' + candidates.length + ' locations): ' + url);
  return hit;
}

module.exports = { probe, resolveSrc, downloadAsset, MAX_ASSET_BYTES, resolveSfxUrl };
