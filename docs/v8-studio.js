/* RenderKit v8 — docs/v8-studio.js
 * CapCut-class interactive visual canvas editor for the Studio tab:
 *   1. Direct-manipulation Stage Gizmo over #pvFrame2 (click-to-select, drag
 *      with magnetic 50% center snap guides, corner resize, top rotation,
 *      double-click inline text edit)
 *   2. Categorized Graphics, Stickers, Viral Text, Shapes, Transitions & FX Drawer
 *   3. Visual Property + Keyframe (◆) Inspector synced two-way with timeline JSON
 */
(function () {
  'use strict';
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round2 = (v) => Math.round(v * 1000) / 1000;

  window.RK_V8_INSPECTOR = true;

  let activeDrawer = 'stickers';
  let selIndex = -1;
  let gizmoDrag = null;

  function getModel() {
    if (window.RKTimelineEditor && RKTimelineEditor.getModel) {
      const m = RKTimelineEditor.getModel();
      if (m && Array.isArray(m.tracks)) return m;
    }
    const ta = $('#tlJson');
    if (!ta) return null;
    try {
      const m = JSON.parse(ta.value);
      return m && Array.isArray(m.tracks) ? m : null;
    } catch (e) { return null; }
  }

  function commitModel(m, reloadPreview) {
    if (!m) return;
    if (window.RKTimelineEditor && RKTimelineEditor.setModel) {
      RKTimelineEditor.setModel(m, reloadPreview !== false);
    } else {
      const ta = $('#tlJson');
      if (ta) ta.value = JSON.stringify(m, null, 2);
      if (reloadPreview !== false && window.RKStudio && RKStudio.previewCurrent) RKStudio.previewCurrent(true);
    }
    renderInspector();
    requestAnimationFrame(syncGizmo);
  }

  function curTime() {
    return (window.RKStudio && RKStudio.getTime) ? RKStudio.getTime() : 0;
  }

  function curDuration() {
    return (window.RKStudio && RKStudio.getDuration) ? RKStudio.getDuration() : 6;
  }

  /* ---------------- 1. Interactive Canvas Stage Gizmo ---------------- */
  function ensureOverlay() {
    const stage = $('#pvStage2');
    if (!stage) return null;
    let ov = $('#v8StageOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'v8StageOverlay';
      ov.className = 'v8-stage-overlay';
      ov.innerHTML =
        '<div class="v8-snap-v" hidden></div>' +
        '<div class="v8-snap-h" hidden></div>' +
        '<div id="v8Gizmo" class="v8-gizmo" hidden>' +
        '  <div class="v8-g-label" id="v8GLabel"></div>' +
        '  <div class="v8-g-rot" data-h="rot" title="Drag to rotate">↻</div>' +
        '  <div class="v8-g-corner tl" data-h="tl"></div>' +
        '  <div class="v8-g-corner tr" data-h="tr"></div>' +
        '  <div class="v8-g-corner bl" data-h="bl"></div>' +
        '  <div class="v8-g-corner br" data-h="br"></div>' +
        '</div>';
      stage.appendChild(ov);
      bindOverlayEvents(ov);
    }
    return ov;
  }

  /* v12.4: the studio frame is sandboxed (allow-scripts, opaque origin) —
   * contentDocument/contentWindow access is gone. All element geometry now
   * flows through RKStudio's nonce-validated postMessage bridge: rects are
   * fetched (and cached ~150ms), hit-testing runs INSIDE the frame, and live
   * drag nudges apply style mutations via applyStyle commands. */
  function studioBridge() {
    return (window.RKStudio && window.RKStudio.bridge && window.RKStudio.bridge()) || null;
  }
  function frameScale() {
    const f = $('#pvFrame2');
    if (!f) return { sx: 1, sy: 1 };
    const fRect = f.getBoundingClientRect();
    const cssW = parseFloat(f.style.width) || fRect.width || 1;
    const cssH = parseFloat(f.style.height) || fRect.height || 1;
    return { sx: fRect.width / cssW, sy: fRect.height / cssH };
  }

  function bridgeRectForTrack(idx) {
    const b = studioBridge();
    if (!b) return Promise.resolve(null);
    const cached = b.rectsCached(150);
    if (cached) {
      const r = (cached.rects || []).find((x) => Number(x.i) === Number(idx) && !x.hidden);
      return Promise.resolve(r || null);
    }
    return b.rects().then((res) => {
      if (!res || !res.ok || !res.data) return null;
      return (res.data.rects || []).find((x) => Number(x.i) === Number(idx) && !x.hidden) || null;
    }).catch(() => null);
  }

  function hitTestTrack(clientX, clientY) {
    const b = studioBridge();
    const f = $('#pvFrame2');
    if (!b || !f) return Promise.resolve(-1);
    const fRect = f.getBoundingClientRect();
    if (!fRect.width || !fRect.height) return Promise.resolve(-1);
    const { sx, sy } = frameScale();
    const ix = (clientX - fRect.left) / (sx || 1);
    const iy = (clientY - fRect.top) / (sy || 1);
    return b.hitTest(ix, iy).catch(() => -1);
  }

  function trackCoords(tr) {
    const s = tr.style || {};
    const isMedia = tr.type === 'image' || tr.type === 'video';
    return {
      x: Number(isMedia ? (tr.x != null ? tr.x : s.x) : (s.x != null ? s.x : tr.x)) || 0.5,
      y: Number(isMedia ? (tr.y != null ? tr.y : s.y) : (s.y != null ? s.y : tr.y)) || 0.5,
      w: Number(isMedia ? (tr.w != null ? tr.w : s.w) : (s.w != null ? s.w : (tr.type === 'text' ? 0.86 : 0.35))) || 0.4,
      size: Number(s.size != null ? s.size : (tr.type === 'counter' ? 10 : 8)),
      rotate: Number(s.rotate) || 0
    };
  }

  function writeTrackCoords(tr, c) {
    const isMedia = tr.type === 'image' || tr.type === 'video';
    if (isMedia) {
      tr.x = round2(c.x);
      tr.y = round2(c.y);
      if (c.w != null) tr.w = round2(c.w);
      if (c.rotate != null) { tr.style = tr.style || {}; tr.style.rotate = Math.round(c.rotate); }
    } else {
      tr.style = tr.style || {};
      tr.style.x = round2(c.x);
      tr.style.y = round2(c.y);
      if (c.w != null && tr.type !== 'counter') tr.style.w = round2(c.w);
      if (c.size != null && (tr.type === 'text' || tr.type === 'counter')) tr.style.size = Math.round(c.size * 10) / 10;
      if (c.rotate != null) tr.style.rotate = Math.round(c.rotate);
    }
  }

  function syncGizmo() {
    if (gizmoDrag) return;
    const ov = ensureOverlay();
    const g = $('#v8Gizmo');
    if (!ov || !g) return;
    const m = getModel();
    if (!m || selIndex < 0 || !m.tracks[selIndex]) {
      g.hidden = true;
      return;
    }
    const tr = m.tracks[selIndex];
    if (['audio', 'bgm', 'vo'].includes(tr.type)) {
      g.hidden = true;
      return;
    }
    // v12.4: rect comes from the bridge (async, cached 150ms)
    bridgeRectForTrack(selIndex).then((rect) => {
      if (gizmoDrag) return;
      positionGizmo(g, ov, rect, tr, selIndex);
    });
  }

  function positionGizmo(g, ov, rect, tr, idx, rotOverride) {
    const f = $('#pvFrame2');
    const ovRect = ov.getBoundingClientRect();
    if (!rect || rect.hidden || !f || !ovRect.width) {
      g.hidden = true;
      return;
    }
    const fRect = f.getBoundingClientRect();
    const { sx, sy } = frameScale();
    const left = (fRect.left - ovRect.left) + rect.x * sx;
    const top = (fRect.top - ovRect.top) + rect.y * sy;
    const width = Math.max(24, rect.w * sx);
    const height = Math.max(20, rect.h * sy);
    g.hidden = false;
    g.style.left = left + 'px';
    g.style.top = top + 'px';
    g.style.width = width + 'px';
    g.style.height = height + 'px';
    const lbl = $('#v8GLabel');
    const rotVal = rotOverride != null ? Math.round(rotOverride) : Math.round(trackCoords(tr).rotate || 0);
    if (lbl) lbl.textContent = '#' + (idx + 1) + ' ' + (tr.preset || tr.sticker || tr.type) + (rotVal ? (' · ' + rotVal + '°') : '');
  }

  function bindOverlayEvents(ov) {
    ov.addEventListener('pointerdown', (ev) => {
      const m = getModel();
      if (!m) return;
      const handle = ev.target.dataset && ev.target.dataset.h;
      const g = $('#v8Gizmo');
      if (handle && selIndex >= 0 && m.tracks[selIndex]) {
        startDrag(ev, handle, m);
        return;
      }
      if (ev.target.closest && ev.target.closest('#v8Gizmo') && selIndex >= 0 && m.tracks[selIndex]) {
        startDrag(ev, 'move', m);
        return;
      }
      // v12.4: hit-testing runs inside the sandboxed frame — one bridge
      // round-trip (~2-5ms), then everything continues as before
      hitTestTrack(ev.clientX, ev.clientY).then((hit) => {
        if (!getModel()) return; // model switched mid-flight
        selIndex = hit;
        if (window.RKTimelineEditor && RKTimelineEditor.select) RKTimelineEditor.select(hit);
        renderInspector();
        syncGizmo();
        if (hit >= 0) startDrag(ev, 'move', m);
      });
    });

    ov.addEventListener('dblclick', () => {
      const m = getModel();
      if (!m || selIndex < 0 || !m.tracks[selIndex]) return;
      const tr = m.tracks[selIndex];
      if (tr.type === 'text' || tr.type === 'sticker' || tr.type === 'graphic') {
        openInlineTextEditor(ov, m, tr);
      }
    });
  }

  function openInlineTextEditor(ov, m, tr) {
    const prev = ov.querySelector('.v8-inline-edit');
    if (prev) prev.remove();
    const g = $('#v8Gizmo');
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'v8-inline-edit';
    inp.value = tr.text || '';
    const gx = g && !g.hidden ? parseFloat(g.style.left || '40') : 40;
    const gy = g && !g.hidden ? parseFloat(g.style.top || '40') : 40;
    const gw = g && !g.hidden ? Math.max(160, parseFloat(g.style.width || '220')) : 220;
    inp.style.left = Math.max(8, Math.min(ov.clientWidth - gw - 8, gx)) + 'px';
    inp.style.top = Math.max(8, Math.min(ov.clientHeight - 40, gy)) + 'px';
    inp.style.width = Math.min(Math.max(160, gw), Math.max(160, ov.clientWidth - 16)) + 'px';
    let done = false;
    const finish = (apply) => {
      if (done) return;
      done = true;
      if (apply && inp.value !== (tr.text || '')) {
        tr.text = inp.value;
        commitModel(m, true);
      }
      inp.remove();
    };
    inp.addEventListener('pointerdown', (e) => e.stopPropagation());
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
    ov.appendChild(inp);
    inp.focus();
    inp.select();
  }

  /* v12.4: live drag nudge now ships to the sandboxed frame as a bridge
   * applyStyle command (the host applies the exact same style mutations the
   * old same-origin code did). Fire-and-forget — the model commit on pointerup
   * re-renders the authoritative frame. */
  function nudgeLive(tr, next) {
    const b = studioBridge();
    if (!b || selIndex < 0) return;
    const isMedia = tr.type === 'image' || tr.type === 'video';
    b.applyStyle(selIndex, tr.type, {
      x: Number(next.x) || 0.5,
      y: Number(next.y) || 0.5,
      w: Number(next.w != null ? next.w : (isMedia ? 1 : 0.4)) || 0.4,
      h: Number(tr.h != null ? tr.h : (tr.style && tr.style.h != null ? tr.style.h : 1)),
      size: Number(next.size != null ? next.size : (tr.type === 'counter' ? 10 : 8)),
      rotate: Number(next.rotate) || 0
    });
  }

  /* v12.4: throttled gizmo refresh during drags — rects are bridge-fetched
   * now, so we coalesce to ~12Hz instead of hammering postMessage per move */
  let __gizmoRefreshAt = 0;
  function scheduleGizmoRefresh(tr, rotOverride) {
    const now = Date.now();
    if (now - __gizmoRefreshAt < 80) return;
    __gizmoRefreshAt = now;
    const ov = $('#v8StageOverlay');
    const g = $('#v8Gizmo');
    if (!ov || !g || selIndex < 0) return;
    bridgeRectForTrack(selIndex).then((rect) => {
      if (gizmoDrag && rect) positionGizmo(g, ov, rect, tr, selIndex, rotOverride);
    });
  }

  function startDrag(ev, mode, m) {
    const ov = $('#v8StageOverlay');
    const g = $('#v8Gizmo');
    const tr = m.tracks[selIndex];
    if (!ov || !g || !tr) return;
    ev.preventDefault();
    const ovRect = ov.getBoundingClientRect();
    const c0 = trackCoords(tr);
    const gRect = g.getBoundingClientRect();
    const cx0 = gRect.left + gRect.width / 2;
    const cy0 = gRect.top + gRect.height / 2;
    const x0 = ev.clientX, y0 = ev.clientY;
    const snapV = ov.querySelector('.v8-snap-v');
    const snapH = ov.querySelector('.v8-snap-h');
    gizmoDrag = { mode };
    ov.setPointerCapture(ev.pointerId);

    const onMove = (e2) => {
      const dx = (e2.clientX - x0) / Math.max(1, ovRect.width);
      const dy = (e2.clientY - y0) / Math.max(1, ovRect.height);
      const next = Object.assign({}, c0);
      if (mode === 'move') {
        next.x = clamp(c0.x + dx, 0.02, 0.98);
        next.y = clamp(c0.y + dy, 0.02, 0.98);
        if (Math.abs(next.x - 0.5) < 0.018) { next.x = 0.5; if (snapV) snapV.hidden = false; }
        else if (snapV) snapV.hidden = true;
        if (Math.abs(next.y - 0.5) < 0.018) { next.y = 0.5; if (snapH) snapH.hidden = false; }
        else if (snapH) snapH.hidden = true;
        g.style.left = (gRect.left - ovRect.left + (next.x - c0.x) * ovRect.width) + 'px';
        g.style.top = (gRect.top - ovRect.top + (next.y - c0.y) * ovRect.height) + 'px';
      } else if (mode === 'rot') {
        const ang = Math.atan2(e2.clientY - cy0, e2.clientX - cx0) * 180 / Math.PI + 90;
        next.rotate = Math.round(ang);
      } else {
        const sign = (mode === 'tl' || mode === 'bl') ? -1 : 1;
        const delta = dx * sign;
        if (tr.type === 'text' || tr.type === 'counter') {
          next.size = clamp(c0.size + delta * 18, 2, 32);
          if (tr.type === 'text') next.w = clamp(c0.w + delta, 0.15, 0.98);
        } else {
          next.w = clamp(c0.w + delta, 0.06, 1.4);
        }
      }
      writeTrackCoords(tr, next);
      // v12.4: live preview nudge inside the SANDBOXED iframe via the bridge
      // + throttled gizmo box/rotation sync (rects are async now)
      nudgeLive(tr, next);
      scheduleGizmoRefresh(tr, next.rotate);
    };

    const onUp = () => {
      ov.removeEventListener('pointermove', onMove);
      ov.removeEventListener('pointerup', onUp);
      ov.removeEventListener('pointercancel', onUp);
      if (snapV) snapV.hidden = true;
      if (snapH) snapH.hidden = true;
      gizmoDrag = null;
      commitModel(m, true);
    };
    ov.addEventListener('pointermove', onMove);
    ov.addEventListener('pointerup', onUp);
    ov.addEventListener('pointercancel', onUp);
  }

  /* ---------------- 2. CapCut Graphics, Stickers & FX Drawer ---------------- */
  const DRAWER_ITEMS = {
    stickers: [
      { label: '▶ Subscribe', track: () => ({ type: 'sticker', preset: 'subscribe', text: 'SUBSCRIBE', style: { x: 0.5, y: 0.82, w: 0.44 }, enter: { type: 'popIn', dur: 0.35 } }) },
      { label: '👍 Like & Bell', track: () => ({ type: 'sticker', preset: 'like-bell', text: 'LIKE & FOLLOW', style: { x: 0.5, y: 0.82, w: 0.46, accent: '#22d3a7' }, enter: { type: 'bounceUp', dur: 0.35 } }) },
      { label: '🔴 LIVE Badge', track: () => ({ type: 'sticker', preset: 'badge-live', text: 'LIVE', style: { x: 0.18, y: 0.12, w: 0.18 }, enter: { type: 'popIn', dur: 0.25 } }) },
      { label: '▤ Lower-Third', track: () => ({ type: 'sticker', preset: 'lower-third', text: 'YOUR NAME', sub: 'Creator · RenderKit v8', style: { x: 0.35, y: 0.82, w: 0.52, accent: '#22d3a7' }, enter: { type: 'slideL', dur: 0.4 } }) },
      { label: '💬 Callout Card', track: () => ({ type: 'sticker', preset: 'callout', text: 'PRO TIP', sub: 'Drag & resize directly on preview', style: { x: 0.5, y: 0.72, w: 0.48, accent: '#7c5cff' }, enter: { type: 'slideUp', dur: 0.35 } }) },
      { label: '▬ Progress Bar', track: () => ({ type: 'sticker', preset: 'progress-bar', style: { x: 0.5, y: 0.035, w: 0.9, h: 0.014, accent: '#22d3a7' } }) },
      { label: '⬆ Arrow Up', track: () => ({ type: 'sticker', preset: 'arrow-up', style: { x: 0.5, y: 0.62, w: 0.12, accent: '#ffd54a' }, enter: { type: 'bounceUp', dur: 0.35 } }) },
      { label: '↪ Curve Arrow', track: () => ({ type: 'sticker', preset: 'arrow-curve', style: { x: 0.64, y: 0.48, w: 0.16, accent: '#ffd54a' }, enter: { type: 'popIn', dur: 0.3 } }) },
      { label: '✦ Pill Tag', track: () => ({ type: 'sticker', preset: 'pill-tag', text: 'NEW V8', style: { x: 0.5, y: 0.2, w: 0.24, accent: '#22d3a7' }, enter: { type: 'popIn', dur: 0.3 } }) },
      { label: '💥 Star Burst', track: () => ({ type: 'sticker', preset: 'star-burst', text: '10×', style: { x: 0.8, y: 0.24, w: 0.18, accent: '#ffd54a' }, enter: { type: 'spinIn', dur: 0.4 } }) },
      { label: '✓ Check Badge', track: () => ({ type: 'sticker', preset: 'check-badge', style: { x: 0.8, y: 0.24, w: 0.12, accent: '#22d3a7' }, enter: { type: 'popIn', dur: 0.3 } }) },
      { label: '🔥 Flame', track: () => ({ type: 'sticker', preset: 'flame', style: { x: 0.82, y: 0.28, w: 0.14 }, enter: { type: 'popIn', dur: 0.3 } }) },
      { label: '👑 Crown', track: () => ({ type: 'sticker', preset: 'crown', style: { x: 0.5, y: 0.18, w: 0.14 }, enter: { type: 'bounceUp', dur: 0.35 } }) },
      { label: '▢ Glow Frame', track: () => ({ type: 'sticker', preset: 'sparkle-frame', style: { x: 0.5, y: 0.5, w: 0.86, h: 0.82, accent: '#7c5cff' } }) },
      { label: '→ Arrow Right', track: () => ({ type: 'sticker', preset: 'arrow-right', style: { x: 0.7, y: 0.55, w: 0.12, accent: '#ffd54a' }, enter: { type: 'popIn', dur: 0.3 } }) }, // v11 (M29): was missing from the drawer
      { label: '▤ Glass Card', track: () => ({ type: 'sticker', preset: 'glass-card', text: 'GLASS', sub: 'frosted · v11', style: { x: 0.5, y: 0.35, w: 0.5, h: 0.22 } }) },
      { label: '⚡ Emoji', track: () => ({ type: 'sticker', preset: 'emoji', text: '🔥', style: { x: 0.24, y: 0.26, w: 0.14 } }) }
    ],
    text: [
      { label: '⚡ Hormozi Pop', track: () => ({ type: 'text', text: 'THIS CHANGES EVERYTHING', kinetic: 'hormozi', stagger: 0.05, hold: 0.24, style: { size: 9, color: '#ffffff', emphColor: '#ffd54a', stroke: '#000', strokeWidth: 0.4, family: 'Archivo Black', x: 0.5, y: 0.5 } }) },
      { label: '🎤 Karaoke Fill', track: () => ({ type: 'text', text: 'WATCH UNTIL THE VERY END', kinetic: 'karaoke', stagger: 0.05, hold: 0.22, style: { size: 8, color: '#ffffff', emphColor: '#22d3a7', stroke: '#000', strokeWidth: 0.3, family: 'Archivo Black', x: 0.5, y: 0.55 } }) },
      { label: '🔥 Word Pop', track: () => ({ type: 'text', text: 'STOP SCROLLING', kinetic: 'popWords', stagger: 0.08, style: { size: 9.5, color: '#ffffff', family: 'Archivo Black', x: 0.5, y: 0.42 } }) },
      { label: '🎯 Magnates Focus', track: () => ({ type: 'text', text: 'every bubble repeats', kinetic: 'focus', stagger: 0.26, hold: 0.2, style: { size: 7, color: '#ffffff', family: 'Archivo Black', x: 0.5, y: 0.5 } }) },
      { label: '⌨ Typewriter', track: () => ({ type: 'text', text: 'SYSTEM INITIALIZED...', kinetic: 'typewriter', stagger: 0.05, style: { size: 5.5, color: '#22d3a7', bg: 'rgba(5,8,16,0.72)', family: 'JetBrains Mono, monospace', x: 0.5, y: 0.72, caps: false } }) },
      { label: '⚡ Glitch Title', track: () => ({ type: 'text', text: 'BREAK THE MATRIX', kinetic: 'glitchText', stagger: 0.06, style: { size: 8.5, color: '#ffffff', family: 'Archivo Black', x: 0.5, y: 0.45 } }) }
    ],
    shapes: [
      { label: '🔢 Smart Counter', track: () => ({ type: 'counter', from: 0, to: 1000000, prefix: '$', format: 'smart', style: { size: 13, color: '#ffd54a', x: 0.5, y: 0.5 } }) },
      { label: '▬ Dark Scrim', track: () => ({ type: 'shape', shape: 'bar', z: -5, style: { color: 'rgba(5,7,14,0.48)', x: 0.5, y: 0.5, w: 1, h: 1 } }) },
      { label: '💊 Glass Pill', track: () => ({ type: 'shape', shape: 'pill', style: { color: 'rgba(124,92,255,0.28)', border: '0.2rem solid #7c5cff', x: 0.5, y: 0.5, w: 0.45, h: 0.12 } }) },
      { label: '⭕ Neon Ring', track: () => ({ type: 'shape', shape: 'ring', style: { color: '#22d3a7', glow: '#22d3a7', x: 0.5, y: 0.5, w: 0.3 } }) },
      { label: '▁ Accent Underline', track: () => ({ type: 'shape', shape: 'underline', style: { color: '#ffd54a', glow: '#ffd54a', x: 0.5, y: 0.58, w: 0.42, h: 0.014 } }) }
    ],
    transitions: [
      { label: '💨 Whip', tr: 'whip' },
      { label: '⚡ RGB Split', tr: 'rgbSplit' },
      { label: '📺 Glitch', tr: 'glitch' },
      { label: '🔍 Zoom Pulse', tr: 'zoom' },
      { label: '✦ Flash', tr: 'flash' },
      { label: '🖋 Ink Blot', tr: 'ink' },
      { label: '🌫 Cinema Blur', tr: 'blur' },
      { label: '🔥 Burn', tr: 'burn' },
      { label: '⭕ Iris Open', tr: 'circleOpen' },
      { label: '▤ Wipe', tr: 'wipe' }
    ]
  };

  function buildDrawerHtml() {
    return (
      '<div id="v8StudioPanel" class="v8-studio-panel">' +
      '  <div class="v8-drawer-tabs">' +
      '    <button type="button" class="v8-dtab' + (activeDrawer === 'stickers' ? ' active' : '') + '" data-dtab="stickers">Stickers &amp; Overlays</button>' +
      '    <button type="button" class="v8-dtab' + (activeDrawer === 'text' ? ' active' : '') + '" data-dtab="text">Viral Text</button>' +
      '    <button type="button" class="v8-dtab' + (activeDrawer === 'shapes' ? ' active' : '') + '" data-dtab="shapes">Shapes &amp; Counters</button>' +
      '    <button type="button" class="v8-dtab' + (activeDrawer === 'transitions' ? ' active' : '') + '" data-dtab="transitions">Transitions &amp; FX</button>' +
      '  </div>' +
      '  <div id="v8DrawerBody" class="v8-drawer-body"></div>' +
      '  <div id="v8Inspector" class="v8-inspector"></div>' +
      '</div>'
    );
  }

  function renderDrawer() {
    const body = $('#v8DrawerBody');
    if (!body) return;
    $$('.v8-dtab').forEach((b) => b.classList.toggle('active', b.dataset.dtab === activeDrawer));
    if (activeDrawer === 'transitions') {
      const m = getModel() || {};
      const fx = m.fx || {};
      body.innerHTML =
        '<div class="v8-chip-row">' +
        DRAWER_ITEMS.transitions.map((t, i) => '<button type="button" class="btn tiny" data-addtr="' + i + '">+ ' + t.label + '</button>').join('') +
        '</div>' +
        '<div class="v8-chip-row" style="margin-top:6px">' +
        '<span class="hint" style="margin-right:4px">FX:</span>' +
        '<button type="button" class="v4-chip' + (fx.grain ? ' on' : '') + '" data-fx="grain">Film Grain</button>' +
        '<button type="button" class="v4-chip' + (fx.vignette ? ' on' : '') + '" data-fx="vignette">Vignette</button>' +
        '<button type="button" class="v4-chip' + (fx.letterbox ? ' on' : '') + '" data-fx="letterbox">Cinema Letterbox</button>' +
        '<button type="button" class="v4-chip' + (fx.scanlines ? ' on' : '') + '" data-fx="scanlines">Scanlines</button>' +
        '</div>';
      $$('[data-addtr]', body).forEach((b) => b.addEventListener('click', () => {
        const item = DRAWER_ITEMS.transitions[Number(b.dataset.addtr)];
        const mod = getModel() || { background: '#05060a', tracks: [] };
        mod.transitions = mod.transitions || [];
        const at = Math.max(0.2, Math.round(curTime() * 10) / 10);
        mod.transitions.push({ at, type: item.tr, dur: 0.4 });
        commitModel(mod, true);
        if (window.toast) toast('Added ' + item.tr + ' transition @ ' + at + 's', 'ok');
      }));
      $$('[data-fx]', body).forEach((b) => b.addEventListener('click', () => {
        const k = b.dataset.fx;
        const mod = getModel() || { background: '#05060a', tracks: [] };
        mod.fx = mod.fx || {};
        if (k === 'scanlines') mod.fx.scanlines = !mod.fx.scanlines;
        else if (k === 'grain') mod.fx.grain = mod.fx.grain ? 0 : 0.05;
        else if (k === 'vignette') mod.fx.vignette = mod.fx.vignette ? 0 : 0.45;
        else if (k === 'letterbox') mod.fx.letterbox = mod.fx.letterbox ? 0 : 0.08;
        commitModel(mod, true);
        renderDrawer();
      }));
      return;
    }

    const items = DRAWER_ITEMS[activeDrawer] || [];
    body.innerHTML = '<div class="v8-chip-row">' + items.map((it, i) => '<button type="button" class="btn tiny" data-additem="' + i + '">' + it.label + '</button>').join('') + '</div>';
    $$('[data-additem]', body).forEach((b) => b.addEventListener('click', () => {
      const it = items[Number(b.dataset.additem)];
      const mod = getModel() || { background: '#05060a', tracks: [] };
      mod.tracks = mod.tracks || [];
      const tr = it.track();
      const t = Math.round(curTime() * 10) / 10;
      const dur = curDuration();
      tr.start = Math.min(t, Math.max(0, dur - 1));
      tr.end = Math.min(dur, Math.round((tr.start + 3.5) * 10) / 10);
      tr.z = tr.z != null ? tr.z : 25;
      mod.tracks.push(tr);
      selIndex = mod.tracks.length - 1;
      commitModel(mod, true);
      if (window.RKTimelineEditor && RKTimelineEditor.select) RKTimelineEditor.select(selIndex);
      if (window.toast) toast('Added ' + (tr.preset || tr.type) + ' @ ' + tr.start + 's — drag directly on preview!', 'ok');
    }));
  }

  /* ---------------- 3. Property & Keyframe Inspector ---------------- */
  function renderInspector() {
    const host = $('#v8Inspector');
    if (!host) return;
    const m = getModel();
    if (!m || selIndex < 0 || !m.tracks[selIndex]) {
      host.innerHTML = '<div class="v8-insp-empty">Click any element on the preview stage or timeline to drag, resize, rotate, style, or keyframe it.</div>';
      return;
    }
    const tr = m.tracks[selIndex];
    const c = trackCoords(tr);
    const s = tr.style || {};
    const kfs = Array.isArray(tr.keyframes) ? tr.keyframes : [];
    const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

    host.innerHTML =
      '<div class="v8-insp-head">' +
      '  <b>Selected: #' + (selIndex + 1) + ' ' + esc(tr.preset || tr.sticker || tr.type) + '</b>' +
      '  <div class="v8-insp-acts">' +
      '    <button type="button" class="btn tiny" id="v8ActDup" title="Duplicate">⧉ dup</button>' +
      '    <button type="button" class="btn tiny" id="v8ActUp" title="Bring forward">↑ layer</button>' +
      '    <button type="button" class="btn tiny" id="v8ActDown" title="Send back">↓ layer</button>' +
      '    <button type="button" class="btn tiny danger" id="v8ActDel" title="Delete">✕</button>' +
      '  </div>' +
      '</div>' +
      '<div class="v8-insp-grid">' +
      (tr.text != null || tr.type === 'text' || tr.type === 'sticker' || tr.type === 'graphic'
        ? '<label>Text <input id="v8InText" value="' + esc(tr.text || '') + '"></label>' : '') +
      ((tr.type === 'sticker' || tr.type === 'graphic')
        ? '<label>Subtext <input id="v8InSub" value="' + esc(tr.sub || '') + '"></label>' : '') +
      '<label>Start (s) <input id="v8InStart" type="number" step="0.1" min="0" value="' + (Number(tr.start) || 0) + '"></label>' +
      '<label>End (s) <input id="v8InEnd" type="number" step="0.1" min="0.2" value="' + (tr.end === 'end' || tr.end === 'auto' ? 60 : (Number(tr.end != null ? tr.end : 3) || 3)) + '"></label>' + // v11 (H12): resolve string anchors
      (!['audio', 'bgm', 'vo'].includes(tr.type) ? (
        '<label>X (%) <input id="v8InX" type="number" step="1" min="0" max="100" value="' + Math.round(c.x * 100) + '"></label>' +
        '<label>Y (%) <input id="v8InY" type="number" step="1" min="0" max="100" value="' + Math.round(c.y * 100) + '"></label>' +
        ((tr.type === 'text' || tr.type === 'counter')
          ? '<label>Size (vh) <input id="v8InSize" type="number" step="0.5" min="1" max="36" value="' + c.size + '"></label>'
          : '<label>Width (%) <input id="v8InW" type="number" step="1" min="2" max="150" value="' + Math.round(c.w * 100) + '"></label>') +
        '<label>Rotate (°) <input id="v8InRot" type="number" step="1" min="-360" max="360" value="' + Math.round(c.rotate) + '"></label>' +
        '<label>Color <input id="v8InCol" type="color" value="' + esc(/^#[0-9a-f]{6}$/i.test(s.color || '') ? s.color : '#ffffff') + '"></label>' +
        '<label>Accent <input id="v8InAcc" type="color" value="' + esc(/^#[0-9a-f]{6}$/i.test(s.accent || s.emphColor || '') ? (s.accent || s.emphColor) : '#22d3a7') + '"></label>' +
        (tr.type === 'text'
          ? '<label>Kinetic <select id="v8InKin">' + ['hormozi', 'karaoke', 'popWords', 'focus', 'bounce', 'glitchText', 'charSlide', 'typewriter', 'wobble', 'shake', 'fade', 'none'].map((k) => '<option value="' + k + '"' + ((tr.kinetic || 'none') === k ? ' selected' : '') + '>' + k + '</option>').join('') + '</select></label>'
          : '') +
        '<label>Enter <select id="v8InEnter">' + ['fade', 'popIn', 'bounceUp', 'spinIn', 'slideL', 'slideR', 'slideUp', 'slideDown', 'zoomIn', 'none'].map((e) => '<option value="' + e + '"' + (((tr.enter && tr.enter.type) || 'fade') === e ? ' selected' : '') + '>' + e + '</option>').join('') + '</select></label>'
      ) : '') +
      '</div>' +
      (!['audio', 'bgm', 'vo'].includes(tr.type) ? (
        '<div class="v8-kf-bar">' +
        '  <button type="button" class="btn tiny primary" id="v8AddKf">◆ + Keyframe @ ' + (Math.max(0, curTime() - (Number(tr.start) || 0))).toFixed(1) + 's</button>' +
        '  <span class="v8-kf-list">' + (kfs.length ? kfs.map((kf, ki) => '<button type="button" class="v8-kf-pill" data-kf="' + ki + '" title="Click to jump · Shift+click to remove">◆ ' + Number(kf.t).toFixed(1) + 's</button>').join('') : '<span class="hint">no keyframes yet — move playhead, drag element, click ◆</span>') + '</span>' +
        '</div>'
      ) : '');

    // Wire inputs
    const upd = (fn) => { fn(tr); commitModel(m, true); };
    $('#v8ActDel').addEventListener('click', () => { m.tracks.splice(selIndex, 1); selIndex = -1; commitModel(m, true); });
    $('#v8ActDup').addEventListener('click', () => {
      const copy = JSON.parse(JSON.stringify(tr));
      if (copy.style && copy.style.y != null) copy.style.y = clamp(copy.style.y + 0.06, 0.05, 0.95);
      m.tracks.push(copy);
      selIndex = m.tracks.length - 1;
      commitModel(m, true);
    });
    $('#v8ActUp').addEventListener('click', () => upd((t) => { t.z = (Number(t.z) || 0) + 5; }));
    $('#v8ActDown').addEventListener('click', () => upd((t) => { t.z = (Number(t.z) || 0) - 5; }));

    const bind = (id, evName, fn) => { const el = $(id); if (el) el.addEventListener(evName, () => upd(fn)); };
    bind('#v8InText', 'change', (t) => { t.text = $('#v8InText').value; });
    bind('#v8InSub', 'change', (t) => { t.sub = $('#v8InSub').value; });
    bind('#v8InStart', 'change', (t) => { t.start = Math.max(0, Number($('#v8InStart').value) || 0); });
    bind('#v8InEnd', 'change', (t) => { t.end = Math.max((Number(t.start) || 0) + 0.2, Number($('#v8InEnd').value) || 3); });
    bind('#v8InX', 'change', (t) => { writeTrackCoords(t, { x: clamp((Number($('#v8InX').value) || 50) / 100, 0, 1), y: trackCoords(t).y }); });
    bind('#v8InY', 'change', (t) => { writeTrackCoords(t, { x: trackCoords(t).x, y: clamp((Number($('#v8InY').value) || 50) / 100, 0, 1) }); });
    bind('#v8InSize', 'change', (t) => { writeTrackCoords(t, { x: trackCoords(t).x, y: trackCoords(t).y, size: Number($('#v8InSize').value) || 8 }); });
    bind('#v8InW', 'change', (t) => { writeTrackCoords(t, { x: trackCoords(t).x, y: trackCoords(t).y, w: (Number($('#v8InW').value) || 40) / 100 }); });
    bind('#v8InRot', 'change', (t) => { writeTrackCoords(t, { x: trackCoords(t).x, y: trackCoords(t).y, rotate: Number($('#v8InRot').value) || 0 }); });
    bind('#v8InCol', 'change', (t) => { t.style = t.style || {}; t.style.color = $('#v8InCol').value; });
    bind('#v8InAcc', 'change', (t) => { t.style = t.style || {}; t.style.accent = $('#v8InAcc').value; t.style.emphColor = $('#v8InAcc').value; });
    bind('#v8InKin', 'change', (t) => { t.kinetic = $('#v8InKin').value; });
    bind('#v8InEnter', 'change', (t) => { t.enter = { type: $('#v8InEnter').value, dur: 0.35 }; });

    const addKf = $('#v8AddKf');
    if (addKf) addKf.addEventListener('click', () => {
      const localT = Math.max(0, round2(curTime() - (Number(tr.start) || 0)));
      const cc = trackCoords(tr);
      tr.keyframes = Array.isArray(tr.keyframes) ? tr.keyframes : [];
      const existing = tr.keyframes.find((k) => Math.abs(Number(k.t) - localT) < 0.08);
      const kfObj = { t: localT, x: round2(cc.x), y: round2(cc.y), scale: 1, rotate: Math.round(cc.rotate), opacity: Number(s.opacity != null ? s.opacity : 1), ease: 'spring' };
      if (existing) Object.assign(existing, kfObj);
      else tr.keyframes.push(kfObj);
      tr.keyframes.sort((a, b) => a.t - b.t);
      commitModel(m, true);
    });

    $$('.v8-kf-pill', host).forEach((b) => b.addEventListener('click', (ev) => {
      const ki = Number(b.dataset.kf);
      if (ev.shiftKey) {
        tr.keyframes.splice(ki, 1);
        commitModel(m, true);
      } else {
        const kf = tr.keyframes[ki];
        if (kf && window.RKStudio && RKStudio.seek) RKStudio.seek((Number(tr.start) || 0) + Number(kf.t));
      }
    }));
  }

  /* ---------------- mount inside Studio tab ---------------- */
  function mount() {
    const pvCard = $('#tab-studio .preview-card');
    if (!pvCard || $('#v8StudioPanel')) return;
    // Aspect quick switch inside Studio preview header
    const h2 = pvCard.querySelector('h2');
    if (h2) {
      const asp = document.createElement('span');
      asp.className = 'v8-asp-bar';
      asp.innerHTML = ['16:9', '9:16', '1:1', '4:5'].map((a) => '<button type="button" class="btn tiny" data-stasp="' + a + '">' + a + '</button>').join('');
      h2.appendChild(asp);
      $$('[data-stasp]', asp).forEach((b) => b.addEventListener('click', () => {
        if (window.RKStudio && RKStudio.setAspect) RKStudio.setAspect(b.dataset.stasp);
      }));
    }

    const wrap = document.createElement('div');
    wrap.innerHTML = buildDrawerHtml();
    const editorHost = $('#tlEditor');
    if (editorHost && editorHost.parentElement) {
      editorHost.parentElement.insertBefore(wrap.firstElementChild, editorHost);
    }

    $$('.v8-dtab').forEach((b) => b.addEventListener('click', () => {
      activeDrawer = b.dataset.dtab;
      renderDrawer();
    }));

    window.RK_STUDIO_SELECT = function (idx) {
      selIndex = idx;
      renderInspector();
      requestAnimationFrame(syncGizmo);
    };
    window.RK_STUDIO_TIME_CHANGE = function () {
      requestAnimationFrame(syncGizmo);
    };
    window.RK_STUDIO_LAYOUT = function () {
      requestAnimationFrame(syncGizmo);
    };

    ensureOverlay();
    renderDrawer();
    renderInspector();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
