'use strict';

/**
 * VIRTUAL_RUNTIME is injected with context.addInitScript() BEFORE any page
 * script runs. It replaces the wall clock with an engine-driven virtual clock:
 *
 *   - requestAnimationFrame  -> fires only when the engine steps a frame
 *   - setTimeout / setInterval -> fire on virtual time
 *   - performance.now / Date.now -> virtual time
 *   - CSS animations / Web Animations -> currentTime scrubbed
 *   - <video> elements -> currentTime seeked to the virtual time
 *   - Math.random -> deterministic, frame-seeded PRNG (v4)
 *   - window.lottie players -> goToAndStop frame binding (v4)
 *
 * v4 determinism: Math.random() is re-seeded from the virtual time on every
 * setTime() call, so parallel workers (frames 0-300 vs 301-600) generate the
 * IDENTICAL random sequence for a given frame — no seams between segments.
 */
const VIRTUAL_RUNTIME = String.raw`
(function () {
  if (window.__RK__) return;
  var realSetTimeout = window.setTimeout.bind(window);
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
    lottie: []
  };
  RK.realTimeout = realSetTimeout;

  /* ---- deterministic frame-seeded PRNG (xorshift32) ---- */
  function reseed(t) {
    var s = (Math.floor(Math.max(0, t) * 1000) * 2654435761) >>> 0;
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
  Date.now = function () { return RK.epoch + Math.round(RK.time * 1000); };

  var realPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    this.__rkAuto = true;
    return Promise.resolve();
  };

  /* ---- lottie-web binding (v4) ----
   * Monkey-patches lottie.loadAnimation the moment the lottie lib lands on
   * window (script order independent); every animation is scrubbed to the
   * virtual time with goToAndStop(frame, true) on each setTime(). */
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
        try { anims[i].currentTime = t * 1000; } catch (e) {}
      }
    } catch (e) {}
  }

  function setMediaTime(t) {
    var waits = [];
    var els = document.querySelectorAll('video');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el.src && !el.currentSrc && !el.srcObject) continue;
      var d = el.duration;
      var target = (isFinite(d) && d > 0)
        ? (el.loop ? (t % d) : Math.min(t, Math.max(0, d - 0.001)))
        : t;
      if (Math.abs((el.currentTime || 0) - target) > 0.002) {
        try {
          waits.push(new Promise(function (resolve) {
            var done = false;
            var finish = function () {
              if (done) return;
              done = true;
              el.removeEventListener('seeked', finish);
              resolve();
            };
            el.addEventListener('seeked', finish);
            realSetTimeout(finish, 500);
          }));
          el.currentTime = target;
        } catch (e) {}
      }
    }
    return Promise.all(waits);
  }

  RK.setTime = function (t) {
    RK.time = Number(t) || 0;
    reseed(RK.time); // v4: deterministic Math.random per frame
    runTimers(RK.time);
    fireRaf(RK.time);
    syncAnimations(RK.time);
    updateLottie(RK.time);
    if (typeof RK.onFrame === 'function') {
      try { RK.onFrame(RK.time); } catch (e) {}
    }
    return setMediaTime(RK.time);
  };
})();
`;

