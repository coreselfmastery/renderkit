'use strict';

/**
 * RenderKit v5 virtual runtime + creative toolkit.
 *
 * VIRTUAL_RUNTIME is injected with context.addInitScript() BEFORE any page
 * script runs. It replaces the wall clock with an engine-driven virtual clock:
 *
 *   - requestAnimationFrame  -> fires only when the engine steps a frame
 *   - setTimeout / setInterval -> fire on virtual time
 *   - performance.now / Date.now -> virtual time
 *   - CSS animations / Web Animations -> currentTime scrubbed
 *   - <video> elements -> currentTime seeked to virtual time (frame-exact,
 *     awaited via the 'seeked' event) + data-rk-start offsets (v5)
 *   - inline SVG SMIL animations -> pauseAnimations + setCurrentTime (v5)
 *   - WebGL contexts -> preserveDrawingBuffer auto-patched (v5) so
 *     Three.js / Pixi / rk.shader canvases never capture cleared frames
 *   - Math.random -> deterministic PRNG re-seeded per frame from the virtual
 *     time XOR job seed (v5) — bit-identical re-renders of the same job
 *   - window.lottie players -> goToAndStop frame binding (v4)
 */

const VIRTUAL_RUNTIME = String.raw`
(function () {
  if (window.__RK__) return;
  var realSetTimeout = window.setTimeout.bind(window);
  var realClearTimeout = window.clearTimeout.bind(window);
  var RK = window.__RK__ = {
    time: 0,
    fps: 30,
    duration: 0,
    epoch: Date.now(),
    raf: new Map(),
    nextRaf: 1,
    timers: new Map(),
    nextTimer: 1,
    onFrame: null,
    errors: [],
    seed: 1,
    seedBase: 0,          // v5: job.seed — bit-for-bit deterministic re-renders
    lottie: [],
    words: []              // v5: word-level caption timestamps
  };
  RK.realTimeout = realSetTimeout;

  /* ---- v5 WebGL preserveDrawingBuffer auto-patch ----
   * Wrapped before any page script (init scripts run first) so every
   * getContext('webgl'|'webgl2') — Three.js, Pixi, custom shaders — gets a
   * buffer that survives between rAF ticks: page.screenshot() then captures
   * real GPU pixels instead of an accidental cleared/black frame. */
  try {
    var realGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type) {
      if ((type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') &&
          arguments.length < 2) {
        return realGetContext.call(this, type, { preserveDrawingBuffer: true, antialias: true, alpha: true });
      }
      if ((type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') &&
          arguments.length >= 2 && arguments[1] && arguments[1].preserveDrawingBuffer == null) {
        arguments[1] = Object.assign({}, arguments[1], { preserveDrawingBuffer: true });
      }
      return realGetContext.apply(this, arguments);
    };
  } catch (e) {}

  /* ---- deterministic frame-seeded PRNG (xorshift32), v5: mixed with job seed ---- */
  function reseed(t) {
    var s = (Math.floor(Math.max(0, t) * 1000) * 2654435761) ^ RK.seedBase;
    s = s >>> 0;
    RK.seed = (s === 0) ? 0x9E3779B9 : s;
  }
  RK.reseed = reseed;
  var rng = function () {
    var x = RK.seed >>> 0;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    RK.seed = x;
    return x / 4294967296;
  };
  Math.random = rng; // deterministic — same sequence for the same frame time

  window.requestAnimationFrame = function (cb) {
    var id = RK.nextRaf++;
    RK.raf.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = function (id) { RK.raf.delete(id); };

  window.setTimeout = function (fn, ms) {
    var id = RK.nextTimer++;
    RK.timers.set(id, {
      at: RK.time + Math.max(0, Number(ms) || 0) / 1000,
      fn: fn,
      args: Array.prototype.slice.call(arguments, 2),
      iv: 0
    });
    return id;
  };
  window.clearTimeout = function (id) { RK.timers.delete(id); };
  window.setInterval = function (fn, ms) {
    var d = (Number(ms) || 0) / 1000;
    if (!(d > 0)) d = 0.001;
    var id = RK.nextTimer++;
    RK.timers.set(id, {
      at: RK.time + d,
      fn: fn,
      args: Array.prototype.slice.call(arguments, 2),
      iv: d
    });
    return id;
  };
  window.clearInterval = function (id) { RK.timers.delete(id); };

  window.performance.now = function () { return RK.time * 1000; };
  var realDateNow = Date.now;
  var realDate = Date;
  Date.now = function () { return RK.epoch + Math.round(RK.time * 1000); };
  // v11 (L1): "new Date()" leaked real wall-clock (only Date.now was virtual),
  // so timestamped scenes differed between re-renders. new Date() now derives
  // from the virtual clock and stays deterministic.
  try {
    var RKDate = function (a, b, c, d, e, f, g) {
      if (!(this instanceof RKDate)) return new RKDate(a, b, c, d, e, f, g);
      if (a == null) { var ms = RK.epoch + Math.round(RK.time * 1000); return new realDate(ms); }
      return new realDate(a, b, c, d, e, f, g);
    };
    RKDate.prototype = realDate.prototype;
    RKDate.now = Date.now;
    RKDate.parse = realDate.parse;
    RKDate.UTC = realDate.UTC;
    window.Date = RKDate;
  } catch (e) {}

  var realPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    this.__rkAuto = true;
    return Promise.resolve();
  };

  /* ---- lottie-web binding (v4) ---- */
  try {
    var _lottieLib = null;
    function hookLottie(lib) {
      if (!lib || typeof lib.loadAnimation !== 'function') return lib;
      var orig = lib.loadAnimation.bind(lib);
      lib.loadAnimation = function () {
        var an = orig.apply(null, arguments);
        RK.lottie.push(an);
        return an;
      };
      return lib;
    }
    Object.defineProperty(window, 'lottie', {
      configurable: true,
      get: function () { return _lottieLib; },
      set: function (v) { _lottieLib = hookLottie(v); }
    });
  } catch (e) {}

  function updateLottie(t) {
    if (!RK.lottie.length) return;
    var frame = t * (RK.fps || 30);
    for (var i = 0; i < RK.lottie.length; i++) {
      try { RK.lottie[i].goToAndStop(frame, true); } catch (e) {}
    }
  }

  /* ---- v5 inline SVG SMIL sync ----
   * Every <svg> that declares SMIL (<animate>/<animateTransform>/<set>) gets
   * paused once and scrubbed to virtual time on every setTime(). */
  var smilSeen = new WeakSet();
  function syncSvgSmil(t) {
    try {
      var svgs = document.querySelectorAll('svg');
      for (var i = 0; i < svgs.length; i++) {
        var svg = svgs[i];
        var hasSmil = svg.querySelector('animate, animateTransform, animateMotion, set');
        if (!hasSmil) continue;
        if (!smilSeen.has(svg)) {
          smilSeen.add(svg);
          try { svg.pauseAnimations(); } catch (e) {}
        }
        try { svg.setCurrentTime(t); } catch (e) {}
      }
    } catch (e) {}
  }

  function runTimers(t) {
    var guard = 0;
    for (;;) {
      if (guard++ > 100000) break;
      var best = null;
      RK.timers.forEach(function (tm, id) {
        if (tm.at <= t + 1e-9 && (best === null || tm.at < best[1].at)) best = [id, tm];
      });
      if (!best) break;
      var id = best[0], tm = best[1];
      if (tm.iv > 0) tm.at += tm.iv; else RK.timers.delete(id);
      try {
        if (typeof tm.fn === 'function') tm.fn.apply(null, tm.args);
        else eval(String(tm.fn));
      } catch (e) { RK.errors.push(String((e && e.message) || e)); }
    }
  }

  function fireRaf(t) {
    var cbs = [];
    RK.raf.forEach(function (cb) { cbs.push(cb); });
    RK.raf.clear();
    for (var i = 0; i < cbs.length; i++) {
      try { cbs[i](t * 1000); } catch (e) { RK.errors.push(String((e && e.message) || e)); }
    }
  }

  function syncAnimations(t) {
    try {
      var anims = document.getAnimations();
      for (var i = 0; i < anims.length; i++) {
        try {
          var a = anims[i];
          // v11 (H4): CSS/WAAPI animations must be PAUSED when scrubbed — v10 only set
          // currentTime, so still-running animations kept advancing in wall-clock time
          // between setTime(t) and the screenshot, adding non-deterministic jitter.
          if (typeof a.pause === 'function' && a.playState !== 'paused') a.pause();
          a.currentTime = t * 1000;
        } catch (e) {}
      }
    } catch (e) {}
  }

  /* ---- v8 frame-exact <video> sync (per-element closure, no var leak) ---- */
  function computeVideoTarget(el, local) {
    var d = el.duration;
    if (isFinite(d) && d > 0) {
      return el.loop
        ? (local >= 0 ? (local % d) : (d - ((-local) % d)))
        : (local < 0 ? 0 : Math.min(local, Math.max(0, d - 0.001)));
    }
    return Math.max(0, local);
  }
  function seekOneVideo(el, local) {
    try { if (!el.paused) el.pause(); } catch (e) {}
    var target = computeVideoTarget(el, local);
    if (Math.abs((el.currentTime || 0) - target) <= 0.002 && (el.readyState || 0) >= 2) {
      return null;
    }
    return new Promise(function (resolve) {
      var done = false;
      var timer = null;
      var cleanup = function () {
        el.removeEventListener('seeked', onDone);
        el.removeEventListener('error', onDone);
        el.removeEventListener('loadedmetadata', onMeta);
        if (timer) { try { realClearTimeout(timer); } catch (e) {} timer = null; }
      };
      var onDone = function () {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      var doSeek = function () {
        if (done) return;
        var tgt = computeVideoTarget(el, local);
        if (Math.abs((el.currentTime || 0) - tgt) <= 0.002) {
          onDone();
          return;
        }
        try {
          el.currentTime = tgt;
        } catch (e) {
          onDone();
        }
      };
      var onMeta = function () { doSeek(); };
      el.addEventListener('seeked', onDone);
      el.addEventListener('error', onDone);
      // v11 (H6): 500 ms hard timeout silently captured stale frames on slow/remote
      // sources. Default now 3 s (configurable via data-rk-seek-timeout on the element).
      var seekMs = 3000;
      try {
        var tos = el.getAttribute && el.getAttribute('data-rk-seek-timeout');
        if (tos) seekMs = Math.max(200, Number(tos) || 3000);
      } catch (e) {}
      timer = realSetTimeout(onDone, seekMs);
      if ((el.readyState || 0) < 1 && !isFinite(el.duration)) {
        el.addEventListener('loadedmetadata', onMeta);
      } else {
        doSeek();
      }
    });
  }
  function setMediaTime(t) {
    var waits = [];
    var els = document.querySelectorAll('video');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.src && !el.currentSrc && !el.srcObject) continue;
      var off = 0;
      try {
        var os = el.getAttribute && el.getAttribute('data-rk-start');
        if (os != null && os !== '') off = Number(os) || 0;
      } catch (e) {}
      var p = seekOneVideo(el, t - off);
      if (p) waits.push(p);
    }
    return waits.length ? Promise.all(waits) : Promise.resolve();
  }

  RK.setTime = function (t) {
    RK.time = Number(t) || 0;
    reseed(RK.time); // deterministic Math.random per frame (^ job seed)
    runTimers(RK.time);
    fireRaf(RK.time);
    syncAnimations(RK.time);
    updateLottie(RK.time);
    syncSvgSmil(RK.time);
    if (typeof RK.onFrame === 'function') {
      try { RK.onFrame(RK.time); } catch (e) {}
    }
    return setMediaTime(RK.time);
  };
})();
`;

