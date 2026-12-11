/* RenderKit v7 — preview player.
 * Scene mode: renders the form's HTML inside an iframe driven by the SAME
 * virtual-clock runtime as the render engine (docs/preview-runtime.js is
 * generated from engine/src/runtime.js), so play / pause / seek are exact.
 * Video mode: paste a video URL or drop a file — auto-probed, same timeline.
 * Bar: play/pause, frame-step, scrub timeline, mm:ss readout, aspect picker
 * (16:9/9:16/1:1), 1080p/4K, speed, audio + caption toggles, reload, and
 * REAL fullscreen (Fullscreen API with webkit fallback + CSS fallback).
 * v7: full aspect table (4:5/21:9/3:4/2:1) + custom graphic sizes — the
 * preview stage always matches the job's real canvas, video or graphic.
 */
window.RKPreview = (function () {
  'use strict';

  const $id = (id) => document.getElementById(id);

  const VIEWPORTS = {
    '16:9': { w: 1920, h: 1080 },
    '9:16': { w: 1080, h: 1920 },
    '1:1': { w: 1080, h: 1080 },
    '4:5': { w: 1080, h: 1350 },
    '3:4': { w: 1080, h: 1440 },
    '21:9': { w: 2560, h: 1080 },
    '2:1': { w: 2160, h: 1080 }
  };
  // v7: custom graphic canvas (Design tab) — exact WxH preview
  let CUSTOM = null;

  const st = {
    mode: 'scene',            // 'scene' | 'video'
    playing: false,
    t: 0,
    dur: 0,
    fps: 30,
    speed: 1,
    aspect: '16:9',
    res: '1080p',
    audioOn: true,
    capsOn: true,
    fullscreen: false,          // v6: real fullscreen (API) + CSS letterbox fallback
    ready: false,
    job: null,
    audio: [],                 // [{kind,start,volume,fadeIn,fadeOut,at,dur,el}]
    lastRAF: 0,
    seeking: false
  };

  /* ---------- helpers ---------- */
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
  function fmt(t) {
    t = Math.max(0, t || 0);
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }
  function spec(aspect, res) {
    // v7: custom graphic canvas wins when set (matches the engine's outputSpec)
    const vp = CUSTOM || VIEWPORTS[aspect] || VIEWPORTS['16:9'];
    const dsf = res === '4k' ? 2 : 1;
    return { w: vp.w * dsf, h: vp.h * dsf, vp, dsf };
  }
  function toastLocal(msg) {
    if (window.toast) window.toast(msg, 'err'); else console.warn(msg);
  }

  /* ---------- scene doc builder ---------- */
  // v12.4: every scene doc carries the sandboxed-iframe bridge host (nonce-
  // validated postMessage). The frame itself is sandbox="allow-scripts" — opaque
  // origin — so untrusted scene HTML can never reach the site's localStorage.
  let pvBridge = null; // mounted per loadScene, destroyed on reload
  function buildSceneDoc(html, job) {
    const runtime = window.__RK_RUNTIME_SRC__ || '';
    const helpers = window.__RK_HELPERS_SRC__ || '';
    // v11 (H13): the preview bootstrap now carries the SAME parity fields the
    // engine injects — seed, vars, words, sfx manifest. v10 injected only fps +
    // duration, so scenes reading renderkit.vars crashed in preview only and
    // seeded randomness differed from the render.
    const __words = Array.isArray(job && job.words) && job.words.length
      ? job.words
      : ((job && job.captions) || []).flatMap((c) => (c && Array.isArray(c.words)) ? c.words : []);
    const payload = {
      job: job || {},
      assets: Object.fromEntries((job && job.assets || []).map((a) => [a.id, a.url])),
      fps: st.fps,
      duration: st.dur,
      vars: (job && job.vars) || {},
      words: __words
    };
    // percent-encode the payload so "</script>" inside user HTML can't break out
    const payloadEnc = encodeURIComponent(JSON.stringify(payload));
    const boot =
      '<script>' + runtime + '</scr' + 'ipt>' +
      '<script>window.renderkit = JSON.parse(decodeURIComponent("' + payloadEnc + '"));' +
      'window.renderkit.version = "11";' +
      'window.renderkit.time = function () { return window.__RK__ ? window.__RK__.time : 0; };' +
      'window.renderkit.setTime = function (t) { return window.__RK__ ? window.__RK__.setTime(t) : Promise.resolve(); };' +
      'if(window.__RK__){window.__RK__.fps=' + Number(st.fps || 30) + ';window.__RK__.duration=' + Number(st.dur || 0) + ';' +
      'window.__RK__.seedBase=' + (Number(job && job.seed) >>> 0 || 0) + ';' +
      'window.__RK__.words=' + JSON.stringify(__words) + ';}' +
      'window.renderkit.vars = window.renderkit.vars || {};' +
      'window.renderkit.sfx = window.renderkit.sfx || (window.RKSfx && RKSfx.names ? { list: RKSfx.names().filter(function(n){return ["dark","tense","lofi"].indexOf(n) < 0}), url: function(n){ return "sfx://" + n; } } : { list: [], url: function() { return null; } });' +
      'window.renderkit.audio = window.renderkit.audio || { previewStub: true, energy:function(){return 0}, bass:function(){return 0}, mid:function(){return 0}, high:function(){return 0}, beat:function(){return 0}, beatPulse:function(){return 0}, spectrum:function(){return 0}, beats:[], silences:[], speechSegments:[], bpm:120 };</scr' + 'ipt>' +
      (helpers ? '<script>' + helpers.replace(/<\/script/gi, '<\\/script') + '</scr' + 'ipt>' : '');
    let doc = String(html || '');
    const bridgeBoot = pvBridge ? pvBridge.hostSnippet() : '';
    if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head([^>]*)>/i, '<head$1>' + boot + bridgeBoot);
    else if (/<html[^>]*>/i.test(doc)) doc = doc.replace(/<html([^>]*)>/i, '<html$1><head>' + boot + bridgeBoot + '</head>');
    else doc = boot + bridgeBoot + doc;
    return doc;
  }

  /* ---------- v6: REAL fullscreen (Fullscreen API + fallbacks) ---------- */
  function isFs() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
  }
  function fsRequest(el) {
    const fns = [el.requestFullscreen, el.webkitRequestFullscreen, el.webkitRequestFullScreen, el.mozRequestFullScreen, el.msRequestFullscreen];
    for (const f of fns) { if (f) { try { return f.call(el); } catch (e) {} } }
    return null;
  }
  function fsExit() {
    const fns = [document.exitFullscreen, document.webkitExitFullscreen, document.webkitCancelFullScreen, document.mozCancelFullScreen, document.msExitFullscreen];
    for (const f of fns) { if (f) { try { f.call(document); return; } catch (e) {} } }
  }
  function toggleFullscreen() {
    const wrap = $id('pvStageWrap');
    if (!wrap) return;
    if (isFs()) { fsExit(); return; }
    const p = fsRequest(wrap);
    st.fullscreen = true; // CSS fallback also on (letterboxes in-page)
    if (p && p.catch) p.catch(() => { st.fullscreen = true; layoutStage(); });
    layoutStage();
    const btn = $id('pvFullscreen');
    if (btn) btn.textContent = '⤡ exit';
  }
  function onFsChange() {
    const fsNow = isFs();
    if (!fsNow) st.fullscreen = false; // left fullscreen — back to normal stage
    const b = $id('pvFullscreen');
    if (b) b.textContent = fsNow ? '⤡ exit' : '⤢ full';
    layoutStage();
  }

  /* ---------- stage sizing (v3 fix: vertical aspects were shrinking to ~236px) ---------- */
  function layoutStage() {
    const wrap = $id('pvStageWrap');
    const s = spec(st.aspect, st.res);
    const availW = (wrap.parentElement && wrap.parentElement.clientWidth) || wrap.clientWidth || 640;
    // v7 mobile: bigger portrait budget so reels fill the phone screen
    const maxH = window.innerWidth < 720
      ? Math.min(Math.max(300, window.innerHeight * 0.58), 600)
      : Math.min(Math.max(420, window.innerHeight * 0.78), 860);
    let w, h;
    const ar = s.vp.w / s.vp.h;
    // fit BOTH dimensions independently: landscape is width-capped, vertical is height-capped
    w = Math.min(availW, maxH * ar);
    h = w / ar;
    if (h > maxH) { h = maxH; w = h * ar; }
    // fullscreen mode: real fullscreen uses the whole viewport; CSS fallback letterboxes
    if (st.fullscreen) {
      const fsW = window.innerWidth - 24, fsH = window.innerHeight - 24;
      if (isFs()) { w = Math.min(fsW, fsH * ar) * 0.98; h = w / ar; }
      else { w = Math.min(fsW, fsH * ar); h = w / ar; }
    }
    wrap.style.aspectRatio = 'auto';
    wrap.style.width = Math.round(w) + 'px';
    wrap.style.height = Math.round(h) + 'px';
    wrap.style.margin = '0 auto';
    wrap.classList.toggle('fs', !!st.fullscreen);
    const frame = $id('pvFrame');
    const vid = $id('pvVideo');
    const scale = w / s.w;
    frame.style.width = s.w + 'px';
    frame.style.height = s.h + 'px';
    frame.style.transform = 'scale(' + scale + ')';
    frame.style.transformOrigin = '0 0';
    frame.style.display = st.mode === 'scene' ? 'block' : 'none';
    vid.style.display = st.mode === 'video' ? 'block' : 'none';
    vid.style.width = '100%';
    vid.style.height = '100%';
    $id('pvPlaceholder').style.display = (st.mode === 'scene' && !st.ready) ? 'flex' : 'none';
  }

  /* ---------- timeline ---------- */
  function renderTimeline() {
    const tl = $id('pvSeek');
    tl.max = Math.round(st.dur * 1000);
    tl.disabled = st.dur <= 0;
    // markers: captions (accent) + sfx (warn) + vo starts (blue)
    const marks = $id('pvMarks');
    marks.innerHTML = '';
    if (st.job && st.dur > 0) {
      const addMark = (t, cls, title) => {
        if (t == null || t > st.dur) return;
        const m = document.createElement('div');
        m.className = 'pv-mark ' + cls;
        m.style.left = (t / st.dur * 100) + '%';
        m.title = title || '';
        marks.appendChild(m);
      };
      (st.job.captions || []).forEach((c) => addMark(c.start, 'cap', String(c.text || '').slice(0, 40)));
      ((st.job.audio || {}).sfx || []).forEach((s) => addMark(s.at, 'sfx', 'sfx'));
      ((st.job.audio || {}).vo || []).forEach((v) => addMark(v.start, 'vo', 'vo'));
      ((st.job.audio || {}).bgm || []).forEach((b) => addMark(b.start, 'bgm', 'bgm'));
    }
  }

  function paintUI() {
    const p = st.dur > 0 ? clamp(st.t / st.dur, 0, 1) : 0;
    $id('pvFill').style.width = (p * 100) + '%';
    $id('pvHead').style.left = (p * 100) + '%';
    if (!st.seeking) $id('pvSeek').value = Math.round(st.t * 1000);
    $id('pvTime').textContent = fmt(st.t) + ' / ' + fmt(st.dur);
    $id('pvPlay').textContent = st.playing ? '⏸' : '▶';
    const cap = captionAt(st.t);
    const capEl = $id('pvCaption');
    if (st.capsOn && cap && st.mode === 'scene') {
      capEl.textContent = cap.text;
      capEl.style.display = 'block';
    } else capEl.style.display = 'none';
  }

  function captionAt(t) {
    const caps = (st.job && st.job.captions) || [];
    for (const c of caps) if (t >= c.start && t < c.end) return c;
    return null;
  }

  /* ---------- scene apply (v12.4: sandboxed postMessage bridge) ----------
   * v8 used a direct frame.contentWindow.__RK__.setTime call — same-origin
   * access that died with the sandbox (opaque origin) and was the very hole
   * that let scene JS steal the PAT. Identical coalescing logic, but the ack
   * now arrives as a bridge reply. */
  function applyScene(t) {
    if (!pvBridge) return;
    if (st.applyingScene) {
      st.pendingSceneT = t;
      return;
    }
    st.applyingScene = true;
    let guard = setTimeout(() => {
      st.applyingScene = false;
      if (st.pendingSceneT != null) {
        const next = st.pendingSceneT;
        st.pendingSceneT = null;
        applyScene(next);
      }
    }, 600);
    pvBridge.setTime(t, (ack) => {
      clearTimeout(guard);
      guard = null;
      if (!ack || !ack.ok) { st.applyingScene = false; return; }
      st.applyingScene = false;
      if (st.pendingSceneT != null) {
        const next = st.pendingSceneT;
        st.pendingSceneT = null;
        applyScene(next);
      }
    });
    // safety: if the ack never lands (bridge timeout is 3s) the guard above
    // releases the coalescer so scrubbing never wedges
  }

  /* ---------- audio preview ---------- */
  function primeAudio() {
    st.audio = [];
    if (!st.audioOn || !st.job || !st.job.audio) return;
    const a = st.job.audio;
    const mk = (track, kind) => {
      try {
        const rawSrc = String(track.src || '').trim();
        if (/^(kokoro:|tts(?:-[a-z-]+)?:)/i.test(rawSrc)) {
          const textOnly = rawSrc.replace(/^kokoro:(?:[a-z0-9_+.:@-]+:)?/i, '').replace(/^tts(?:-[a-z-]+)?:/i, '').trim();
          st.audio.push({
            kind, src: rawSrc, syntheticSpeech: textOnly,
            start: Number(track.start || 0), dur: Math.max(0.8, textOnly.split(/\s+/).length / 2.7),
            volume: track.volume == null ? 1 : Number(track.volume),
            el: { paused: true, pause() {}, play: async () => {} }
          });
          return;
        }
        if (/^(sfx|synth|bgm):/i.test(rawSrc)) {
          st.audio.push({
            kind, src: rawSrc, sfxSynth: rawSrc,
            start: kind === 'sfx' ? (track.at || 0) : (track.start || 0),
            at: track.at || 0,
            volume: track.volume == null ? (kind === 'bgm' ? 0.25 : 0.8) : Number(track.volume),
            el: { paused: true, pause() {}, play: async () => {} }
          });
          return;
        }
        const el = new Audio();
        el.preload = 'auto';
        el.src = track.src;
        el.loop = !!(kind === 'bgm' && track.loop !== false);
        const item = {
          kind,
          src: track.src,
          start: kind === 'sfx' ? (track.at || 0) : (track.start || 0),
          at: track.at || 0,
          volume: track.volume == null ? (kind === 'bgm' ? 0.25 : 1) : Number(track.volume),
          fadeIn: Number(track.fadeIn || 0),
          fadeOut: Number(track.fadeOut || 0),
          el
        };
        el.addEventListener('loadedmetadata', () => { item.dur = el.duration || 0; }, { once: true });
        st.audio.push(item);
      } catch (e) { /* bad src */ }
    };
    (a.vo || []).forEach((t) => mk(t, 'vo'));
    (a.bgm || []).forEach((t) => mk(t, 'bgm'));
    (a.sfx || []).forEach((t) => mk(t, 'sfx'));
    // v11 (H13): timeline audio tracks (bgm/vo/audio) were never primed — the
    // preview stayed silent while the render contained audio.
    ((st.job && st.job.timeline && st.job.timeline.tracks) || []).forEach((tr) => {
      if (!tr || !tr.src) return;
      if (tr.type === 'bgm') mk({ src: tr.src, start: tr.start || 0, volume: tr.volume == null ? 0.3 : tr.volume, loop: tr.loop !== false }, 'bgm');
      else if (tr.type === 'vo') mk({ src: tr.src, start: tr.start || 0, volume: tr.volume }, 'vo');
      else if (tr.type === 'audio') mk({ src: tr.src, at: tr.at || tr.start || 0, volume: tr.volume }, 'sfx');
    });
  }

  function trackGain(item, t) {
    let g = item.volume;
    if (item.fadeIn > 0) g *= clamp((t - item.start) / item.fadeIn, 0, 1);
    if (item.fadeOut > 0) g *= clamp((item.start + item.fadeOut + 0.5 - t) / item.fadeOut, 0, 1);
    return clamp(g, 0, 10);
  }

  function syncAudio(t, lastT) {
    if (!st.audioOn) { st.audio.forEach((i) => { try { i.el.pause(); } catch (e) {} }); return; }
    for (const item of st.audio) {
      const el = item.el;
      try {
        if (item.kind === 'bgm') {
          // v11 (H14): synth beds ('bgm:dark') had a no-op stub <audio> element —
          // el.play() did nothing and the Render-tab preview was silent. Fire the
          // synth bed through RKSfx when the playhead crosses its start.
          if (item.sfxSynth && lastT != null && item.start > lastT && item.start <= t && window.RKSfx && st.playing) {
            const bare = String(item.sfxSynth).replace(/^(sfx|synth|bgm):/i, '');
            if (typeof RKSfx.fire === 'function') RKSfx.fire(bare, clamp(item.volume, 0, 1));
          }
          if (t >= item.start) {
            if (el.paused && st.playing && !item.sfxSynth) el.play().catch(() => {});
            el.volume = trackGain(item, t);
            if (item.dur && !el.loop) {
              if (t > item.start + item.dur) { if (!el.paused) el.pause(); continue; }
            }
          } else if (!el.paused) el.pause();
        } else if (item.sfxSynth && lastT != null && item.kind === 'sfx') {
          // v11 (H14): 'sfx:impact' never matched the bare-name switch in RKSfx.play —
          // strip the prefix (fire() does this) so preview SFX actually sound.
          if (item.at > lastT && item.at <= t && window.RKSfx) {
            const bare = String(item.sfxSynth).replace(/^(sfx|synth|bgm):/i, '');
            if (typeof RKSfx.fire === 'function') RKSfx.fire(bare, clamp(item.volume, 0, 1));
            else if (RKSfx.play) RKSfx.play(bare, clamp(item.volume, 0, 1));
          }
        } else if (item.syntheticSpeech) {
          if (lastT != null && item.start > lastT && item.start <= t && window.RK_APIS && RK_APIS.speakPreview) {
            RK_APIS.speakPreview(item.syntheticSpeech);
          }
        } else if (item.kind === 'vo') {
          if (t >= item.start && t <= item.start + (item.dur || 1e9)) {
            if (el.paused && st.playing) { el.currentTime = clamp(t - item.start, 0, item.dur || 1e9); el.play().catch(() => {}); }
            el.volume = trackGain(item, t);
          } else if (!el.paused) el.pause();
        } else { // sfx one-shot: fire when the playhead crosses its timestamp
          if (lastT != null && item.at > lastT && item.at <= t) {
            el.currentTime = 0;
            el.volume = clamp(item.volume, 0, 10);
            el.play().catch(() => {});
          }
        }
      } catch (e) { /* autoplay/CORS quirks — preview only */ }
    }
  }

  function stopAudio() {
    st.audio.forEach((i) => { try { i.el.pause(); } catch (e) {} });
    try { if (window.RK_APIS && RK_APIS.stopSpeak) RK_APIS.stopSpeak(); } catch (e) {}
  }

  /* ---------- clock ---------- */
  function tick(now) {
    const dt = st.lastRAF ? Math.min(0.1, Math.max(0, (now - st.lastRAF) / 1000)) : 0;
    st.lastRAF = now;
    const prevT = st.t;
    if (st.playing && st.ready) {
      st.t = clamp(st.t + dt * st.speed, 0, st.dur);
      if (st.t >= st.dur) { pause(); }
      applyScene(st.t);
      syncAudio(st.t, prevT);
    }
    paintUI();
    requestAnimationFrame(tick);
  }

  function play() {
    if (st.mode === 'video') { $id('pvVideo').play().catch(() => {}); setPlaying(true); return; }
    if (!st.ready) { toastLocal('Load a scene first (paste HTML → ↻ reload)'); return; }
    if (st.t >= st.dur) seek(0);
    setPlaying(true);
    if (!st.audio.length) primeAudio();
    const prevT = st.t;
    syncAudio(st.t, prevT - 0.001);
  }
  function pause() {
    setPlaying(false);
    if (st.mode === 'video') { try { $id('pvVideo').pause(); } catch (e) {} }
    stopAudio();
  }
  function setPlaying(p) { st.playing = p; paintUI(); }
  function toggle() { st.playing ? pause() : play(); }

  function seek(t, fromVideo) {
    st.t = clamp(t, 0, st.dur || 0);
    if (st.mode === 'video' && !fromVideo) { try { $id('pvVideo').currentTime = st.t; } catch (e) {} }
    if (st.mode === 'scene') applyScene(st.t);
    syncAudio(st.t, null);
    paintUI();
  }
  function step(frames) {
    seek(st.t + frames / st.fps);
  }

  /* ---------- scene load ---------- */
  function loadScene(job, keepT) {
    st.job = job;
    st.mode = 'scene';
    const o = (job && job.output) || {};
    // v8: jobs with explicit output.width + output.height preview at that exact canvas
    CUSTOM = (Number(o.width) > 0 && Number(o.height) > 0)
      ? { w: Number(o.width), h: Number(o.height) }
      : null;
    st.aspect = CUSTOM ? 'custom' : (o.aspect || '16:9');
    st.res = (o.resolution) || '1080p';
    st.fps = Number(o.fps || 30);
    const rawDur = job.duration;
    let estDur = Number(rawDur);
    if (!Number.isFinite(estDur) || estDur <= 0) {
      const voSrcs = ((job.audio && job.audio.vo) || []).concat(((job.timeline && job.timeline.tracks) || []).filter((t) => t && t.type === 'vo'));
      const wordsTot = voSrcs.reduce((acc, v) => acc + String((v && v.src) || '').replace(/^kokoro:[^:]*:|^tts(?:-[a-z-]+)?:/i, '').trim().split(/\s+/).filter(Boolean).length, 0);
      const tlEnd = ((job.timeline && job.timeline.tracks) || []).reduce((m, t) => Math.max(m, Number(t && t.end) || 0), 0);
      estDur = Math.max(6, wordsTot > 0 ? Math.ceil(wordsTot / 2.6 + 0.6) : 0, tlEnd);
    }
    st.dur = Math.max(0.5, estDur || 6);
    if (!keepT) st.t = 0;
    st.t = clamp(st.t, 0, st.dur);
    st.ready = false; st.applyingScene = false; st.pendingSceneT = null;
    setPlaying(false);
    stopAudio();
    st.audio = [];

    layoutStage();
    renderTimeline();

    const html = job.html || '';
    const frame = $id('pvFrame');
    $id('pvPlaceholder').style.display = html.trim() ? 'none' : 'flex';
    if (!html.trim()) { st.ready = true; paintUI(); updateMeta(); return; }
    // v12.4: fresh nonce per load — the old bridge dies with the old document
    if (pvBridge) { try { pvBridge.destroy(); } catch (e) {} }
    pvBridge = window.RKBridge ? window.RKBridge.mount(frame, { settleMs: Math.min(Number(job.settleMs ?? 300), 5000) }) : null;
    frame.srcdoc = buildSceneDoc(html, job);
    if (pvBridge) {
      let armed = false;
      pvBridge.ready((info) => {
        if (armed) return;
        armed = true;
        st.ready = true;
        seek(st.t);
        paintUI();
        const errs = (info && info.errors) || [];
        if (errs.length) toastLocal('Scene JS errors (first): ' + errs.slice(0, 2).join(' | ').slice(0, 160));
        updateMeta();
      });
      // bridge fell silent (runtime stripped? catastrophic scene?) — don't wedge the UI
      window.setTimeout(() => {
        if (!armed) {
          armed = true;
          st.ready = true;
          seek(st.t);
          paintUI();
          updateMeta();
        }
      }, Math.min(Number(job.settleMs ?? 300), 5000) + 3500);
    }
    paintUI();
  }

  /* ---------- video mode ---------- */
  function loadVideoSource(src, isBlobUrl) {
    st.mode = 'video';
    st.ready = true;
    setPlaying(false);
    const vid = $id('pvVideo');
    vid.src = src;
    $id('pvPlaceholder').style.display = 'none';
    vid.style.display = 'block';
    $id('pvFrame').style.display = 'none';
    layoutStage();
    vid.onloadedmetadata = () => {
      st.dur = vid.duration || 0;
      st.t = 0;
      const w = vid.videoWidth, h = vid.videoHeight;
      const native = (h > 0 && w > 0) ? (w / h).toFixed(3) : '?';
      $id('pvMeta').innerHTML = '<b>video</b> ' + w + '×' + h + ' · aspect ' + native +
        ' · ' + fmt(st.dur) + ' · ' + (isBlobUrl ? 'local file' : 'URL') +
        ' — scrub the timeline, pick framing with the aspect buttons';
      renderTimeline();
      paintUI();
    };
    vid.ontimeupdate = () => { if (!st.seeking) { st.t = vid.currentTime; paintUI(); } };
    vid.onseeked = () => { st.t = vid.currentTime; paintUI(); };
    vid.onended = () => pause();
    renderTimeline();
    paintUI();
  }

  function setVideoFraming() {
    const vid = $id('pvVideo');
    vid.style.objectFit = st.cover ? 'cover' : 'contain';
  }

  /* ---------- meta line ---------- */
  function updateMeta() {
    const s = spec(st.aspect, st.res);
    const bits = ['<b>scene</b> ' + s.vp.w + '×' + s.vp.h + ' @' + st.res +
      ' → ' + s.w + '×' + s.h, st.fps + ' fps', fmt(st.dur), 'workers: preview is virtual-time'];
    $id('pvMeta').innerHTML = bits.join(' · ');
  }

  /* ---------- public API ---------- */
  function applyCaptionStyle(cs) {
    const el = $id('pvCaption');
    const s = Object.assign({ position: 'bottom', size: 0.046, color: '#ffffff', background: 'rgba(6,8,14,0.78)', family: 'Arial, Helvetica, sans-serif', weight: 800, inset: 0.075 }, cs || {});
    const pos = s.position === 'top' ? ('top:' + (s.inset * 100) + '%;bottom:auto')
      : s.position === 'center' ? ('top:50%;transform:translateY(-50%);bottom:auto')
      : ('bottom:' + (s.inset * 100) + '%');
    el.setAttribute('style',
      'position:absolute;left:6%;right:6%;width:fit-content;max-width:88%;margin:0 auto;' + pos + ';' +
      'box-sizing:border-box;padding:0.24em 0.56em;background:' + s.background + ';color:' + s.color + ';' +
      'font-family:' + s.family + ';font-weight:' + s.weight + ';' +
      'font-size:clamp(14px,' + ((s.size || 0.046) * 85) + 'cqw,32px);text-align:center;border-radius:0.32em;' +
      'line-height:1.24;z-index:2147483647;pointer-events:none;white-space:normal;word-break:normal;overflow-wrap:break-word;text-wrap:balance;' +
      'text-shadow:0 2px 10px rgba(0,0,0,0.85),0 1px 3px rgba(0,0,0,0.95);');
  }

  function applyJob(job) {
    st.job = job;
    applyCaptionStyle(job.captionsStyle);
    if (st.mode === 'video') return;
    loadScene(job, true);
  }

  function updateDuration(d) {
    st.dur = Math.max(0.5, d || 0);
    st.t = clamp(st.t, 0, st.dur);
    renderTimeline();
    paintUI();
    updateMeta();
  }

  function init() {
    // controls
    $id('pvPlay').addEventListener('click', toggle);
    $id('pvPrevFrame').addEventListener('click', () => step(-1));
    $id('pvNextFrame').addEventListener('click', () => step(1));
    $id('pvSeek').addEventListener('input', (e) => {
      st.seeking = true;
      seek(Number(e.target.value) / 1000);
    });
    $id('pvSeek').addEventListener('change', () => { st.seeking = false; });
    $id('pvSpeed').addEventListener('change', (e) => { st.speed = Number(e.target.value) || 1; });
    $id('pvAudio').addEventListener('change', (e) => { st.audioOn = e.target.checked; if (!st.audioOn) stopAudio(); else if (st.playing) primeAudio(); });
    $id('pvCaps').addEventListener('change', (e) => { st.capsOn = e.target.checked; paintUI(); });
    $id('pvReload').addEventListener('click', () => { if (st.job) loadScene(st.job, true); });
    $id('pvCover').addEventListener('click', () => { st.cover = !st.cover; setVideoFraming(); $id('pvCover').textContent = st.cover ? 'cover' : 'fit'; });
    const fsBtn = document.getElementById('pvFullscreen');
    if (fsBtn) fsBtn.addEventListener('click', toggleFullscreen);
    ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach((ev) =>
      document.addEventListener(ev, onFsChange));
    window.addEventListener('resize', () => layoutStage());

    // aspect + res pickers on the preview bar
    document.querySelectorAll('#pvAspects button').forEach((b) => b.addEventListener('click', () => {
      document.querySelectorAll('#pvAspects button').forEach((x) => x.classList.toggle('active', x === b));
      st.aspect = b.dataset.ar;
      const fAspect = $id('fAspect');
      if (fAspect && st.mode === 'scene') { fAspect.value = st.aspect; if (window.RK_FORM_CHANGED) window.RK_FORM_CHANGED('aspect', st.aspect); }
      if (st.mode === 'scene' && st.job) loadScene(Object.assign({}, st.job, { output: Object.assign({}, st.job.output, { aspect: st.aspect }) }), true);
      else layoutStage();
    }));
    $id('pvRes').addEventListener('change', (e) => {
      st.res = e.target.value;
      const fRes = $id('fRes');
      if (fRes && st.mode === 'scene' && st.job) { fRes.value = st.res; if (window.RK_FORM_CHANGED) window.RK_FORM_CHANGED('resolution', st.res); loadScene(Object.assign({}, st.job, { output: Object.assign({}, st.job.output, { resolution: st.res }) }), true); }
    });

    // mode switch
    document.querySelectorAll('.pv-mode-switch button').forEach((b) => b.addEventListener('click', () => {
      document.querySelectorAll('.pv-mode-switch button').forEach((x) => x.classList.toggle('active', x === b));
      if (b.dataset.pvmode === 'video') { st.mode = 'video'; layoutStage(); }
      else { st.mode = 'scene'; loadScene(st.job || { html: '', output: {}, duration: 6 }, true); }
    }));

    // video URL / file loading
    $id('pvLoadVideo').addEventListener('click', () => {
      const url = $id('pvVideoUrl').value.trim();
      if (url) loadVideoSource(url, false);
    });
    $id('pvVideoUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') $id('pvLoadVideo').click(); });
    $id('pvFile').addEventListener('change', (e) => {
      const f = (e.target.files || [])[0];
      if (f) loadVideoSource(URL.createObjectURL(f), true);
    });
    const wrap = $id('pvStageWrap');
    wrap.addEventListener('dragover', (e) => { e.preventDefault(); wrap.classList.add('drag'); });
    wrap.addEventListener('dragleave', () => wrap.classList.remove('drag'));
    wrap.addEventListener('drop', (e) => {
      e.preventDefault();
      wrap.classList.remove('drag');
      const f = (e.dataTransfer.files || [])[0];
      if (f && /^video\//.test(f.type || '')) loadVideoSource(URL.createObjectURL(f), true);
    });

    // caption overlay style from job
    const capEl = $id('pvCaption');

    // keyboard: space play/pause, arrows frame-step (shift = 1s)
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
      if (e.code === 'Space') { e.preventDefault(); toggle(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); step(e.shiftKey ? -st.fps : -1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(e.shiftKey ? st.fps : 1); }
    });

    requestAnimationFrame(tick);
    layoutStage();
  }

  return { init, applyJob, seek, play, pause, toggle, state: st, loadScene, loadVideoSource, updateDuration };
})();
