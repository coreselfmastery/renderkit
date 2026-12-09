/* AUTO-GENERATED from engine/src/runtime.js — do not edit by hand.
 * The preview player injects this exact virtual-clock runtime into the
 * preview iframe, so play/pause/seek behave identically to the render farm.
 * Regenerate with: node scripts/gen-preview-runtime.js */
window.__RK_RUNTIME_SRC__ = String.raw`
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
    errors: []
  };
  RK.realTimeout = realSetTimeout;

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
    runTimers(RK.time);
    fireRaf(RK.time);
    syncAnimations(RK.time);
    if (typeof RK.onFrame === 'function') {
      try { RK.onFrame(RK.time); } catch (e) {}
    }
    return setMediaTime(RK.time);
  };
})();
`;