/**
 * RK_HELPERS (v5) — the ~12 KB window.rk creative runtime injected into every
 * page after VIRTUAL_RUNTIME. Deterministic director toolkit so creative code
 * never rewrites boilerplate:
 *
 *   TIME & CHAOS      rk.time · rk.frame() · rk.rand · rk.noise2d · rk.spring ·
 *                     rk.seq · rk.keyframes · rk.timeMap · rk.ease.* · rk.useCurrentFrame
 *   AUDIO-REACTIVE    rk.energy(t) rk.bass(t) rk.mid(t) rk.high(t) rk.beat(t)
 *                     rk.beatPulse(t) rk.spectrum(t[, band]) rk.centroid(t)
 *                     rk.bpm rk.beats rk.downbeats rk.silences rk.silenceAt(t)
 *                     (renderkit.audio bridge)
 *   CAMERA RIG        rk.camera.shake(t,o) handheld(t,seed) zoomPunch(t,at,o)
 *                     panTo(t,from,to,s,e) letterbox(t,from,to)
 *   SHADERS           rk.shader(frag, opts) — one-line WebGL2 GLSL background/
 *                     overlay synced to t + audio uniforms
 *   CHARACTER RIG     rk.rig.blink(t,o) mouth(t) headBob(t,o) squash(t,at,o)
 *   CAPTIONS          rk.activeWord(t) — word-exact kinetic captions
 *   LAYOUT            rk.safeZone('tiktok'|'ig'|'yt') · rk.fitText(el)
 *   COLOR             rk.palette(imgUrl|assetId[, n]) — dominant + vibrant hex
 *   REMOTION SHIM     rk.interpolate(frame, [a,b], [c,d], {easing})
 */
