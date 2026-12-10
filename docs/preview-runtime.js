/* AUTO-GENERATED from engine/src/runtime.js — do not edit by hand.
 * The preview player injects this exact virtual-clock runtime into the
 * preview iframe, so play/pause/seek behave identically to the render farm.
 * Regenerate with: node scripts/gen-preview-runtime.js */
window.__RK_RUNTIME_SRC__ = String.raw`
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
  Date.now = function () { return RK.epoch + Math.round(RK.time * 1000); };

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
        try { anims[i].currentTime = t * 1000; } catch (e) {}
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
      timer = realSetTimeout(onDone, 500);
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