/**
 * RK_HELPERS (v4) — the ~4 KB window.rk creative runtime injected into every
 * page after VIRTUAL_RUNTIME. Deterministic physics/timeline helpers so
 * creative code never rewrites boilerplate:
 *
 *   rk.rand(min, max)         deterministic random (virtual-clock seeded)
 *   rk.noise2d(x, y)          2D simplex noise, deterministic
 *   rk.spring(t, opts)        analytical damped spring 0 -> 1
 *   rk.seq(t, start, end)    clamped 0..1 chapter progress
 *   rk.keyframes(t, stops)    multi-stop interpolation (numbers or colors)
 *   rk.timeMap(fn)            wrap a time-warp fn (global speed ramps)
 *   rk.beat(t), rk.energy(t) shortcuts to window.renderkit.audio (if present)
 *   rk.ease.*                 standard easing curves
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

  /* ---- analytical spring 0 -> 1 (stiffness ~170, damping ~26 feel like GSAP) ---- */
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
    if (zeta < 1) { // underdamped (the juicy case)
      var wd = omega * Math.sqrt(1 - zeta * zeta);
      return to - delta * Math.exp(-zeta * omega * t) *
        (Math.cos(wd * t) + (zeta * omega / wd) * Math.sin(wd * t));
    }
    if (Math.abs(zeta - 1) < 1e-6) { // critically damped
      return to - delta * (1 + omega * t) * Math.exp(-omega * t);
    }
    // overdamped: roots c1 < c2 < 0, x(0)=from, x'(0)=0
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

  /* ---- time mapping (speed ramps: rk.timeMap(fn)(t)) ---- */
  function timeMap(fn) {
    return function (t) { return fn(Number(t)); };
  }

  /* ---- easing ---- */
  var ease = {
    linear: function (t) { return t; },
    in2: function (t) { return t * t; },
    out2: function (t) { return 1 - (1 - t) * (1 - t); },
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

  window.rk = {
    rand: rand,
    noise2d: noise2d,
    spring: spring,
    seq: seq,
    keyframes: keyframes,
    timeMap: timeMap,
    ease: ease,
    get time() { return RK ? RK.time : 0; }
  };
})();
`;

/**
 * Exposes window.renderkit = { job, assets, fps, duration, time(), viewport,
 * vars, audio } so page scripts read scene data, asset URLs, the current
 * virtual time, the live viewport (multi-aspect aware), user variables and
 * the deterministic audio-DSP bridge.
 */
function bootstrapScript(job, extra) {
  const out = job.output || {};
  const vp = extra && extra.viewport ? extra.viewport :
    ((out.width && out.height) ? { w: out.width, h: out.height } : null);
  const payload = {
    job: job,
    assets: Object.fromEntries((job.assets || []).map((a) => [a.id, a.url])),
    fps: (job.output && job.output.fps) || 30,
    duration: job.duration || 0,
    vars: job.vars || {},
    viewport: vp ? Object.assign({}, vp, {
      isPortrait: vp.h >= vp.w,
      aspect: out.aspect || 'custom'
    }) : null
  };
  const audio = (extra && extra.audio) || null;
  let audioInit = '';
  if (audio && audio.frames) {
    const fields = ['energy', 'bass', 'mid', 'high', 'beat'];
    const present = fields.filter((f) => Array.isArray(audio[f]) && audio[f].length);
    const lookup = (field) =>
      'function(t){var f=Math.max(0,Math.round((t)*this.fps));' +
      'if(f>=this.' + field + '.length)f=this.' + field + '.length-1;' +
      'if(f<0)f=0;return this.' + field + '[f]||0;}';
    audioInit = 'window.renderkit.audio={' +
      'fps:' + Number(audio.fps) + ',' +
      present.map((f) => f + ':' + JSON.stringify(roundArr(audio[f], 4))).join(',') +
      (present.length ? ',' : '') +
      present.map((f) => f + ':' + lookup(f)).join(',') +
      '};';
  }
  return 'window.renderkit = ' + JSON.stringify(payload) + ';' +
    'window.renderkit.time = function () { return window.__RK__ ? window.__RK__.time : 0; };' +
    'window.renderkit.setTime = function (t) { return window.__RK__ ? window.__RK__.setTime(t) : Promise.resolve(); };' +
    'window.renderkit.vars = window.renderkit.vars || {};' +
    audioInit +
    'window.__RK__ && (window.__RK__.fps = ' + Number((job.output && job.output.fps) || 30) + ');' +
    'window.__RK__ && (window.__RK__.duration = ' + Number(job.duration || 0) + ');';
}

function roundArr(a, digits) {
  const p = Math.pow(10, digits);
  return a.map((v) => Math.round(Number(v) * p) / p);
}

module.exports = { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript };
