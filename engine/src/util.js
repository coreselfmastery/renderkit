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
 * v12.4: auto reserves one core for the OS + node + the per-worker ffmpeg
 * encoders — 4 Chromium instances on a 4-vCPU runner fought each other for
 * CPU and LOST more to contention than they won in parallelism. Auto now
 * floors at cores-1 (3 on the standard 4-vCPU runner).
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
    const autoCap = Math.max(1, Math.min(info.cores - 1, memCap, 4));
    workers = Math.max(1, autoCap);
  }
  if (!isFinite(workers) || workers < 1) workers = 1;
  if (totalFrames < 48 || workers === 1) workers = 1;
  else workers = Math.min(workers, Math.max(1, Math.floor(totalFrames / 24)));
  return { workers, info };
}

/**
 * v13 (F1): COST-BALANCED split. The even split gave the 20-runner fan-out a
 * 17.6s median vs a 28.6s slowest chunk (11 min of idle runner time) because
 * frames with heavy multi-track windows cost far more than empty ones. This
 * weighs each frame by its active visual tracks and cuts CONTIGUOUS segments
 * with ~equal cost (frame counts may differ; concat order is untouched).
 * Deterministic: a pure function of (job, total, workers, fps).
 */
const COST_WEIGHTS = { text: 0.3, shape: 0.4, counter: 0.4, sticker: 0.4, graphic: 0.4, image: 0.5, scene3d: 1.2, video: 1.5, audio: 0.05, bgm: 0.02, vo: 0.05 };
function splitFramesCost(job, total, workers, fps) {
  if (workers <= 1) return splitFrames(total, workers);
  const tracks = (job && job.timeline && Array.isArray(job.timeline.tracks)) ? job.timeline.tracks : [];
  if (!tracks.length) return splitFrames(total, workers);
  fps = Number(fps) || 30;
  const spans = [];
  for (const t of tracks) {
    if (!t) continue;
    const w = COST_WEIGHTS[t.type] != null ? COST_WEIGHTS[t.type] : 0.3;
    if (!w) continue;
    spans.push({ s: Math.max(0, Number(t.start) || 0) * fps, e: (t.end != null ? Number(t.end) : Number(t.end == null ? total / fps : t.end)) * fps, w });
  }
  if (!spans.length) return splitFrames(total, workers);
  for (const sp of spans) if (!Number.isFinite(sp.e) || sp.e > total) sp.e = total;
  const cost = new Float64Array(total);
  const active = [];
  let totalCost = 0;
  // O(total * active) worst case; active spans stay small in practice
  spans.sort((a, b) => a.s - b.s);
  let cursor = 0;
  for (let f = 0; f < total; f++) {
    while (cursor < spans.length && spans[cursor].s <= f) { active.push(spans[cursor]); cursor++; }
    let c = 1;
    for (let i = active.length - 1; i >= 0; i--) if (active[i].e <= f) active.splice(i, 1);
    for (const sp of active) c += sp.w;
    cost[f] = c;
    totalCost += c;
  }
  const target = totalCost / workers;
  const out = [];
  let acc = 0, start = 0, made = 0;
  for (let f = 0; f < total; f++) {
    acc += cost[f];
    if (made < workers - 1 && acc >= target * (made + 1) * 0.98 && f + 1 < total - (workers - made - 1)) {
      out.push({ start, end: f + 1, w: made });
      made++;
      start = f + 1;
    }
  }
  if (start < total) out.push({ start, end: total, w: made });
  while (out.length < workers && out.length) { // degenerate collapse
    const last = out[out.length - 1];
    if (last.end - last.start > 1) { const mid = Math.floor((last.start + last.end) / 2); last.end = mid; out.push({ start: mid, end: total, w: out.length }); }
    else break;
  }
  return out.length ? out : splitFrames(total, workers);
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
      // v12.4: every retry attempt goes through the SSRF guard — this is the
      // path ALL downloaded assets take (downloadAsset), so a hostile job src
      // pointing at 169.254.169.254 / 10.x / localhost dies here, and so does
      // a public URL that 302s into private space (each hop re-validated).
      res = await safeFetch(url, {
        method,
        headers: opts.headers,
        maxRedirects: opts.maxRedirects != null ? opts.maxRedirects : 3,
        timeoutMs,
        maxBytes: opts.maxBytes != null ? opts.maxBytes : 2 * 1024 * 1024 * 1024,
        allowPrivate: opts.allowPrivate
      });
      if (res.ok) return res;
      const sc = res.status;
      if (sc === 429 || sc === 402 || (sc >= 500 && sc <= 504)) { lastErr = new Error('HTTP ' + sc); continue; }
      return res; // 404/403/…: retrying is pointless — hand back for the caller to report
    } catch (e) {
      lastErr = e; // network error / timeout / SSRF block — retry
      if (/^SSRF:/.test(String(e.message))) throw e; // deterministic guard hit — fail fast, no retry
    }
  }
  if (res) return res;
  throw lastErr || new Error('fetch failed: ' + String(url).slice(0, 140));
}

