'use strict';

/**
 * Frame capture (v4): loads the job's HTML into headless Chromium and steps
 * virtual time frame by frame (0 .. duration).
 *
 * v4 capture modes:
 *   - PIPE (default): per-worker JPEG buffers are piped STRAIGHT into a
 *     per-worker FFmpeg process (image2pipe -> H.264 intermediate segment).
 *     Zero intermediate frame files on disk; encoding overlaps with capture.
 *     A 900-frame job writes 0 .jpg files instead of 900.
 *   - PNG-DISK (output.transparent): frames captured with omitBackground to
 *     lossless PNG on disk, then encoded to VP9 yuva420p (alpha) / ProRes 4444.
 *   - JPEG-DISK (legacy, job.engine.pipe === false): the v3 path, kept as a
 *     debugging fallback.
 *
 * Also new in v4:
 *   - preflight: 3-frame smoke check (t≈0.2s / mid / end) BEFORE the full
 *     burn — fails fast (<2s) with diagnostics on pageerror / blank frames.
 *   - arbitrary width x height (4:5, 21:9, custom banners…)
 *   - supersample: 2 -> render at 2x, Lanczos-downscale in compose
 *   - deterministic Math.random + window.rk helpers via runtime.js
 *   - audio-reactive window.renderkit.audio via audio-dsp.js
 *   - window.renderkitAudio() hook: procedural WebAudio rendered by the page
 *     (OfflineAudioContext) is captured to WAV and mixed by compose.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript } = require('./runtime');
const { parseDuration, clamp, planWorkers, splitFrames, engineInfo } = require('./util');

const VIEWPORTS = {
  '16:9': { w: 1920, h: 1080 },
  '9:16': { w: 1080, h: 1920 },
  '1:1': { w: 1080, h: 1080 },
  '4:5': { w: 1080, h: 1350 },
  '3:4': { w: 1080, h: 1440 },
  '21:9': { w: 2560, h: 1080 },
  '2:1': { w: 2160, h: 1080 }
};
const ASPECTS = Object.keys(VIEWPORTS).concat('custom');

function outputSpec(job) {
  const out = job.output || {};
  let vp, aspect;
  if (Number(out.width) > 0 && Number(out.height) > 0) {
    vp = { w: even(Math.round(Number(out.width))), h: even(Math.round(Number(out.height))) };
    aspect = 'custom';
  } else {
    vp = VIEWPORTS[out.aspect || '16:9'] || VIEWPORTS['16:9'];
    aspect = out.aspect || '16:9';
  }
  const dsf = (out.resolution === '4k') ? 2 : 1;
  const ss = (out.supersample === 2 || out.supersample === true) ? 2 : 1;
  const transparent = out.transparent === true;
  const fmt = (['mp4', 'webm', 'gif', 'mov'].includes(out.format) ? out.format : 'mp4');
  const width = vp.w * dsf;
  const height = vp.h * dsf;
  return {
    width, height,
    captureWidth: width * ss,
    captureHeight: height * ss,
    viewport: vp,
    deviceScaleFactor: dsf * ss,          // what Chromium renders at
    supersample: ss,
    fps: Number(out.fps) || 30,
    aspect, resolution: out.resolution === '4k' ? '4k' : '1080p',
    format: fmt,
    transparent,
    jpegQuality: Math.round(clamp(out.jpegQuality, 40, 100, 92))
  };
}
function even(n) { n = Math.max(16, n); return n % 2 ? n + 1 : n; }

async function fetchHtml(job) {
  if (job.html && job.html.trim()) {
    let html = job.html;
    if (job.baseUrl) {
      const base = '<base href="' + String(job.baseUrl).replace(/"/g, '&quot;') + '">';
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, '<head$1>' + base);
      else html = base + html;
    }
    return html;
  }
  if (job.htmlUrl) {
    const res = await fetch(job.htmlUrl, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('htmlUrl fetch failed: HTTP ' + res.status);
    return await res.text();
  }
  throw new Error('job needs "html" (inline HTML document) or "htmlUrl"');
}

/* ---------------------------------------------------------------------------
 * v4 local creative-library routes — serve baked-in copies of three.min.js /
 * gsap.min.js / d3.min.js and system-installed Google Fonts directly from the
 * runner image (fonts.gstatic.com woff2 intercepted and fulfilled locally),
 * so settle() resolves with zero external CDN latency. Gracefully absent on
 * plain ubuntu runners (requests then hit the network as before).
 * ------------------------------------------------------------------------- */
const RK_LIB_DIR = '/opt/rk-libs';
const LIB_FILES = {
  'three.min.js': ['three.js', 'three.min.js', 'three.module.js'],
  'gsap.min.js': ['gsap.min.js', 'gsap.js'],
  'd3.min.js': ['d3.min.js', 'd3.js'],
  'three.module.js': ['three.module.js']
};

function fcMatch(family) {
  try {
    const { spawnSync } = require('child_process');
    const r = spawnSync('fc-match', ['-f', '%{file}', ':' + family], { timeout: 5000 });
    if (r.status === 0) {
      const f = String(r.stdout).trim();
      if (f && fs.existsSync(f) && !/\.ttc$/i.test(f)) return f;
    }
  } catch (e) {}
  return null;
}

async function installLocalAssetRoutes(context, log) {
  const hasLibs = fs.existsSync(RK_LIB_DIR);
  if (!hasLibs) return; // plain runner — no baked libs, use the network
  await context.route('**/*.js', (route) => {
    const u = new URL(route.request().url());
    const base = path.basename(u.pathname);
    const candidates = LIB_FILES[base];
    if (candidates) {
      for (const c of candidates) {
        const local = path.join(RK_LIB_DIR, c);
        if (fs.existsSync(local)) {
          return route.fulfill({ path: local, contentType: 'application/javascript; charset=utf-8' });
        }
      }
    }
    return route.continue();
  });
  await context.route('https://fonts.gstatic.com/**', (route) => {
    try {
      const u = new URL(route.request().url());
      const m = /^\/s\/([a-z0-9-]+)\//i.exec(u.pathname);
      if (m) {
        const family = decodeURIComponent(m[1]).replace(/-/g, ' ');
        const file = fcMatch(family);
        if (file) {
          return route.fulfill({ path: file, contentType: 'font/woff2' });
        }
      }
    } catch (e) {}
    return route.continue();
  });
  log('local asset routes: /opt/rk-libs baked libs + system fonts (zero CDN latency)');
}

async function settle(page, ms) {
  await page.evaluate(async () => {
    const waits = [];
    try { if (document.fonts && document.fonts.ready) waits.push(document.fonts.ready.catch(() => {})); } catch (e) {}
    try {
      for (const img of Array.from(document.images || [])) {
        if (!img.complete) waits.push(new Promise((r) => { img.onload = img.onerror = r; }));
      }
    } catch (e) {}
    if (window.__RK_READY__) { try { const p = window.__RK_READY__; if (p && p.then) waits.push(p.catch(() => {})); } catch (e) {} }
    if (typeof window.renderkitReady === 'function') {
      try { const p = window.renderkitReady(); if (p && p.then) waits.push(p.catch(() => {})); } catch (e) {}
    }
    await Promise.race([
      Promise.all(waits),
      new Promise((r) => window.__RK__.realTimeout(r, 20000))
    ]);
  });
  await page.evaluate(() => window.__RK__.setTime(0));
  if (ms > 0) await page.waitForTimeout(ms);
}

/**
 * v4 BUGFIX: chain onto any user-defined onFrame handler instead of
 * clobbering window.__RK__.onFrame whenever job.captions is non-empty.
 */
async function injectCaptions(page, job, spec) {
  const caps = Array.isArray(job.captions) ? job.captions : [];
  if (!caps.length) return;
  const style = Object.assign(
    { position: 'bottom', size: 0.05, color: '#ffffff', background: 'rgba(0,0,0,0.55)', family: 'Arial, Helvetica, sans-serif', weight: 700, inset: 0.09 },
    job.captionsStyle || {}
  );
  await page.evaluate(({ caps, style, vh }) => {
    const el = document.createElement('div');
    el.id = 'renderkit-captions';
    const pos = style.position === 'top' ? 'top:' + (style.inset * 100) + '%' : (style.position === 'center' ? 'top:50%;transform:translate(-50%,-50%)' : 'bottom:' + (style.inset * 100) + '%');
    el.setAttribute('style',
      'position:fixed;left:50%;transform:translateX(-50%);' + pos + ';max-width:86%;' +
      'padding:0.35em 0.7em;background:' + style.background + ';color:' + style.color + ';' +
      'font-family:' + style.family + ';font-weight:' + style.weight + ';' +
      'font-size:' + Math.round(style.size * vh) + 'px;text-align:center;border-radius:0.3em;' +
      'line-height:1.35;z-index:2147483647;pointer-events:none;white-space:pre-wrap;');
    el.textContent = '';
    document.body.appendChild(el);
    // v4: CHAIN onto the user handler — never clobber it
    const prev = window.__RK__.onFrame;
    window.__RK__.onFrame = function (t) {
      if (typeof prev === 'function') { try { prev(t); } catch (e) {} }
      let text = '';
      for (const c of caps) {
        if (t >= c.start && t < c.end) { text = c.text || ''; break; }
      }
      if (el.textContent !== text) el.textContent = text;
    };
  }, { caps, style, vh: spec.height });
}

/** WAV bytes from a browser AudioBuffer pair (renderkitAudio hook). */
async function capturePageAudio(page, duration, log) {
  const has = await page.evaluate(() => typeof window.renderkitAudio === 'function').catch(() => false);
  if (!has) return null;
  try {
    const b64 = await page.evaluate(async ({ duration }) => {
      const sr = 44100;
      const buf = await window.renderkitAudio(duration, sr);
      if (!buf || typeof buf.getChannelData !== 'function') return null;
      const chs = Math.min(2, buf.numberOfChannels || 1);
      const len = buf.length;
      const bytes = new Uint8Array(44 + len * chs * 2);
      const dv = new DataView(bytes.buffer);
      const wstr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
      wstr(0, 'RIFF'); dv.setUint32(4, 36 + len * chs * 2, true); wstr(8, 'WAVE');
      wstr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, chs, true);
      dv.setUint32(24, sr, true); dv.setUint32(28, sr * chs * 2, true); dv.setUint16(32, chs * 2, true); dv.setUint16(34, 16, true);
      wstr(36, 'data'); dv.setUint32(40, len * chs * 2, true);
      const chans = [];
      for (let c = 0; c < chs; c++) chans.push(buf.getChannelData(c));
      let o = 44;
      for (let i = 0; i < len; i++) {
        for (let c = 0; c < chs; c++) {
          let v = chans[c][i]; v = v < -1 ? -1 : v > 1 ? 1 : v;
          dv.setInt16(o, Math.round(v * 32767), true); o += 2;
        }
      }
      let bin = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
      return btoa(bin);
    }, { duration });
    if (!b64) return null;
    return Buffer.from(b64, 'base64');
  } catch (e) {
    log('renderkitAudio hook failed (skipping page audio): ' + e.message);
    return null;
  }
}

/* ---------------------------------------------------------------------------
 * per-segment FFmpeg pipe writer
 * ------------------------------------------------------------------------- */
function spawnSegmentEncoder({ segFile, fps, quality, log, tag }) {
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', '-',
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10',
    '-pix_fmt', 'yuv420p', '-r', String(fps), segFile
  ];
  const ff = spawn('ffmpeg', args);
  ff.stderr.on('data', (d) => log(tag + ' ffmpeg(seg): ' + String(d).trim().slice(0, 200)));
  let failed = false;
  ff.on('error', (e) => { failed = true; log(tag + ' ffmpeg spawn failed: ' + e.message); });
  const write = (buf) => {
    if (failed) throw new Error('segment encoder crashed');
    return new Promise((resolve) => {
      if (!ff.stdin.write(buf)) ff.stdin.once('drain', () => resolve(true));
      else resolve(false);
    });
  };
  const finish = () => new Promise((resolve, reject) => {
    ff.stdin.end();
    ff.on('close', (code) => {
      if (code !== 0) return reject(new Error('segment encoder exit ' + code + ' — ' + segFile));
      if (!fs.existsSync(segFile) || fs.statSync(segFile).size < 1000) {
        return reject(new Error('segment encoder produced empty ' + segFile));
      }
      resolve(segFile);
    });
  });
  const kill = () => { try { ff.kill('SIGKILL'); } catch (e) {} };
  return { write, finish, kill, proc: ff };
}

/** capture one contiguous frame range [start,end) in its own browser. */
async function captureSegment({ job, spec, html, framesDir, seg, log, tag, duration, fps, onFrame, mode, outDir, extra }) {
  const { chromium } = require('playwright');
  const total = Math.max(1, Math.round(duration * fps));
  const segLen = seg.end - seg.start;
  const background = job.background || '#000000';
  const transparent = mode === 'png';

  const browser = await chromium.launch({
    args: [
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      '--mute-audio',
      // software WebGL fallback (SwiftShader) — headless Chrome 129+ disables
      // it by default; this flag re-enables it. NOTE: do NOT add
      // --use-angle=swiftshader — it forces ALL compositing through software
      // GL and makes CSS filters (blur etc.) 10-50x slower.
      '--enable-unsafe-swiftshader'
    ]
  });
  const t0 = Date.now();
  let encoder = null;
  const segFile = path.join(outDir, 'seg-' + seg.w + '.mp4');
  try {
    const context = await browser.newContext({
      // viewport x deviceScaleFactor = capture resolution (supersample-aware)
      viewport: { width: spec.viewport.w, height: spec.viewport.h },
      deviceScaleFactor: spec.deviceScaleFactor
    });
    await context.addInitScript(VIRTUAL_RUNTIME);
    await context.addInitScript(RK_HELPERS);
    await context.addInitScript(bootstrapScript(job, extra));
    await installLocalAssetRoutes(context, log);
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()); });

    await page.setContent(html, { waitUntil: 'load', timeout: 120000 });
    if (transparent) {
      // alpha output: neutralize opaque page backgrounds, keep content visible
      await page.addStyleTag({ content: 'html{background:transparent}body{background:transparent !important}' });
    }
    await page.addStyleTag({ content: 'html{background:' + (transparent ? 'transparent' : background) + '}' });
    await settle(page, Math.min(Number(job.settleMs ?? 300), 30000));
    await injectCaptions(page, job, spec);

    // page-generated WebAudio (renderkitAudio hook) — capture once, on worker 0
    if (seg.w === 0) {
      const wavBuf = await capturePageAudio(page, duration, log);
      if (wavBuf) {
        const wavPath = path.join(outDir, 'page-audio.wav');
        fs.writeFileSync(wavPath, wavBuf);
        job.__pageAudio = wavPath;
        log('renderkitAudio: captured ' + (wavBuf.length / 1048576).toFixed(2) + ' MB WAV from the page');
      }
    }

    const rkErrors = await page.evaluate(() => (window.__RK__ && window.__RK__.errors) || []).catch(() => []);
    if (rkErrors.length) log(tag + ' page runtime errors (first 5): ' + rkErrors.slice(0, 5).join(' | ').slice(0, 600));

    if (mode === 'pipe') {
      encoder = spawnSegmentEncoder({ segFile, fps, quality: spec.jpegQuality, log, tag });
    }

    for (let i = seg.start; i < seg.end; i++) {
      const t = i / fps;
      try {
        await page.evaluate(async (tt) => { await window.__RK__.setTime(tt); }, t);
      } catch (e) {
        throw new Error('page crashed/eval failed at frame ' + i + ': ' + e.message);
      }
      let shotErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (mode === 'pipe') {
            const buf = await page.screenshot({
              type: 'jpeg', quality: spec.jpegQuality,
              animations: 'allow', caret: 'hide', timeout: 90000
            });
            await encoder.write(buf);
          } else {
            await page.screenshot({
              path: path.join(framesDir, (transparent ? 'f' : 'f') + String(i).padStart(6, '0') + (transparent ? '.png' : '.jpg')),
              type: transparent ? 'png' : 'jpeg',
              quality: transparent ? undefined : spec.jpegQuality,
              omitBackground: !!transparent,
              animations: 'allow', caret: 'hide', timeout: 90000
            });
          }
          shotErr = null;
          break;
        } catch (e) {
          shotErr = e;
          if (attempt === 0) {
            log(tag + ' screenshot timeout at frame ' + i + ' — retrying with a longer budget ' +
                '(heavy CSS filters like large blur() are expensive on 2-vCPU runners)');
            await page.waitForTimeout(2000);
          }
        }
      }
      if (shotErr) throw new Error('screenshot failed at frame ' + i + ': ' + shotErr.message);
      const done = i - seg.start + 1;
      if (onFrame) onFrame();
      if (done % Math.max(30, Math.round(fps)) === 0 || i === seg.end - 1) {
        log(tag + ' frame ' + done + '/' + segLen + ' (t=' + t.toFixed(2) + 's)');
      }
    }
    if (pageErrors.length) {
      log(tag + ' page console/page errors (' + pageErrors.length + ', first 5): ' + pageErrors.slice(0, 5).join(' | ').slice(0, 600));
    }
    let out = null;
    if (encoder) {
      out = await encoder.finish();
      log(tag + ' segment encoded -> ' + path.basename(out));
    }
    log(tag + ' segment done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + segLen + ' frames)');
    return out;
  } finally {
    if (encoder) { try { encoder.kill(); } catch (e) {} }
    await browser.close().catch(() => {});
  }
}

