'use strict';

/**
 * util.js — shared helpers: duration parsing (seconds, "mm:ss", "1m30s"),
 * engine/hardware detection, worker planning, misc formatting.
 * (unchanged from v3 — kept identical so v4 is a drop-in)
 */

const os = require('os');

const MAX_DURATION = 14400; // 1 hour
const MIN_DURATION = 0.5;

function parseDuration(v) {
  if (v == null || v === '') throw new Error('duration: required');
  if (typeof v === 'number') {
    if (!isFinite(v) || v < 0) throw new Error('duration: invalid number');
    return v;
  }
  const s = String(v).trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === '') throw new Error('duration: empty');

  const clock = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,3}))?$/.exec(s);
  if (clock) {
    const a = Number(clock[1]);
    const b = Number(clock[2]);
    const c = clock[3] != null ? Number(clock[3]) : null;
    const frac = clock[4] ? Number('0.' + clock[4]) : 0;
    if (c != null) return a * 3600 + b * 60 + c + frac; // h:mm:ss
    return a * 60 + b + frac; // mm:ss
  }

  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n < 0) throw new Error('duration: negative');
    return n;
  }

  const unitRe = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?![a-z])/g;
  let total = 0;
  let matched = 0;
  let m;
  while ((m = unitRe.exec(s)) !== null) {
    const n = Number(m[1]);
    const u = m[2];
    let mult = 1;
    if (u === 'ms') mult = 0.001;
    else if (u.startsWith('s')) mult = 1;
    else if (u.startsWith('m')) mult = 60;
    else if (u.startsWith('h')) mult = 3600;
    total += n * mult;
    matched++;
  }
  if (!matched || total <= 0) throw new Error('duration: cannot parse ' + JSON.stringify(String(v).slice(0, 40)));

  const stripped = s.replace(unitRe, '').replace(/[\s,]+/g, '');
  if (stripped !== '') throw new Error('duration: cannot parse ' + JSON.stringify(String(v).slice(0, 40)));
  return total;
}

/** Human display: 90 -> "1:30", 90.5 -> "1:30.5", 6 -> "6s" */
function fmtDuration(sec) {
  sec = Number(sec) || 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  if (m > 0) return m + ':' + (s < 10 ? '0' : '') + (Math.round(s * 10) / 10).toString().replace(/\.0$/, '');
  return (Math.round(sec * 10) / 10).toString().replace(/\.0$/, '') + 's';
}

function clamp(n, lo, hi, dflt) {
  n = Number(n);
  if (!isFinite(n)) n = dflt;
  return Math.min(hi, Math.max(lo, n));
}

/** Hardware snapshot for logs/manifests. */
function engineInfo() {
  const cpus = os.cpus() || [];
  return {
    host: os.type() + ' ' + os.release(),
    arch: os.arch(),
    cores: cpus.length || 1,
    model: (cpus[0] && cpus[0].model || '').split('@')[0].trim() || 'unknown',
    memGB: Math.round(os.totalmem() / 1073741824 * 10) / 10
  };
}

/**
 * Worker plan for parallel frame capture. Priority:
 *   job.engine.workers  >  RK_WORKERS env  >  auto (cores + RAM budget, capped)
 * workers <= totalFrames/6 frames each is pointless -> collapse to 1.
 */
function planWorkers(job, totalFrames) {
  const info = engineInfo();
  let workers;
  const explicit = job && job.engine && Number(job.engine.workers);
  if (isFinite(explicit) && explicit >= 1) workers = Math.floor(clamp(explicit, 1, 8, 2));
  else if (process.env.RK_WORKERS) workers = Math.floor(clamp(Number(process.env.RK_WORKERS), 1, 8, 2));
  else {
    const memCap = Math.max(1, Math.floor(info.memGB / 1.2)); // ~1.2 GB per Chromium worker
    workers = Math.max(1, Math.min(info.cores, memCap, 4));
  }
  if (!isFinite(workers) || workers < 1) workers = 1;
  if (totalFrames < 48 || workers === 1) workers = 1;
  else workers = Math.min(workers, Math.max(1, Math.floor(totalFrames / 24)));
  return { workers, info };
}

/** Split [0,total) into `workers` contiguous ranges (as even as possible). */
function splitFrames(total, workers) {
  if (workers <= 1) return [{ start: 0, end: total, w: 0 }];
  const out = [];
  const per = Math.floor(total / workers);
  let start = 0;
  for (let w = 0; w < workers; w++) {
    const end = (w === workers - 1) ? total : Math.min(total, start + per);
    if (end > start) out.push({ start, end, w });
    start = end;
  }
  return out.length ? out : [{ start: 0, end: total, w: 0 }];
}

/**
 * autoSfx trigger times from caption timing.
 * per: "word" | "caption"; returns array of seconds (deduped, min-gapped).
 */
function autoSfxTriggers(captions, opts) {
  const caps = Array.isArray(captions) ? captions : [];
  if (!caps.length) return [];
  const per = (opts && (opts.per === 'caption' || opts.per === 'word')) ? opts.per : 'word';
  const offset = clamp(opts && opts.offset, 0, 2, 0.005);
  const minGap = clamp(opts && opts.minGap, 0, 5, per === 'word' ? 0.08 : 0.5);
  const times = [];
  if (per === 'caption') {
    for (const c of caps) times.push(clamp(c.start, 0, 1e9, 0));
  } else {
    for (const c of caps) {
      const start = clamp(c.start, 0, 1e9, 0);
      // v11 (M41): use REAL WhisperX word timestamps when present — the v10
      // character-length estimate fired word ticks off-beat from the actual voice.
      if (Array.isArray(c.words) && c.words.length) {
        for (const w of c.words) {
          if (w && Number.isFinite(Number(w.start))) times.push(clamp(Number(w.start), 0, 1e9, 0));
        }
        continue;
      }
      const end = clamp(c.end, start + 0.05, 1e9, start + 2);
      const words = String(c.text || '').trim().split(/\s+/).filter(Boolean);
      if (!words.length) continue;
      const totalLen = words.reduce((a, w) => a + w.length, 0) || 1;
      let t = start;
      for (const w of words) {
        times.push(t);
        t += (end - start) * (w.length / totalLen);
      }
    }
  }
  times.sort((a, b) => a - b);
  const out = [];
  for (const t of times) {
    if (!out.length || t - out[out.length - 1] >= minGap) out.push(t);
  }
  return out.map((t) => t + offset);
}

/* ---------------------------------------------------------------------------
 * fetchWithRetry — v9.0.2 throttle-proof fetch.
 * Keyless CDNs (image.pollinations.ai et al.) rate-limit parallel farm bursts
 * with HTTP 429/402/5xx. Retries ONLY those (plus network timeouts) with
 * exponential backoff + per-attempt jitter; 404/403/… still fail fast.
 * Optional firstAttemptJitterMs staggers the initial request of a fresh
 * burst (e.g. 10 parallel kernels x 3 images).
 * Returns the last Response when attempts are exhausted (caller checks .ok),
 * or rethrows the last network error if no response was ever received.
 * ------------------------------------------------------------------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, opts = {}) {
  const attempts = Math.max(1, Number(opts.attempts) || 5);
  const method = opts.method || 'GET';
  const base = Math.max(250, Number(opts.baseDelayMs) || 4000);
  const timeoutMs = Number(opts.timeoutMs) || 120000;
  const jitter0 = Math.max(0, Number(opts.firstAttemptJitterMs) || 0);
  let res = null, lastErr = null;
  for (let i = 0; i < attempts; i++) {
    if (i === 0 && jitter0) await sleep(Math.random() * jitter0);
    else if (i > 0) await sleep(base * Math.pow(2, i - 1) + Math.random() * base);
    try {
      res = await fetch(url, { method, redirect: opts.redirect || 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return res;
      const sc = res.status;
      if (sc === 429 || sc === 402 || (sc >= 500 && sc <= 504)) { lastErr = new Error('HTTP ' + sc); continue; }
      return res; // 404/403/…: retrying is pointless — hand back for the caller to report
    } catch (e) {
      lastErr = e; // network error / timeout — retry
    }
  }
  if (res) return res;
  throw lastErr || new Error('fetch failed: ' + String(url).slice(0, 140));
}

const POLLINATIONS_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*pollinations\.ai\//i;
function isPollinationsUrl(u) { return POLLINATIONS_RE.test(String(u || '')); }
function isAutoDuration(v) { return typeof v === 'string' && v.trim().toLowerCase() === 'auto'; }

module.exports = {
  MIN_DURATION, MAX_DURATION,
  parseDuration, fmtDuration, clamp,
  fetchWithRetry, isPollinationsUrl, isAutoDuration, sleep,
  engineInfo, planWorkers, splitFrames, autoSfxTriggers
};
