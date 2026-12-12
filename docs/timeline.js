'use strict';

/**
 * timeline.js — RenderKit v3 timeline compiler.
 *
 * Turns a declarative multi-track timeline JSON (job.timeline) into a complete
 * HTML document that runs under RenderKit's virtual clock — the SAME engine
 * path (no new render pipeline) and the SAME browser preview. Everything is
 * driven per-frame from window.renderkit.time(), so play/pause/seek are exact.
 *
 * Timeline shape (all optional beyond tracks):
 *
 * timeline: {
 *   background: "#05060a",
 *   fonts: [{ family: "Archivo Black", url: "https://…woff2" } , ...],
 *   camera: { keyframes: [{ t: 0, zoom: 1, x: 0, y: 0, rot: 0, ease: "inout" }, …] },   // 2.5D
 *   parallax: 1,                      // parallax strength multiplier
 *   fx: { grain: 0.05, vignette: 0.5, letterbox: 0.06, scanlines: false, scanOpacity: 0.18 },
 *   tracks: [
 *     { type: "image",  src: "https://… | assetId | data:…", start: 0, end: 5,
 *       z: -40, x: .5, y: .5, w: 1, h: 1, fit: "cover", opacity: .9, blur: 2,
 *       kenburns: true | { from: {zoom:1,x:0,y:0}, to: {zoom:1.14,x:.04,y:-.02} },
 *       rounded: .02, edit: { removeBg: true, im: ["blur 2"] } },
 *     { type: "video",  src: "https://…mp4", trim: [1.5, 6], speed: 1, volume: .8, … },
 *     { type: "text",   text: "THE DAY THE MARKET DIED", start: .4, end: 3.2,
 *       kinetic: "popWords|charSlide|typewriter|wobble|focus|shake|fade|none",
 *       stagger: .05, perWord: false, emphasis: ["MARKET"],
 *       style: { family, size: 9 (vh-rem %), weight: 900, color, stroke, strokeWidth,
 *                shadow, align, valign, x, y, w, lineHeight, caps, tracking, bg } },
 *     { type: "shape",  shape: "rect|bar|circle|underline|stripe|block", start, end,
 *       style: { color, x, y, w, h, radius, rotate, opacity } },
 *     { type: "counter", from: 0, to: 2500000000, start: 1, end: 3.2,
 *       format: "smart" | "$#,###,###" | "%1.2fB", prefix: "$", suffix: "%",
 *       decimals, style: {…text style…}, pop: true },
 *     { type: "audio",  src: "sfx:impact" | URL, at: 2.4, volume: .9 },
 *     { type: "bgm",    src: "bgm:dark" | URL, start: 0, volume: .3, loop: true },
 *     { type: "vo",     src: "URL", start: 0, volume: 1 },
 *   ],
 *   transitions: [ { at: 5.0, type: "fade|flash|ink|paper|glitch|zoom|wipe|slide|burn",
 *                    dur: .5, color: "#000", accent: "#e11", dir: "left|right|up|down" } ],
 * }
 *
 * The compiler is environment-agnostic (Node + browser). ctx.media maps
 * media keys to resolved payloads: { images: {key: dataURL}, films: {key: {sheet,
 * fw, fh, cols, count, fps, trim0, speed}} }.
 */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]); }
function css(v, dflt) { return v == null ? dflt : String(v); }
function num(v, dflt) { v = Number(v); return isFinite(v) ? v : dflt; }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function trackKey(tr, i) { return tr.id || ('t' + i); }

/* =====================================================================
 * v13 strict mode (B3) — unknown types / kinetics / enters / exits /
 * transitions / shapes / sticker presets / track keys / style keys are
 * HARD errors at compile time (render + preview share this path), with
 * did-you-mean suggestions. A silent default is how {type:"bg"} burned
 * 11 capture minutes and rendered nothing.
 * Opt-out: job.strict === false keeps key-typos advisory (unknown TYPE
 * still throws — it never worked in any version).
 * =================================================================== */
const KNOWN_TYPES = ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d', 'audio', 'bgm', 'vo'];
const KNOWN_KINETICS = ['none', 'popWords', 'charSlide', 'typewriter', 'wobble', 'focus', 'hormozi', 'karaoke', 'bounce', 'glitchText', 'shake', 'fade'];
const KNOWN_ENTERS = ['none', 'fade', 'fadeUp', 'fadeDown', 'slideL', 'slideR', 'slideUp', 'slideDown', 'zoomIn', 'zoomOut', 'popIn', 'bounceUp', 'spinIn', 'typewriter', 'glitch'];
const KNOWN_EXITS = ['none', 'fade', 'fadeOut', 'shrink', 'slideL', 'slideR', 'slideUp', 'slideDown', 'zoomIn', 'zoomOut', 'glitch'];
const KNOWN_TRANSITIONS = ['fade', 'flash', 'ink', 'paper', 'glitch', 'zoom', 'wipe', 'slide', 'burn', 'whip', 'rgbSplit', 'blur', 'circleOpen'];
const KNOWN_SHAPES = ['rect', 'bar', 'circle', 'underline', 'stripe', 'block', 'pill', 'ring'];
const KNOWN_STICKERS = ['subscribe', 'like-bell', 'badge-live', 'arrow-up', 'arrow-right', 'arrow-curve', 'lower-third', 'callout', 'progress-bar', 'check-badge', 'star-burst', 'sparkle-frame', 'pill-tag', 'glass-card', 'flame', 'crown', 'emoji'];
const KNOWN_TRACK_KEYS = ['id', 'type', 'src', 'text', 'sub', 'search', 'gen', 'start', 'end', 'at', 'z', 'x', 'y', 'w', 'h', 'fit', 'opacity', 'blur', 'rounded', 'edit', 'trim', 'speed', 'volume', 'kinetic', 'stagger', 'perWord', 'emphasis', 'hold', 'style', 'shape', 'from', 'to', 'format', 'prefix', 'suffix', 'decimals', 'pop', 'enter', 'exit', 'keyframes', 'kenburns', 'camera', 'html', 'svg', 'preset', 'sticker', 'emoji', 'syncToSpeech', 'maxLines', 'allowOverlap', 'allowCaptionOverlap', 'autoFit', 'seed', 'notes', 'tags', 'scene', 'params', 'loop', 'crossfade'];
const KNOWN_STYLE_KEYS = ['family', 'size', 'weight', 'color', 'emphColor', 'align', 'valign', 'x', 'y', 'w', 'h', 'lineHeight', 'caps', 'tracking', 'stroke', 'strokeWidth', 'shadow', 'glow', 'glowSize', 'bg', 'rotate', 'radius', 'opacity', 'border', 'blend', 'maxHeightRatio', 'maxLines', 'accent'];

function didYouMean(wrong, known) {
  const w = String(wrong).toLowerCase();
  let best = null, bestD = Infinity;
  for (const k of known) {
    const d = editDistance(w, String(k).toLowerCase());
    if (d < bestD) { bestD = d; best = k; }
  }
  if (best != null && bestD <= Math.max(2, Math.floor(String(wrong).length / 3))) return ' — did you mean "' + best + '"?';
  return ' — valid: ' + known.join(', ');
}
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}

/** Strict timeline validation (used by compileTimeline, preview AND `rk lint`). */
function validateTimeline(job, opts) {
  const errors = [];
  const strict = !(job && job.strict === false);
  const tl = job && job.timeline;
  if (!tl) return errors;
  const tracks = Array.isArray(tl.tracks) ? tl.tracks : [];
  tracks.forEach((tr, i) => {
    const at = 'timeline.tracks[' + i + ']';
    if (!tr || typeof tr !== 'object') { errors.push(at + ': not an object'); return; }
    const type = String(tr.type || '');
    if (!KNOWN_TYPES.includes(type)) {
      errors.push(at + '.type "' + type + '" is not a renderable track type' + didYouMean(type, KNOWN_TYPES));
      return;
    }
    const enter = tr.enter && tr.enter.type;
    if (enter && !KNOWN_ENTERS.includes(enter)) errors.push(at + '.enter.type "' + enter + '" is unknown' + didYouMean(enter, KNOWN_ENTERS));
    const exit = tr.exit && tr.exit.type;
    if (exit && !KNOWN_EXITS.includes(exit)) errors.push(at + '.exit.type "' + exit + '" is unknown' + didYouMean(exit, KNOWN_EXITS));
    if (tr.kinetic != null && !KNOWN_KINETICS.includes(String(tr.kinetic))) errors.push(at + '.kinetic "' + tr.kinetic + '" is unknown' + didYouMean(tr.kinetic, KNOWN_KINETICS));
    if (tr.style && typeof tr.style === 'object' && tr.type !== 'audio' && tr.type !== 'bgm' && tr.type !== 'vo') {
      // style keys checked for visual tracks (audio tracks carry volume/fx extras)
      for (const k of Object.keys(tr.style)) {
        if (!KNOWN_STYLE_KEYS.includes(k)) errors.push(at + '.style."' + k + '" is not a known style key' + (strict ? didYouMean(k, KNOWN_STYLE_KEYS) : ' (warning — strict off)'));
      }
    }
    if (strict) {
      for (const k of Object.keys(tr)) {
        if (k.startsWith('__')) continue; // engine-internal markers (__synth, __chunkSkip...) — never author typos; the relay strips them on ingest
        if (!KNOWN_TRACK_KEYS.includes(k)) errors.push(at + '."' + k + '" is not a known track key' + didYouMean(k, KNOWN_TRACK_KEYS));
      }
    }
    if (tr.type === 'shape' && tr.shape && !KNOWN_SHAPES.includes(String(tr.shape))) errors.push(at + '.shape "' + tr.shape + '" is unknown' + didYouMean(tr.shape, KNOWN_SHAPES));
    if ((tr.type === 'sticker' || tr.type === 'graphic') && (tr.preset || tr.sticker) && !KNOWN_STICKERS.includes(String(tr.preset || tr.sticker))) {
      errors.push(at + '.preset "' + (tr.preset || tr.sticker) + '" is unknown' + didYouMean(tr.preset || tr.sticker, KNOWN_STICKERS));
    }
    if (tr.type === 'scene3d' && typeof require === 'function') {
      try {
        const { validateScene } = require('./scene3d');
        for (const e of validateScene(tr, i)) errors.push(at + '.' + e);
      } catch (e) { /* browser bundle: engine-side validation only */ }
    }
  });
  (tl.transitions || []).forEach((tn, i) => {
    if (tn && tn.type && !KNOWN_TRANSITIONS.includes(String(tn.type))) {
      errors.push('timeline.transitions[' + i + '].type "' + tn.type + '" is unknown' + didYouMean(tn.type, KNOWN_TRANSITIONS));
    }
  });
  return errors;
}

/* v11: hex colors -> hex+alpha without breaking named colors ('red' + '66' was invalid) */
function hexA(c, a) {
  c = String(c == null ? '' : c).trim();
  var m = /^#([0-9a-f]{6})$/i.exec(c); if (m) return '#' + m[1] + a;
  m = /^#([0-9a-f]{3})$/i.exec(c); if (m) return '#' + m[1][0] + m[1][0] + m[1][1] + m[1][1] + m[1][2] + m[1][2] + a;
  return c;
}


function renderStickerHtml(tr, key) {
  if (tr.html) return String(tr.html);
  if (tr.svg) return String(tr.svg);
  const s = tr.style || {};
  const preset = String(tr.preset || tr.sticker || 'callout').toLowerCase();
  const color = css(s.color, '#ffffff');
  const accent = css(s.accent, '#22d3a7');
  const bg = css(s.bg, 'rgba(13,18,32,0.88)');
  const text = esc(tr.text || (preset === 'subscribe' ? 'SUBSCRIBE' : preset === 'like-bell' ? 'LIKE & FOLLOW' : preset === 'badge-live' ? 'LIVE' : preset === 'pill-tag' ? 'NEW DROP' : 'KEY INSIGHT'));
  const sub = esc(tr.sub || '');
  switch (preset) {
    case 'subscribe':
      return '<div style="display:flex;align-items:center;justify-content:center;gap:1.1rem;background:#ff1f4b;color:#fff;padding:1.1rem 2.2rem;border-radius:99rem;font-family:Archivo Black,Arial,sans-serif;font-weight:900;font-size:2.6rem;letter-spacing:0.04em;box-shadow:0 1rem 3rem rgba(255,31,75,0.45);border:0.2rem solid rgba(255,255,255,0.35)"><svg width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span>' + text + '</span><svg width="0.9em" height="0.9em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></div>';
    case 'like-bell':
      return '<div style="display:flex;align-items:center;justify-content:center;gap:1rem;background:' + bg + ';color:' + color + ';padding:1rem 2rem;border-radius:99rem;font-family:Inter,Arial,sans-serif;font-weight:800;font-size:2.4rem;border:0.22rem solid ' + accent + ';box-shadow:0 0.8rem 2.6rem rgba(0,0,0,0.45)"><span>👍</span><span>' + text + '</span><span>🔔</span></div>';
    case 'badge-live':
      return '<div style="display:inline-flex;align-items:center;gap:0.8rem;background:#ef4444;color:#fff;padding:0.7rem 1.6rem;border-radius:0.9rem;font-family:Archivo Black,Arial,sans-serif;font-weight:900;font-size:2.2rem;letter-spacing:0.12em;box-shadow:0 0 2.4rem rgba(239,68,68,0.6)"><span style="width:0.9rem;height:0.9rem;border-radius:50%;background:#fff"></span>' + text + '</div>';
    case 'arrow-up':
      return '<svg viewBox="0 0 120 120" style="width:100%;height:100%;overflow:visible;filter:drop-shadow(0 0.6rem 1.6rem rgba(0,0,0,0.55))"><path d="M60 14 L102 58 H74 V108 H46 V58 H18 Z" fill="' + esc(accent) + '" stroke="' + esc(color) + '" stroke-width="5" stroke-linejoin="round"/></svg>';
    case 'arrow-right':
      return '<svg viewBox="0 0 120 120" style="width:100%;height:100%;overflow:visible;filter:drop-shadow(0 0.6rem 1.6rem rgba(0,0,0,0.55))"><path d="M106 60 L62 18 V46 H12 V74 H62 V102 Z" fill="' + esc(accent) + '" stroke="' + esc(color) + '" stroke-width="5" stroke-linejoin="round"/></svg>';
    case 'arrow-curve':
      return '<svg viewBox="0 0 160 120" style="width:100%;height:100%;overflow:visible;filter:drop-shadow(0 0.6rem 1.6rem rgba(0,0,0,0.55))"><path d="M18 96 Q40 22 128 38" fill="none" stroke="' + esc(accent) + '" stroke-width="11" stroke-linecap="round"/><path d="M108 18 L142 40 L108 62" fill="none" stroke="' + esc(accent) + '" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    case 'lower-third':
      return '<div style="display:flex;align-items:stretch;background:' + bg + ';backdrop-filter:blur(12px);border-radius:1.2rem;overflow:hidden;border:0.15rem solid rgba(255,255,255,0.16);box-shadow:0 1.2rem 3.4rem rgba(0,0,0,0.5);width:100%"><div style="width:0.9rem;background:' + accent + '"></div><div style="padding:1.2rem 2rem;text-align:left"><div style="font-family:Archivo Black,Arial,sans-serif;font-weight:900;font-size:2.8rem;color:' + color + ';line-height:1.1">' + text + '</div>' + (sub ? '<div style="font-family:Inter,Arial,sans-serif;font-weight:600;font-size:1.85rem;color:' + accent + ';margin-top:0.35rem">' + sub + '</div>' : '') + '</div></div>';
    case 'callout':
      return '<div style="background:' + bg + ';backdrop-filter:blur(12px);border:0.2rem solid ' + accent + ';border-radius:1.4rem;padding:1.4rem 2.2rem;text-align:left;box-shadow:0 1rem 3rem rgba(0,0,0,0.5),0 0 2.5rem ' + hexA(accent, '33') + ';width:100%"><div style="font-family:Archivo Black,Arial,sans-serif;font-weight:900;font-size:2.6rem;color:' + color + ';line-height:1.15">' + text + '</div>' + (sub ? '<div style="font-family:Inter,Arial,sans-serif;font-weight:500;font-size:1.8rem;color:rgba(255,255,255,0.78);margin-top:0.45rem">' + sub + '</div>' : '') + '</div>';
    case 'progress-bar':
      return '<div style="width:100%;height:100%;min-height:1.1rem;background:rgba(255,255,255,0.16);border-radius:99rem;overflow:hidden;border:0.1rem solid rgba(255,255,255,0.15)"><div class="rk-pfill" style="width:0%;height:100%;background:linear-gradient(90deg,' + accent + ',' + color + ');border-radius:99rem"></div></div>';
    case 'check-badge':
      return '<svg viewBox="0 0 120 120" style="width:100%;height:100%;filter:drop-shadow(0 0.6rem 1.8rem rgba(0,0,0,0.5))"><circle cx="60" cy="60" r="52" fill="' + esc(accent) + '"/><path d="M36 62 L52 78 L86 42" fill="none" stroke="#fff" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    case 'star-burst':
      return '<div style="position:relative;display:flex;align-items:center;justify-content:center;width:100%;aspect-ratio:1"><svg viewBox="0 0 120 120" style="position:absolute;inset:0;width:100%;height:100%"><polygon points="60,4 73,32 104,20 92,50 118,64 90,78 100,108 68,94 56,118 44,92 14,102 26,72 2,56 30,44 20,14 50,28" fill="' + esc(accent) + '"/></svg><span style="position:relative;font-family:Archivo Black,Arial,sans-serif;font-weight:900;font-size:2.3rem;color:#05060a;text-align:center;padding:0 12%">' + text + '</span></div>';
    case 'sparkle-frame':
      return '<div style="width:100%;height:100%;min-height:10rem;border:0.35rem solid ' + accent + ';border-radius:1.8rem;box-shadow:0 0 3rem ' + hexA(accent, '66') + ', inset 0 0 2.4rem ' + hexA(accent, '33') + '"></div>';
    case 'pill-tag':
      return '<div style="display:inline-flex;align-items:center;justify-content:center;background:' + accent + ';color:#05060a;padding:0.75rem 1.8rem;border-radius:99rem;font-family:Archivo Black,Arial,sans-serif;font-weight:900;font-size:2.2rem;letter-spacing:0.06em;box-shadow:0 0.8rem 2.2rem ' + hexA(accent, '55') + '">' + text + '</div>';
    case 'glass-card':
      return '<div style="width:100%;height:100%;min-height:8rem;background:' + bg + ';backdrop-filter:blur(16px);border:0.15rem solid rgba(255,255,255,0.22);border-radius:1.6rem;box-shadow:0 1.4rem 4rem rgba(0,0,0,0.45);padding:1.6rem;color:' + color + ';font-family:Inter,Arial,sans-serif">' + (tr.text ? '<div style="font-weight:800;font-size:2.4rem">' + text + '</div>' : '') + (sub ? '<div style="opacity:0.8;font-size:1.7rem;margin-top:0.4rem">' + sub + '</div>' : '') + '</div>';
    case 'flame':
      return '<div style="font-size:8rem;line-height:1;filter:drop-shadow(0 0.6rem 1.8rem rgba(255,92,0,0.55))">🔥</div>';
    case 'crown':
      return '<div style="font-size:8rem;line-height:1;filter:drop-shadow(0 0.6rem 1.8rem rgba(255,213,74,0.55))">👑</div>';
    case 'emoji':
      return '<div style="font-size:8rem;line-height:1;filter:drop-shadow(0 0.6rem 1.8rem rgba(0,0,0,0.5))">' + esc(tr.emoji || tr.text || '⚡') + '</div>';
    default:
      return '<div style="background:' + bg + ';color:' + color + ';padding:1rem 1.8rem;border-radius:1rem;border:0.15rem solid ' + accent + ';font-weight:800;font-size:2.2rem">' + text + '</div>';
  }
}


/* ---------- media src resolution keys -------------------------------- */
function mediaRef(tr, i) {
  if (tr.src && typeof tr.src === 'string' && !/^(https?:|data:|\/\/)/.test(tr.src)) return tr.src; // asset id / local handled by engine
  return null;
}

/* =====================================================================
 * Compile
 * =================================================================== */