const POLLINATIONS_RE = /^https?:\/\/(?:[a-z0-9-]+\.)*pollinations\.ai\//i;
function isPollinationsUrl(u) { return POLLINATIONS_RE.test(String(u || '')); }
function isAutoDuration(v) { return typeof v === 'string' && v.trim().toLowerCase() === 'auto'; }

/* ---------------------------------------------------------------------------
 * safeFetch — v12.4 SSRF guard. EVERY URL that originates from job data
 * (htmlUrl, --job <url>, asset srcs, lut URLs, webhooks, stock queries) must
 * be fetched through this. Blocks:
 *   - non-http(s) schemes (file:, ftp:, about:, …)
 *   - literal private/loopback/link-local targets: 0.0.0.0/8, 10/8,
 *     100.64/10 (CGNAT), 127/8, 169.254/16 (incl. the 169.254.169.254 cloud
 *     metadata IPs), 172.16/12, 192.168/16, multicast/reserved v4, v6 ::1,
 *     fc00::/7, fe80::/10, 2001:db8::/32, IPv4-mapped v6
 *   - localhost / *.local / *.internal / *.localhost hostnames
 *   - hostnames whose DNS resolves into private space (every address checked)
 *   - redirect chains deeper than maxRedirects — each hop is re-validated,
 *     because "public URL that 302s to 169.254.169.254" is the classic bypass
 *   - responses larger than maxBytes (mid-stream abort, not just the header)
 *
 * Escape hatch: RK_ALLOW_PRIVATE_FETCH=1 (local docker renders that point
 * htmlUrl at a dev server). Known limit: DNS rebinding TOCTOU races the
 * connect-time re-resolution — this is defense-in-depth for a render farm,
 * not a hardened egress proxy.
 * ------------------------------------------------------------------------- */
const dnsPromises = (() => { try { return require('dns').promises; } catch (e) { return null; } })();
const RK_ALLOW_PRIVATE = () => process.env.RK_ALLOW_PRIVATE_FETCH === '1';

function _v4ToInt(ip) {
  const p = ip.split('.');
  return (((+p[0] << 24) | (+p[1] << 16) | (+p[2] << 8) | +p[3]) >>> 0);
}
const PRIVATE_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
];
function isBlockedIp(ip) {
  if (typeof ip !== 'string' || !ip) return true;
  ip = ip.replace(/^\[/, '').replace(/\]$/, ''); // URL hostnames keep [ ] around v6 literals
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
    const i = _v4ToInt(ip);
    for (const [base, bits] of PRIVATE_V4) {
      const mask = bits === 0 ? 0 : ((~0 << (32 - bits)) >>> 0);
      if ((i & mask) === (_v4ToInt(base) & mask)) return true;
    }
    return false;
  }
  if (ip.includes(':')) {
    const v6 = ip.toLowerCase().replace(/%.*$/, '');
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v6);
    if (mapped) return isBlockedIp(mapped[1]);
    if (v6 === '::' || v6 === '::1') return true;
    const g = v6.split(':');
    const first = parseInt(g[0] || '0', 16) || 0;
    const second = parseInt(g[1] || '0', 16) || 0;
    if ((first & 0xfe00) === 0xfc00) return true;          // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true;          // fe80::/10 link-local
    if (first === 0x2001 && second === 0x0db8) return true; // 2001:db8::/32 docs
    return false;
  }
  return true; // unparseable target — refuse
}

async function assertSafeUrl(rawUrl, opts) {
  let u;
  try { u = new URL(String(rawUrl)); }
  catch (e) { throw new Error('SSRF: invalid URL ' + String(rawUrl).slice(0, 80)); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('SSRF: blocked scheme "' + u.protocol + '" — only http(s) may be fetched (local docker dev: RK_ALLOW_PRIVATE_FETCH=1)');
  }
  if (RK_ALLOW_PRIVATE() || (opts && opts.allowPrivate)) return u;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('SSRF: blocked host "' + host + '" (local docker dev: RK_ALLOW_PRIVATE_FETCH=1)');
  }
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host.includes(':')) {
    if (isBlockedIp(host)) throw new Error('SSRF: blocked address ' + host + ' (private/loopback/metadata range)');
    return u;
  }
  if (dnsPromises) {
    let addrs = [];
    try { addrs = await dnsPromises.lookup(host, { all: true }); }
    catch (e) { throw new Error('SSRF: DNS lookup failed for ' + host); }
    if (!addrs.length) throw new Error('SSRF: no addresses for ' + host);
    for (const a of addrs) {
      if (isBlockedIp(a.address)) throw new Error('SSRF: ' + host + ' resolves to private address ' + a.address);
    }
  }
  return u;
}

function _guardBody(body, maxBytes, label) {
  if (!body || typeof body.getReader !== 'function' || maxBytes <= 0) return body;
  let n = 0;
  let reader = null;
  return new ReadableStream({
    async start(controller) {
      reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.byteLength;
          if (n > maxBytes) {
            try { await reader.cancel(); } catch (e) {}
            controller.error(new Error('SSRF: response from ' + label + ' exceeded size cap ' + maxBytes + 'B mid-stream'));
            return;
          }
          controller.enqueue(value);
        }
        controller.close();
      } catch (e) { try { controller.error(e); } catch (e2) {} }
    },
    cancel(reason) { try { if (reader) reader.cancel(reason); else body.cancel(reason); } catch (e) {} }
  });
}

async function safeFetch(rawUrl, opts = {}) {
  const maxRedirects = Math.max(0, Math.min(Number(opts.maxRedirects != null ? opts.maxRedirects : 3), 5));
  const timeoutMs = Number(opts.timeoutMs) || 10000;
  const maxBytes = opts.maxBytes == null ? 64 * 1024 * 1024 : Number(opts.maxBytes);
  let href = String(rawUrl);
  let hop = 0;
  for (;;) {
    const u = await assertSafeUrl(href, opts);
    const res = await fetch(u.href, {
      method: opts.method || 'GET',
      headers: opts.headers,
      body: opts.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (hop >= maxRedirects) throw new Error('SSRF: too many redirects (> ' + maxRedirects + ') fetching ' + String(rawUrl).slice(0, 90));
      hop++;
      href = new URL(res.headers.get('location'), u.href).href; // relative Location: resolved, then re-validated
      try { res.body && res.body.cancel(); } catch (e) {}
      continue;
    }
    if (maxBytes > 0) {
      const len = parseInt(res.headers.get('content-length') || '0', 10);
      if (len && len > maxBytes) throw new Error('SSRF: response from ' + u.host + ' is ' + len + 'B > cap ' + maxBytes + 'B');
      try {
        return new Response(_guardBody(res.body, maxBytes, u.host), { status: res.status, statusText: res.statusText, headers: res.headers });
      } catch (e) { return res; } // exotic runtimes without streamable Response — size still header-checked
    }
    return res;
  }
}

module.exports = { splitFramesCost,
  MIN_DURATION, MAX_DURATION,
  parseDuration, fmtDuration, clamp,
  fetchWithRetry, isPollinationsUrl, isAutoDuration, sleep,
  engineInfo, planWorkers, splitFrames, autoSfxTriggers,
  safeFetch, assertSafeUrl, isBlockedIp
};