const RK_HELPERS = String.raw`
(function () {
  if (window.rk) return;
  var RK = window.__RK__;

  /* ---- deterministic rand ---- */
  function rand(min, max) {
    var r = Math.random();
    if (min == null) return r;
    if (max == null) return r * min;
    return min + r * (max - min);
  }

  /* ---- 2D simplex noise (deterministic, seeded from virtual clock) ---- */
  var F2 = 0.5 * (Math.sqrt(3) - 1), G2 = (3 - Math.sqrt(3)) / 6;
  var GRAD = [[1,1],[-1,1],[1,-1],[-1,-1],[1,0],[-1,0],[0,1],[0,-1]];
  function noise2d(xin, yin) {
    var s = (xin + yin) * F2;
    var i = Math.floor(xin + s), j = Math.floor(yin + s);
    var t = (i + j) * G2;
    var x0 = xin - (i - t), y0 = yin - (j - t);
    var i1 = x0 > y0 ? 1 : 0, j1 = x0 > y0 ? 0 : 1;
    var x1 = x0 - i1 + G2, y1 = y0 - j1 + G2;
    var x2 = x0 - 1 + 2 * G2, y2 = y0 - 1 + 2 * G2;
    var ii = i & 255, jj = j & 255;
    function h(a, b) { return GRAD[(RK.seed + a * 57 + b * 131) & 7]; }
    function dot(g, x, y) { return g[0] * x + g[1] * y; }
    var n0 = 0, n1 = 0, n2 = 0;
    var t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 > 0) { t0 *= t0; n0 = t0 * t0 * dot(h(ii, jj), x0, y0); }
    var t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 > 0) { t1 *= t1; n1 = t1 * t1 * dot(h(ii + i1, jj + j1), x1, y1); }
    var t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 > 0) { t2 *= t2; n2 = t2 * t2 * dot(h(ii + 1, jj + 1), x2, y2); }
    return 70 * (n0 + n1 + n2);
  }

  /* ---- analytical spring 0 -> 1 ---- */
  function spring(t, opts) {
    opts = opts || {};
    var from = opts.from != null ? opts.from : 0;
    var to = opts.to != null ? opts.to : 1;
    var stiff = opts.stiffness != null ? opts.stiffness : 170;
    var damp = opts.damping != null ? opts.damping : 26;
    var omega = Math.sqrt(stiff);
    var zeta = damp / (2 * Math.sqrt(stiff));
    if (t <= 0) return from;
    var delta = to - from;
    if (!delta) return to;
    if (zeta < 1) {
      var wd = omega * Math.sqrt(1 - zeta * zeta);
      return to - delta * Math.exp(-zeta * omega * t) *
        (Math.cos(wd * t) + (zeta * omega / wd) * Math.sin(wd * t));
    }
    if (Math.abs(zeta - 1) < 1e-6) {
      return to - delta * (1 + omega * t) * Math.exp(-omega * t);
    }
    var root = Math.sqrt(zeta * zeta - 1);
    var c1 = -omega * (zeta + root);
    var c2 = -omega * (zeta - root);
    return to - delta * (c2 * Math.exp(c1 * t) - c1 * Math.exp(c2 * t)) / (c2 - c1);
  }

  /* ---- chapter progress ---- */
  function seq(t, start, end) {
    if (end <= start) return t >= end ? 1 : 0;
    var v = (t - start) / (end - start);
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  /* ---- multi-stop keyframes: [{t, v}] numbers or [{t, c:'#hex'}] colors ---- */
  function keyframes(t, stops) {
    if (!stops || !stops.length) return 0;
    var sorted = stops.slice().sort(function (a, b) { return a.t - b.t; });
    if (t <= sorted[0].t) return sorted[0].v != null ? sorted[0].v : sorted[0].c;
    var last = sorted[sorted.length - 1];
    if (t >= last.t) return last.v != null ? last.v : last.c;
    for (var i = 0; i < sorted.length - 1; i++) {
      var a = sorted[i], b = sorted[i + 1];
      if (t >= a.t && t <= b.t) {
        var f = b.t === a.t ? 1 : (t - a.t) / (b.t - a.t);
        if (a.v != null && b.v != null) return a.v + (b.v - a.v) * f;
        if (a.c && b.c) return lerpColor(a.c, b.c, f);
        return b.v != null ? b.v : b.c;
      }
    }
    return last.v != null ? last.v : last.c;
  }
  function lerpColor(a, b, f) {
    var pa = parseColor(a), pb = parseColor(b);
    var r = Math.round(pa[0] + (pb[0] - pa[0]) * f);
    var g = Math.round(pa[1] + (pb[1] - pa[1]) * f);
    var bl = Math.round(pa[2] + (pb[2] - pa[2]) * f);
    return 'rgb(' + r + ',' + g + ',' + bl + ')';
  }
  function parseColor(c) {
    if (c[0] === '#') {
      var hx = c.length === 4 ? c.replace(/#(.)(.)(.)/, '#$1$1$2$2$3$3') : c;
      return [parseInt(hx.slice(1, 3), 16), parseInt(hx.slice(3, 5), 16), parseInt(hx.slice(5, 7), 16)];
    }
    var m = /(\d+)[, ]+(\d+)[, ]+(\d+)/.exec(c) || [0, 0, 0, 0];
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }

  /* ---- time mapping (speed ramps) ---- */
  function timeMap(fn) {
    return function (t) { return fn(Number(t)); };
  }

  /* ---- easing ---- */
  // v11 (H1): standard easing names FIRST (outCubic, inOutQuad, …). The v10-only
  // cryptic names (in2/out5…) remain as aliases so existing scenes keep working.
  // Unknown names degrade to linear but push one console warning (was: silent).
  var ease = {
    linear: function (t) { return t; },
    // -- standard names --
    inQuad: function (t) { return t * t; },
    outQuad: function (t) { return 1 - (1 - t) * (1 - t); },
    inOutQuad: function (t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; },
    inCubic: function (t) { return t * t * t; },
    outCubic: function (t) { return 1 - Math.pow(1 - t, 3); },
    inOutCubic: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    inQuart: function (t) { return Math.pow(t, 4); },
    outQuart: function (t) { return 1 - Math.pow(1 - t, 4); },
    inOutQuart: function (t) { return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2; },
    inQuint: function (t) { return Math.pow(t, 5); },
    outQuint: function (t) { return 1 - Math.pow(1 - t, 5); },
    inOutQuint: function (t) { return t < 0.5 ? 16 * Math.pow(t, 5) : 1 - Math.pow(-2 * t + 2, 5) / 2; },
    inExpo: function (t) { return t === 0 ? 0 : Math.pow(2, 10 * t - 10); },
    outExpo: function (t) { return t === 1 ? 1 : 1 - Math.pow(2, -10 * t); },
    outBack: function (t) { var c = 1.70158; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); },
    inOutBack: function (t) { var c = 1.70158 * 1.525; return t < 0.5 ? Math.pow(2 * t, 2) * ((c + 1) * 2 * t - c) / 2 : (Math.pow(2 * t - 2, 2) * ((c + 1) * (t * 2 - 2) + c) + 2) / 2; },
    inSine: function (t) { return 1 - Math.cos(t * Math.PI / 2); },
    outSine: function (t) { return Math.sin(t * Math.PI / 2); },
    inOutSine: function (t) { return -(Math.cos(Math.PI * t) - 1) / 2; },
    // -- legacy v10 names (kept for compatibility) --
    in2: function (t) { return t * t; },
    out2: function (t) { return 1 - (1 - t) * (1 - t); },
    outQuad: function (t) { return 1 - (1 - t) * (1 - t); },
    outCubic: function (t) { return 1 - Math.pow(1 - t, 3); },
    easeOut: function (t) { return 1 - Math.pow(1 - t, 3); },
    easeIn: function (t) { return t * t * t; },
    easeInOut: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    inOutCubic: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    inOut3: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    out5: function (t) { return 1 - Math.pow(1 - t, 5); },
    expoOut: function (t) { return t === 1 ? 1 : 1 - Math.pow(2, -10 * t); },
    backOut: function (t) { var c = 1.70158; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); },
    elasticOut: function (t) {
      if (t === 0 || t === 1) return t;
      var c = 2 * Math.PI / 3;
      return Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c) + 1;
    },
    bounceOut: function (t) {
      var n1 = 7.5625, d1 = 2.75;
      if (t < 1 / d1) return n1 * t * t;
      if (t < 2 / d1) return n1 * (t -= 1.5 / d1) * t + 0.75;
      if (t < 2.5 / d1) return n1 * (t -= 2.25 / d1) * t + 0.9375;
      return n1 * (t -= 2.625 / d1) * t + 0.984375;
    }
  };
  // common friendly aliases: easeOut -> outQuad, easeIn -> inQuad, inout -> inOutQuad
  ease.easeIn = ease.inQuad; ease.easeOut = ease.outQuad; ease.inout = ease.inOutQuad;
  ease.inOut = ease.inOutQuad; ease.outBounce = ease.bounceOut; ease.outElastic = ease.elasticOut;
  var __easeWarned = {};
  function easeResolve(name) {
    var fn = ease[name];
    if (!fn) {
      if (name && !__easeWarned[name]) {
        __easeWarned[name] = true;
        try { console.warn('[renderkit] unknown easing "' + name + '" — using linear. Valid: ' + Object.keys(ease).slice(0, 24).join(', ') + ' …'); } catch (e) {}
      }
      return null;
    }
    return fn;
  }

  /* ================= audio bridge shortcuts (v5) =================
   * window.renderkit.audio now stores arrays under .data and functions read
   * from there — no key collision, values are real, never 0-by-accident. */
  function A() { return window.renderkit && window.renderkit.audio; }
  function callA(name, t, dflt) {
    var a = A();
    if (!a || typeof a[name] !== 'function') return dflt || 0;
    return a[name](Math.max(0, Number(t) || 0));
  }
  var audioApi = {
    energy: function (t) { return callA('energy', t); },
    bass: function (t) { return callA('bass', t); },
    mid: function (t) { return callA('mid', t); },
    high: function (t) { return callA('high', t); },
    beat: function (t) { return callA('beat', t); },
    beatPulse: function (t) { return callA('beatPulse', t); },
    centroid: function (t) { return callA('centroid', t); }, // v13 (C11): spectral centroid 0..1 (250 Hz..8 kHz)
    spectrum: function (t, band) {
      var a = A();
      if (!a || typeof a.spectrum !== 'function') return band == null ? null : 0;
      return a.spectrum(Number(t) || 0, band);
    },
    silenceAt: function (t) {
      var a = A();
      var sil = a && a.silences;
      if (!sil || !sil.length) return false;
      t = Number(t) || 0;
      for (var i = 0; i < sil.length; i++) {
        if (t >= sil[i].start && t <= sil[i].end) return true;
      }
      return false;
    },
    speechSegmentAt: function (t) {
      var a = A();
      var segs = a && a.speechSegments;
      if (!segs || !segs.length) return null;
      t = Number(t) || 0;
      for (var i = 0; i < segs.length; i++) {
        if (t >= segs[i].start && t <= segs[i].end) return { start: segs[i].start, end: segs[i].end, index: i };
      }
      return null;
    },
    isSpeaking: function (t) {
      var seg = audioApi.speechSegmentAt(t);
      if (seg) return true;
      var a = A();
      if (a && a.speechSegments && a.speechSegments.length) return false;
      return !audioApi.silenceAt(t) && callA('mid', t) > 0.04;
    }
  };
  function beatNear(t, window) {
    var a = A();
    var beats = a && a.beats;
    if (!beats || !beats.length) return false;
    t = Number(t) || 0;
    var w = window == null ? 0.05 : window;
    for (var i = 0; i < beats.length; i++) {
      if (Math.abs(beats[i] - t) <= w) return true;
      if (beats[i] > t + w) break;
    }
    return false;
  }

  /* ================= camera rig (v5) ================= */
  var camera = {
    /* organic handheld drift — return {x, y, rot} in px / deg */
    handheld: function (t, seed) {
      var s = seed == null ? 0 : Number(seed);
      var x = noise2d(t * 0.7 + s, s * 0.13);
      var y = noise2d(s * 0.31, t * 0.65 + s);
      var r = noise2d(t * 0.35 + s, t * 0.4 + s * 7);
      return { x: x * 6, y: y * 5, rot: r * 0.7 };
    },
    /* impact shake: kick-drum punch decaying from t0 */
    shake: function (t, opts) {
      opts = opts || {};
      var from = opts.at != null ? opts.at : 0;
      var amp = opts.amp != null ? opts.amp : 14;   // px
      var dur = opts.dur != null ? opts.dur : 0.35; // s
      var freq = opts.freq != null ? opts.freq : 24; // Hz wobble
      var dt = t - from;
      if (dt < 0 || dt > dur) return { x: 0, y: 0, rot: 0, amount: 0 };
      var k = Math.exp(-4.2 * dt / dur) * (1 - dt / dur);
      var a = amp * k;
      return {
        x: Math.sin(dt * freq * 6.283) * a,
        y: Math.cos(dt * freq * 6.283 * 1.13) * a * 0.8,
        rot: Math.sin(dt * freq * 3.1) * k * 0.6,
        amount: k
      };
    },
    /* zoom punch: scale spike right at the impact, eased back to 1 */
    zoomPunch: function (t, at, opts) {
      opts = opts || {};
      var amount = opts.amount != null ? opts.amount : 0.06;
      var dur = opts.dur != null ? opts.dur : 0.3;
      var dt = Number(t) - Number(at);
      if (dt < 0 || dt > dur) return 1;
      var k = Math.exp(-5 * dt / dur);
      return 1 + amount * k;
    },
    /* smooth pan between two normalized points over [start, end] */
    panTo: function (t, from, to, start, end, e) {
      var p = seq(t, start, end);
      var ef1 = easeResolve(e); if (ef1) p = ef1(p); // v11 (H1): warn on unknown easing
      return {
        x: from[0] + (to[0] - from[0]) * p,
        y: from[1] + (to[1] - from[1]) * p
      };
    },
    /* animated cinema letterbox: bar height (px) growing in over [start, end] */
    letterbox: function (t, vh, start, end, frac) {
      var p = seq(t, start, end);
      p = ease.inOut3(p);
      return { top: p * (vh * (frac || 0.11)), bottom: p * (vh * (frac || 0.11)) };
    }
  };

  /* ================= one-line GLSL shader (v5) =================
   * rk.shader(frag, {z, behind, width, height}) -> canvas element.
   * The fragment shader gets: u_time, u_res, u_audio {energy,bass,mid,high,beat,beatPulse},
   * and re-renders once per virtual frame (rAF is engine-stepped). */
  function rkShader(frag, opts) {
    opts = opts || {};
    var RKa = function () { return (window.renderkit && window.renderkit.audio) || {}; };
    var cv = document.createElement('canvas');
    cv.width = opts.width || (window.innerWidth || 1920);
    cv.height = opts.height || (window.innerHeight || 1080);
    var css = 'position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;';
    css += 'z-index:' + (opts.z != null ? opts.z : (opts.behind ? 0 : 2147483000)) + ';';
    cv.setAttribute('style', css);
    var gl = cv.getContext('webgl2') || cv.getContext('webgl');
    if (!gl) { if (!opts.quiet) console.warn('[rk.shader] WebGL unavailable — canvas returned inert'); return cv; }
    var vs = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';
    function compile(type, src) {
      var sh = gl.createShader(type);
      gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('[rk.shader] ' + gl.getShaderInfoLog(sh));
        return null;
      }
      return sh;
    }
    var v = compile(gl.VERTEX_SHADER, vs);
    var f = compile(gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;\nuniform float u_time;uniform vec2 u_res;\nuniform vec4 u_audio;uniform vec4 u_audio2;\n' + frag);
    if (!v || !f) return cv;
    var pr = gl.createProgram();
    gl.attachShader(pr, v); gl.attachShader(pr, f); gl.linkProgram(pr);
    gl.useProgram(pr);
    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(pr, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    var uT = gl.getUniformLocation(pr, 'u_time');
    var uR = gl.getUniformLocation(pr, 'u_res');
    var uA = gl.getUniformLocation(pr, 'u_audio');
    var uA2 = gl.getUniformLocation(pr, 'u_audio2');
    function draw() {
      try {
        var a = RKa();
        var e = typeof a.energy === 'function' ? a.energy(rk.time) : 0;
        var b = typeof a.bass === 'function' ? a.bass(rk.time) : 0;
        var m = typeof a.mid === 'function' ? a.mid(rk.time) : 0;
        var h = typeof a.high === 'function' ? a.high(rk.time) : 0;
        var bp = typeof a.beatPulse === 'function' ? a.beatPulse(rk.time) : 0;
        var bt = typeof a.beat === 'function' ? a.beat(rk.time) : 0;
        gl.viewport(0, 0, cv.width, cv.height);
        gl.uniform1f(uT, rk.time);
        gl.uniform2f(uR, cv.width, cv.height);
        gl.uniform4f(uA, e, b, m, h);
        gl.uniform4f(uA2, bp, bt, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } catch (e) {}
      requestAnimationFrame(draw);
    }
    (document.body || document.documentElement).appendChild(cv);
    requestAnimationFrame(draw);
    return cv;
  }

  /* ================= character rig (v5) ================= */
  var rig = {
    /* auto-blink: 1 = fully closed, 0 = open. Deterministic per (id, t). */
    blink: function (t, opts) {
      opts = opts || {};
      var rate = opts.rate != null ? opts.rate : 0.28;     // avg blinks/sec-ish
      var seed = (opts.seed || 0) * 1e3 + 7;
      var cycle = Math.floor((t + seed) * (rate / 0.3));
      var h = Math.abs(Math.sin(cycle * 12.9898 + seed * 0.7) * 43758.5453);
      var hit = h - Math.floor(h);
      if (hit > 0.86) {
        // inside a blink: closed amount over ~130 ms triangle
        var phase = ((t + seed) * (rate / 0.3)) % 1;
        var k = 1 - Math.abs(0.5 - phase) * 2;
        return Math.max(0, k);
      }
      return 0;
    },
    /* mouth openness 0..1 driven by VO mid/high energy */
    mouth: function (t) {
      var a = A();
      if (!a) return 0;
      var m = callA('mid', t), h = callA('high', t);
      var v = Math.min(1.15, m * 0.75 + h * 0.45);
      return Math.max(0, v);
    },
    /* 4-stage mouth shape: 0 closed / 1 small / 2 mid / 3 wide */
    mouthStage: function (t) {
      var o = rig.mouth(t);
      if (o < 0.12) return 0;
      if (o < 0.32) return 1;
      if (o < 0.6) return 2;
      return 3;
    },
    /* speech head-bob: px offset bobbing with cadence */
    headBob: function (t, opts) {
      opts = opts || {};
      var amp = opts.amp != null ? opts.amp : 5;
      var hz = opts.hz != null ? opts.hz : 2.2;
      var e = callA('mid', t);
      return Math.sin(t * hz * 6.283) * amp * (0.25 + e);
    },
    /* squash-and-stretch spring from an impact time */
    squash: function (t, at, opts) {
      opts = opts || {};
      var amount = opts.amount != null ? opts.amount : 0.18;
      var sx = spring(t - at, { stiffness: opts.stiffness || 260, damping: opts.damping || 14 });
      var k = 1 - sx;
      return { scaleX: 1 + amount * k, scaleY: 1 - amount * k, k: k };
    }
  };

  /* ================= safe zones + auto-fit (v5) ================= */
  var SAFE_ZONES = {
    tiktok: { top: 0.09, bottom: 0.24, left: 0.06, right: 0.06 },   // Shorts/Reels UI + bottom captions
    ig: { top: 0.12, bottom: 0.22, left: 0.05, right: 0.05 },        // IG Reels: top title + bottom CTA + captions
    yt: { top: 0.07, bottom: 0.18, left: 0.05, right: 0.14 },        // YouTube Shorts: title + like rail
    captions: { top: 0.08, bottom: 0.26, left: 0.06, right: 0.06 }   // Broadcast safe zone with bottom captions
  };
  function safeZone(name) {
    var base = SAFE_ZONES[String(name || '').toLowerCase()] || SAFE_ZONES.tiktok;
    var top = base.top, bottom = base.bottom, left = base.left, right = base.right;
    var rkSafe = window.__RK_SAFE__;
    if (rkSafe) {
      top = Math.max(top, Number(rkSafe.top) || 0);
      bottom = Math.max(bottom, Number(rkSafe.bottom) || 0);
    } else {
      var job = window.renderkit && window.renderkit.job;
      var hasCaps = job && ((Array.isArray(job.captions) && job.captions.length) || (job.speech && job.speech.autoCaptions !== false));
      if (hasCaps) {
        var pos = (job.captionsStyle && job.captionsStyle.position) || 'bottom';
        if (pos === 'bottom') bottom = Math.max(bottom, 0.25);
        else if (pos === 'top') top = Math.max(top, 0.22);
      }
    }
    return { top: top, bottom: bottom, left: left, right: right,
             contentTop: top, contentBottom: 1 - bottom, contentHeight: Math.max(0.2, 1 - top - bottom),
             css: 'top:' + (top * 100) + '%;bottom:' + (bottom * 100) + '%;left:' + (left * 100) + '%;right:' + (right * 100) + '%' };
  }
  /* shrink el's font-size until it fits parent box (single-line default, or multi-line via maxLines/maxHeight). Sync+deterministic. */
  function fitText(el, opts) {
    if (!el || !el.parentElement) return el;
    opts = opts || {};
    var pad = opts.pad != null ? opts.pad : 0.02;
    var box = el.parentElement.getBoundingClientRect();
    var maxW = opts.maxWidth != null ? opts.maxWidth : (box.width * (1 - pad * 2));
    var size = parseFloat(window.getComputedStyle(el).fontSize) || 24;
    var min = opts.min != null ? opts.min : 8;
    var guard = 60;
    if (opts.maxLines != null || opts.maxHeight != null || opts.multiline) {
      var maxH = opts.maxHeight != null ? opts.maxHeight : (box.height * (1 - pad * 2));
      var maxLines = opts.maxLines != null ? Number(opts.maxLines) : 3;
      var lh = parseFloat(window.getComputedStyle(el).lineHeight) / Math.max(1, size);
      if (!isFinite(lh) || lh <= 0) lh = 1.15;
      el.style.whiteSpace = 'normal';
      el.style.wordBreak = 'normal';
      el.style.overflowWrap = 'break-word';
      el.style.textWrap = 'balance';
      while (guard-- > 0 && size > min) {
        var r = el.getBoundingClientRect();
        var lines = r.height / Math.max(1, size * lh);
        if (el.scrollWidth <= maxW && el.scrollHeight <= maxH && lines <= maxLines + 0.3) break;
        size -= Math.max(0.5, size * 0.06);
        el.style.fontSize = size + 'px';
      }
      return el;
    }
    el.style.whiteSpace = 'nowrap';
    while (guard-- > 0 && size > min) {
      if (el.scrollWidth <= maxW && el.scrollWidth > 0) break;
      size -= Math.max(0.5, size * 0.06);
      el.style.fontSize = size + 'px';
    }
    return el;
  }

  /* ================= word-exact captions (v5) ================= */
  function activeWord(t) {
    var words = RK && RK.words;
    if (!words || !words.length) return null;
    t = Number(t) || 0;
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (t >= w.start && t < w.end) return { word: w.word, start: w.start, end: w.end, index: i, emphasis: !!w.emphasis, color: w.color || null };
    }
    return null;
  }
  function activeCaption(t) {
    var caps = (window.renderkit && window.renderkit.job && window.renderkit.job.captions) || [];
    for (var i = 0; i < caps.length; i++) {
      if (t >= caps[i].start && t < caps[i].end) return { text: caps[i].text || '', index: i, caption: caps[i] };
    }
    return null;
  }

  /* ================= deterministic palette extractor (v5) =================
   * rk.palette(src[, n]) -> Promise<{dominant:'#rrggbb', vibrant:'#rrggbb',
   * palette:['#..', ...]}> — canvas median-cut; falls to null if CORS taints. */
  function palette(src, n) {
    n = Math.min(8, Math.max(2, Number(n) || 5));
    return new Promise(function (resolve) {
      var img = new Image();
      img.crossOrigin = 'anonymous';
      var done = false;
      var fail = function () { if (!done) { done = true; resolve(null); } };
      img.onload = function () {
        try {
          var w = Math.min(96, img.naturalWidth || 96), h = Math.min(96, img.naturalHeight || 96);
          var cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          var ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          var d = ctx.getImageData(0, 0, w, h).data;
          var px = [];
          for (var i = 0; i < d.length; i += 4) {
            px.push([d[i], d[i + 1], d[i + 2]]);
          }
          // median-cut-lite: bucket on top bits, pick most populated buckets
          var buckets = {};
          for (var j = 0; j < px.length; j++) {
            var p = px[j];
            var key = ((p[0] >> 5) << 6) | ((p[1] >> 5) << 3) | (p[2] >> 5);
            (buckets[key] = buckets[key] || []).push(p);
          }
          var keys = Object.keys(buckets).sort(function (a, b) { return buckets[b].length - buckets[a].length; });
          var cols = [];
          for (var k = 0; k < Math.min(n, keys.length); k++) {
            var bs = buckets[keys[k]];
            var r = 0, g = 0, b = 0;
            for (var q = 0; q < bs.length; q++) { r += bs[q][0]; g += bs[q][1]; b += bs[q][2]; }
            r = Math.round(r / bs.length); g = Math.round(g / bs.length); b = Math.round(b / bs.length);
            cols.push('#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1));
          }
          // vibrant = max (saturation * population) bucket
          var best = cols[0], bestScore = -1;
          for (var c = 0; c < cols.length; c++) {
            var rgb = parseColor(cols[c]);
            var mx = Math.max(rgb[0], rgb[1], rgb[2]), mn = Math.min(rgb[0], rgb[1], rgb[2]);
            var sat = mx === 0 ? 0 : (mx - mn) / mx;
            var score = sat * Math.log(1 + buckets[keys[c]].length);
            if (score > bestScore) { bestScore = score; best = cols[c]; }
          }
          done = true;
          resolve({ dominant: cols[0], vibrant: best, palette: cols });
        } catch (e) { fail(); }
      };
      img.onerror = fail;
      (window.__RK__ && window.__RK__.realTimeout ? window.__RK__.realTimeout(fail, 8000) : setTimeout(fail, 8000));
      img.src = src;
    });
  }

  /* ================= v10 Canvas & Storyboard Primitives ================= */
  function clamp(v, lo, hi) {
    v = Number(v); if (!Number.isFinite(v)) v = 0;
    lo = Number(lo); if (!Number.isFinite(lo)) lo = 0;
    hi = Number(hi); if (!Number.isFinite(hi)) hi = 1;
    if (lo > hi) { var t = lo; lo = hi; hi = t; }
    return Math.max(lo, Math.min(hi, v));
  }
  function lerp(a, b, k) {
    a = Number(a) || 0; b = Number(b) || 0; k = Number(k) || 0;
    return a + (b - a) * k;
  }
  function remap(v, inA, inB, outA, outB, easeName) {
    var d = inB - inA;
    var p = Math.abs(d) < 1e-9 ? 1 : clamp((v - inA) / d, 0, 1);
    if (easeName && ease[easeName]) p = ease[easeName](p);
    return lerp(outA, outB, p);
  }
  function seg(t, s, e, easeName) {
    if (typeof easeName === "number") return seq(t, s, e, easeName);
    var tt = t == null ? (RK ? RK.time : 0) : Number(t);
    var p = e > s ? clamp((tt - s) / (e - s), 0, 1) : (tt >= s ? 1 : 0);
    if (easeName && ease[easeName]) p = ease[easeName](p);
    return p;
  }
  function fade(t, s, e, fadeIn, fadeOut) {
    var tt = t == null ? (RK ? RK.time : 0) : Number(t);
    var fi = fadeIn == null ? 0.3 : Math.max(0.001, Number(fadeIn));
    var fo = fadeOut == null ? fi : Math.max(0.001, Number(fadeOut));
    if (tt < s || tt > e) return 0;
    return clamp(Math.min((tt - s) / fi, (e - tt) / fo), 0, 1);
  }
  function roundRectPath(ctx, x, y, w, h, r) {
    if (!ctx) return;
    var tl = 0, tr = 0, br = 0, bl = 0;
    if (Array.isArray(r)) {
      tl = Number(r[0]) || 0; tr = Number(r[1] != null ? r[1] : tl) || 0;
      br = Number(r[2] != null ? r[2] : tl) || 0; bl = Number(r[3] != null ? r[3] : tr) || 0;
    } else {
      tl = tr = br = bl = Math.max(0, Number(r) || 0);
    }
    var m = Math.min(Math.abs(w), Math.abs(h)) * 0.5;
    tl = Math.min(tl, m); tr = Math.min(tr, m); br = Math.min(br, m); bl = Math.min(bl, m);
    ctx.beginPath();
    ctx.moveTo(x + tl, y);
    ctx.lineTo(x + w - tr, y);
    if (tr > 0) ctx.quadraticCurveTo(x + w, y, x + w, y + tr); else ctx.lineTo(x + w, y);
    ctx.lineTo(x + w, y + h - br);
    if (br > 0) ctx.quadraticCurveTo(x + w, y + h, x + w - br, y + h); else ctx.lineTo(x + w, y + h);
    ctx.lineTo(x + bl, y + h);
    if (bl > 0) ctx.quadraticCurveTo(x, y + h, x, y + h - bl); else ctx.lineTo(x, y + h);
    ctx.lineTo(x, y + tl);
    if (tl > 0) ctx.quadraticCurveTo(x, y, x + tl, y); else ctx.lineTo(x, y);
    ctx.closePath();
  }
  function drawText(ctx, text, x, y, maxW, opts) {
    if (!ctx) return { height: 0, lines: [] };
    opts = opts || {};
    var sz = Number(opts.size) || 32;
    var weight = opts.weight || 600;
    var family = opts.family || "Inter, system-ui, sans-serif";
    var lh = (Number(opts.lineHeight) || 1.25) * sz;
    var maxLines = opts.maxLines != null ? Math.max(1, Number(opts.maxLines)) : 99;
    ctx.save();
    ctx.font = opts.font || (weight + " " + sz + "px " + family);
    ctx.textAlign = opts.align || "left";
    ctx.textBaseline = "top";
    if (opts.color) ctx.fillStyle = opts.color;
    if (opts.shadowColor) {
      ctx.shadowColor = opts.shadowColor;
      ctx.shadowBlur = opts.shadowBlur != null ? opts.shadowBlur : 12;
      ctx.shadowOffsetX = opts.shadowX || 0;
      ctx.shadowOffsetY = opts.shadowY || 2;
    }
    var raw = String(text == null ? "" : text).split(/\r?\n/);
    var lines = [];
    for (var p = 0; p < raw.length; p++) {
      var words = raw[p].split(/\s+/).filter(Boolean);
      if (!words.length) { lines.push(""); continue; }
      var cur = words[0];
      for (var i = 1; i < words.length; i++) {
        var next = cur + " " + words[i];
        if (maxW > 0 && ctx.measureText(next).width > maxW) {
          lines.push(cur);
          cur = words[i];
        } else {
          cur = next;
        }
      }
      lines.push(cur);
    }
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      var last = lines[lines.length - 1];
      while (last.length > 1 && maxW > 0 && ctx.measureText(last + "...").width > maxW) {
        last = last.slice(0, -1);
      }
      lines[lines.length - 1] = last.replace(/\s+$/, "") + "...";
    }
    var totalH = lines.length * lh;
    var oy = y;
    if (opts.valign === "middle" || opts.valign === "center") oy = y - totalH * 0.5;
    else if (opts.valign === "bottom") oy = y - totalH;
    for (var li = 0; li < lines.length; li++) {
      var ly = oy + li * lh;
      if (opts.strokeColor) {
        ctx.lineWidth = Number(opts.strokeWidth) || Math.max(2, sz * 0.08);
        ctx.strokeStyle = opts.strokeColor;
        ctx.lineJoin = "round";
        ctx.strokeText(lines[li], x, ly);
      }
      ctx.fillText(lines[li], x, ly);
    }
    ctx.restore();
    return { height: totalH, lines: lines, lineHeightPx: lh };
  }
  var _sentCache = null;
  function sentences() {
    var words = (RK && RK.words && RK.words.length) ? RK.words : ((window.renderkit && window.renderkit.job && window.renderkit.job.words) || []);
    if (_sentCache && _sentCache.srcLen === words.length) return _sentCache.list;
    var out = [];
    if (words && words.length) {
      var cur = [];
      var flush = function () {
        if (!cur.length) return;
        out.push({
          index: out.length,
          start: Number(cur[0].start) || 0,
          end: Number(cur[cur.length - 1].end) || ((Number(cur[0].start) || 0) + 0.4),
          text: cur.map(function (w) { return w.word; }).join(" "),
          words: cur.slice()
        });
        cur = [];
      };
      for (var i = 0; i < words.length; i++) {
        var w = words[i];
        if (!w || !w.word) continue;
        if (cur.length) {
          var gap = (Number(w.start) || 0) - (Number(cur[cur.length - 1].end) || 0);
          if (gap > 0.55) flush();
        }
        cur.push(w);
        if (/[.!?…—]$/.test(String(w.word).trim())) flush();
      }
      flush();
    } else {
      var caps = (window.renderkit && window.renderkit.job && window.renderkit.job.captions) || [];
      for (var j = 0; j < caps.length; j++) {
        out.push({ index: j, start: Number(caps[j].start) || 0, end: Number(caps[j].end) || 0, text: caps[j].text || "", words: caps[j].words || [] });
      }
    }
    _sentCache = { srcLen: words ? words.length : 0, list: out };
    return out;
  }
  function sentenceAt(t) {
    var tt = t == null ? (RK ? RK.time : 0) : Number(t);
    var sents = sentences();
    for (var i = 0; i < sents.length; i++) {
      var s = sents[i];
      if (tt >= s.start && tt <= s.end) {
        var dur = Math.max(0.001, s.end - s.start);
        return Object.assign({}, s, { localT: tt - s.start, progress: clamp((tt - s.start) / dur, 0, 1) });
      }
    }
    return null;
  }
  function _findWordTime(query, occ) {
    var words = (RK && RK.words && RK.words.length) ? RK.words : ((window.renderkit && window.renderkit.job && window.renderkit.job.words) || []);
    if (!words.length || !query) return null;
    var q = String(query).toLowerCase().replace(/[^a-z0-9]/g, "");
    var n = Math.max(1, Number(occ) || 1), seen = 0;
    for (var i = 0; i < words.length; i++) {
      var cw = String(words[i].word || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (cw === q && ++seen === n) return words[i];
    }
    seen = 0;
    for (var j = 0; j < words.length; j++) {
      var cw2 = String(words[j].word || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if ((cw2.indexOf(q) === 0 || cw2.indexOf(q) >= 0) && ++seen === n) return words[j];
    }
    return null;
  }
  function resolveScenes(list) {
    var dur = (RK && Number(RK.duration)) || (window.renderkit && Number(window.renderkit.duration)) || 10;
    var sents = sentences();
    var arr = Array.isArray(list) ? list : [];
    var n = arr.length;
    if (!n) return [];
    var resolved = arr.map(function (sc, i) {
      sc = sc || {};
      var st = null, en = null;
      if (sc.atSentence != null && sents[Number(sc.atSentence)]) st = sents[Number(sc.atSentence)].start;
      else if (sc.atWord != null) { var w0 = _findWordTime(sc.atWord, sc.atWordOccurrence); if (w0) st = w0.start; }
      else if (Array.isArray(sc.pct)) st = Number(sc.pct[0]) * dur;
      else if (sc.start != null) st = Number(sc.start);
      else if (sc.at != null) st = Number(sc.at);

      if (sc.endSentence != null && sents[Number(sc.endSentence)]) en = sents[Number(sc.endSentence)].end;
      else if (sc.endWord != null) { var w1 = _findWordTime(sc.endWord, sc.endWordOccurrence); if (w1) en = w1.end; }
      else if (Array.isArray(sc.pct) && sc.pct[1] != null) en = Number(sc.pct[1]) * dur;
      else if (sc.end != null) en = Number(sc.end);
      else if (sc.dur != null && st != null) en = st + Number(sc.dur);
      return { raw: sc, index: i, id: sc.id != null ? sc.id : ("scene-" + i), start: st, end: en, fade: sc.fade != null ? Number(sc.fade) : 0.35 };
    });
    for (var i = 0; i < resolved.length; i++) {
      if (resolved[i].start == null) resolved[i].start = (i === 0 ? 0 : (resolved[i - 1].end != null ? resolved[i - 1].end : (dur * i / n)));
      if (resolved[i].end == null) resolved[i].end = (i + 1 < resolved.length && resolved[i + 1].start != null) ? resolved[i + 1].start : dur;
    }
    return resolved;
  }
  function scene(list, t) {
    var tt = t == null ? (RK ? RK.time : 0) : Number(t);
    var res = resolveScenes(list);
    if (!res.length) return null;
    var match = null;
    for (var i = 0; i < res.length; i++) {
      var r = res[i];
      if (tt >= r.start && (tt < r.end || i === res.length - 1)) { match = r; break; }
    }
    if (!match) match = tt < res[0].start ? res[0] : res[res.length - 1];
    var sdur = Math.max(0.001, match.end - match.start);
    var localT = clamp(tt - match.start, 0, sdur);
    var alpha = fade(tt, match.start, match.end, match.fade, match.fade);
    return {
      index: match.index,
      id: match.id,
      scene: match.raw,
      start: match.start,
      end: match.end,
      dur: sdur,
      localT: localT,
      progress: clamp(localT / sdur, 0, 1),
      alpha: alpha,
      scenes: res
    };
  }


  /* ================= v10.1 Code-to-Motion Director Toolkit ================= */
  var _assetImgs = {};
  var _preloadPromise = null;
  function getAssetImage(idOrUrl) {
    var key = String(idOrUrl || "");
    if (!key) return null;
    if (_assetImgs[key]) return _assetImgs[key];
    var map = (window.renderkit && window.renderkit.assets) || {};
    var url = map[key] || ((/^https?:|^data:|^\//i.test(key)) ? key : "");
    var rec = { id: key, el: typeof Image !== "undefined" ? new Image() : null, ready: false, failed: false, w: 0, h: 0 };
    _assetImgs[key] = rec;
    if (url && rec.el) {
      if (/^https?:/i.test(url)) rec.el.crossOrigin = "anonymous";
      rec.el.onload = function () { rec.ready = true; rec.w = rec.el.naturalWidth || 0; rec.h = rec.el.naturalHeight || 0; };
      rec.el.onerror = function () { rec.failed = true; };
      rec.el.src = url;
    } else if (!url) {
      rec.failed = true;
    }
    return rec;
  }

  function preloadAssets(ids) {
    var map = (window.renderkit && window.renderkit.assets) || {};
    var list = Array.isArray(ids) ? ids : Object.keys(map);
    var recs = [];
    for (var i = 0; i < list.length; i++) {
      var id = list[i];
      var u = String(map[id] || "");
      if (id && u && !/\.(mp3|wav|flac|ogg|aac|m4a|mp4|webm|mov)(?:$|[?#])/i.test(u)) {
        recs.push(getAssetImage(id));
      }
    }
    var prom = Promise.all(recs.map(function (r) {
      if (!r || r.ready || r.failed || !r.el) return Promise.resolve(r);
      if (r.el.complete && r.el.naturalWidth > 0) { r.ready = true; r.w = r.el.naturalWidth; r.h = r.el.naturalHeight; return Promise.resolve(r); }
      return new Promise(function (resolve) {
        var done = false;
        var finish = function () { if (!done) { done = true; resolve(r); } };
        var prevLoad = r.el.onload, prevErr = r.el.onerror;
        r.el.onload = function () { if (prevLoad) prevLoad(); finish(); };
        r.el.onerror = function () { if (prevErr) prevErr(); finish(); };
        var rt = (RK && RK.realTimeout) || (typeof setTimeout === "function" ? setTimeout : null);
        if (rt) rt(finish, 8000);
      });
    }));
    if (typeof window.renderkitReady !== "function") {
      _preloadPromise = prom;
      window.renderkitReady = function () { return _preloadPromise || prom; };
    }
    return _assetImgs;
  }

  function drawMediaCover(ctx, imgOrId, rect, opts) {
    opts = opts || {};
    var r = rect || { x: 0, y: 0, w: ctx.canvas ? ctx.canvas.width : 1920, h: ctx.canvas ? ctx.canvas.height : 1080 };
    var rec = (typeof imgOrId === "string") ? getAssetImage(imgOrId) : imgOrId;
    var el = rec && rec.el ? rec.el : rec;
    var iw = (rec && rec.w) || (el && (el.naturalWidth || el.videoWidth || el.width)) || 0;
    var ih = (rec && rec.h) || (el && (el.naturalHeight || el.videoHeight || el.height)) || 0;
    var alpha = opts.alpha != null ? Number(opts.alpha) : 1;
    var kb = opts.kenBurns != null ? Number(opts.kenBurns) : 0;
    var prog = clamp(Number(opts.progress || 0), 0, 1);
    var scale = (opts.scale != null ? Number(opts.scale) : 1) + kb * prog;
    var panX = Number(opts.panX || 0) + (opts.driftX ? Number(opts.driftX) * (prog - 0.5) : 0);
    var panY = Number(opts.panY || 0) + (opts.driftY ? Number(opts.driftY) * (prog - 0.5) : 0);
    ctx.save();
    if (opts.radius > 0) {
      roundRectPath(ctx, r.x, r.y, r.w, r.h, opts.radius);
      ctx.clip();
    } else {
      ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip();
    }
    if (el && iw > 0 && ih > 0 && (!rec || rec.ready !== false)) {
      var s = Math.max(r.w / iw, r.h / ih) * scale;
      var dw = iw * s, dh = ih * s;
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.drawImage(el, r.x + (r.w - dw) * 0.5 + panX, r.y + (r.h - dh) * 0.5 + panY, dw, dh);
    } else if (opts.fallbackBg) {
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.fillStyle = opts.fallbackBg;
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    if (opts.scrim) {
      var scAlpha = typeof opts.scrim === "number" ? opts.scrim : 0.68;
      var g = ctx.createLinearGradient(r.x, r.y, r.x, r.y + r.h);
      if (opts.scrim === "bottom") {
        g.addColorStop(0, "rgba(5,7,14,0.18)");
        g.addColorStop(0.55, "rgba(5,7,14,0.38)");
        g.addColorStop(1, "rgba(5,7,14,0.92)");
      } else {
        g.addColorStop(0, "rgba(5,7,14," + (scAlpha * 0.85).toFixed(2) + ")");
        g.addColorStop(0.5, "rgba(5,7,14," + (scAlpha * 0.58).toFixed(2) + ")");
        g.addColorStop(1, "rgba(5,7,14," + Math.min(0.95, scAlpha * 1.25).toFixed(2) + ")");
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = g;
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    ctx.restore();
    return r;
  }

  function layoutStage(W, H, opts) {
    opts = opts || {};
    var safe = safeZone(opts.safe || "captions");
    var portrait = H >= W;
    var padX = Math.round(W * (opts.padX != null ? opts.padX : (portrait ? 0.065 : 0.055)));
    var topY = Math.round(H * Math.max(safe.top, opts.top != null ? opts.top : (portrait ? 0.065 : 0.075)));
    var bottomY = Math.round(H * safe.contentBottom);
    var headerH = Math.round(H * (portrait ? 0.055 : 0.065));
    var stageY = topY + headerH + Math.round(H * 0.02);
    var stageW = Math.max(100, W - padX * 2);
    var stageH = Math.max(120, bottomY - stageY);
    var stage = { x: padX, y: stageY, w: stageW, h: stageH };
    var header = { x: padX, y: topY, w: stageW, h: headerH };
    function split(ratio, gap) {
      ratio = clamp(ratio != null ? ratio : 0.55, 0.25, 0.75);
      gap = gap != null ? gap : Math.round(Math.min(W, H) * 0.028);
      if (portrait) {
        var th = Math.round((stageH - gap) * ratio);
        return {
          portrait: true,
          primary: { x: stage.x, y: stage.y, w: stage.w, h: th },
          secondary: { x: stage.x, y: stage.y + th + gap, w: stage.w, h: stageH - th - gap }
        };
      }
      var lw = Math.round((stageW - gap) * ratio);
      return {
        portrait: false,
        primary: { x: stage.x, y: stage.y, w: lw, h: stageH },
        secondary: { x: stage.x + lw + gap, y: stage.y, w: stageW - lw - gap, h: stageH }
      };
    }
    function cards(count, gap) {
      count = Math.max(1, Math.min(4, Number(count) || 2));
      gap = gap != null ? gap : Math.round(Math.min(W, H) * 0.024);
      var out = [];
      if (portrait) {
        var ch = Math.round((stageH - gap * (count - 1)) / count);
        for (var i = 0; i < count; i++) out.push({ x: stage.x, y: stage.y + i * (ch + gap), w: stageW, h: ch });
      } else {
        var cw = Math.round((stageW - gap * (count - 1)) / count);
        for (var j = 0; j < count; j++) out.push({ x: stage.x + j * (cw + gap), y: stage.y, w: cw, h: stageH });
      }
      return out;
    }
    return { W: W, H: H, portrait: portrait, safe: safe, header: header, stage: stage, split: split, cards: cards };
  }

  function drawCard(ctx, rect, opts) {
    opts = opts || {};
    var rad = opts.radius != null ? opts.radius : 22;
    ctx.save();
    if (opts.alpha != null) ctx.globalAlpha = clamp(opts.alpha, 0, 1);
    ctx.fillStyle = opts.bg || "rgba(11, 16, 28, 0.80)";
    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, rad);
    ctx.fill();
    if (opts.border !== false) {
      ctx.strokeStyle = opts.border || "rgba(255,255,255,0.13)";
      ctx.lineWidth = opts.borderWidth || 1.5;
      ctx.stroke();
    }
    if (opts.accent) {
      ctx.fillStyle = opts.accent;
      if (opts.accentSide === "top") {
        roundRectPath(ctx, rect.x + 24, rect.y + 14, Math.max(24, rect.w - 48), 5, 3);
      } else {
        roundRectPath(ctx, rect.x + 18, rect.y + 22, 6, Math.max(20, rect.h - 44), 3);
      }
      ctx.fill();
    }
    ctx.restore();
    return rect;
  }

  function drawChart(ctx, rect, data, opts) {
    opts = opts || {};
    var type = opts.type || "bars";
    var prog = ease.outCubic(clamp(opts.progress != null ? opts.progress : 1, 0, 1));
    var accent = opts.accent || "#38bdf8";
    var items = Array.isArray(data) ? data : [];
    if (!items.length) return;
    var vals = items.map(function (d) { return typeof d === "number" ? d : Number(d.value || d.v || 0); });
    var labels = items.map(function (d, idx) { return (d && d.label) ? String(d.label) : String(idx + 1); });
    var maxV = opts.max != null ? Number(opts.max) : Math.max(1, Math.max.apply(null, vals));
    ctx.save();
    if (type === "ring") {
      var v0 = clamp((vals[0] / maxV) * prog, 0, 1);
      var cx = rect.x + rect.w * 0.5, cy = rect.y + rect.h * 0.5;
      var rad = Math.max(16, Math.min(rect.w, rect.h) * 0.40);
      var lw = opts.strokeWidth || Math.max(8, rad * 0.16);
      ctx.lineCap = "round";
      ctx.strokeStyle = opts.trackColor || "rgba(255,255,255,0.12)";
      ctx.lineWidth = lw;
      ctx.beginPath(); ctx.arc(cx, cy, rad, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = accent;
      ctx.beginPath(); ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * v0); ctx.stroke();
      drawText(ctx, Math.round(vals[0] * prog) + (opts.suffix || "%"), cx, cy - Math.round(rad * 0.24), rad * 1.5, {
        size: Math.max(18, Math.round(rad * 0.46)), weight: 800, color: "#f8fafc", align: "center"
      });
    } else if (type === "line") {
      var pad = 18, gx = rect.x + pad, gy = rect.y + pad, gw = Math.max(20, rect.w - pad * 2), gh = Math.max(20, rect.h - pad * 2 - 24);
      var pts = vals.map(function (v, i) {
        return {
          x: gx + (vals.length === 1 ? gw * 0.5 : (i / (vals.length - 1)) * gw),
          y: gy + gh - clamp(v / maxV, 0, 1) * gh
        };
      });
      var shown = Math.max(1, Math.min(pts.length, Math.ceil(pts.length * prog)));
      ctx.strokeStyle = "rgba(148,163,184,0.16)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(gx, gy + gh); ctx.lineTo(gx + gw, gy + gh); ctx.stroke();
      ctx.strokeStyle = accent;
      ctx.lineWidth = opts.lineWidth || 4;
      ctx.lineJoin = "round"; ctx.lineCap = "round";
      ctx.beginPath();
      for (var k = 0; k < shown; k++) {
        if (k === 0) ctx.moveTo(pts[k].x, pts[k].y);
        else ctx.lineTo(pts[k].x, pts[k].y);
      }
      ctx.stroke();
      var tip = pts[shown - 1];
      ctx.fillStyle = accent;
      ctx.beginPath(); ctx.arc(tip.x, tip.y, 7, 0, Math.PI * 2); ctx.fill();
    } else {
      var padB = 14, bx = rect.x + padB, by = rect.y + padB, bw = Math.max(20, rect.w - padB * 2), bh = Math.max(24, rect.h - padB * 2 - 26);
      var gap = Math.max(6, Math.round(bw * 0.03));
      var colW = Math.max(8, (bw - gap * (vals.length - 1)) / vals.length);
      var hi = Math.max.apply(null, vals);
      for (var b = 0; b < vals.length; b++) {
        var frac = clamp(vals[b] / maxV, 0, 1) * prog;
        var hBar = Math.max(6, frac * bh);
        var xBar = bx + b * (colW + gap), yBar = by + bh - hBar;
        var isPeak = vals[b] === hi;
        ctx.fillStyle = isPeak ? accent : (opts.barColor || "rgba(148,163,184,0.45)");
        roundRectPath(ctx, xBar, yBar, colW, hBar, Math.min(8, colW * 0.3));
        ctx.fill();
        if (opts.labels !== false) {
          drawText(ctx, labels[b], xBar + colW * 0.5, by + bh + 6, colW + gap * 0.8, {
            size: Math.max(11, Math.min(18, Math.round(colW * 0.28))), weight: 700, color: isPeak ? "#f8fafc" : "#94a3b8", align: "center", maxLines: 1
          });
        }
      }
    }
    ctx.restore();
  }

  function drawProgressTrack(ctx, rect, progress, opts) {
    opts = opts || {};
    var p = clamp(progress, 0, 1);
    var rad = opts.radius != null ? opts.radius : Math.max(2, rect.h * 0.5);
    ctx.save();
    ctx.fillStyle = opts.bg || "rgba(255,255,255,0.14)";
    roundRectPath(ctx, rect.x, rect.y, rect.w, rect.h, rad);
    ctx.fill();
    ctx.fillStyle = opts.accent || "#38bdf8";
    if (p > 0.002) {
      roundRectPath(ctx, rect.x, rect.y, Math.max(rect.h, rect.w * p), rect.h, rad);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawPill(ctx, x, y, text, opts) {
    opts = opts || {};
    var size = opts.size || 20;
    var padX = opts.padX || Math.round(size * 0.85);
    var padY = opts.padY || Math.round(size * 0.42);
    ctx.save();
    ctx.font = (opts.weight || 800) + " " + size + "px " + (opts.family || "Inter, Arial, sans-serif");
    var tw = Math.ceil(ctx.measureText(String(text)).width);
    var w = tw + padX * 2, h = size + padY * 2;
    var rx = opts.align === "center" ? (x - w * 0.5) : opts.align === "right" ? (x - w) : x;
    ctx.fillStyle = opts.bg || "rgba(56, 189, 248, 0.18)";
    roundRectPath(ctx, rx, y, w, h, opts.radius || 999);
    ctx.fill();
    if (opts.border) {
      ctx.strokeStyle = opts.border; ctx.lineWidth = 1.5; ctx.stroke();
    }
    ctx.fillStyle = opts.color || "#f8fafc";
    ctx.textBaseline = "middle";
    ctx.fillText(String(text), rx + padX, y + h * 0.52);
    ctx.restore();
    return { x: rx, y: y, w: w, h: h };
  }

  function transitionOverlay(ctx, W, H, p, type, opts) {
    opts = opts || {};
    p = clamp(p, 0, 1);
    if (p <= 0 || p >= 1) return;
    var env = Math.sin(p * Math.PI);
    ctx.save();
    if (type === "flash") {
      ctx.fillStyle = opts.color || "#ffffff";
      ctx.globalAlpha = env * 0.65;
      ctx.fillRect(0, 0, W, H);
    } else if (type === "wipe") {
      ctx.fillStyle = opts.color || "#07090f";
      var wx = p < 0.5 ? (p * 2 * W) : W;
      var sx = p < 0.5 ? 0 : ((p - 0.5) * 2 * W);
      ctx.fillRect(sx, 0, Math.max(0, wx - sx), H);
    } else {
      ctx.fillStyle = opts.color || "#07090f";
      ctx.globalAlpha = env * 0.85;
      ctx.fillRect(0, 0, W, H);
    }
    ctx.restore();
  }

  /* ================= Remotion-style shim (v5) ================= */
  function useCurrentFrame() { return Math.round((RK ? RK.time : 0) * (RK ? RK.fps || 30 : 30)); }
  function interpolate(frame, inputRange, outputRange, options) {
    options = options || {};
    var f = Math.max(inputRange[0], Math.min(inputRange[inputRange.length - 1], frame));
    for (var i = 0; i < inputRange.length - 1; i++) {
      if (f >= inputRange[i] && f <= inputRange[i + 1]) {
        var p = (f - inputRange[i]) / Math.max(1e-9, inputRange[i + 1] - inputRange[i]);
        var e = options.easing;
        // v11 (M1): accept easing FUNCTIONS (Remotion-style), not just name strings
        if (typeof e === 'function') p = e(p);
        else { var ef2 = easeResolve(e); if (ef2) p = ef2(p); }
        var a = outputRange[i], b = outputRange[i + 1];
        return a + (b - a) * p;
      }
    }
    return outputRange[outputRange.length - 1];
  }

  window.rk = Object.assign({
    clamp: clamp,
    lerp: lerp,
    remap: remap,
    seg: seg,
    fade: fade,
    roundRect: roundRectPath,
    drawText: drawText,
    sentences: sentences,
    sentenceAt: sentenceAt,
    scene: scene,
    rand: rand,
    noise2d: noise2d,
    spring: spring,
    seq: seq,
    keyframes: keyframes,
    timeMap: timeMap,
    ease: ease,
    camera: camera,
    shader: rkShader,
    rig: rig,
    safeZone: safeZone,
    fitText: fitText,
    activeWord: activeWord,
    activeCaption: activeCaption,
    words: function () { return (RK && RK.words && RK.words.length) ? RK.words : ((window.renderkit && window.renderkit.job && window.renderkit.job.words) || []); },
    wordsAt: function (start, end) {
      var all = (RK && RK.words && RK.words.length) ? RK.words : ((window.renderkit && window.renderkit.job && window.renderkit.job.words) || []);
      var out = [];
      for (var i = 0; i < all.length; i++) {
        if (all[i].end >= start && all[i].start <= end) out.push(all[i]);
      }
      return out;
    },
    version: '11',
    // v10.1 Code-to-Motion surface (kept from the merge)
    preloadAssets: preloadAssets,
    getAssetImage: getAssetImage,
    drawMediaCover: drawMediaCover,
    layoutStage: layoutStage,
    drawCard: drawCard,
    drawChart: drawChart,
    drawProgressTrack: drawProgressTrack,
    drawPill: drawPill,
    transitionOverlay: transitionOverlay,
    palette: palette,
    useCurrentFrame: useCurrentFrame,
    interpolate: interpolate,
    beatNear: beatNear,
    sceneBeat: function (t, beats, dur) {
      var n = Math.max(1, Number(beats) || 4);
      var d = Number(dur) || ((RK && RK.duration) || 10);
      var idx = Math.min(n - 1, Math.max(0, Math.floor((Number(t) || 0) / Math.max(0.1, d / n))));
      return { index: idx, total: n, progress: Math.max(0, Math.min(1, (Number(t) - idx * (d / n)) / Math.max(0.1, d / n))) };
    },
    get time() { return RK ? RK.time : 0; },
    get frame() { return Math.round((RK ? RK.time : 0) * ((RK && RK.fps) || 30)); },
    // v11 (M1): rk.frameAt() is the callable twin of the rk.frame getter
    frameAt: function () { return Math.round((RK ? RK.time : 0) * ((RK && RK.fps) || 30)); },
    get fps() { return (RK && RK.fps) || 30; },
    get duration() { return (RK && RK.duration) || 0; },
    get audio() { return A(); }
  }, audioApi);
  // v11 (M1): LIVE getters (Object.assign above would freeze a snapshot value) for the
  // documented top-level audio metadata API: rk.bpm / rk.beats() / rk.downbeats() / rk.silences().
  try {
    Object.defineProperty(window.rk, 'bpm', { get: function () { var a = A(); return (a && a.bpm) || 0; } });
    window.rk.beats = function () { var a = A(); return (a && a.beats) || []; };
    window.rk.downbeats = function () { var a = A(); return (a && a.downbeats) || []; };
    window.rk.silences = function () { var a = A(); return (a && a.silences) || []; };
  } catch (e) {}
})();
`;