function compileTimeline(job, ctx) {
  ctx = ctx || {};
  // v13 (B3): strict mode — fail at COMPILE time (render + preview share this
  // path) instead of silently dropping unknown tracks after 11 capture min.
  const strictErrors = validateTimeline(job, ctx);
  if (strictErrors.length) {
    throw new Error('invalid timeline (strict mode):\n  - ' + strictErrors.slice(0, 12).join('\n  - ') + (strictErrors.length > 12 ? '\n  - … +' + (strictErrors.length - 12) + ' more' : ''));
  }
  const media = ctx.media || {};
  const images = media.images || {};
  const films = media.films || {};
  const tl = job.timeline;
  const fps = num(job.output && job.output.fps, 30);
  const bg = css(tl.background, '#05060a');
  const hasCaptions = (Array.isArray(job.captions) && job.captions.length > 0) ||
    !!(job.speech && job.speech.autoCaptions !== false && (job.speech.transcribe ||
      (job.audio && Array.isArray(job.audio.vo) && job.audio.vo.length > 0) ||
      (tl.tracks || []).some((t) => t && t.type === 'vo')));
  const capPos = (job.captionsStyle && job.captionsStyle.position) || 'bottom';
  function safePosY(rawY, tr) {
    if (!hasCaptions || (tr && tr.allowCaptionOverlap === true) || (tr && Array.isArray(tr.keyframes) && tr.keyframes.length)) return rawY;
    if (capPos === 'bottom' && rawY >= 0.65 && rawY <= 0.94) return 0.60;
    if (capPos === 'top' && rawY >= 0.05 && rawY <= 0.22) return 0.25;
    return rawY;
  }
  const resolvedYMap = new Map();
  (function resolveConcurrentOverlaps() {
    const placed = [];
    const capBottomLimit = (hasCaptions && capPos === 'bottom') ? 0.70 : 0.90;
    const capTopLimit = (hasCaptions && capPos === 'top') ? 0.22 : 0.10;
    (tl.tracks || []).forEach((tr, i) => {
      if (!tr || typeof tr !== 'object') return;
      const type = tr.type;
      if (type !== 'text' && type !== 'counter' && type !== 'sticker' && type !== 'graphic') return;
      const s = tr.style || {};
      if (tr.allowOverlap || tr.allowCaptionOverlap || (Array.isArray(tr.keyframes) && tr.keyframes.length)) return;
      if ((type === 'sticker' || type === 'graphic') && (tr.preset === 'progress-bar' || tr.preset === 'sparkle-frame')) return;
      const start = num(tr.start, 0);
      const end = num(tr.end, start + 3);
      const x = num(s.x, 0.5);
      let y = safePosY(num(s.y, 0.5), tr);
      if (y <= 0.08 && (type === 'sticker' || type === 'graphic')) return;
      let halfH = 0.06;
      if (type === 'text') {
        const size = num(s.size, 8);
        const w = Math.max(0.2, num(s.w, 0.86));
        const len = String(tr.text || '').length;
        const estLines = Math.max(1, Math.min(4, Math.ceil((len * size * 0.0058) / w)));
        halfH = Math.min(0.20, Math.max(0.05, estLines * size * 0.0075));
      } else if (type === 'counter') {
        halfH = Math.min(0.14, Math.max(0.05, num(s.size, 10) * 0.008));
      } else {
        halfH = (s.h != null ? num(s.h, 0.12) : 0.11) * 0.5;
      }
      if (hasCaptions && capPos === 'bottom' && num(s.y, 0.5) < 0.65 && y + halfH > capBottomLimit) {
        y = Math.max(capTopLimit + halfH, capBottomLimit - halfH);
      }
      for (const prev of placed) {
        const ov = Math.min(end, prev.end) - Math.max(start, prev.start);
        if (ov <= 0.15) continue;
        if (Math.abs(x - prev.x) >= 0.35) continue;
        const minGap = halfH + prev.halfH + 0.025;
        if (Math.abs(y - prev.y) < minGap) {
          const below = prev.y + minGap;
          const above = prev.y - minGap;
          if (below + halfH <= capBottomLimit) y = below;
          else if (above - halfH >= capTopLimit) y = above;
        }
      }
      resolvedYMap.set(i, y);
      placed.push({ start, end, x, y, halfH });
    });
  })();

  const cssParts = [];
  const bodyParts = [];
  const runners = []; // { key, type, tr, el }
  const filmRunners = [];
  const fonts = (tl.fonts || []).filter(Boolean);

  /* ---- fonts: {family, url} woff2 | {family, css} stylesheet | {family, gfont:true} Google Fonts ---- */
  const fontFaces = fonts.map((f, i) => {
    const fam = css(f.family, 'RKFont' + i);
    if (f.url && /\.css(\?|$)/i.test(f.url)) return null;
    if (f.url) return '@font-face{font-family:"' + fam + '";src:url(' + JSON.stringify(f.url) + ') format("woff2"),url(' + JSON.stringify(String(f.url).replace(/\.woff2$/, '.woff')) + ') format("woff");font-display:block;}';
    return null;
  }).filter(Boolean).join('\n');
  const fontLinks = fonts.map((f) => {
    if (f.css) return '<link rel="stylesheet" href="' + esc(f.css) + '">';
    // v11: {family, url:'…/font.css'} stylesheet URLs now emit a <link> (v10 silently dropped them)
    if (f.url && /\.css(\?|$)/i.test(f.url)) return '<link rel="stylesheet" href="' + esc(f.url) + '">';
    if (f.gfont || f.google || !f.url) {
      const name = encodeURIComponent(String(f.family || '').replace(/ /g, '+'));
      return '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=' + name + ':wght@400;700;900&display=swap">';
    }
    return null;
  }).filter(Boolean).join('');

  /* ---- tracks ---- */
  (tl.tracks || []).forEach((tr, i) => {
    const key = trackKey(tr, i);
    const type = tr.type;
    if (type === 'audio' || type === 'bgm' || type === 'vo') return; // handled by engine audio graph
    const start = num(tr.start, 0);
    const end = num(tr.end, start + 3);

    if (type === 'image') {
      const src = images[key] || tr.src || '';
      const w = num(tr.w, 1);
      const h = tr.h != null ? num(tr.h, 1) : null;
      const x = num(tr.x, 0.5), y = num(tr.y, 0.5);
      const fit = tr.fit === 'contain' ? 'contain' : 'cover';
      const op = num(tr.opacity, 1);
      const blur = num(tr.blur, 0);
      const rounded = num(tr.rounded, 0);
      const z = num(tr.z, 0);
      const cls = 'rki rki-' + key;
      cssParts.push('.rki-' + key + '{position:absolute;left:' + ((x - w / 2) * 100) + '%;top:' + ((y - (h == null ? 1 : h) / 2) * 100) + '%;width:' + (w * 100) + '%;' +
        (h != null ? 'height:' + (h * 100) + '%;' : 'aspect-ratio:auto;') +
        'object-fit:' + fit + ';object-position:center;opacity:' + op + ';overflow:hidden;border-radius:' + (rounded * 100) + 'rem;' +
        'z-index:' + (100 + Math.round(z)) + ';' +
        (blur > 0 ? 'filter:blur(' + (blur * 0.6).toFixed(2) + 'rem);' : '') +
        'will-change:transform,opacity;}');
      bodyParts.push('<img id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '" src="' + esc(src) + '" alt="" draggable="false">');
      runners.push({ key, type: 'image', tr, start, end, z });
    } else if (type === 'video') {
      const film = films[key];
      const w = num(tr.w, 1);
      const x = num(tr.x, 0.5), y = num(tr.y, 0.5);
      const h = tr.h != null ? num(tr.h, 1) : null;
      const op = num(tr.opacity, 1);
      const z = num(tr.z, 0);
      const rounded = num(tr.rounded, 0);
      const cls = 'rkv rkv-' + key;
      cssParts.push('.rkv-' + key + '{position:absolute;left:' + ((x - w / 2) * 100) + '%;top:' + ((y - (h == null ? 1 : h) / 2) * 100) + '%;width:' + (w * 100) + '%;' +
        (h != null ? 'height:' + (h * 100) + '%;' : ('aspect-ratio:' + (film && film.fw && film.fh ? (film.fw + '/' + film.fh) : '16/9') + ';')) +
        'z-index:' + (100 + Math.round(z)) + ';' +
        'opacity:' + op + ';border-radius:' + (rounded * 100) + 'rem;overflow:hidden;will-change:transform;}.' + cls + ' canvas{width:100%;height:100%;display:block;object-fit:' + (tr.fit === 'contain' ? 'contain' : 'cover') + ';}');
      const poster = film && film.poster ? film.poster : (images[key] || '');
      bodyParts.push('<div id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '" data-film="' + key + '">' +
        (poster ? '<img src="' + esc(poster) + '" style="width:100%;height:100%;object-fit:' + (tr.fit === 'contain' ? 'contain' : 'cover') + '" alt="">' : '') +
        '</div>');
      if (film) filmRunners.push({ key, tr, film, start, end, z, el: 'rk-' + key });
      runners.push({ key, type: 'video', tr, start, end, z });
    } else if (type === 'text') {
      const s = tr.style || {};
      const fam = css(s.family, 'Archivo Black, Arial Black, Arial, sans-serif');
      const size = num(s.size, 8);
      const weight = css(s.weight, 900);
      const color = css(s.color, '#ffffff');
      const align = css(s.align, 'center');
      const valign = css(s.valign, 'middle');
      const x = num(s.x, 0.5), y = resolvedYMap.has(i) ? resolvedYMap.get(i) : safePosY(num(s.y, 0.5), tr);
      const w = num(s.w, 0.86);
      const lh = num(s.lineHeight, 1.08);
      const caps = s.caps !== false;
      const tracking = num(s.tracking, 0);
      const z = num(tr.z, 0);
      const cls = 'rkt rkt-' + key;
      const stroke = s.stroke ? ('-webkit-text-stroke:' + (num(s.strokeWidth, 0.35)) + 'rem ' + css(s.stroke, '#000') + ';paint-order:stroke fill;') : '';
      const rotT = num(s.rotate, 0);
      const glowT = s.glow ? ('filter:drop-shadow(0 0 ' + num(s.glowSize, 1.8) + 'rem ' + css(s.glow, color) + ');') : '';
      const shadow = s.shadow !== false ? ('text-shadow:' + (typeof s.shadow === 'string' ? s.shadow : '0 0.3rem 1.4rem rgba(0,0,0,0.92),0 0.08rem 0.35rem rgba(0,0,0,0.98)') + ';') : '';
      const bgst = s.bg ? ('background:' + s.bg + ';padding:0.3em 0.55em;border-radius:0.18em;') : '';
      cssParts.push('.rkt-' + key + '{position:absolute;left:' + ((x - w / 2) * 100) + '%;top:' + (y * 100) + '%;transform:translateY(-50%);width:' + (w * 100) + '%;display:flex;flex-direction:column;justify-content:' + (valign === 'top' ? 'flex-start' : valign === 'bottom' ? 'flex-end' : 'center') + ';align-items:' + (align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center') + ';text-align:' + align + ';font-family:' + fam + ';font-weight:' + weight + ';color:' + color + ';font-size:' + size + 'rem;line-height:' + lh + ';word-break:normal;overflow-wrap:break-word;text-wrap:balance;' + (caps ? 'text-transform:uppercase;' : '') + (tracking ? 'letter-spacing:' + tracking + 'em;' : '') + stroke + glowT + shadow + bgst + 'will-change:transform,opacity;}' +
        // v11 (C2 fix): segments flow INLINE inside a .rk-line wrapper — the old column-flex
        // layout blockified every word/char span into its own line ("vertical word tower").
        '.rkt-' + key + ' .rk-line{display:block;width:100%;text-align:' + align + ';}' +
        '.rkt-' + key + ' .rk-seg{display:inline-block;white-space:pre;}');
      bodyParts.push('<div id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '" style="z-index:' + (100 + Math.round(z)) + '"></div>');
      runners.push({ key, type: 'text', tr, start, end, z });
    } else if (type === 'shape') {
      const s = tr.style || {};
      const shape = css(tr.shape, 'rect');
      const x = num(s.x, 0.5), y = num(s.y, 0.5);
      const w = num(s.w, 0.4), h = num(s.h, 0.08);
      const ulH = shape === 'underline' ? num(s.h, 0.012) : 0;
      const rot = num(s.rotate, 0);
      const op = num(s.opacity, 1);
      const radius = shape === 'pill' ? 99 : num(s.radius, 0);
      const color = css(s.color, '#ffffff');
      const z = num(tr.z, 0);
      const cls = 'rks rks-' + key;
      const isRing = shape === 'ring';
      const isCirc = shape === 'circle' || isRing;
      const extra = isCirc
        ? 'border-radius:50%;aspect-ratio:1;width:' + (w * 100) + '%;' + (isRing ? 'background:transparent;border:' + num(s.strokeWidth, 0.6) + 'rem solid ' + color + ';' : 'background:' + color + ';')
        : shape === 'underline'
          ? 'height:' + (ulH * 100) + '%;background:' + color + ';'
          : 'height:' + (h * 100) + '%;background:' + color + ';';
      const glow = s.glow ? ('box-shadow:0 0 ' + num(s.glowSize, 2.5) + 'rem ' + css(s.glow, color) + ';') : '';
      const blend = s.blend ? ('mix-blend-mode:' + css(s.blend, 'normal') + ';') : '';
      const border = (!isRing && s.border) ? ('border:' + css(s.border, '0.2rem solid rgba(255,255,255,0.25)') + ';') : '';
      cssParts.push('.rks-' + key + '{position:absolute;left:' + ((x - w / 2) * 100) + '%;top:' + ((y - (shape === 'underline' ? ulH : h) / 2) * 100) + '%;width:' + (w * 100) + '%;' + extra + 'z-index:' + (100 + Math.round(z)) + ';opacity:' + op + ';' + (radius ? 'border-radius:' + (radius === 99 ? '99rem' : radius * 100 + 'rem') + ';' : '') + glow + blend + border + 'transform:rotate(' + rot + 'deg);will-change:transform,opacity;}');
      bodyParts.push('<div id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '"></div>');
      runners.push({ key, type: 'shape', tr, start, end, z });
    } else if (type === 'counter') {
      const s = tr.style || {};
      const fam = css(s.family, 'Archivo Black, Arial Black, Arial, sans-serif');
      const size = num(s.size, 10);
      const color = css(s.color, '#ffd54a');
      const x = num(s.x, 0.5), y = resolvedYMap.has(i) ? resolvedYMap.get(i) : safePosY(num(s.y, 0.5), tr);
      const rot = num(s.rotate, 0);
      const z = num(tr.z, 0);
      const cls = 'rkc rkc-' + key;
      cssParts.push('.rkc-' + key + '{position:absolute;left:' + (x * 100) + '%;top:' + (y * 100) + '%;z-index:' + (100 + Math.round(z)) + ';transform:translateX(-50%) translateY(-50%)' + (rot ? ' rotate(' + rot + 'deg)' : '') + ';font-family:' + fam + ';font-weight:' + css(s.weight, 900) + ';font-size:' + size + 'rem;color:' + color + ';text-shadow:0 0.6rem 2.6rem rgba(0,0,0,0.6);white-space:nowrap;will-change:transform,opacity;font-variant-numeric:tabular-nums;}');
      bodyParts.push('<div id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '"></div>');
      runners.push({ key, type: 'counter', tr, start, end, z });
    } else if (type === 'sticker' || type === 'graphic') {
      const s = tr.style || {};
      const x = num(s.x, 0.5), y = resolvedYMap.has(i) ? resolvedYMap.get(i) : num(s.y, 0.5);
      const w = num(s.w, 0.28);
      const h = s.h != null ? num(s.h, 0.14) : null;
      const rot = num(s.rotate, 0);
      const op = num(s.opacity, 1);
      const z = num(tr.z, 20);
      const cls = 'rkg rkg-' + key;
      const blend = s.blend ? ('mix-blend-mode:' + css(s.blend, 'normal') + ';') : '';
      cssParts.push('.rkg-' + key + '{position:absolute;left:' + (x * 100) + '%;top:' + (y * 100) + '%;z-index:' + (100 + Math.round(z)) + ';width:' + (w * 100) + '%;' + (h != null ? 'height:' + (h * 100) + '%;' : '') + 'transform:translate(-50%,-50%) rotate(' + rot + 'deg);display:flex;align-items:center;justify-content:center;opacity:' + op + ';' + blend + 'will-change:transform,opacity;}');
      bodyParts.push('<div id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '">' + renderStickerHtml(tr, key) + '</div>');
      runners.push({ key, type: 'sticker', tr, start, end, z });
    } else if (type === 'scene3d') {
      // v13 (D4): parameterized WebGL archetype — engine/src/scene3d.js owns
      // the GL; the timeline only positions a canvas + carries params/dataset.
      const s = tr.style || {};
      const x = num(s.x, 0.5), y = num(s.y, 0.5);
      const w = num(tr.w, 1);
      const h = tr.h != null ? num(tr.h, 1) : null;
      const op = num(s.opacity, 1);
      const z = num(tr.z, 0);
      const sceneId = String(tr.scene || 'orb');
      const cls = 'rk3 rk3-' + key;
      cssParts.push('.rk3-' + key + '{position:absolute;left:' + ((x - w / 2) * 100) + '%;top:' + ((y - (h == null ? 1 : h) / 2) * 100) + '%;width:' + (w * 100) + '%;' +
        (h != null ? 'height:' + (h * 100) + '%;' : 'aspect-ratio:auto;') +
        'z-index:' + (100 + Math.round(z)) + ';opacity:' + op + ';overflow:hidden;border-radius:' + (num(tr.rounded, 0) * 100) + 'rem;will-change:transform,opacity;}');
      let params = {};
      try { params = require('./scene3d').defaultParams(sceneId); } catch (e) { /* browser bundle: runtime falls back to defaults */ }
      if (tr.params && typeof tr.params === 'object') params = Object.assign({}, params, tr.params);
      const pal = (job.vars || {});
      bodyParts.push('<canvas id="rk-' + key + '" data-rk-i="' + i + '" class="' + cls + '" data-rk-scene3d="' + esc(sceneId) + '"' +
        ' data-rk-p="' + esc(JSON.stringify(params)) + '"' +
        ' data-rk-c0="' + esc(String(s.bg || pal.bg || '#0a0c12')) + '"' +
        ' data-rk-c1="' + esc(String(s.color || pal.ink || '#f4f1e8')) + '"' +
        ' data-rk-c2="' + esc(String(s.accent || pal.accent || '#d4af37')) + '"></canvas>');
      runners.push({ key, type: 'scene3d', tr, start, end, z });
    }
  });

  /* ---- transitions overlays ---- */
  const transitions = (tl.transitions || []).map((t, i) => ({
    at: num(t.at, 0), dur: num(t.dur, 0.5), type: css(t.type, 'fade'),
    color: css(t.color, '#000'), accent: css(t.accent, '#e33'), dir: css(t.dir, 'left'), i
  }));
  transitions.forEach((t) => {
    bodyParts.push('<div id="rktr-' + t.i + '" class="rk-tr" style="background:' + t.color + '"></div>');
  });
  cssParts.push('.rk-tr{position:absolute;inset:0;pointer-events:none;opacity:0;z-index:900;}');

  /* ---- fx layers ---- */
  const fx = tl.fx || {};
  const vignette = num(fx.vignette, 0);
  const grain = num(fx.grain, 0);
  const letterbox = num(fx.letterbox, 0);
  const scan = fx.scanlines ? num(fx.scanOpacity, 0.18) : 0;
  const halftone = !!fx.halftone; // v13 (C3): print texture — halftone was read nowhere before
  if (vignette > 0) {
    bodyParts.push('<div class="rk-vig"></div>');
    cssParts.push('.rk-vig{position:absolute;inset:0;pointer-events:none;z-index:960;background:radial-gradient(ellipse at center, rgba(0,0,0,0) 52%, rgba(0,0,0,' + clamp(vignette, 0, 1) + ') 100%);}');
  }
  if (grain > 0) {
    bodyParts.push('<svg class="rk-grain" xmlns="http://www.w3.org/2000/svg"><filter id="rkgrain"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="100%" height="100%" filter="url(#rkgrain)"/></svg>');
    cssParts.push('.rk-grain{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:961;opacity:' + clamp(grain, 0, 1) + ';mix-blend-mode:overlay;}');
  }
  if (scan > 0) {
    bodyParts.push('<div class="rk-scan"></div>');
    cssParts.push('.rk-scan{position:absolute;inset:0;pointer-events:none;z-index:962;opacity:' + scan + ';background:repeating-linear-gradient(0deg, rgba(0,0,0,0.55) 0px, rgba(0,0,0,0.55) 1px, transparent 1px, transparent 3px);}');
  }
  if (halftone) {
    bodyParts.push('<div class="rk-ht"></div>');
    cssParts.push('.rk-ht{position:absolute;inset:0;pointer-events:none;z-index:963;opacity:0.34;background-image:radial-gradient(rgba(0,0,0,0.9) 14%, transparent 15%),radial-gradient(rgba(255,255,255,0.10) 14%, transparent 15%);background-size:0.21rem 0.21rem,0.42rem 0.42rem;background-position:0 0,0.105rem 0.105rem;mix-blend-mode:multiply,overlay;}');
  }
  if (letterbox > 0) {
    bodyParts.push('<div class="rk-lb rk-lbt"></div><div class="rk-lb rk-lbb"></div>');
    cssParts.push('.rk-lb{position:absolute;left:0;right:0;z-index:970;height:' + (letterbox * 50) + '%;background:#000;pointer-events:none;} .rk-lbt{top:0;} .rk-lbb{bottom:0;}');
  }

  /* ---- runtime payload ---- */
  const payload = {
    job: { timeline: tl, output: job.output, captions: job.captions || [], words: job.words || [] },
    words: Array.isArray(job.words) ? job.words : [],
    fps,
    duration: job.duration,
    media: {
      films: Object.fromEntries(Object.entries(films).map(([k, f]) => {
        const m = Object.assign({}, f); delete m.audioFile; return [k, m];
      }))
    },
    runners: runners.map((r) => ({ key: r.key, type: r.type, start: r.start, end: r.end, z: r.z, tr: r.tr })),
    transitions
  };

  const runtime = buildRuntime();

  // v13 (D4): append the scene3d runtime only when a scene3d track exists
  // (keeps the page payload tiny for everyone else).
  let scene3dScript = '';
  if (runners.some((r) => r.type === 'scene3d') && typeof require === 'function') {
    try { scene3dScript = '<script>' + require('./scene3d').scene3dRuntime() + '</scr' + 'ipt>'; } catch (e) {}
  }

  const html = '<!doctype html><html><head><meta charset="utf-8">' +
    fontLinks +
    '<style>' + fontFaces + '\nhtml{font-size:1vh;line-height:1;}\n*{margin:0;padding:0;box-sizing:border-box;}\n' +
    'body{background:' + bg + ';width:100vw;height:100vh;overflow:hidden;}\n#rk-stage{position:absolute;inset:0;transform-origin:center center;will-change:transform;}\n' +
    'img{user-select:none;-webkit-user-drag:none;}\n' + cssParts.join('\n') + '\n</style></head><body>' +
    '<div id="rk-stage">' + bodyParts.join('') + '</div>' +
    '<script>(function(){var p=' + JSON.stringify(payload).replace(/</g, '\\u003c') +
    ';window.renderkit=Object.assign(window.renderkit||{},p);' +
    'if(!window.renderkit.time)window.renderkit.time=function(){return (window.__RK__?window.__RK__.time:performance.now()/1000)||0;};})();</scr' + 'ipt>' +
    '<script>' + runtime + '</scr' + 'ipt>' +
    scene3dScript +
    '</body></html>';

  return html;
}

/* =====================================================================
 * Scene runtime (stringified, runs in the page under the virtual clock).
 * Reads window.renderkit payload; every frame recomputes all state from
 * window.renderkit.time() — deterministic, scrub-safe, seek-safe.
 * =================================================================== */
function buildRuntime() {
  return String.raw`
(function () {
  'use strict';
  var RK = window.renderkit;
  var TL = RK.job.timeline || {};
  var parallax = Math.max(0, Number(TL.parallax == null ? 1 : TL.parallax));
  var stage = document.getElementById('rk-stage');
  var els = {};
  document.querySelectorAll('[id^="rk-"]').forEach(function (e) {
    if (e.id.indexOf('rktr-') !== 0) els[e.id.slice(3)] = e;
  });
  var trEls = {};
  document.querySelectorAll('.rk-tr').forEach(function (e) { trEls[e.id.slice(5)] = e; });

  /* -------- camera keyframes (2.5D) -------- */
  var cam = (TL.camera && TL.camera.keyframes) ? TL.camera.keyframes : null;
  function camAt(t) {
    if (!cam || !cam.length) return { zoom: 1, x: 0, y: 0, rot: 0 };
    var k = cam;
    if (t <= k[0].t) return norm(k[0]);
    if (t >= k[k.length - 1].t) return norm(k[k.length - 1]);
    for (var i = 0; i < k.length - 1; i++) {
      var a = k[i], b = k[i + 1];
      if (t >= a.t && t <= b.t) {
        var p = (t - a.t) / Math.max(0.0001, b.t - a.t);
        var e = ease(b.ease || a.ease || 'inout', p);
        return {
          zoom: num(a.zoom, 1) + (num(b.zoom, 1) - num(a.zoom, 1)) * e,
          x: num(a.x, 0) + (num(b.x, 0) - num(a.x, 0)) * e,
          y: num(a.y, 0) + (num(b.y, 0) - num(a.y, 0)) * e,
          rot: num(a.rot, 0) + (num(b.rot, 0) - num(a.rot, 0)) * e
        };
      }
    }
    return norm(k[k.length - 1]);
    function norm(o) { return { zoom: num(o.zoom, 1), x: num(o.x, 0), y: num(o.y, 0), rot: num(o.rot, 0) }; }
    function num(v, d) { v = Number(v); return isFinite(v) ? v : d; }
    function ease(mode, p) {
      if (mode === 'linear') return p;
      if (mode === 'in' || mode === 'easeIn') return p * p;
      if (mode === 'out' || mode === 'easeOut') return 1 - (1 - p) * (1 - p);
      if (mode === 'spring') return easeBack(p);
      return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    }
  }

  /* -------- enter/exit helpers -------- */
  var ENTERS = {
    none: function () { return { op: 1, dx: 0, dy: 0, sc: 1 }; },
    fade: function (p) { return { op: p, dx: 0, dy: 0, sc: 1 }; },
    /* v13 (C2): the motion tokens name these — they were silently remapped to
       plain fade for a year. fadeUp rises, fadeDown sinks, typewriter wipes in
       from the left, glitch flickers with rgb-jitter. All pure in p (t). */
    fadeUp: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: 0.14 * (1 - q), sc: 1 }; },
    fadeDown: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: -0.14 * (1 - q), sc: 1 }; },
    typewriter: function (p) { var pct = Math.round((1 - Math.min(1, p)) * 100); return { op: 1, dx: 0, dy: 0, sc: 1, clip: 'inset(-14% -8% -14% ' + pct + '%)' }; },
    glitch: function (p) {
      var j = Math.max(0, 1 - p * 1.4);
      var on = Math.sin(p * 47) > -0.25 || p >= 1;
      return { op: on ? 1 : 0.22, dx: Math.sin(p * 89) * 0.05 * j, dy: Math.cos(p * 71) * 0.012 * j, sc: 1 + 0.02 * j, rot: Math.sin(p * 31) * 2.5 * j };
    },
    slideL: function (p) { var q = easeOut(p); return { op: q, dx: -1.06 * (1 - q), dy: 0, sc: 1 }; },
    slideR: function (p) { var q = easeOut(p); return { op: q, dx: 1.06 * (1 - q), dy: 0, sc: 1 }; },
    slideUp: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: 0.9 * (1 - q), sc: 1 }; },
    slideDown: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: -0.9 * (1 - q), sc: 1 }; },
    zoomIn: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: 0, sc: 0.6 + 0.4 * q }; },
    zoomOut: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: 0, sc: 1.5 - 0.5 * q }; },
    popIn: function (p) { var q = easeBack(p); return { op: Math.min(1, p * 2), dx: 0, dy: 0, sc: 0.4 + 0.6 * q }; },
    bounceUp: function (p) { var q = easeBack(p); return { op: Math.min(1, p * 2), dx: 0, dy: 0.35 * (1 - q), sc: 0.8 + 0.2 * q }; },
    spinIn: function (p) { var q = easeOut(p); return { op: q, dx: 0, dy: 0, sc: 0.3 + 0.7 * q, rot: (1 - q) * -180 }; }
  };
  /* -------- per-track keyframe interpolation (v8) -------- */
  function kfEase(mode, p) {
    if (mode === 'linear') return p;
    if (mode === 'in' || mode === 'easeIn') return p * p;
    if (mode === 'out' || mode === 'easeOut') return 1 - Math.pow(1 - p, 3);
    if (mode === 'spring') return easeBack(p);
    return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
  }
  function trackKf(tr, tIn, defX, defY, defSc, defRot, defOp) {
    var k = tr.keyframes;
    if (!k || !k.length) return null;
    function norm(o) {
      return {
        x: o.x != null ? num(o.x, defX) : defX,
        y: o.y != null ? num(o.y, defY) : defY,
        scale: o.scale != null ? num(o.scale, defSc) : defSc,
        rotate: o.rotate != null ? num(o.rotate, defRot) : defRot,
        opacity: o.opacity != null ? num(o.opacity, defOp) : defOp
      };
    }
    if (tIn <= k[0].t) return norm(k[0]);
    if (tIn >= k[k.length - 1].t) return norm(k[k.length - 1]);
    for (var i = 0; i < k.length - 1; i++) {
      var a = k[i], b = k[i + 1];
      if (tIn >= a.t && tIn <= b.t) {
        var p = clamp01((tIn - a.t) / Math.max(0.0001, b.t - a.t));
        var e = kfEase(b.ease || a.ease || 'inout', p);
        var na = norm(a), nb = norm(b);
        return {
          x: lerp(na.x, nb.x, e),
          y: lerp(na.y, nb.y, e),
          scale: lerp(na.scale, nb.scale, e),
          rotate: lerp(na.rotate, nb.rotate, e),
          opacity: lerp(na.opacity, nb.opacity, e)
        };
      }
    }
    return norm(k[k.length - 1]);
  }

  function easeOut(p) { return 1 - Math.pow(1 - p, 3); }
  function easeBack(p) { var c = 1.70158; return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2); }
  function enterState(tr, t) {
    var ed = Math.max(0.001, Number(tr.enter && tr.enter.dur != null ? tr.enter.dur : 0.45));
    var type = (tr.enter && tr.enter.type) || 'fade';
    // v11 (M5): t=0 must evaluate the ENTER fn at p=0, not ENTERS.none(0)
    // — the old full-opacity return caused a 1-frame flash before fade-in.
    if (t <= 0) { var fn0 = ENTERS[type] || ENTERS.fade; return fn0(0); }
    var p = Math.min(1, t / ed);
    var fn = ENTERS[type] || ENTERS.fade;
    return fn(p);
  }
  function exitState(tr, tLeft) {
    var ed = Math.max(0.001, Number(tr.exit && tr.exit.dur != null ? tr.exit.dur : 0.3));
    var type = (tr.exit && tr.exit.type) || 'fade';
    if (tLeft < 0) return { op: 0, dx: 0, dy: 0, sc: 1 };
    var p = Math.min(1, tLeft / ed);
    if (p >= 1) return { op: 1, dx: 0, dy: 0, sc: 1 };
    // v11 (C3): p is the REMAINING fraction (1 -> 0 across the exit window).
    // opacity must FALL 1->0 (was q, inverted: hard-cut to invisible, fade back IN, hard cut).
    var q = 1 - p;
    if (type === 'none') return { op: 1, dx: 0, dy: 0, sc: 1 };
    if (type === 'fadeOut' || type === 'fade') return { op: p, dx: 0, dy: 0, sc: 1 };
    if (type === 'shrink') return { op: p, dx: 0, dy: 0, sc: Math.max(0.62, 1 - 0.38 * q) };
    if (type === 'glitch') {
      var on = Math.sin(p * 53) > -0.3;
      return { op: on ? p : p * 0.2, dx: Math.sin(p * 97) * 0.04 * q, dy: 0, sc: 1 + 0.02 * q };
    }
    if (type === 'slideL') return { op: p, dx: -1.06 * q, dy: 0, sc: 1 };
    if (type === 'slideR') return { op: p, dx: 1.06 * q, dy: 0, sc: 1 };
    if (type === 'slideUp') return { op: p, dx: 0, dy: -0.9 * q, sc: 1 };
    if (type === 'slideDown') return { op: p, dx: 0, dy: 0.9 * q, sc: 1 };
    if (type === 'zoomIn') return { op: p, dx: 0, dy: 0, sc: 1 + 0.5 * q };
    if (type === 'zoomOut') return { op: p, dx: 0, dy: 0, sc: 1 - 0.4 * q };
    return { op: p, dx: 0, dy: 0, sc: 1 };
  }

  /* -------- kenburns --------
   * v9.0.1: tolerate legacy scalar forms {from: 1, to: 1.14} (treated as zoom)
   * alongside the documented object form {from: {zoom,x,y}, to: {zoom,x,y}} —
   * scalars previously produced NaN transforms (silently static b-roll). */
  function kbPt(v, def) {
    if (typeof v === 'number' && isFinite(v)) return { zoom: v, x: 0, y: 0 };
    if (v && typeof v === 'object') return { zoom: isFinite(+v.zoom) ? +v.zoom : def.zoom, x: isFinite(+v.x) ? +v.x : 0, y: isFinite(+v.y) ? +v.y : 0 };
    return { zoom: def.zoom, x: def.x, y: def.y };
  }
  function kb(tr, t, dur) {
    var k = tr.kenburns;
    if (!k) return { zoom: 1, x: 0, y: 0 };
    var from, to;
    if (k === true) { from = { zoom: 1.0, x: 0, y: 0 }; to = { zoom: 1.12, x: 0.03, y: -0.02 }; }
    else { from = kbPt(k.from, { zoom: 1, x: 0, y: 0 }); to = kbPt(k.to, { zoom: 1.12, x: 0.03, y: -0.02 }); }
    var p = clamp01(t / Math.max(0.001, dur));
    var e = easeOut(p);
    return { zoom: lerp(from.zoom, to.zoom, e), x: lerp(from.x, to.x, e), y: lerp(from.y, to.y, e) };
  }
  function lerp(a, b, p) { return a + (b - a) * p; }
  function clamp01(v) { return Math.min(1, Math.max(0, v)); }

  /* -------- text: build word/char spans -------- */
  function buildText(runner) {
    var el = els[runner.key];
    var tr = runner.tr;
    var kinetic = tr.kinetic || 'none';
    var words = String(tr.text || '').split(/\s+/).filter(Boolean);
    if (!words.length) return;
    el.innerHTML = '';
    var segs = [];
    if (kinetic === 'charSlide' || kinetic === 'typewriter') {
      var chars = words.join(' ').split('');
      chars.forEach(function (c) { segs.push({ kind: 'char', v: c }); });
    } else {
      words.forEach(function (w) { segs.push({ kind: 'word', v: w }); });
    }
    var frag = document.createDocumentFragment();
    // v11 (C2 fix): all segments live in ONE inline .rk-line wrapper so words flow
    // horizontally and wrap naturally (v10 column-flex blockified every word span
    // onto its own line — the "vertical word tower" that broke every multi-word title).
    var line = document.createElement('div');
    line.className = 'rk-line';
    var nodes = [];
    segs.forEach(function (sg) {
      if (sg.v === ' ') { line.appendChild(document.createTextNode(' ')); return; } // keep real wrap opportunities
      var sp = document.createElement('span');
      sp.className = 'rk-seg';
      sp.textContent = sg.v;
      line.appendChild(sp);
      if (sg.kind === 'word') line.appendChild(document.createTextNode(' '));
      nodes.push(sp);
    });
    frag.appendChild(line);
    el.appendChild(frag);
    runner.segNodes = nodes;
    var stag = Math.max(0, Number(tr.stagger != null ? tr.stagger : 0.05));
    runner.stagger = stag;
    runner.emph = (tr.emphasis || []).map(function (e) { return String(e).toUpperCase(); });
    runner.wordTimings = null;
    var allWords = (RK.words && RK.words.length) ? RK.words : ((RK.job && RK.job.words) || []);
    if (tr.syncToSpeech !== false && allWords.length && segs.length && segs[0].kind === 'word') {
      var winWords = allWords.filter(function (w) {
        return w && Number(w.end) >= runner.start - 0.6 && Number(w.start) <= runner.end + 0.6;
      });
      var pool = winWords.length >= segs.length ? winWords : allWords;
      var normTok = function (s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
      var toks = segs.map(function (sg) { return normTok(sg.v); });
      var bestStart = -1, bestScore = 0;
      for (var wi = 0; wi <= pool.length - toks.length; wi++) {
        var score = 0;
        for (var ti = 0; ti < toks.length; ti++) {
          if (normTok(pool[wi + ti].word) === toks[ti] && toks[ti]) score++;
        }
        if (score > bestScore) { bestScore = score; bestStart = wi; }
      }
      if (bestStart >= 0 && (tr.syncToSpeech === true || bestScore >= Math.ceil(toks.length * 0.65))) {
        runner.wordTimings = [];
        for (var k = 0; k < toks.length; k++) {
          var sw = pool[bestStart + k];
          runner.wordTimings.push({
            s: Number(sw.start) - runner.start,
            e: Number(sw.end != null ? sw.end : Number(sw.start) + 0.25) - runner.start
          });
        }
      }
    }
  }

  /* -------- counter format -------- */
  function fmtSmart(v, tr) {
    var d = tr.decimals != null ? Number(tr.decimals) : null;
    var abs = Math.abs(v);
    function r(x, dd) { return x.toFixed(dd); }
    if (abs >= 1e12) return r(v / 1e12, d != null ? d : 2) + 'T';
    if (abs >= 1e9) return r(v / 1e9, d != null ? d : 2) + 'B';
    if (abs >= 1e6) return r(v / 1e6, d != null ? d : 2) + 'M';
    if (abs >= 1e4) return r(v / 1e3, d != null ? d : 1) + 'K';
    return d != null ? r(v, d) : Math.round(v).toLocaleString('en-US');
  }
  function fmtCounter(v, tr) {
    var f = tr.format || 'smart';
    var out;
    if (f === 'smart') out = fmtSmart(v, tr);
    else if (/#/.test(f)) {
      // v11 (M2): replace the ENTIRE #-group incl. embedded separators — v10 replaced
      // only the first # run and left ',###,###' template tails in the output.
      var grp = Math.round(v).toLocaleString('en-US');
      out = f.replace(/#(?:[\s,.#]*#)*/g, grp);
    } else {
      // printf-style %1.2f / %.2fB (v10 passed these through literally)
      var mf = /^([^%]*)%([0-9]*)\.([0-9]+)f(.*)$/.exec(f);
      if (mf) out = mf[1] + (Number(v).toFixed(Number(mf[3]))) + mf[4];
      else out = f.replace('%d', String(Math.round(v))).replace('%f', String(v));
    }
    return (tr.prefix || '') + out + (tr.suffix || '');
  }

  /* -------- films (video tracks): multi-sheet filmstrips -------- */
  var filmImgs = {};
  var media = (RK.media && RK.media.films) || {};
  Object.keys(media).forEach(function (k) {
    var sheets = media[k].sheets || (media[k].sheet ? [media[k].sheet] : []);
    media[k].__imgs = [];
    (sheets || []).forEach(function (src) {
      var img = new Image();
      var state = { img: img, ready: false };
      media[k].__imgs.push(state);
      img.onload = function () { state.ready = true; draw(); };
      img.onerror = function () { state.ready = true; state.failed = true; };
      img.src = src;
    });
  });
  function drawFilm(runner, t) {
    var el = els[runner.key];
    var m = media[runner.key];
    if (!m || !m.__imgs || !m.__imgs.length) return;
    var anyReady = m.__imgs.some(function (s) { return s.ready; });
    if (!anyReady) return; // keep poster until sheet decodes
    var cv = el.querySelector('canvas');
    if (!cv) {
      cv = document.createElement('canvas');
      cv.width = el.clientWidth || 640; cv.height = el.clientHeight || 360;
      el.innerHTML = ''; el.appendChild(cv);
    }
    var ctx = cv.getContext('2d');
    var W = cv.width, H = cv.height;
    var local = (t - runner.start) * (Number(m.speed) || 1) + (Number(m.trim0) || 0);
    var idx = Math.min(m.count - 1, Math.max(0, Math.floor(local * m.fps)));
    var perSheet = (m.cols || 12) * (m.rowsPerSheet || 16);
    var sheetIdx = Math.floor(idx / perSheet);
    var st = m.__imgs[Math.min(sheetIdx, m.__imgs.length - 1)];
    if (!st || !st.ready || st.failed) return;
    var localIdx = idx - sheetIdx * perSheet;
    var col = localIdx % (m.cols || 12), row = Math.floor(localIdx / (m.cols || 12));
    var sw = m.fw, sh = m.fh, sx = col * sw, sy = row * sh;
    var fit = runner.tr.fit === 'contain' ? 'contain' : 'cover';
    var sr = sw / sh, dr = W / H;
    var dw, dh, dx = 0, dy = 0;
    if ((fit === 'cover' && sr > dr) || (fit === 'contain' && sr < dr)) { dw = W; dh = W / sr; dy = (H - dh) / 2; }
    else { dh = H; dw = H * sr; dx = (W - dw) / 2; }
    ctx.clearRect(0, 0, W, H);
    try { ctx.drawImage(st.img, sx, sy, sw, sh, dx, dy, dw, dh); } catch (e) {}
  }

  /* -------- transitions -------- */
  function applyTransition(tn, t, stageT) {
    stageT = stageT || '';
    var el = trEls[tn.i];
    if (!el) return;
    var t0 = tn.at - tn.dur / 2, t1 = tn.at + tn.dur / 2;
    if (t < t0 || t > t1) { el.style.opacity = '0'; el.style.transform = 'none'; el.style.clipPath = 'none'; el.style.display = 'none'; return; }
    el.style.display = 'block';
    var p = clamp01((t - t0) / tn.dur); // 0..1 across the window
    var W = window.innerWidth, H = window.innerHeight;
    var dirX = tn.dir === 'right' ? -1 : 1;
    switch (tn.type) {
      case 'fade':
        el.style.opacity = String(1 - Math.abs(p - 0.5) * 2); el.style.transform = 'none'; break;
      case 'flash': {
        var bell = Math.pow(Math.sin(Math.PI * p), 3);
        el.style.background = '#fff'; el.style.opacity = String(bell * 0.95); el.style.transform = 'none'; break;
      }
      case 'ink': {
        // blot grows to cover by mid, retracts after
        var grow = Math.sin(Math.PI * clamp01(p * 2)); // 0->1 in first half
        var shrink = 1 - clamp01((p - 0.5) * 2);
        var r = (p < 0.5 ? grow : shrink);
        var pct = Math.round(r * 160);
        el.style.opacity = '1';
        el.style.clipPath = 'circle(' + pct + '% at 50% 50%)';
        el.style.transform = 'scale(' + (0.9 + 0.1 * r) + ')';
        break;
      }
      case 'paper': {
        var off = (1 - Math.abs(p - 0.5) * 2); // card covers at mid
        var x = (p < 0.5 ? -(1 - p * 2) : (p - 0.5) * 2);
        el.style.opacity = '1';
        el.style.background = '#f7f2e8';
        el.style.clipPath = 'none';
        el.style.transform = 'translateX(' + (x * 110) + '%) skewX(-6deg)';
        el.style.boxShadow = '0 0 6rem rgba(0,0,0,0.55)';
        break;
      }
      case 'glitch': {
        var g = Math.sin(Math.PI * p);
        el.style.opacity = String(Math.min(1, g * 1.4));
        el.style.background = 'none';
        el.style.clipPath = 'none';
        el.style.transform = 'none';
        // draw slices as child divs once
        if (!el.__slices) {
          var inner = '';
          for (var s = 0; s < 7; s++) inner += '<div style="position:absolute;left:0;right:0;height:' + (100 / 7) + '%;top:' + (s * 100 / 7) + '%;background:' + (s % 2 ? 'rgba(255,0,60,0.5)' : 'rgba(0,255,255,0.35)') + ';mix-blend-mode:screen"></div>';
          el.innerHTML = inner + '<div style="position:absolute;inset:0;background:rgba(255,255,255,0.12)"></div>';
          el.__slices = true;
        }
        var sh = el.children;
        for (var j = 0; j < sh.length - 1; j++) {
          sh[j].style.transform = 'translateX(' + (Math.sin(j * 3.7 + p * 22) * 14 * g) + '%)';
        }
        break;
      }
      case 'zoom': {
        var z = 1 + Math.sin(Math.PI * p) * 0.1;
        stage.style.zoom = String(z);
        el.style.opacity = String(Math.sin(Math.PI * p) * 0.55);
        el.style.background = tn.color;
        break;
      }
      case 'wipe': {
        var wpos = -60 + p * 160;
        el.style.opacity = '1';
        el.style.background = 'linear-gradient(90deg, ' + tn.accent + ' 0%, ' + tn.color + ' 60%, transparent 100%)';
        el.style.transform = 'translateX(' + (wpos * (tn.dir === 'right' ? -1 : 1)) + '%)';
        break;
      }
      case 'slide': {
        var sx = (p < 0.5 ? -1 : 1) * Math.sin(Math.PI * p) * 12;
        stage.style.transform = stageT + ' translateX(' + (sx) + '%)';
        el.style.opacity = String(Math.sin(Math.PI * p) * 0.5);
        el.style.background = tn.color;
        break;
      }
      case 'burn': {
        // v11 (M6): coverage peaks at mid and retracts — v10 started fully covering
        // the screen at window open (hard cover, open, re-cover — time-reversed).
        var b = 1 - Math.abs(p - 0.5) * 2;
        var pctb = Math.round(b * 150);
        el.style.opacity = '1';
        el.style.background = 'radial-gradient(circle, transparent 0%, ' + tn.accent + ' 60%, #000 100%)';
        el.style.clipPath = 'circle(' + pctb + '% at 50% 50%)';
        break;
      }
      case 'whip': {
        var wx = (p < 0.5 ? (1 - p * 2) : -(p - 0.5) * 2) * 18;
        stage.style.transform = stageT + ' translateX(' + wx + '%)';
        stage.style.filter = 'blur(' + (Math.sin(Math.PI * p) * 10).toFixed(1) + 'px)';
        el.style.opacity = String(Math.sin(Math.PI * p) * 0.35);
        el.style.background = tn.color;
        break;
      }
      case 'rgbSplit': {
        var rg = Math.sin(Math.PI * p);
        el.style.opacity = String(rg * 0.85);
        el.style.background = 'linear-gradient(90deg, rgba(255,0,70,0.45), transparent 35%, transparent 65%, rgba(0,240,255,0.45))';
        stage.style.transform = stageT + ' scale(' + (1 + rg * 0.04) + ') translateX(' + (Math.sin(p * 24) * 1.4 * rg) + '%)';
        break;
      }
      case 'blur': {
        var bl = Math.sin(Math.PI * p);
        stage.style.filter = 'blur(' + (bl * 16).toFixed(1) + 'px)';
        el.style.opacity = String(bl * 0.25);
        el.style.background = tn.color;
        break;
      }
      case 'circleOpen': {
        var cr = Math.round((p < 0.5 ? (1 - p * 2) : (p - 0.5) * 2) * 120);
        el.style.opacity = '1';
        el.style.background = tn.color;
        el.style.clipPath = 'circle(' + (120 - cr) + '% at 50% 50%)';
        break;
      }
      default:
        el.style.opacity = String(1 - Math.abs(p - 0.5) * 2);
    }
    /* stage zoom/filter reset before transition loop in draw() */
  }

  /* -------- per-frame update -------- */
  RK.runners.forEach(function (runner) {
    if (runner.type === 'text') buildText(runner);
  });

  function draw() {
    var t = RK.time ? RK.time() : 0;
    var W = window.innerWidth, H = window.innerHeight;
    var c = camAt(t);
    // stage: camera
    var stageT = 'translate(' + (-c.x * W) + 'px,' + (-c.y * H) + 'px) scale(' + c.zoom + ')' + (c.rot ? ' rotate(' + c.rot + 'deg)' : '');
    stage.style.transform = stageT;
    stage.style.zoom = '';
    stage.style.filter = '';

    RK.runners.forEach(function (runner) {
      var el = els[runner.key];
      if (!el) return;
      var tIn = t - runner.start;
      var tLeft = runner.end - t;
      var visible = tIn >= 0 && tLeft > 0;
      if (!visible) { el.style.display = 'none'; return; }
      el.style.display = '';
      var en = enterState(runner.tr, tIn);
      var ex = exitState(runner.tr, tLeft);
      var op = en.op * ex.op;
      el.style.clipPath = en.clip || ''; // v13 (C2): typewriter enter clips

      var stObj = runner.tr.style || {};
      var kf = trackKf(runner.tr, tIn,
        num(stObj.x != null ? stObj.x : runner.tr.x, 0.5),
        num(stObj.y != null ? stObj.y : runner.tr.y, 0.5),
        1,
        num(stObj.rotate, 0),
        num(stObj.opacity != null ? stObj.opacity : runner.tr.opacity, 1)
      );
      var kSc = kf ? kf.scale : 1;
      var kRot = (kf ? kf.rotate : num(stObj.rotate, 0)) + (en.rot || 0);
      var kOp = op * (kf ? kf.opacity : num(stObj.opacity != null ? stObj.opacity : runner.tr.opacity, 1));
      var dX = (en.dx || 0) + (ex.dx || 0), dY = (en.dy || 0) + (ex.dy || 0);
      if (runner.type === 'image') {
        var k = kb(runner.tr, tIn, runner.end - runner.start);
        var px = parallax * (1 + num(runner.z, 0) / 100) - parallax;
        if (kf) {
          el.style.left = ((kf.x - num(runner.tr.w, 1) / 2) * 100) + '%';
          el.style.top = ((kf.y - num(runner.tr.h != null ? runner.tr.h : 1, 1) / 2) * 100) + '%';
        }
        el.style.opacity = String(kOp);
        el.style.transform = 'translate(' + (-c.x * W * px) + 'px,' + (-c.y * H * px) + 'px) translate(' + ((k.x + dX) * W) + 'px,' + ((k.y + dY) * H) + 'px) scale(' + (k.zoom * ex.sc * (en.sc || 1) * kSc) + ')' + (kRot ? ' rotate(' + kRot + 'deg)' : '');
      } else if (runner.type === 'video') {
        var pxv = parallax * (1 + num(runner.z, 0) / 100) - parallax;
        if (kf) {
          el.style.left = ((kf.x - num(runner.tr.w, 1) / 2) * 100) + '%';
          el.style.top = ((kf.y - num(runner.tr.h != null ? runner.tr.h : 1, 1) / 2) * 100) + '%';
        }
        el.style.opacity = String(kOp);
        el.style.transform = 'translate(' + (-c.x * W * pxv + dX * W) + 'px,' + (-c.y * H * pxv + dY * H) + 'px) scale(' + (ex.sc * (en.sc || 1) * kSc) + ')' + (kRot ? ' rotate(' + kRot + 'deg)' : '');
        drawFilm(runner, t);
      } else if (runner.type === 'text') {
        if (kf) {
          el.style.left = ((kf.x - num(stObj.w, 0.86) / 2) * 100) + '%';
          el.style.top = (kf.y * 100) + '%';
        }
        if (!runner.__fitted && runner.tr.autoFit !== false && typeof el.getBoundingClientRect === 'function' && typeof window.getComputedStyle === 'function' && W > 0 && H > 0) {
          runner.__fitted = true;
          try {
            var snsFit = runner.segNodes || [];
            for (var fi = 0; fi < snsFit.length; fi++) snsFit[fi].style.display = '';
            var csFit = window.getComputedStyle(el);
            var fPx = parseFloat(csFit.fontSize) || 24;
            var lhRatio = Number((stObj.lineHeight) || 1.08);
            var maxLines = Number(runner.tr.maxLines || stObj.maxLines || (W < H ? 3 : 2));
            var maxH = H * Number(stObj.maxHeightRatio || 0.36);
            var boxW = el.clientWidth || (W * num(stObj.w, 0.86));
            var guardFit = 18;
            while (guardFit-- > 0 && fPx > 16) {
              var rectFit = el.getBoundingClientRect();
              var estLines = rectFit.height / Math.max(1, fPx * lhRatio);
              var wordOverflow = false;
              for (var si = 0; si < snsFit.length; si++) {
                if (snsFit[si].offsetWidth > boxW * 0.98) { wordOverflow = true; break; }
              }
              if (!wordOverflow && el.scrollHeight <= maxH && estLines <= maxLines + 0.35) break;
              fPx = Math.max(16, fPx * 0.88);
              el.style.fontSize = fPx.toFixed(1) + 'px';
            }
          } catch (eFit) {}
        }
        el.style.transform = 'translate(' + (dX * 100) + '%, calc(-50% + ' + (dY * 100) + '%)) scale(' + (ex.sc * (en.sc || 1) * kSc) + ')' + (kRot ? ' rotate(' + kRot + 'deg)' : '');
        updateText(runner, el, tIn, kOp, W, H);
      } else if (runner.type === 'shape') {
        if (kf) {
          el.style.left = ((kf.x - num(stObj.w, 0.4) / 2) * 100) + '%';
          el.style.top = ((kf.y - num(stObj.h, 0.08) / 2) * 100) + '%';
        }
        el.style.opacity = String(kOp);
        el.style.transform = 'translate(' + (dX * 100) + '%,' + (dY * 100) + '%) scale(' + (ex.sc * (en.sc || 1) * kSc) + ') rotate(' + kRot + 'deg)';
      } else if (runner.type === 'counter') {
        var cd = runner.end - runner.start;
        var cp = clamp01(tIn / Math.max(0.001, cd));
        var eased = 1 - Math.pow(1 - cp, 3);
        var val = lerp(num(runner.tr.from, 0), num(runner.tr.to, 100), eased);
        el.textContent = fmtCounter(val, runner.tr);
        var pop = runner.tr.pop !== false ? (1 + 0.06 * Math.sin(Math.PI * clamp01(tIn / 0.4))) : 1;
        if (kf) {
          el.style.left = (kf.x * 100) + '%';
          el.style.top = (kf.y * 100) + '%';
        }
        el.style.opacity = String(kOp);
        el.style.transform = 'translateX(-50%) translateY(-50%) translate(' + (dX * 100) + '%,' + (dY * 100) + '%) scale(' + (pop * ex.sc * (en.sc || 1) * kSc) + ')' + (kRot ? ' rotate(' + kRot + 'deg)' : '');
      } else if (runner.type === 'sticker') {
        if (kf) {
          el.style.left = (kf.x * 100) + '%';
          el.style.top = (kf.y * 100) + '%';
        }
        var pfill = el.querySelector('.rk-pfill');
        if (pfill) {
          var pprog = clamp01(tIn / Math.max(0.001, runner.end - runner.start));
          pfill.style.width = (pprog * 100).toFixed(2) + '%';
        }
        el.style.opacity = String(kOp);
        el.style.transform = 'translate(-50%,-50%) translate(' + (dX * 100) + '%,' + (dY * 100) + '%) scale(' + (ex.sc * (en.sc || 1) * kSc) + ') rotate(' + kRot + 'deg)';
      } else if (runner.type === 'scene3d') {
        // v13 (D4): keep the GL backing store in sync with the laid-out size,
        // then let the scene3d runtime (separate <script>) draw frame t.
        var px3 = parallax * (1 + num(runner.z, 0) / 100) - parallax;
        var w3 = Math.max(1, Math.floor(el.clientWidth || 640));
        var h3 = Math.max(1, Math.floor(el.clientHeight || 360));
        if (el.width !== w3) el.width = w3;
        if (el.height !== h3) el.height = h3;
        if (kf) {
          el.style.left = ((kf.x - num(runner.tr.w, 1) / 2) * 100) + '%';
          el.style.top = ((kf.y - num(runner.tr.h != null ? runner.tr.h : 1, 1) / 2) * 100) + '%';
        }
        el.style.opacity = String(kOp);
        el.style.transform = 'translate(' + (-c.x * W * px3 + dX * W) + 'px,' + (-c.y * H * px3 + dY * H) + 'px) scale(' + (ex.sc * (en.sc || 1) * kSc) + ')' + (kRot ? ' rotate(' + kRot + 'deg)' : '');
      }
    });

    // v13 (D4): one tick per DISTINCT frame time — the rAF loop fires ~60/s but
    // capture (and preview) advance the virtual clock at the job fps; drawing
    // the WebGL archetypes on every rAF tripled GPU load for zero benefit and
    // OOM-killed software renderers at 720p+ (T5 finding).
    if (t !== __rkLastS3DT) {
      __rkLastS3DT = t;
      if (window.__rkScene3DTick) { try { window.__rkScene3DTick(t); } catch (e3) {} }
    }

    RK.transitions.forEach(function (tn) { applyTransition(tn, t, stageT); });
  }

  function updateText(runner, el, tIn, op, W, H) {
    var tr = runner.tr;
    var kinetic = tr.kinetic || 'none';
    var nodes = runner.segNodes || [];
    var stag = runner.stagger || 0.05;
    var emph = runner.emph || [];
    var wt = runner.wordTimings;
    var speechIdx = -1;
    if (wt && wt.length === nodes.length) {
      for (var si = 0; si < wt.length; si++) {
        if (tIn >= wt[si].s) speechIdx = si;
      }
    }
    el.style.opacity = '1';
    var anyVisible = false;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var st = tIn - i * stag;
      var segOp = 1, dx = 0, dy = 0, sc = 1, rot = 0;
      if (kinetic === 'none') {
        n.style.opacity = String(op); n.style.transform = ''; continue;
      }
      var p = clamp01(st / 0.18); // per-seg entrance window
      switch (kinetic) {
        case 'popWords':
          var q = easeBack(p);
          segOp = Math.min(1, st / 0.06);
          sc = 0.3 + 0.7 * q; rot = (1 - q) * -8;
          break;
        case 'charSlide':
          var qc = easeOut(p);
          segOp = Math.min(1, st / 0.02); dy = (1 - qc) * 1.6;
          break;
        case 'typewriter':
          segOp = st >= 0 ? 1 : 0;
          break;
        case 'wobble':
          var qw = easeOut(p);
          segOp = Math.min(1, st / 0.05); rot = Math.sin((tIn - i * stag) * 9) * 4 * (1 - qw);
          sc = 0.7 + 0.3 * qw;
          break;
        case 'focus':
          // magnates-style word focus: synced to WhisperX words when available, else hold timer
          var hold = Number(tr.hold != null ? tr.hold : 0.22);
          var cur = (wt && wt.length === nodes.length) ? speechIdx : Math.floor(Math.max(0, tIn) / Math.max(0.05, stag + hold));
          var isCur = cur >= 0 && (i === Math.min(cur, nodes.length - 1));
          segOp = cur < 0 ? 0 : (isCur ? 1 : 0.62);
          sc = isCur ? 1.02 : 0.99;
          if (cur >= 0 && i > cur) segOp = 0; // words ahead not shown yet
          break;
        case 'hormozi': {
          var hHold = Number(tr.hold != null ? tr.hold : 0.24);
          var hIdx = (wt && wt.length === nodes.length) ? speechIdx : Math.floor(tIn / Math.max(0.08, stag + hHold));
          var isAct = hIdx >= 0 && i === Math.min(hIdx, nodes.length - 1);
          segOp = (hIdx >= 0 && i <= hIdx) ? 1 : 0;
          var hStart = (wt && wt[i]) ? wt[i].s : (i * (stag + hHold));
          var hp = clamp01((tIn - hStart) / 0.14);
          sc = isAct ? (1.16 * (0.85 + 0.15 * easeBack(hp))) : 0.96;
          n.style.color = isAct ? String(tr.style && tr.style.emphColor || '#ffd54a') : '';
          break;
        }
        case 'karaoke': {
          var kHold = Number(tr.hold != null ? tr.hold : 0.22);
          var kIdx = (wt && wt.length === nodes.length) ? speechIdx : Math.floor(tIn / Math.max(0.08, stag + kHold));
          segOp = 1;
          sc = (kIdx >= 0 && i === kIdx) ? 1.08 : 1;
          n.style.color = (kIdx >= 0 && i <= kIdx) ? String(tr.style && tr.style.emphColor || '#22d3a7') : 'rgba(255,255,255,0.42)';
          break;
        }
        case 'bounce': {
          var qb = easeBack(p);
          segOp = Math.min(1, st / 0.04);
          dy = (1 - qb) * 0.9;
          sc = 0.65 + 0.35 * qb;
          break;
        }
        case 'glitchText': {
          segOp = st >= 0 ? 1 : 0;
          var gl = st >= 0 && st < 0.22 ? Math.sin(st * 85) : 0;
          dx = gl * 0.18;
          n.style.textShadow = gl ? '0.35rem 0 #ff2a6d, -0.35rem 0 #05d9e8' : '';
          break;
        }
        case 'shake':
          var qs = Math.min(1, st / 0.05);
          segOp = qs;
          sc = 0.5 + 0.5 * easeBack(p);
          dx = (1 - p) * Math.sin(i * 4.1) * 0.5;
          rot = (1 - p) * 6 * Math.sin(i * 1.7);
          break;
        case 'fade':
        default:
          segOp = Math.min(1, Math.max(0, st / 0.3));
          break;
      }
      // exit fade for the whole element
      var exitT = runner.end - (window.__RK__ ? 0 : 0);
      n.style.opacity = String(segOp * op);
      n.style.display = segOp <= 0 ? 'none' : '';
      anyVisible = anyVisible || segOp > 0;
      var isEmph = emph.indexOf(String(n.textContent).trim().toUpperCase()) >= 0;
      n.style.transform = 'translate(' + (dx * 100) + '%,' + (dy * 100) + '%) scale(' + (sc * (isEmph && kinetic === 'popWords' ? 1.14 : 1)) + ') rotate(' + rot + 'deg)';
      if (isEmph) { n.style.color = String(tr.style && tr.style.emphColor || '#ffd54a'); n.style.fontWeight = '900'; }
      else if (kinetic === 'popWords' || kinetic === 'focus' || kinetic === 'shake') { n.style.color = ''; }
    }
    el.style.opacity = anyVisible ? '1' : '0';
  }

  function num(v, d) { v = Number(v); return isFinite(v) ? v : d; }

  /* -------- readiness (films) -------- */
  var hasFilms = Object.keys(media).length > 0;
  if (hasFilms) {
    window.renderkitReady = function () {
      return new Promise(function (resolve) {
        var check = setInterval(function () {
          var all = Object.keys(media).every(function (k) {
            return (media[k].__imgs || []).every(function (s) { return s.ready; }) || !(media[k].__imgs || []).length;
          });
          if (all) { clearInterval(check); resolve(); }
        }, 80);
        setTimeout(function () { clearInterval(check); resolve(); }, 20000);
      });
    };
  }

  /* draw on every rAF (engine/preview step the clock and fire rAF per frame) */
  var __drawErr = null;
  var __rkLastS3DT = -1; // v13: scene3d draws once per distinct frame time
  function loop() {
    try { draw(); }
    catch (e) {
      if (!__drawErr) {
        __drawErr = String(e && e.message || e);
        try { console.error('[rk-timeline] draw error: ' + __drawErr); } catch (e2) {}
      }
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  draw();
})();
`;
}

/* UMD-ish: usable from Node (engine) and browser (GUI preview) */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    compileTimeline,
    validateTimeline,
    KNOWN_TYPES, KNOWN_KINETICS, KNOWN_ENTERS, KNOWN_EXITS, KNOWN_TRANSITIONS, KNOWN_SHAPES, KNOWN_STICKERS,
    didYouMean
  };
} else if (typeof window !== 'undefined') {
  window.RKTimeline = { compileTimeline, validateTimeline };
}