/* ---------------------------------------------------------------------------
 * v4 preflight: 3-frame smoke check — fail in <2 s instead of burning a
 * full runner on a broken scene.
 * ------------------------------------------------------------------------- */
async function preflight({ job, spec, html, duration, fps, extra, log }) {
  if (job.engine && job.engine.skipPreflight === true) return;
  const { chromium } = require('playwright');
  let browser;
  const probeTs = [Math.min(0.2, duration / 2), duration / 2, Math.max(0, duration - 0.1)];
  const diag = [];
  try {
    browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio', '--enable-unsafe-swiftshader'] });
    const context = await browser.newContext({
      viewport: { width: spec.viewport.w, height: spec.viewport.h },
      deviceScaleFactor: 1
    });
    await context.addInitScript(VIRTUAL_RUNTIME);
    await context.addInitScript(RK_HELPERS);
    await context.addInitScript(bootstrapScript(job, extra));
    await installLocalAssetRoutes(context, log);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    await settle(page, 300);
    await injectCaptions(page, job, spec);
    const sizes = [];
    for (const t of probeTs) {
      try {
        await page.evaluate(async (tt) => { await window.__RK__.setTime(tt); }, t);
        const buf = await page.screenshot({ type: 'jpeg', quality: 80, animations: 'allow', caret: 'hide', timeout: 30000 });
        sizes.push({ t, bytes: buf.length });
      } catch (e) {
        diag.push('probe t=' + t.toFixed(2) + 's crashed: ' + e.message);
      }
    }
    const rkErrors = await page.evaluate(() => (window.__RK__ && window.__RK__.errors) || []).catch(() => []);
    if (rkErrors.length) errors.push(...rkErrors.slice(0, 3));
    // a solid-black 1920x1080 JPEG at q80 is ~6-10 KB; real content is far
    // bigger. Threshold scales with the probe's pixel area (full-HD baseline).
    const px = spec.viewport.w * spec.viewport.h;
    const blankLimit = Math.max(4000, Math.round(px / (1920 * 1080) * 11000));
    const blank = sizes.filter((s) => s.bytes < blankLimit).length;
    const missing = probeTs.length - sizes.length;
    if (errors.length) {
      throw new Error('preflight: page errors — ' + errors.slice(0, 4).join(' | ').slice(0, 500));
    }
    if (missing === probeTs.length) {
      throw new Error('preflight: all probe frames failed to capture' + (diag.length ? ' — ' + diag[0] : ''));
    }
    if (sizes.length && blank === sizes.length) {
      throw new Error('preflight: all ' + sizes.length + ' probe frames look blank/black (' +
        sizes.map((s) => s.bytes + 'B@' + s.t.toFixed(1) + 's').join(' ') +
        ') — check that your scene draws visible content before ' + probeTs[0] + 's');
    }
    log('preflight: OK (' + sizes.map((s) => Math.round(s.bytes / 1024) + 'KB@' + s.t.toFixed(1) + 's').join(' · ') + ')');
  } finally {
    await browser && browser.close().catch(() => {});
  }
}