/**
 * Exposes window.renderkit = { job, assets, fps, duration, time(), viewport,
 * vars, audio, sfx, words } so page scripts read scene data, asset URLs, the
 * current virtual time, the live viewport (multi-aspect aware), user
 * variables, the deterministic audio-DSP bridge and the baked SFX manifest.
 */
function bootstrapScript(job, extra) {
  const out = job.output || {};
  const vp = extra && extra.viewport ? extra.viewport :
    ((out.width && out.height) ? { w: out.width, h: out.height } : null);
  // v11 (M27): renderkit.viewport reports CSS pixels (what window.innerWidth sees).
  // v10 reported OUTPUT pixels, so 4K jobs (deviceScaleFactor 2) produced 2x-overflowing
  // canvas layouts that worked at 1080p. dpr exposes the scale for pixel-exact work.
  const payload = {
    job: job,
    assets: Object.fromEntries((job.assets || []).map((a) => [a.id, a.url])),
    fps: (job.output && job.output.fps) || 30,
    duration: job.duration || 0,
    vars: job.vars || {},
    viewport: vp ? Object.assign({}, vp, {
      isPortrait: vp.h >= vp.w,
      aspect: out.aspect || 'custom',
      dpr: (extra && extra.dpr) || 1,
      outputWidth: (extra && extra.outputWidth) || vp.w,
      outputHeight: (extra && extra.outputHeight) || vp.h
    }) : null
  };
  const audio = (extra && extra.audio) || null;
  const sfxNames = (extra && extra.sfxNames) || [];
  const seed = Number.isFinite(Number(job.seed)) ? Number(job.seed) >>> 0 : 0;

  // ---- v5 audio bridge: arrays live under .data, functions read from there.
  // (v4 bug: duplicate keys in one object literal — the function overwrote
  // the array and every lookup returned 0.)
  let audioInit = '';
  if (audio && audio.frames) {
    const seriesFields = ['energy', 'bass', 'mid', 'high', 'beat', 'beatPulse', 'centroid']; // v13 (C11): centroid joins the bridge
    const present = seriesFields.filter((f) => Array.isArray(audio[f]) && audio[f].length);
    const lookup = (field) =>
      'function(t){var f=Math.max(0,Math.round((t)*this.fps));' +
      'var d=this.data["' + field + '"];' +
      'if(!d||!d.length)return 0;' +
      'if(f>=d.length)f=d.length-1;' +
      'if(f<0)f=0;return d[f];}';
    const parts = [
      'fps:' + Number(audio.fps),
      'frames:' + Number(audio.frames),
      'data:{' + present.map((f) => f + ':' + JSON.stringify(roundArr(audio[f], 4))).join(',') + '}'
    ];
    for (const f of present) parts.push(f + ':' + lookup(f));
    if (audio.spectrum && audio.spectrum.length) {
      const stride = Math.max(1, Number(audio.spectrumStride) || 1);
      const spec = audio.spectrum.map((row) => row.map((v) => Math.round(v * 100) / 100));
      parts.push('spectrum:function(t,band){var f=Math.max(0,Math.round((t)*this.fps/' + stride + '));' +
        'var d=this.__spec;if(!d)return band==null?null:0;' +
        'if(f>=d.length)f=d.length-1;' +
        'if(band!=null){return d[f]&&d[f][Math.max(0,Math.min(15,band|0))]||0;}' +
        'return d[f];}');
      parts.push('spectrumStride:' + stride);
    }
    if (Array.isArray(audio.beats) && audio.beats.length) {
      parts.push('beats:' + JSON.stringify(audio.beats));
    }
    if (Array.isArray(audio.downbeats) && audio.downbeats.length) {
      parts.push('downbeats:' + JSON.stringify(audio.downbeats));
    }
    if (Number(audio.bpm) > 0) parts.push('bpm:' + Number(audio.bpm));
    if (Array.isArray(audio.silences) && audio.silences.length) {
      parts.push('silences:' + JSON.stringify(audio.silences));
    }
    if (Array.isArray(audio.speechSegments) && audio.speechSegments.length) {
      parts.push('speechSegments:' + JSON.stringify(audio.speechSegments));
    }
    if (audio.summary && typeof audio.summary === 'object') {
      parts.push('summary:' + JSON.stringify(audio.summary)); // v13 (C11): loudness/silence/onset/centroid summary for agents
    }
    audioInit = 'window.renderkit.audio={' + parts.join(',') + '};' +
      (audio.spectrum ? 'window.renderkit.audio.__spec=' + JSON.stringify(audio.spectrum.map((row) => roundArr(row, 2))) + ';' : '') + ';';
  }

  // ---- v5 word-level caption timestamps (job.words or captions[].words) ----
  let wordsInit = '';
  const words = collectWords(job);
  if (words.length) {
    wordsInit = 'window.__RK__&&(window.__RK__.words=' + JSON.stringify(words) + ');';
  }

  const sfxInit = sfxNames.length
    ? 'window.renderkit.sfx={list:' + JSON.stringify(sfxNames) + ',url:function(n){return "sfx://"+n;}};'
    : '';

  if (job.__speech) payload.speech = job.__speech;
  return 'window.renderkit = ' + JSON.stringify(payload) + ';window.renderkit.version="11";' +
    'window.renderkit.time = function () { return window.__RK__ ? window.__RK__.time : 0; };' +
    'window.renderkit.setTime = function (t) { return window.__RK__ ? window.__RK__.setTime(t) : Promise.resolve(); };' +
    'window.renderkit.vars = window.renderkit.vars || {};' +
    audioInit +
    sfxInit +
    wordsInit +
    'window.__RK__ && (window.__RK__.fps = ' + Number((job.output && job.output.fps) || 30) + ');' +
    'window.__RK__ && (window.__RK__.duration = ' + Number(job.duration || 0) + ');' +
    'window.__RK__ && (window.__RK__.seedBase = ' + seed + ');';
}

function collectWords(job) {
  const out = [];
  if (Array.isArray(job.words)) {
    for (const w of job.words) {
      if (w && typeof w.word === 'string' && Number.isFinite(Number(w.start))) {
        out.push({ word: w.word, start: Number(w.start), end: Number(w.end != null ? w.end : Number(w.start) + 0.28), emphasis: !!w.emphasis, color: w.color || null });
      }
    }
  }
  for (const c of (Array.isArray(job.captions) ? job.captions : [])) {
    for (const w of (Array.isArray(c.words) ? c.words : [])) {
      if (w && typeof w.word === 'string' && Number.isFinite(Number(w.start))) {
        out.push({ word: w.word, start: Number(w.start), end: Number(w.end != null ? w.end : Number(w.start) + 0.28), emphasis: !!(w.emphasis || c.emphasis), color: w.color || c.color || null });
      }
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

function roundArr(a, digits) {
  const p = Math.pow(10, digits);
  return a.map((v) => Math.round(Number(v) * p) / p);
}

module.exports = { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript };
