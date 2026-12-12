'use strict';

/**
 * Frame capture (v5/v7): loads the job's HTML into headless Chromium and steps
 * virtual time frame by frame (0 .. duration). v7 adds captureStills() —
 * graphic jobs (thumbnails / banners / logos / carousels / posts) render
 * still PNG/JPG images instead of video.
 *
 * Capture modes:
 *   - PIPE (default): per-worker JPEG buffers piped STRAIGHT into a
 *     per-worker FFmpeg process (image2pipe -> H.264 intermediate segment).
 *     Zero intermediate frame files on disk.
 *   - PNG-DISK (output.transparent): alpha frames to lossless PNG, encoded
 *     to VP9 yuva420p / ProRes 4444.
 *   - JPEG-DISK (job.engine.pipe === false): legacy debugging fallback.
 *
 * v5 additions:
 *   - output.subframes: 2|3 — true shutter-blur motion blur. N sub-exposures
 *     per output frame are captured (t + s/(fps*N)) and averaged inside the
 *     segment encoder with tmix — real 180-degree cinema blur, no tmix ghosting
 *     of finished frames.
 *   - output.draft: 540p @ 15fps fast preview render.
 *   - job.seed: deterministic re-renders (PRNG seeded per frame ^ job seed).
 *   - security: file:// and other non-http(s) schemes are blocked via
 *     Playwright routes — untrusted job HTML can't read runner files.
 *   - GPU auto-detect: hardware GL flags when /dev/dri is present.
 *   - word-level kinetic captions (job.words / captions[].words) with
 *     built-in retention styles (hormozi-pop, karaoke-fill, highlight-pill,
 *     typewriter, blur-reveal) — chained onto any user onFrame handler.
 *   - baked SFX manifest injected as window.renderkit.sfx.list.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript } = require('./runtime');
  const { parseDuration, clamp, planWorkers, splitFrames, splitFramesCost, engineInfo, fetchWithRetry, isPollinationsUrl, MAX_DURATION, safeFetch } = require('./util');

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

const RK_LIB_DIR = '/opt/rk-libs';
const RK_SFX_DIR = fs.existsSync('/opt/rk-sfx') ? '/opt/rk-sfx' : path.resolve(__dirname, '../../sfx-pack');
const LIB_FILES = {
  'three.min.js': ['three.js', 'three.min.js', 'three.module.js'],
  'three.module.js': ['three.module.js'],
  'gsap.min.js': ['gsap.min.js', 'gsap.js'],
  'd3.min.js': ['d3.min.js', 'd3.js'],
  'pixi.min.js': ['pixi.min.js', 'pixi.js'],
  'p5.min.js': ['p5.min.js', 'p5.js'],
  'matter.min.js': ['matter.min.js', 'matter.js'],
  'lottie.min.js': ['lottie.min.js', 'lottie-web.min.js'],
  'rough.min.js': ['rough.min.js', 'rough.js'],
  'echarts.min.js': ['echarts.min.js', 'echarts.js'],
  'opentype.min.js': ['opentype.min.js', 'opentype.js'],
  'preact.min.js': ['preact.min.js', 'preact.umd.js'],
  'htm.min.js': ['htm.min.js', 'htm.js'],
  'tone.min.js': ['tone.min.js', 'Tone.js'],
  'katex.min.js': ['katex.min.js', 'katex.js'],
  'prism.min.js': ['prism.min.js', 'prism-core.min.js'],
  'mermaid.min.js': ['mermaid.min.js', 'mermaid.js'],
  'flubber.min.js': ['flubber.min.js', 'flubber.js'],
  'tailwind.js': ['tailwind.js', 'cdn.tailwindcss.com.js'],
  'topojson.min.js': ['topojson.min.js', 'topojson-client.min.js'],
  'tsparticles.min.js': ['tsparticles.bundle.min.js', 'tsparticles.min.js']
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
  let width = vp.w, height = vp.h;
  const dsf = (out.resolution === '4k') ? 2 : 1;
  const ss = (out.supersample === 2 || out.supersample === true) ? 2 : 1;
  const transparent = out.transparent === true;
  const fmt = (['mp4', 'webm', 'gif', 'mov'].includes(out.format) ? out.format : 'mp4');
  // v5 draft mode: 540p on the short side @ 15fps — timing/framing checks in seconds
  const draft = out.draft === true;
  if (draft) {
    const k = 540 / Math.min(vp.w, vp.h);
    width = even(Math.round(vp.w * k));
    height = even(Math.round(vp.h * k));
  } else {
    width = vp.w * dsf;
    height = vp.h * dsf;
  }
  const subframes = [2, 3].includes(Number(out.subframes)) ? Number(out.subframes) : 1;
  return {
    width, height,
    captureWidth: width * ss,
    captureHeight: height * ss,
    viewport: { w: draft ? width : vp.w, h: draft ? height : vp.h },
    deviceScaleFactor: draft ? 1 : (dsf * ss),
    supersample: ss,
    fps: draft ? 15 : (Number(out.fps) || 30),
    aspect, resolution: draft ? 'draft' : (out.resolution === '4k' ? '4k' : '1080p'),
    format: fmt,
    transparent,
    draft,
    subframes,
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
    // v12.4: SSRF-guarded — job.htmlUrl is user data; without the guard a
    // crafted job could point the runner at 169.254.169.254 / internal hosts.
    const res = await safeFetch(job.htmlUrl, { timeoutMs: 60000, maxBytes: 8 * 1024 * 1024 });
    if (!res.ok) throw new Error('htmlUrl fetch failed: HTTP ' + res.status);
    return await res.text();
  }
  throw new Error('job needs "html" (inline HTML document) or "htmlUrl"');
}

/* ---------------------------------------------------------------------------
 * local creative-library routes — baked libs (/opt/rk-libs), fonts, three
 * examples, katex/prism/twemoji assets and the studio SFX pack, all served
 * from the runner image so settle() resolves with zero CDN latency.
 * ------------------------------------------------------------------------- */
async function installLocalAssetRoutes(context, log) {
  const hasLibs = fs.existsSync(RK_LIB_DIR);
  // ---- v5 security: block file:// + non-http(s) schemes (always on) ----
  await context.route(/^(file|ftp|sftp|data\/filesystem|blob):.*/i, (route) => {
    log('security: blocked non-http(s) request ' + String(route.request().url()).slice(0, 90));
    try { return route.abort(); } catch (e) {}
  });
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
    // three.js examples (GLTFLoader, EffectComposer, UnrealBloomPass…)
    if (/three\/(examples|addons)\//i.test(u.pathname)) {
      const exBase = path.basename(u.pathname);
      const exLocal = path.join(RK_LIB_DIR, 'three-examples', exBase);
      if (fs.existsSync(exLocal)) {
        return route.fulfill({ path: exLocal, contentType: 'application/javascript; charset=utf-8' });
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
  // katex / prism / mermaid CSS + fonts (basename match)
  await context.route(/(katex|prism|mermaid)[^?]*\.(css|woff2?|ttf)$/i, (route) => {
    const u = new URL(route.request().url());
    const local = path.join(RK_LIB_DIR, path.basename(u.pathname));
    if (fs.existsSync(local)) {
      const ct = /\.css$/i.test(u.pathname) ? 'text/css' : (/\.woff2$/i.test(u.pathname) ? 'font/woff2' : 'font/ttf');
      return route.fulfill({ path: local, contentType: ct });
    }
    return route.continue();
  });
  // twemoji SVG/PNG pack (jsdelivr twitter/twemoji CDN URLs -> local)
  await context.route(/twemoji|twimg\.com\/emoji/i, (route) => {
    const u = new URL(route.request().url());
    const m = /([0-9a-f-]+)\.(svg|png)$/i.exec(u.pathname);
    if (m) {
      const local = path.join(RK_LIB_DIR, 'twemoji', m[1] + '.' + m[2]);
      if (fs.existsSync(local)) {
        return route.fulfill({ path: local, contentType: m[2] === 'svg' ? 'image/svg+xml' : 'image/png' });
      }
    }
    return route.continue();
  });
  // v11 (M35): /opt/rk-geo + /opt/rk-hdri were baked into the image but NEVER
  // served — dead weight. world-atlas / topojson CDN URLs now resolve locally.
  const RK_GEO_DIR = '/opt/rk-geo';
  const RK_HDRI_DIR = '/opt/rk-hdri';
  await context.route(/world-atlas|world-110m|world-50m|countries-110m|land-110m/i, (route) => {
    if (fs.existsSync(RK_GEO_DIR)) {
      const u = new URL(route.request().url());
      const base = path.basename(u.pathname);
      const local = path.join(RK_GEO_DIR, base);
      if (fs.existsSync(local)) {
        return route.fulfill({ path: local, contentType: 'application/json' });
      }
    }
    return route.continue();
  });
  await context.route(/(studio-grey|warm-sunset|cool-blue)\.hdr/i, (route) => {
    const u = new URL(route.request().url());
    const m = /(studio-grey|warm-sunset|cool-blue)\.hdr/i.exec(u.pathname);
    if (m && fs.existsSync(RK_HDRI_DIR)) {
      const local = path.join(RK_HDRI_DIR, m[1] + '.hdr');
      if (fs.existsSync(local)) {
        return route.fulfill({ path: local, contentType: 'application/octet-stream' });
      }
    }
    return route.continue();
  });
  log('local asset routes: /opt/rk-libs baked libs + fonts + geo + hdri (zero CDN latency) · file:// blocked');
}

function listSfxNames() {
  try {
    if (fs.existsSync(RK_SFX_DIR)) {
      return fs.readdirSync(RK_SFX_DIR)
        .filter((f) => /\.wav$/i.test(f))
        .map((f) => f.replace(/\.wav$/i, ''))
        .sort();
    }
  } catch (e) {}
  return [];
}

/** GPU auto-detect: hardware GL when /dev/dri exists, SwiftShader otherwise. */
let _glLogged = false;
function launchArgs(log) {
  const args = [
    '--force-color-profile=srgb',
    '--hide-scrollbars',
    '--mute-audio',
    '--disable-dev-shm-usage',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader'
  ];
  const gl = process.env.RK_GL;
  const hasDri = fs.existsSync('/dev/dri');
  if (gl === 'angle' || (!gl && hasDri)) {
    args.push('--use-gl=angle', '--use-angle=gpu');
    if (log && !_glLogged) { _glLogged = true; log('gl: hardware ANGLE GPU (/dev/dri)'); }
  } else {
    if (gl === 'swiftshader' || !hasDri) args.push('--use-angle=swiftshader');
    if (log && !_glLogged) { _glLogged = true; log('gl: SwiftShader software WebGL (no /dev/dri GPU device on runner)'); }
  }
  return args;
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

/* ---------------------------------------------------------------------------
 * v5 word-level kinetic captions — chained onto any user onFrame handler.
 * Styles: classic (default) | hormozi-pop | karaoke-fill | highlight-pill |
 * typewriter | blur-reveal. Uses job.words / captions[].words when present.
 * ------------------------------------------------------------------------- */
async function injectCaptions(page, job, spec) {
  const tracks = [];
  // primary track (legacy shape) + optional extra tracks (job.captionsTracks)
  const primary = Array.isArray(job.captions) ? job.captions : [];
  if (primary.length) {
    const cs = Object.assign({ position: 'bottom', size: 0.046, color: '#ffffff', background: 'rgba(6,8,14,0.72)', family: 'Arial, Helvetica, sans-serif', weight: 800, inset: 0.075 }, job.captionsStyle || {});
    tracks.push({ caps: primary, style: cs });
  }
  for (const t of (Array.isArray(job.captionsTracks) ? job.captionsTracks : [])) {
    if (Array.isArray(t.captions) && t.captions.length) {
      tracks.push({ caps: t.captions, style: Object.assign({ position: t.position || 'top', size: (t.size || 0.04), color: t.color || '#ffe14d', background: 'none', family: t.family || 'Arial, Helvetica, sans-serif', weight: 800, inset: t.inset || 0.06, mode: t.mode || 'pill' }, t) });
    }
  }
  if (!tracks.length) return;
  const words = [];
  for (const tr of tracks) {
    for (const c of tr.caps) {
      for (const w of (Array.isArray(c.words) ? c.words : [])) {
        if (w && typeof w.word === 'string') words.push({ word: w.word, start: Number(w.start), end: Number(w.end != null ? w.end : Number(w.start) + 0.3), emphasis: !!(w.emphasis || c.emphasis), color: w.color || tr.style.color });
      }
    }
  }
  const vw = (spec && spec.viewport && spec.viewport.w) || (spec && spec.width) || 1920;
  const vh = (spec && spec.viewport && spec.viewport.h) || (spec && spec.height) || 1080;
  await page.evaluate(({ tracks, words, vw, vh }) => {
    var host = document.createElement('div');
    host.id = 'renderkit-captions';
    host.setAttribute('style', 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;');
    document.body.appendChild(host);

    // Expose safe-zone CSS vars so custom HTML scenes know exact caption clearance
    var stPrimary = tracks[0] && tracks[0].style;
    var rootStyle = document.documentElement && document.documentElement.style;
    if (rootStyle && stPrimary) {
      var capReserve = stPrimary.position === 'bottom' ? Math.round((Number(stPrimary.inset || 0.075) + 0.14) * 100) : 10;
      var topReserve = stPrimary.position === 'top' ? Math.round((Number(stPrimary.inset || 0.06) + 0.14) * 100) : 8;
      rootStyle.setProperty('--rk-safe-top', topReserve + '%');
      rootStyle.setProperty('--rk-safe-bottom', capReserve + '%');
      rootStyle.setProperty('--rk-safe-left', '6%');
      rootStyle.setProperty('--rk-safe-right', '6%');
      window.__RK_SAFE__ = { top: topReserve / 100, bottom: capReserve / 100, left: 0.06, right: 0.06 };
    }

    var els = tracks.map(function (tr) {
      var st = tr.style;
      var el = document.createElement('div');
      var inset = Number(st.inset != null ? st.inset : 0.075);
      var pos = st.position === 'top' ? 'top:' + (inset * 100) + '%'
        : st.position === 'center' ? 'top:50%;transform:translateY(-50%)'
        : 'bottom:' + (inset * 100) + '%';
      // Aspect-aware sizing: scale off min-side weighted width on portrait so 9:16 never explodes into 1-word vertical stacks
      var baseDim = vw < vh ? Math.round(vw * 0.94) : vh;
      var pxSize = Math.max(18, Math.round((Number(st.size) || 0.044) * baseDim));
      var bg = st.background || 'rgba(6,8,14,0.78)';
      // Full-span centering via left/right + fit-content avoids CSS left:50% 50%-width shrink-to-fit wrap bug
      el.setAttribute('style',
        'position:fixed;left:6%;right:6%;width:fit-content;max-width:88%;margin:0 auto;' + pos + ';' +
        'box-sizing:border-box;padding:0.24em 0.56em;background:' + bg + ';color:' + (st.color || '#ffffff') + ';' +
        'font-family:' + (st.family || 'Arial, Helvetica, sans-serif') + ';font-weight:' + (st.weight || 800) + ';' +
        'font-size:' + pxSize + 'px;text-align:center;border-radius:0.32em;' +
        'line-height:1.24;white-space:normal;word-break:normal;overflow-wrap:break-word;text-wrap:balance;' +
        'text-shadow:0 2px 10px rgba(0,0,0,0.85),0 1px 3px rgba(0,0,0,0.95);letter-spacing:0.01em;display:none;');
      el.textContent = '';
      host.appendChild(el);
      return el;
    });
    function normStyleMode(st) {
      var m = String(st.styleMode || st.wordsStyle || (st.style && st.style !== 'words' ? st.style : '') || st.mode || '');
      if (st.pop && !m) m = 'hormozi-pop';
      if (st.karaoke && !m) m = 'karaoke-fill';
      if (st.pill && !m) m = 'highlight-pill';
      if (st.typewriter && !m) m = 'typewriter';
      if (st.blurReveal && !m) m = 'blur-reveal';
      if (st.shake && !m) m = 'shake';
      return m;
    }
    // word-mode: pre-split into spans
    function buildWordMode(cap) {
      var ws = (cap.words && cap.words.length)
        ? cap.words.map(function (w) { return { w: w.word, s: Number(w.start), e: Number(w.end != null ? w.end : Number(w.start) + 0.3), em: !!w.emphasis }; })
        : String(cap.text || '').split(/\s+/).filter(Boolean).map(function (w, i, arr) {
            var per = (cap.end - cap.start) / Math.max(1, arr.length);
            return { w: w, s: cap.start + i * per, e: cap.start + (i + 1) * per, em: false };
          });
      return ws;
    }
    window.__RK_CAPS_ACCENT__ = null;
    // ---- frame update (chained!) ----
    var prev = window.__RK__.onFrame;
    window.__RK__.onFrame = function (t) {
      if (typeof prev === 'function') { try { prev(t); } catch (e) {} }
      tracks.forEach(function (tr, ti) {
        var el = els[ti];
        var st = tr.style;
        var styleMode = normStyleMode(st);
        var cap = null;
        for (var i = 0; i < tr.caps.length; i++) {
          if (t >= tr.caps[i].start && t < tr.caps[i].end) { cap = tr.caps[i]; break; }
        }
        if (!cap) {
          if (el.style.display !== 'none') el.style.display = 'none';
          if (el.textContent !== '') el.textContent = '';
          el.__cap = null;
          el.__spans = null;
          return;
        }
        if (el.style.display !== '') el.style.display = '';
        var isWordStyle = (styleMode === 'hormozi-pop' || styleMode === 'karaoke-fill' || styleMode === 'highlight-pill' || styleMode === 'shake' || styleMode === 'words');
        var wordsMode = (styleMode !== 'typewriter' && styleMode !== 'blur-reveal') && (!!(cap.words && cap.words.length) || st.words === true || isWordStyle);
        if (!wordsMode) {
          // classic / typewriter / blur-reveal text-level styles
          var text = String(cap.text || '');
          if (styleMode === 'typewriter') {
            var p = Math.min(1, Math.max(0, (t - cap.start) / Math.max(0.001, (cap.end - cap.start))));
            // v11 (M9): floor(p*len) truncated the final character on every caption —
            // the last letter of the last word was never shown before the cap ended.
            var n = Math.min(text.length, Math.round(p * text.length));
            text = text.slice(0, n);
          }
          if (el.textContent !== text) el.textContent = text;
          if (styleMode === 'blur-reveal') {
            var bp = Math.min(1, Math.max(0, (t - cap.start) / 0.35));
            el.style.filter = 'blur(' + ((1 - bp) * 8).toFixed(2) + 'px)';
            el.style.opacity = String(0.4 + 0.6 * bp);
          }
          return;
        }
        // word-level kinetic styles
        var ws = el.__words;
        if (el.__cap !== cap || !el.__spans) {
          el.__cap = cap;
          ws = buildWordMode(cap);
          el.__words = ws;
          el.textContent = '';
          ws.forEach(function (w) {
            var sp = document.createElement('span');
            sp.className = 'rk-w';
            sp.textContent = w.w;
            sp.setAttribute('style', 'display:inline-block;margin:0 0.14em;transition:none;' +
              (w.em ? 'font-weight:900;' : '') + (w.em && st.emphasisColor ? 'color:' + st.emphasisColor + ';' : ''));
            el.appendChild(sp);
            el.appendChild(document.createTextNode(' '));
          });
          el.__spans = Array.prototype.slice.call(el.querySelectorAll('.rk-w'));
        }
        var spans = el.__spans;
        if (!spans) return;
        var emColor = st.emphasisColor || '#ffd54a';
        var actColor = st.activeColor || '';
        for (var k = 0; k < ws.length; k++) {
          var w = ws[k], sp = spans[k];
          var active = t >= w.s && t < w.e;
          var past = t >= w.e;
          var xform = 'none', extra = '';
          var colCss = w.em ? ('color:' + emColor + ';') : (active && actColor ? ('color:' + actColor + ';') : '');
          if (styleMode === 'hormozi-pop') {
            var sc = active ? 1.18 : past ? 1 : 0.95;
            var op = active || past ? 1 : 0.42;
            xform = 'scale(' + sc.toFixed(3) + ')';
            extra = 'opacity:' + op.toFixed(2) + ';';
            if (w.em && active) xform = 'scale(1.26) rotate(-1.5deg)';
            if (active && !w.em && !actColor) colCss = 'color:' + (st.highlightColor || '#ffffff') + ';';
          } else if (styleMode === 'karaoke-fill') {
            var f = Math.min(1, Math.max(0, (t - w.s) / Math.max(0.001, w.e - w.s)));
            colCss = '';
            extra = 'background:linear-gradient(90deg,' + (st.fillColor || '#ffe14d') + ' ' + (f * 100).toFixed(1) + '%,rgba(255,255,255,0.32) ' + (f * 100).toFixed(1) + '%);' +
              '-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-stroke:0;';
          } else if (styleMode === 'highlight-pill') {
            if (active) {
              colCss = 'color:' + (st.pillText || '#111') + ';';
              extra = 'background:' + (st.pillColor || '#ffe14d') + ';padding:0.06em 0.3em;border-radius:0.24em;';
            }
          } else if (styleMode === 'blur-reveal') {
            extra = active || past ? 'filter:none;opacity:1;' : 'filter:blur(6px);opacity:0.2;';
          } else if (styleMode === 'shake') {
            if (active && w.em) {
              var sh = (Math.random() * 2 - 1);
              xform = 'translate(' + (sh * 3).toFixed(1) + 'px,' + (sh * -2).toFixed(1) + 'px)';
            }
          } else {
            var sc2 = active ? 1.1 : 1;
            xform = 'scale(' + sc2.toFixed(3) + ')';
            extra = active ? 'opacity:1;' : 'opacity:0.6;';
          }
          sp.setAttribute('style', 'display:inline-block;margin:0 0.14em;transform:' + xform + ';' + colCss + extra +
            (w.em ? 'font-weight:900;' : ''));
        }
      });
    };
  }, { tracks, words, vw, vh });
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
 * per-segment FFmpeg pipe writer — v5: subframes N>1 averages N sub-exposure
 * frames with tmix (true shutter blur) and emits exactly the output frames.
 * ------------------------------------------------------------------------- */
/* ---------------------------------------------------------------------------
 * v12.6: release-cap-aware capture bitrate. The deliverable must fit GitHub's
 * 1.5 GB release limit. Short jobs keep the near-lossless CRF-10 master — the
 * stitch concat stays a pure -c copy. Long jobs that would blow the cap used
 * to capture CRF-10 anyway and then pay a FULL second encode pass at stitch
 * (~5 min at 100 min, on top of moving 4x-bigger chunk artifacts through the
 * Actions upload/download). Capturing ONCE at the delivery bitrate removes
 * that entire pass: same delivery quality (the bitrate was the binding
 * constraint, not the CRF-10 master), ~4x smaller chunk transfers, and stitch
 * stays -c copy end to end. Opt out with engine.capBitrate: false.
 * ------------------------------------------------------------------------ */
const CAP_RELEASE_BYTES = 1.45 * 1024 * 1024 * 1024; // matches stitch.js

function capBitrateKbps(job, spec) {
  try {
    if (!job || (job.engine || {}).capBitrate === false) return null;
    let fullDur = 0;
    try { fullDur = parseDuration(job.duration) || 0; } catch (e) { fullDur = 0; }
    if (!fullDur || fullDur < 300) return null; // short jobs: CRF-10 master
    const capPx = (Number(spec.captureWidth) || Number(spec.width)) * (Number(spec.captureHeight) || Number(spec.height));
    const outPx = Number(spec.width) * Number(spec.height);
    if (!capPx || !outPx) return null;
    // observed CRF-10 veryfast master: ~7 Mbps at 1080p30 (bench: ~5 GB / 6000 s)
    const crf10Mbps = 7 * (capPx / (1920 * 1080)) * ((spec.fps || 30) / 30);
    const predictedBytes = (crf10Mbps * 1e6 / 8) * fullDur;
    if (predictedBytes <= CAP_RELEASE_BYTES) return null; // master already fits
    const AUDIO_KBPS = 192;
    // delivery budget at FINAL resolution; scale to capture pixels so supersampled
    // captures carry the same total bits through the downscale re-encode
    const deliveryKbps = Math.max(400, Math.floor((CAP_RELEASE_BYTES * 8 / fullDur / 1000) * 0.90) - AUDIO_KBPS);
    return Math.max(400, Math.round(deliveryKbps * (capPx / outPx)));
  } catch (e) {
    return null;
  }
}

function spawnSegmentEncoder({ segFile, fps, quality, log, tag, subframes, capKbps }) {
  const N = Math.max(1, Number(subframes) || 1);
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps * N), '-i', '-'
  ];
  if (N > 1) {
    // grouped averaging: tmix slides a window of N, select keeps every Nth
    // output -> exactly one averaged frame per output frame, no ghosting.
    args.push('-vf', 'tmix=frames=' + N + ',select=not(mod(n\\,' + N + '))');
  }
  // v12.4: -threads 1 per segment encoder — with N parallel capture workers
  // each spawning its own ffmpeg, '-threads 0' (all cores) meant N encoders +
  // N Chromiums fighting for every core (the runner's real 5.8fps ceiling was
  // encoder contention, not the browser). One dedicated thread per encoder
  // keeps up with the 14-16fps capture rate at CRF-10 veryfast easily.
  // v12.6: capKbps set -> bitrate-capped capture (see capBitrateKbps) so the
  // stitched concat fits the release cap with NO second encode pass.
  if (capKbps) {
    args.push(
      '-an', '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', capKbps + 'k', '-maxrate', Math.floor(capKbps * 1.25) + 'k', '-bufsize', Math.floor(capKbps * 2) + 'k',
      '-pix_fmt', 'yuv420p', '-threads', '1', '-r', String(fps), segFile
    );
  } else {
    args.push(
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10',
      '-pix_fmt', 'yuv420p', '-threads', '1', '-r', String(fps), segFile
    );
  }
  const ff = spawn('ffmpeg', args);
  ff.stderr.on('data', (d) => log(tag + ' ffmpeg(seg): ' + String(d).trim().slice(0, 200)));
  let failed = false;
  let failErr = null;
  // v11 (H2): v10 only listened for spawn 'error' — an ffmpeg that DIED mid-encode
  // left pending write() promises unresolved and the runner hung until the workflow
  // timeout with zero output ('no media in artifact' with no diagnostics). All pending
  // writers are now rejected the moment the process or stdin shows any failure.
  const pendingWriters = new Set();
  const fail = (msg) => {
    if (failed) return;
    failed = true;
    failErr = msg;
    log(tag + ' segment encoder failure: ' + msg);
    for (const rej of pendingWriters) { try { rej(new Error('segment encoder crashed: ' + msg)); } catch (e) {} }
    pendingWriters.clear();
    try { ff.kill('SIGKILL'); } catch (e) {}
  };
  ff.on('error', (e) => fail(e.message));
  ff.on('close', (code, signal) => { if (code !== 0) fail('ffmpeg exited ' + code + (signal ? ' (' + signal + ')' : '')); });
  ff.stdin.on('error', (e) => fail('stdin: ' + e.message));
  const write = (buf) => {
    if (failed) throw new Error('segment encoder crashed: ' + failErr);
    return new Promise((resolve, reject) => {
      let settled = false;
      const onDrain = () => { if (!settled) { settled = true; pendingWriters.delete(onDie); resolve(true); } };
      const onDie = (e) => { if (!settled) { settled = true; reject(e || new Error('segment encoder crashed: ' + failErr)); } };
      pendingWriters.add(onDie);
      try {
        if (!ff.stdin.write(buf)) ff.stdin.once('drain', onDrain);
        else { settled = true; pendingWriters.delete(onDie); resolve(false); }
        if (failed && !settled) onDie();
      } catch (e) {
        onDie(new Error('segment encoder write failed: ' + e.message));
      }
    });
  };
  const finish = () => new Promise((resolve, reject) => {
    if (failed) return reject(new Error('segment encoder crashed: ' + failErr));
    try { ff.stdin.end(); } catch (e) { return reject(new Error('segment encoder end failed: ' + e.message)); }
    const watchdog = setTimeout(() => { fail('segment encoder close timeout'); try { ff.kill('SIGKILL'); } catch (e) {} }, 120000);
    ff.on('close', (code) => {
      clearTimeout(watchdog);
      if (failed || code !== 0) return reject(new Error('segment encoder exit ' + code + ' — ' + segFile + (failErr ? ' (' + failErr + ')' : '')));
      if (!fs.existsSync(segFile) || fs.statSync(segFile).size < 1000) {
        return reject(new Error('segment encoder produced empty ' + segFile));
      }
      resolve(segFile);
    });
  });
  const kill = () => { try { ff.kill('SIGKILL'); } catch (e) {} };
  return { write, finish, kill, proc: ff };
}

/* ---------------------------------------------------------------------------
 * v12.4 capture fast paths (Phase 2 speed):
 *   SCREENCAST — Page.startScreencast replaces per-frame page.screenshot for
 *   pipe captures. Each setTime() repaint emits a compositor JPEG the moment
 *   the frame is ready; we ack + pipe it straight into the segment encoder.
 *   Per-frame cost drops from a full CDP screenshot round trip (~170ms @1080p)
 *   to a compositor frame push (~20-40ms): 5.8fps -> 15-25fps per worker.
 *   Determinism is unchanged — the compositor renders the same DOM state at
 *   the same virtual time. Frames with NO visual change emit nothing, so each
 *   step falls back to a screenshot on a 1.2s timeout (static scenes keep
 *   working). Opt out with engine.screencast: false.
 *
 *   CANVAS SHOT — engine.canvasShot: true (html jobs, author opts in; or
 *   'auto' when a single canvas covers the viewport): after setTime, the page
 *   serializes ITS OWN canvas via toBlob('image/jpeg') and returns an
 *   ArrayBuffer straight through evaluate — no compositor readback, no base64.
 *   Canvas/WebGL scenes capture 5×+ faster. HTML overlays are not captured by
 *   this path (it is the canvas only) — that is why it is opt-in.
 * ------------------------------------------------------------------------- */
function startScreencast(cdp, spec, log, tag) {
  return new Promise((resolve) => {
    const st = { pending: [], waiters: [], frames: 0, dead: false };
    cdp.on('Page.screencastFrame', async ({ data, metadata, sessionId }) => {
      try { cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {}); } catch (e) {}
      if (st.dead) return;
      st.frames++;
      const buf = Buffer.from(data, 'base64');
      const meta = { timestamp: metadata && metadata.timestamp };
      const waiter = st.waiters.shift();
      if (waiter) waiter({ buf, meta });
      else st.pending.push({ buf, meta });
    });
    cdp.on('Page.screencastVisibilityChanged', () => {});
    cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: spec.jpegQuality,
      maxWidth: Math.max(spec.captureWidth, spec.width),
      maxHeight: Math.max(spec.captureHeight, spec.height),
      everyNthFrame: 1
    }).then(() => resolve({
      flush: () => { st.pending.length = 0; },
      next: (timeoutMs) => {
        if (st.pending.length) return Promise.resolve(st.pending.shift());
        return new Promise((res) => {
          const to = setTimeout(() => res(null), timeoutMs || 1200);
          st.waiters.push((f) => { clearTimeout(to); res(f); });
        });
      },
      frames: () => st.frames,
      stop: () => {
        st.dead = true;
        cdp.send('Page.stopScreencast').catch(() => {});
      }
    })).catch((e) => {
      log(tag + ' screencast unavailable (' + e.message + ') — falling back to per-frame screenshots');
      resolve(null);
    });
  });
}