async function captureFrames({ job, framesDir, log, onProgress, outDir, extra }) {
  const spec = outputSpec(job);
  const fps = spec.fps;
  const duration = clamp(parseDuration(job.duration), 0.5, 3600, 6);
  const total = Math.max(1, Math.round(duration * fps));

  const { workers, info } = planWorkers(job, total);
  const segments = splitFrames(total, workers);

  fs.mkdirSync(framesDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const html = await fetchHtml(job);

  const pipeDisabled = job.engine && (job.engine.pipe === false);
  const mode = spec.transparent ? 'png' : (pipeDisabled ? 'disk' : 'pipe');

  log('engine: ' + info.cores + ' cores (' + info.model + '), ' + info.memGB + ' GB RAM — ' + workers +
      ' parallel capture worker(s), ' + segments.length + ' segment(s) — mode: ' + mode +
      (spec.supersample > 1 ? ' (supersample x' + spec.supersample + ')' : '') +
      (spec.transparent ? ' (alpha)' : ''));
  log('viewport ' + spec.viewport.w + 'x' + spec.viewport.h + ' -> capture ' + spec.captureWidth + 'x' + spec.captureHeight +
      ' -> output ' + spec.width + 'x' + spec.height + ', ' + fps + 'fps, ' + total + ' frames, ' + duration + 's');

  // ---- v4 preflight (fail fast on broken pages) ----
  await preflight({ job, spec, html, duration, fps, extra, log });

  const t0 = Date.now();
  let capturedSoFar = 0;
  const onFrame = () => {
    capturedSoFar++;
    if (onProgress) onProgress(capturedSoFar / total, capturedSoFar, total);
  };

  const segFiles = [];
  if (segments.length === 1) {
    const out = await captureSegment({ job, spec, html, framesDir, seg: segments[0], log, tag: '[cap]', duration, fps, onFrame, mode, outDir, extra });
    if (out) segFiles.push(out);
  } else {
    const results = await Promise.all(segments.map((seg) =>
      captureSegment({ job, spec, html, framesDir, seg, log, tag: '[cap w' + seg.w + ']', duration, fps, onFrame, mode, outDir, extra })
        .then((out) => { if (out) segFiles.push(out); return out; })
        .catch((e) => { e.__seg = seg.w; throw e; })
    ));
    const captured = results.filter(Boolean).reduce((a, b) => a + 1, 0);
    if (mode === 'pipe' && captured !== segments.length) {
      throw new Error('parallel capture mismatch: ' + captured + '/' + segments.length + ' segments encoded');
    }
  }

  if (mode === 'disk' || mode === 'png') {
    // verify the sequence is complete & contiguous (ffmpeg needs f000000..fNNNNNN)
    const ext = mode === 'png' ? '.png' : '.jpg';
    for (let i = 0; i < total; i++) {
      const p = path.join(framesDir, 'f' + String(i).padStart(6, '0') + ext);
      if (!fs.existsSync(p)) throw new Error('frame missing after capture: ' + path.basename(p));
    }
    log('capture done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + workers + ' worker(s), ' + total + ' frames on disk)');
    return { total, fps, duration, spec, workers, segments: [], mode, framesDir };
  }

  log('capture done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + workers + ' worker(s), ' + total +
      ' frames piped, 0 disk writes)');
  return { total, fps, duration, spec, workers, segments: segFiles.sort(), mode: 'pipe' };
}

module.exports = { captureFrames, outputSpec, VIEWPORTS, ASPECTS };