/** capture one contiguous frame range [start,end) in its own browser. */
async function captureSegment({ job, spec, html, framesDir, seg, log, tag, duration, fps, onFrame, mode, outDir, extra }) {
  const { chromium } = require('playwright');
  const total = Math.max(1, Math.round(duration * fps));
  const segLen = seg.end - seg.start;
  const background = job.background || '#000000';
  const transparent = mode === 'png';
  const subframes = mode === 'pipe' ? spec.subframes : 1;

  const browser = await chromium.launch({ args: launchArgs(log) });
  const t0 = Date.now();
  let encoder = null;
  const segFile = path.join(outDir, 'seg-' + seg.w + '.mp4');
  try {
    const context = await browser.newContext({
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
      const capK = capBitrateKbps(job, spec);
      if (capK) log(tag + ' capture bitrate capped at ' + capK + ' kbps (predicted CRF-10 master exceeds the 1.45 GB release cap — stitch stays -c copy, no re-encode)');
      encoder = spawnSegmentEncoder({ segFile, fps, quality: spec.jpegQuality, log, tag, subframes, capKbps: capK });
      if (subframes > 1) log(tag + ' subframe motion blur: ' + subframes + ' sub-exposures/frame (tmix average)');
    }

    // ---- v12.4 fast capture paths (pipe mode only, no sub-exposures) ----
    let cast = null;
    let canvasShot = false;
    if (mode === 'pipe' && subframes <= 1) {
      const eng = job.engine || {};
      if (eng.canvasShot === true || eng.canvasShot === 'auto') {
        try {
          const fit = await page.evaluate(() => {
            const cs = Array.from(document.querySelectorAll('canvas'));
            if (!cs.length) return null;
            const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
            let best = null;
            for (const c of cs) {
              const r = c.getBoundingClientRect();
              if (r.width >= vw * 0.95 && r.height >= vh * 0.95 && (!best || r.width * r.height > best.w * best.h)) {
                best = { c, w: r.width, h: r.height };
              }
            }
            if (!best) return null;
            const c = best.c;
            // overlays above the canvas would be lost — only allow when nothing
            // visible with size sits on top (auto mode only; explicit opt-in trusts the author)
            const overlays = Array.from(document.body.querySelectorAll('*'))
              .filter((el) => el !== c && !c.contains(el) && !el.contains(c))
              .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 8 && r.height > 8; })
              .filter((el) => { const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; });
            return { ok: overlays.length === 0, w: c.width, h: c.height };
          });
          if (fit && (eng.canvasShot === true || fit.ok)) {
            canvasShot = true;
            log(tag + ' canvasShot: page will serialize its own canvas per frame (toBlob ArrayBuffer — no compositor readback)');
          } else if (eng.canvasShot === true) {
            log(tag + ' canvasShot: no full-viewport canvas found — using screenshots');
          }
        } catch (e) { log(tag + ' canvasShot probe failed: ' + e.message); }
      }
      if (!canvasShot && eng.screencast !== false && !spec.transparent) {
        try {
          const cdp = await context.newCDPSession(page);
          cast = await startScreencast(cdp, spec, log, tag);
          if (cast) log(tag + ' screencast capture ON (compositor JPEG push, ~2-4x faster than screenshot loop)');
        } catch (e) {
          log(tag + ' screencast setup failed (' + e.message + ') — screenshot loop');
          cast = null;
        }
      }
    }

    let castUsed = 0, castMissed = 0, canvasUsed = 0;
    for (let i = seg.start; i < seg.end; i++) {
      const t = i / fps;
      // v5: N sub-exposures per output frame; the last is the frame's own time
      const subs = subframes > 1 ? subframes : 1;
      for (let s = 0; s < subs; s++) {
        const tt = t + (s / (fps * subs));
        try {
          await page.evaluate(async (t2) => { await window.__RK__.setTime(t2); }, tt);
        } catch (e) {
          throw new Error('page crashed/eval failed at frame ' + i + ': ' + e.message);
        }
        // ---- v12.4 fast capture paths (single-exposure pipe frames only) ----
        let capturedFast = false;
        if (mode === 'pipe' && subs <= 1 && canvasShot) {
          // the page serializes its own canvas: no compositor readback, no base64
          try {
            const ab = await page.evaluate(async (q) => {
              const cs = Array.from(document.querySelectorAll('canvas'));
              let best = null;
              const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
              for (const c of cs) {
                const r = c.getBoundingClientRect();
                if (r.width >= vw * 0.95 && r.height >= vh * 0.95 && (!best || r.width * r.height > best.w * best.h)) best = { c, w: r.width, h: r.height };
              }
              if (!best) return null;
              const blob = await new Promise((res) => best.c.toBlob(res, 'image/jpeg', q));
              if (!blob) return null;
              return await blob.arrayBuffer();
            }, (spec.jpegQuality || 92) / 100);
            if (ab && ab.byteLength > 800) {
              await encoder.write(Buffer.from(ab));
              canvasUsed++;
              capturedFast = true;
            }
          } catch (e) { /* fall through to screencast/screenshot */ }
        }
        if (!capturedFast && mode === 'pipe' && subs <= 1 && cast) {
          // compositor push: one screencast frame per virtual step
          try { cast.flush(); } catch (e) {}
          try {
            const f = await cast.next(1200);
            if (f && f.buf && f.buf.length > 800) {
              await encoder.write(f.buf);
              castUsed++;
              capturedFast = true;
            } else {
              castMissed++;
            }
          } catch (e) { castMissed++; }
        }
        let shotErr = null;
        if (!capturedFast) {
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
                path: path.join(framesDir, 'f' + String(i).padStart(6, '0') + (transparent ? '.png' : '.jpg')),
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
              log(tag + ' screenshot timeout at frame ' + i + ' — retrying with a longer budget');
              await page.waitForTimeout(2000);
            }
          }
        }
        if (shotErr) throw new Error('screenshot failed at frame ' + i + ': ' + shotErr.message);
        }
      }
      const done = i - seg.start + 1;
      if (onFrame) onFrame();
      if (done % Math.max(30, Math.round(fps)) === 0 || i === seg.end - 1) {
        log(tag + ' frame ' + done + '/' + segLen + ' (t=' + t.toFixed(2) + 's)');
      }
    }
    if (cast) {
      try { cast.stop(); } catch (e) {}
      log(tag + ' capture fast-path stats: screencast ' + castUsed + ' frame(s)' +
        (castMissed ? (', ' + castMissed + ' fallback(s)') : '') +
        (canvasUsed ? (', canvasShot ' + canvasUsed) : ''));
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
 * preflight: 3-frame smoke check — fail in <2 s instead of burning a
 * full runner on a broken scene. v5: also probes remote assets for 404s.
 * ------------------------------------------------------------------------- */
async function preflight({ job, spec, html, duration, fps, extra, log }) {
  if (job.engine && job.engine.skipPreflight === true) return;
  const { chromium } = require('playwright');
  let browser;
  // v11 (M10): timeline-aware probe times — probe the FIRST 0.4s after each visual
  // track opens (late-starting scenes no longer false-fail on the fixed 0.2s probe)
  let probeTs = [Math.min(0.2, duration / 2), duration / 2, Math.max(0, duration - 0.1)];
  try {
    const trackStarts = ((job.timeline && job.timeline.tracks) || [])
      .filter((t) => t && ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic'].includes(t.type))
      .map((t) => Number(t.start) || 0);
    const extraTs = trackStarts
      .filter((s) => s > 0.3 && s < duration - 0.2)
      .slice(0, 3)
      .map((s) => s + 0.35);
    probeTs = [...new Set([...probeTs, ...extraTs])].sort((a, b) => a - b).slice(0, 5);
  } catch (e) {}
  const diag = [];
  try {
    browser = await chromium.launch({ args: launchArgs(log) });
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
    // v5 pre-flight asset probe: any remote src/asset that 404s fails fast (<3s)
    const remote = [];
    const pushUrl = (u) => { if (/^https?:\/\//i.test(String(u))) remote.push(String(u)); };
    (job.assets || []).forEach((x) => pushUrl(x.url));
    (job.layers || []).forEach((x) => pushUrl(x.src));
    const a = job.audio || {};
    (a.vo || []).forEach((x) => pushUrl(x.src));
    (a.bgm || []).forEach((x) => pushUrl(x.src));
    (a.sfx || []).forEach((x) => pushUrl(x.src));
    // v11 (M10): timeline track sources were never probed — a dead image/video src
    // surfaced only after a full runner burn instead of a 3s preflight fail.
    (((job.timeline || {}).tracks) || []).forEach((tr) => {
      if (tr && typeof tr.src === 'string') pushUrl(tr.src);
    });
    const uniq = remote.filter((u, i) => remote.indexOf(u) === i && (!job.__timelineCompiled || html.includes(u))).slice(0, 30);
    // v10.1 kept the probe parallel; v11 keeps the 30-URL budget + timeline probing
    await Promise.all(uniq.map(async (u) => {
      const isPoll = isPollinationsUrl(u);
      try {
        const res = await fetchWithRetry(u, {
          method: 'HEAD', timeoutMs: 7000,
          attempts: isPoll ? 2 : 1, baseDelayMs: 2000,
        });
        if (!res.ok) {
          if (isPoll && (res.status === 429 || res.status === 402)) return;
          diag.push('asset HTTP ' + res.status + ': ' + u.slice(0, 90));
        }
      } catch (e) { /* HEAD not allowed on some CDNs — ignore */ }
    }));
    if (diag.some((d) => /^asset HTTP/.test(d))) {
      throw new Error('preflight: ' + diag.slice(0, 3).join(' | '));
    }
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
    if (sizes.length >= 3 && blank === sizes.length) {
      throw new Error('preflight: all ' + sizes.length + ' probe frames look blank/black (' +
        sizes.map((s) => s.bytes + 'B@' + s.t.toFixed(1) + 's').join(' ') +
        ') — check that your scene draws visible content before ' + probeTs[0].toFixed(1) + 's');
    }
    if (sizes.length && blank === sizes.length && sizes.length < 3) {
      log('preflight: note — the only captured probe(s) look blank; late-starting scenes may be fine');
    }
    log('preflight: OK (' + sizes.map((s) => Math.round(s.bytes / 1024) + 'KB@' + s.t.toFixed(1) + 's').join(' · ') +
        (uniq.length ? ' · ' + uniq.length + ' remote asset(s) reachable' : '') + ')');
  } finally {
    await browser && browser.close().catch(() => {});
  }
}

async function captureFrames({ job, framesDir, log, onProgress, outDir, extra }) {
  const spec = outputSpec(job);
  const fps = spec.fps;
  // v11 (C9): the 4-hour contract (schema + llms.txt + util.MAX_DURATION=14400)
  // was silently capped at 3600 here — 2h jobs rendered, passed QA and published
  // with HALF the video missing. Clamp now honors MAX_DURATION (14400 s).
  const duration = clamp(parseDuration(job.duration), 0.5, MAX_DURATION, 6);
  const total = Math.max(1, Math.round(duration * fps));

  const { workers, info } = planWorkers(job, total);
  // v13 (F1): cost-balanced per-runner worker split (heavy windows cost more)
  let segments = splitFramesCost(job, total, workers, fps);

  // ---- v5 chunked long-form: this runner renders exactly one slice --------
  // (set by run-job.js from RK_SLICE / RK_SLICES; the stitch job concats them)
  const slice = job.__slice;
  if (slice && Number(slice.n) > 1 && Number(slice.i) >= 0 && Number(slice.i) < Number(slice.n)) {
    const chunkSegs = splitFramesCost(job, total, Number(slice.n), fps); // v13 (F1): must match run-job's speech-window math
    const seg = chunkSegs[Number(slice.i)];
    segments = [seg];
    log('chunked render: slice ' + (Number(slice.i) + 1) + '/' + slice.n +
        ' — frames [' + seg.start + ', ' + seg.end + ') of ' + total);
  }

  fs.mkdirSync(framesDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const html = await fetchHtml(job);

  const pipeDisabled = job.engine && (job.engine.pipe === false);
  const mode = spec.transparent ? 'png' : (pipeDisabled ? 'disk' : 'pipe');

  log('engine: ' + info.cores + ' cores (' + info.model + '), ' + info.memGB + ' GB RAM — ' + workers +
      ' parallel capture worker(s), ' + segments.length + ' segment(s) — mode: ' + mode +
      (spec.supersample > 1 ? ' (supersample x' + spec.supersample + ')' : '') +
      (spec.subframes > 1 ? ' (subframe blur x' + spec.subframes + ')' : '') +
      (spec.draft ? ' (DRAFT 540p@15)' : '') +
      (spec.transparent ? ' (alpha)' : '')); 
  log('viewport ' + spec.viewport.w + 'x' + spec.viewport.h + ' -> capture ' + spec.captureWidth + 'x' + spec.captureHeight +
      ' -> output ' + spec.width + 'x' + spec.height + ', ' + fps + 'fps, ' + total + ' frames, ' + duration + 's');

  // ---- preflight (fail fast on broken pages / dead asset URLs) ----
  await preflight({ job, spec, html, duration, fps, extra, log });

  const t0 = Date.now();
  const segTotal = segments.reduce((sum, sg) => sum + Math.max(0, (sg.end || 0) - (sg.start || 0)), 0) || total;
  let capturedSoFar = 0;
  const onFrame = () => {
    capturedSoFar++;
    if (onProgress) onProgress(capturedSoFar / segTotal, capturedSoFar, segTotal);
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
    const ext = mode === 'png' ? '.png' : '.jpg';
    // v11 (C10): in slice mode the worker only renders ITS OWN segment — the
    // completeness check must cover only that slice (v10 checked all frames of the
    // FULL job, so every chunked transparent/pipe:false job failed with
    // 'frame missing after capture').
    const slice = job.__slice;
    const sliceSeg = (slice && Number(slice.n) > 1 && Number(slice.i) >= 0) ? splitFramesCost(job, total, Number(slice.n), fps)[Number(slice.i)] : null;
    const lo = sliceSeg ? sliceSeg.start : 0;
    const hi = sliceSeg ? sliceSeg.end : total;
    for (let i = lo; i < hi; i++) {
      const p = path.join(framesDir, 'f' + String(i).padStart(6, '0') + ext);
      if (!fs.existsSync(p)) throw new Error('frame missing after capture: ' + path.basename(p) + ' (slice range ' + lo + '..' + hi + ')');
    }
    log('capture done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + workers + ' worker(s), ' + (hi - lo) + ' frames on disk)');
    return { total, fps, duration, spec, workers, segments: [], mode, framesDir };
  }

  log('capture done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + workers + ' worker(s), ' + total +
      ' frames piped, 0 disk writes)');
  return { total, fps, duration, spec, workers, segments: segFiles.sort(), mode: 'pipe', capBitrateKbps: capBitrateKbps(job, spec) || undefined };
}

/* ---------------------------------------------------------------------------
 * v7: GRAPHIC capture — still images instead of video. Powers AI thumbnails,
 * banners, logos, carousel slides and single/Instagram posts: the job's HTML
 * (or compiled timeline) renders at chosen virtual times and exports PNG
 * (alpha) or JPG files straight into outDir — publish picks them up as
 * release assets, the gallery shows them as real image releases.
 *
 *   output.kind === 'graphic'   ·   job.graphic = { times[] | slides, format }
 * ------------------------------------------------------------------------- */
async function captureStills({ job, outDir, log, extra, onProgress }) {
  const spec = outputSpec(job);
  const g = (job.graphic && typeof job.graphic === 'object') ? job.graphic : {};
  const imgFmt = (job.output.format === 'jpg' || job.output.format === 'jpeg' || g.format === 'jpg') ? 'jpg' : 'png';
  const duration = clamp(parseDuration(job.duration), 0.05, 3600, 1);
  let times = Array.isArray(g.times) ? g.times.map(Number).filter((x) => Number.isFinite(x) && x >= 0) : null;
  if (!times || !times.length) {
    const slides = Math.max(1, Math.min(10, Number(g.slides) || 1));
    times = [];
    for (let i = 0; i < slides; i++) times.push(duration * ((i + 0.5) / slides));
  }
  times = times.map((t) => Math.min(t, duration)).sort((a, b) => a - b);

  fs.mkdirSync(outDir, { recursive: true });
  const html = await fetchHtml(job);
  const { chromium } = require('playwright');
  const transparent = job.output.transparent === true && imgFmt === 'png';
  const background = job.background || '#000000';
  log('graphic: ' + spec.width + 'x' + spec.height + ' ' + imgFmt.toUpperCase() +
      (transparent ? ' (alpha)' : '') + ' — ' + times.length + ' slide(s) @ t=' + times.map((t) => t.toFixed(2)).join(', ') + 's');
  const browser = await chromium.launch({ args: launchArgs(log) });
  const t0 = Date.now();
  const files = [];
  try {
    const context = await browser.newContext({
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
      await page.addStyleTag({ content: 'html{background:transparent}body{background:transparent !important}' });
    } else {
      await page.addStyleTag({ content: 'html{background:' + background + '}' });
    }
    await settle(page, Math.min(Number(job.settleMs ?? 400), 30000));
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      try { await page.evaluate(async (tt) => { await window.__RK__.setTime(tt); }, t); } catch (e) { /* static scene — fine */ }
      const name = job.id + (times.length > 1 ? '-' + String(i + 1).padStart(2, '0') : '') + '.' + imgFmt;
      const file = path.join(outDir, name);
      let shotErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await page.screenshot({
            path: file,
            type: imgFmt === 'jpg' ? 'jpeg' : 'png',
            quality: imgFmt === 'jpg' ? spec.jpegQuality : undefined,
            omitBackground: !!transparent,
            animations: 'allow', caret: 'hide', timeout: 90000
          });
          shotErr = null;
          break;
        } catch (e) {
          shotErr = e;
          if (attempt === 0) { log('still ' + (i + 1) + ' screenshot timeout — retrying'); await page.waitForTimeout(2000); }
        }
      }
      if (shotErr) throw new Error('still ' + (i + 1) + ' screenshot failed: ' + shotErr.message);
      files.push(file);
      log('still ' + (i + 1) + '/' + times.length + ' @ t=' + t.toFixed(2) + 's -> ' + name + ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)');
      if (onProgress) onProgress((i + 1) / times.length, i + 1, times.length);
    }
    if (pageErrors.length) log('graphic page errors (first 5): ' + pageErrors.slice(0, 5).join(' | ').slice(0, 600));
  } finally {
    await browser.close().catch(() => {});
  }
  log('stills done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's — ' + files.length + ' image(s)');
  return { files, spec, times, format: imgFmt, workers: 1, mode: 'stills', total: files.length, duration: times[times.length - 1] || duration, segments: [] };
}

module.exports = { captureFrames, captureStills, outputSpec, VIEWPORTS, ASPECTS, listSfxNames };
