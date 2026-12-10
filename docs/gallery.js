/* RenderKit v6 Gallery — every video the farm made, four ways to browse.
 *
 * VIEWS (toolbar):  Shelves · Thumbs · Carousel · Banner
 *   Shelves  — v5 layout: Vertical / Horizontal / Square / Other shelves
 *   Thumbs   — v6 thumbnail gallery: a horizontal rail for vertical videos +
 *              a vertical rail for horizontal videos + a compact grid
 *   Carousel — v6: one big featured player + filmstrip below (arrows/wrap)
 *   Banner   — v6: single-post hero banner — the newest render, full-bleed
 *
 * Hover-to-preview (v6 fix): hovering any card warms a muted looping video
 * with a visible spinner, retries once on failure, swaps the poster back on
 * leave, and never covers the badges. Tapping on touch opens the lightbox.
 * Lightbox has a REAL fullscreen button (Fullscreen API + webkit fallback).
 */
(function () {
'use strict';

const CFG = Object.assign({ owner: 'coreselfmastery', repo: 'renderkit', branch: 'main', galleryView: 'shelves' }, window.RK_CONFIG || {});
const REPO = CFG.owner + '/' + CFG.repo;
const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com/' + REPO + '/' + CFG.branch;

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

let TOKEN = '';
try {
  const s = JSON.parse(localStorage.getItem('renderkit.settings.v2') || '{}');
  TOKEN = s.token || '';
} catch (e) {}

/* ---------------- helpers ---------------- */
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function fmtDur(s) {
  s = Math.round(Number(s) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? (m + ':' + String(r).padStart(2, '0')) : (r + 's');
}
function fmtDate(iso) {
  try { return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
  catch (e) { return String(iso).slice(0, 10); }
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function toast(msg, kind) {
  let host = $('#galToast');
  if (!host) {
    host = document.createElement('div');
    host.id = 'galToast';
    document.body.appendChild(host);
  }
  host.textContent = msg;
  host.className = 'show ' + (kind || 'ok');
  clearTimeout(host.__t);
  host.__t = setTimeout(() => { host.className = ''; }, 2600);
}

/* ---------------- data load ---------------- */
async function api(path) {
  const headers = { 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (TOKEN) headers['Authorization'] = 'Bearer ' + TOKEN;
  const res = await fetch(API + path, { headers });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function loadReleases() {
  const all = [];
  for (let page = 1; page <= 3; page++) {
    const d = await api('/repos/' + REPO + '/releases?per_page=100&page=' + page);
    if (!Array.isArray(d) || !d.length) break;
    all.push(...d);
    if (d.length < 100) break;
  }
  return all.filter((r) => /^rk-/i.test(r.tag_name || '') && !(r.draft || r.prerelease));
}

async function enrichFromDone(rel) {
  const id = rel.tag_name.replace(/^rk-/i, '');
  try {
    const res = await fetch(RAW + '/done/' + encodeURIComponent(id) + '.json', { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
}

function videoOf(rel) {
  const a = (rel.assets || []).find((x) => /\.(mp4|webm|mov)$/i.test(x.name) && !/-loop\./i.test(x.name));
  return a || null;
}
function posterOf(rel) {
  const jpgs = (rel.assets || []).filter((x) => /\.(jpg|jpeg|png)$/i.test(x.name));
  if (!jpgs.length) return null;
  const poster = jpgs.find((x) => /poster/i.test(x.name));
  return poster || jpgs.sort((a, b) => b.size - a.size)[0];
}
function thumbsOf(rel) {
  return (rel.assets || []).filter((x) => /\.(jpg|jpeg|png)$/i.test(x.name) && !/poster|contact-sheet/i.test(x.name)).slice(0, 4);
}

/* ---------------- state ---------------- */
let VIDEOS = [];      // {id,title,rel,video,poster,thumbs,aspect,duration,bytes,date,notes}
let FILTER = 'all';
let QUERY = '';
let SORT = 'new';
let VIEW = (window.RK_CONFIG || {}).galleryView || 'shelves';
let LB_INDEX = -1;
let CAR_INDEX = 0;
let CAR_TIMER = null;

function classify(v) {
  const a = (v.aspect || '').replace(/\s/g, '');
  if (a === '9:16') return '9:16';
  if (a === '16:9') return '16:9';
  if (a === '1:1') return '1:1';
  if (a) return a;
  const t = (v.title + ' ' + (v.notes || '')).toLowerCase();
  if (/reel|vertical|shorts|tiktok|9:16/.test(t)) return '9:16';
  if (/horizontal|youtube|16:9/.test(t)) return '16:9';
  return 'unknown';
}

/* ---------------- filtered list ---------------- */
const SHELF_DEFS = [
  { key: '9:16', title: 'Vertical Reels · 9:16', icon: '▮', desc: 'TikTok / Reels / Shorts — vertical renders' },
  { key: '16:9', title: 'Horizontal · 16:9', icon: '▭', desc: 'YouTube / landscape renders' },
  { key: '1:1', title: 'Square · 1:1', icon: '◻', desc: 'Feed squares' },
  { key: 'other', title: 'Other ratios', icon: '⊞', desc: '4:5, 21:9, custom canvases' }
];

function filtered() {
  let list = VIDEOS.filter((v) => v.video);
  if (FILTER === 'all') { /* everything */ }
  else if (FILTER === 'other') list = list.filter((v) => !['9:16', '16:9', '1:1'].includes(v.cls));
  else list = list.filter((v) => v.cls === FILTER);
  if (QUERY) {
    const q = QUERY.toLowerCase();
    list = list.filter((v) => (v.title + ' ' + v.id + ' ' + (v.notes || '')).toLowerCase().includes(q));
  }
  const sorters = {
    new: (a, b) => b.date - a.date,
    old: (a, b) => a.date - b.date,
    big: (a, b) => b.bytes - a.bytes,
    long: (a, b) => (b.duration || 0) - (a.duration || 0)
  };
  return list.sort(sorters[SORT] || sorters.new);
}

/* ---------------- card html (all views) ---------------- */
function cardHtml(v, idx) {
  const badge = v.cls === '9:16' ? '9:16 vertical' : v.cls === '16:9' ? '16:9' : v.cls === '1:1' ? '1:1' : (v.aspect || '—');
  const dur = v.duration ? fmtDur(v.duration) : '';
  return (
    '<article class="vcard" data-i="' + idx + '" data-cls="' + esc(v.cls) + '">' +
    '<div class="vcard-thumb" data-play="' + idx + '">' +
    (v.poster
      ? '<img src="' + esc(v.poster) + '" alt="' + esc(v.title) + '" loading="lazy">'
      : '<video src="' + esc(v.video) + '" preload="metadata" muted playsinline></video>') +
    '<span class="vcard-badge">' + esc(badge) + '</span>' +
    (dur ? '<span class="vcard-dur">' + esc(dur) + '</span>' : '') +
    '<div class="vcard-hover"><span>▶ play</span></div>' +
    '<div class="vcard-spin" hidden></div>' +
    '</div>' +
    '<div class="vcard-body">' +
    '<div class="vcard-title" title="' + esc(v.title) + '">' + esc(v.title) + '</div>' +
    '<div class="vcard-meta">' +
    '<span>' + fmtDate(v.dateIso) + '</span>' +
    (v.bytes ? '<span>· ' + fmtBytes(v.bytes) + '</span>' : '') +
    (v.aspect ? '<span>· ' + esc(v.aspect) + (v.fps ? ' ' + v.fps + 'fps' : '') + '</span>' : '') +
    '</div>' +
    '<div class="vcard-actions">' +
    '<button class="mini primary" data-play="' + idx + '">▶ Play</button>' +
    '<a class="mini" href="' + esc(v.video) + '" download>⬇ Download</a>' +
    '</div>' +
    '</div>' +
    '</article>'
  );
}

/* ---------------- render dispatcher ---------------- */
function render() {
  const shelves = $('#galShelves');
  const list = filtered();
  const status = $('#galStatus');
  if (!VIDEOS.length) {
    status.textContent = 'no releases found yet — render something in the Studio and it lands here automatically';
    status.className = 'gal-status muted';
    shelves.innerHTML = '';
    updateStats([]);
    return;
  }
  status.textContent = list.length ? ('' + list.length + ' video' + (list.length === 1 ? '' : 's') + (QUERY || FILTER !== 'all' ? ' in view · ' + VIDEOS.length + ' total' : '')) : 'nothing matches this filter';
  status.className = 'gal-status' + (list.length ? ' muted' : '');

  let html = '';
  if (VIEW === 'banner') html = bannerHtml(list);
  else if (VIEW === 'carousel') html = carouselHtml(list);
  else if (VIEW === 'thumbs') html = thumbsViewHtml(list);
  else html = shelvesHtml(list);

  shelves.innerHTML = html || '<div class="gal-status">nothing here</div>';
  $$('[data-play]').forEach((el) => el.addEventListener('click', (e) => {
    e.stopPropagation();
    openLb(Number(el.dataset.play));
  }));
  bindHoverPreview();
  bindCarousel();
  const bFull = $('#bannerFull');
  if (bFull) bFull.addEventListener('click', () => goFullscreen($('#bannerVideo')));
  updateStats(list);
}

/* ---------------- stats ---------------- */
function updateStats(list) {
  const all = list.length ? list : VIDEOS;
  const dur = all.reduce((a, v) => a + (Number(v.duration) || 0), 0);
  const bytes = all.reduce((a, v) => a + (Number(v.bytes) || 0), 0);
  $('#statCount').textContent = all.length;
  $('#statDur').textContent = dur >= 3600 ? (dur / 3600).toFixed(1) + ' h' : Math.round(dur / 60) + ' min';
  $('#statSize').textContent = fmtBytes(bytes);
}

/* ---------------- view: shelves (v5 layout) ---------------- */
function shelvesHtml(list) {
  let html = '';
  if (FILTER === 'all' && !QUERY) {
    for (const def of SHELF_DEFS) {
      const inShelf = (def.key === 'other')
        ? list.filter((v) => !['9:16', '16:9', '1:1', 'unknown'].includes(v.cls))
        : list.filter((v) => v.cls === def.key);
      if (!inShelf.length) continue;
      html += shelfHtml(def, inShelf);
    }
    const unknowns = list.filter((v) => v.cls === 'unknown');
    if (unknowns.length) {
      html += shelfHtml({ key: 'unknown', title: 'Unsorted renders', icon: '?', desc: 'aspect metadata missing (older jobs)' }, unknowns);
    }
  } else {
    html += shelfHtml({ key: 'view', title: 'Gallery view', icon: '▤', desc: QUERY ? 'matching “' + esc(QUERY) + '”' : 'filtered' }, list);
  }
  return html;
}
function shelfHtml(def, items) {
  const cards = items.map((v) => cardHtml(v, VIDEOS.indexOf(v))).join('');
  return (
    '<section class="shelf" data-key="' + esc(def.key) + '">' +
    '<div class="shelf-head">' +
    '<h2><span class="shelf-ic">' + def.icon + '</span> ' + esc(def.title) + '</h2>' +
    '<span class="shelf-count">' + items.length + ' video' + (items.length === 1 ? '' : 's') + '</span>' +
    '<span class="shelf-desc">' + esc(def.desc) + '</span>' +
    '</div>' +
    '<div class="shelf-grid">' + cards + '</div>' +
    '</section>'
  );
}

/* ---------------- view: thumbs (v6 thumbnail gallery) ---------------- */
function thumbsViewHtml(list) {
  const verts = list.filter((v) => v.cls === '9:16');
  const horiz = list.filter((v) => v.cls === '16:9' || v.cls === 'other' || v.cls === 'unknown');
  let html = '';

  html += railHtml('Vertical wall — 9:16 thumbnails', verts, 'thumb-v');
  html += railHtml('Horizontal wall — 16:9 + landscape thumbnails', horiz, 'thumb-h');

  html += '<section class="shelf"><div class="shelf-head"><h2><span class="shelf-ic">▦</span> Thumbnail grid — every render</h2>' +
    '<span class="shelf-count">' + list.length + ' video' + (list.length === 1 ? '' : 's') + '</span>' +
    '<span class="shelf-desc">compact thumbnail view — hover to preview</span></div>' +
    '<div class="tgrid">' + list.map((v) => thumbCardHtml(v)).join('') + '</div></section>';
  return html;
}
function railHtml(title, items, extra) {
  if (!items.length) return '';
  return (
    '<section class="rail ' + (extra || '') + '">' +
    '<div class="shelf-head"><h2><span class="shelf-ic">▤</span> ' + esc(title) + '</h2>' +
    '<span class="shelf-count">' + items.length + '</span>' +
    '<span class="rail-hint">scroll sideways →</span></div>' +
    '<div class="rail-track">' + items.map((v) => railCardHtml(v)).join('') + '</div>' +
    '</section>'
  );
}
function railCardHtml(v) {
  const idx = VIDEOS.indexOf(v);
  const dur = v.duration ? fmtDur(v.duration) : '';
  return (
    '<article class="rcard" data-cls="' + esc(v.cls) + '">' +
    '<div class="vcard-thumb" data-play="' + idx + '">' +
    (v.poster ? '<img src="' + esc(v.poster) + '" loading="lazy" alt="">' : '<video src="' + esc(v.video) + '" preload="metadata" muted playsinline></video>') +
    '<span class="vcard-badge">' + esc(v.cls || v.aspect || '') + '</span>' +
    (dur ? '<span class="vcard-dur">' + esc(dur) + '</span>' : '') +
    '<div class="vcard-hover"><span>▶</span></div>' +
    '<div class="vcard-spin" hidden></div>' +
    '</div>' +
    '<div class="rcard-title" title="' + esc(v.title) + '">' + esc(v.title) + '</div>' +
    '</article>'
  );
}
function thumbCardHtml(v) {
  const idx = VIDEOS.indexOf(v);
  const img = (v.thumbs && v.thumbs[0]) || v.poster;
  return (
    '<article class="tcard" data-cls="' + esc(v.cls) + '">' +
    '<div class="vcard-thumb" data-play="' + idx + '">' +
    (img ? '<img src="' + esc(img) + '" loading="lazy" alt="">' : '<video src="' + esc(v.video) + '" preload="metadata" muted playsinline></video>') +
    '<div class="vcard-hover"><span>▶</span></div>' +
    '<div class="vcard-spin" hidden></div>' +
    '</div>' +
    '<div class="tcard-name" title="' + esc(v.title) + '">' + esc(v.title) + '</div>' +
    '<div class="tcard-meta">' + fmtDate(v.dateIso) + (v.duration ? ' · ' + fmtDur(v.duration) : '') + '</div>' +
    '</article>'
  );
}

/* ---------------- view: carousel (v6) ---------------- */
function carouselHtml(list) {
  if (!list.length) return '';
  const v = list[Math.min(CAR_INDEX, list.length - 1)];
  const idx = VIDEOS.indexOf(v);
  const dur = v.duration ? fmtDur(v.duration) : '';
  return (
    '<section class="carousel">' +
    '<div class="car-stage">' +
    '<video id="carVideo" src="' + esc(v.video) + '"' + (v.poster ? ' poster="' + esc(v.poster) + '"' : '') + ' controls playsinline preload="metadata"></video>' +
    '<button class="car-nav prev" id="carPrev" title="previous">‹</button>' +
    '<button class="car-nav next" id="carNext" title="next">›</button>' +
    '<button class="car-full" id="carFull" title="fullscreen">⤢</button>' +
    '</div>' +
    '<div class="car-info">' +
    '<h2 class="car-title">' + esc(v.title) + '</h2>' +
    '<div class="car-meta">' +
    '<span>' + esc(v.aspect || v.cls) + (v.fps ? ' · ' + v.fps + 'fps' : '') + '</span>' +
    (dur ? '<span>· ' + dur + '</span>' : '') +
    '<span>· ' + fmtBytes(v.bytes) + '</span>' +
    '<span>· ' + esc(fmtDate(v.dateIso)) + '</span>' +
    '<span class="mono">· ' + esc(v.id) + '</span></div>' +
    '<div class="car-actions">' +
    '<a class="lb-btn primary" href="' + esc(v.video) + '" download>⬇ Download MP4</a>' +
    '<button class="lb-btn" data-play="' + idx + '">⛶ open in lightbox</button>' +
    '<a class="lb-btn" href="' + esc(v.rel.html_url) + '" target="_blank" rel="noopener">release ↗</a>' +
    '</div></div>' +
    '<div class="car-strip">' + list.map((w, i) =>
      '<button class="car-thumb' + (i === Math.min(CAR_INDEX, list.length - 1) ? ' sel' : '') + '" data-car="' + i + '"' +
      '><img src="' + esc(w.poster || w.video) + '" alt="" loading="lazy"><span class="car-idx">' + (i + 1) + '</span></button>').join('') + '</div>' +
    '</section>'
  );
}
function bindCarousel() {
  const list = filtered();
  const next = $('#carNext');
  if (!next) return;
  next.addEventListener('click', () => { CAR_INDEX = (CAR_INDEX + 1) % list.length; render(); });
  $('#carPrev').addEventListener('click', () => { CAR_INDEX = (CAR_INDEX - 1 + list.length) % list.length; render(); });
  $('#carFull').addEventListener('click', () => {
    const stage = $('#carVideo');
    goFullscreen(stage);
  });
  $$('.car-thumb').forEach((b) => b.addEventListener('click', () => { CAR_INDEX = Number(b.dataset.car); render(); }));
  // autoplay muted preview in the carousel
  const v = $('#carVideo');
  if (v) { v.muted = false; }
  // v6r: auto-rotate every 7s — paused while the visitor watches, hovers or the tab is hidden
  clearInterval(CAR_TIMER);
  CAR_TIMER = setInterval(() => {
    if (VIEW !== 'carousel' || document.hidden) return;
    const vid = document.getElementById('carVideo');
    if (vid && !vid.paused && !vid.ended) return;
    const stage = document.querySelector('.car-stage');
    if (stage && stage.matches(':hover')) return;
    const l = filtered();
    if (!l.length) return;
    CAR_INDEX = (CAR_INDEX + 1) % l.length;
    render();
  }, 7000);
  // v6r: touch swipe on the carousel stage
  const st = document.querySelector('.car-stage');
  if (st) {
    let tx0 = 0, ty0 = 0;
    st.addEventListener('touchstart', (e) => { tx0 = e.touches[0].clientX; ty0 = e.touches[0].clientY; }, { passive: true });
    st.addEventListener('touchend', (e) => {
      const dx = e.changedTouches[0].clientX - tx0, dy = e.changedTouches[0].clientY - ty0;
      const l = filtered();
      if (!l.length) return;
      if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy)) {
        CAR_INDEX = (CAR_INDEX + (dx < 0 ? 1 : -1) + l.length) % l.length;
        render();
      }
    }, { passive: true });
  }
}

/* ---------------- view: banner (v6 single-post hero) ---------------- */
function bannerHtml(list) {
  if (!list.length) return '';
  const v = list[0]; // newest
  const idx = VIDEOS.indexOf(v);
  const dur = v.duration ? fmtDur(v.duration) : '';
  return (
    '<section class="banner">' +
    '<div class="banner-stage">' +
    '<video id="bannerVideo" src="' + esc(v.video) + '"' + (v.poster ? ' poster="' + esc(v.poster) + '"' : '') + ' controls playsinline preload="metadata"></video>' +
    '<button class="car-full" id="bannerFull" title="fullscreen">⤢</button>' +
    '</div>' +
    '<div class="banner-side">' +
    '<div class="banner-kicker">LATEST RELEASE</div>' +
    '<h1 class="banner-title">' + esc(v.title) + '</h1>' +
    '<div class="car-meta">' +
    '<span>' + esc(v.aspect || v.cls) + (v.fps ? ' · ' + v.fps + 'fps' : '') + '</span>' +
    (dur ? '<span>· ' + dur + '</span>' : '') +
    '<span>· ' + fmtBytes(v.bytes) + '</span>' +
    '<span>· ' + esc(fmtDate(v.dateIso)) + '</span></div>' +
    '<p class="banner-notes">' + esc((v.notes || 'Rendered by the RenderKit farm — deterministic, zero-setup, public download URL forever.').slice(0, 200)) + '</p>' +
    '<div class="car-actions">' +
    '<a class="lb-btn primary" href="' + esc(v.video) + '" download>⬇ Download MP4</a>' +
    '<button class="lb-btn" data-play="' + idx + '">⛶ open in lightbox</button>' +
    '<a class="lb-btn" href="' + esc(v.rel.html_url) + '" target="_blank" rel="noopener">release ↗</a>' +
    '</div></div>' +
    '<div class="banner-strip">' + list.slice(0, 14).map((w, i) =>
      '<button class="car-thumb' + (i === 0 ? ' sel' : '') + '" data-play="' + VIDEOS.indexOf(w) + '"' +
      '><img src="' + esc(w.poster || w.video) + '" alt="" loading="lazy"></button>').join('') + '</div>' +
    '</section>'
  );
}

/* ---------------- hover preview (v6 fixed) ---------------- */
function bindHoverPreview() {
  if (!(window.RK_CONFIG || {}).galleryHoverPlay) return;
  $$('.vcard-thumb').forEach((thumb) => {
    const idx = Number(thumb.dataset.play);
    const v = VIDEOS[idx];
    if (!v || !v.video) return;
    let hv = null;
    let poster = null;
    const spin = thumb.querySelector('.vcard-spin');
    const showSpin = (on) => { if (spin) spin.hidden = !on; };

    const warm = () => {
      if (hv) return hv;
      poster = thumb.querySelector('img');
      hv = document.createElement('video');
      hv.src = v.video;
      hv.muted = true;
      hv.loop = true;
      hv.playsInline = true;
      hv.preload = 'auto';            // v6 fix: start buffering the moment of first hover
      hv.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:1;');
      hv.addEventListener('playing', () => showSpin(false));
      hv.addEventListener('waiting', () => showSpin(true));
      hv.addEventListener('error', () => { showSpin(false); if (poster) poster.style.display = ''; hv.style.display = 'none'; });
      thumb.insertBefore(hv, poster || thumb.firstChild);
      return hv;
    };
    thumb.addEventListener('mouseenter', () => {
      const vid = warm();
      showSpin(true);
      vid.style.display = '';
      if (poster) poster.style.display = 'none';
      try { vid.currentTime = 0; } catch (e) {}
      vid.play().catch(() => {
        // v6 fix: one retry with a 700ms delay (first-hover buffering hiccup)
        setTimeout(() => { if (!thumb.matches(':hover')) return; vid.play().catch(() => showSpin(false)); }, 700);
      });
    });
    thumb.addEventListener('mouseleave', () => {
      if (!hv) return;
      showSpin(false);
      hv.pause();
      if (poster) poster.style.display = '';
      hv.style.display = 'none';
    });
    // touch: tapping the thumb opens the lightbox (click handler already bound)
  });
}

/* ---------------- fullscreen helper ---------------- */
function goFullscreen(el) {
  if (!el) return;
  const req = el.requestFullscreen || el.webkitRequestFullscreen || el.webkitRequestFullScreen || el.mozRequestFullScreen || el.msRequestFullscreen;
  if (req) {
    try { req.call(el); return; } catch (e) {}
  }
  toast('Fullscreen not supported here', 'err');
}
function exitFullscreen() {
  const fns = [document.exitFullscreen, document.webkitExitFullscreen, document.webkitCancelFullScreen, document.mozCancelFullScreen, document.msExitFullscreen];
  for (const f of fns) { try { f && f.call(document); return; } catch (e) {} }
}
function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
}

/* ---------------- lightbox ---------------- */
function openLb(i) {
  if (i < 0 || i >= VIDEOS.length) return;
  LB_INDEX = i;
  const v = VIDEOS[i];
  $('#lbTitle').textContent = v.title;
  const vid = $('#lbVideo');
  vid.src = v.video;
  if (v.poster) vid.setAttribute('poster', v.poster); else vid.removeAttribute('poster');
  vid.play().catch(() => {});
  $('#lbMeta').innerHTML =
    '<span>' + esc(v.aspect || '?') + (v.fps ? ' · ' + v.fps + 'fps' : '') + '</span>' +
    (v.duration ? '<span>· ' + fmtDur(v.duration) + '</span>' : '') +
    '<span>· ' + fmtBytes(v.bytes) + '</span>' +
    '<span>· ' + esc(fmtDate(v.dateIso)) + '</span>' +
    '<span class="mono lb-id">· ' + esc(v.id) + '</span>';
  $('#lbDownload').href = v.video;
  $('#lbDownload').setAttribute('download', (v.title.replace(/[^\w-]+/g, '_').slice(0, 50) || v.id) + (v.video.match(/\.\w+$/) || ['.mp4'])[0]);
  $('#lbRelease').href = v.rel.html_url;
  const extras = (v.rel.assets || []).filter((a) => a.name !== (v.video && v.video.split('/').pop()));
  const all = $('#lbReplay');
  if (extras.length) {
    all.style.display = '';
    all.href = v.rel.html_url;
    all.textContent = '⬇ all ' + ((v.rel.assets || []).length) + ' files';
  } else { all.style.display = 'none'; }
  const list = filtered();
  $('#lbPrev').style.display = list.length > 1 ? '' : 'none';
  $('#lbNext').style.display = list.length > 1 ? '' : 'none';
  $('#lb').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeLb() {
  const vid = $('#lbVideo');
  if (isFullscreen()) exitFullscreen();
  vid.pause();
  vid.removeAttribute('src');
  vid.load();
  $('#lb').hidden = true;
  document.body.style.overflow = '';
  LB_INDEX = -1;
}
function stepLb(dir) {
  const list = filtered();
  if (!list.length || LB_INDEX < 0) return;
  let pos = list.findIndex((v) => v === VIDEOS[LB_INDEX]);
  if (pos < 0) pos = 0;
  const next = list[(pos + dir + list.length) % list.length];
  openLb(VIDEOS.indexOf(next));
}
$('#lbClose').addEventListener('click', closeLb);
$('#lbBack').addEventListener('click', closeLb);
$('#lbPrev').addEventListener('click', () => stepLb(-1));
$('#lbNext').addEventListener('click', () => stepLb(1));
$('#lbFull').addEventListener('click', () => {
  const stage = $('#lbStage');
  if (isFullscreen()) exitFullscreen(); else goFullscreen(stage);
});
document.addEventListener('fullscreenchange', () => { /* button text refresh */ const b = $('#lbFull'); if (b) b.textContent = isFullscreen() ? '⤡ exit full' : '⤢ full'; });
$('#lbCopyUrl').addEventListener('click', async () => {
  const v = VIDEOS[LB_INDEX];
  if (!v) return;
  try { await navigator.clipboard.writeText(v.video); toast('Direct URL copied — paste it anywhere'); }
  catch (e) { toast('Clipboard blocked — copy from the address bar', 'err'); }
});
document.addEventListener('keydown', (e) => {
  if ($('#lb').hidden) {
    if (e.key === '/' && document.activeElement !== $('#galSearch')) { e.preventDefault(); $('#galSearch').focus(); }
    if (VIEW === 'carousel' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      const l = filtered();
      if (!l.length) return;
      CAR_INDEX = (CAR_INDEX + (e.key === 'ArrowRight' ? 1 : -1) + l.length) % l.length;
      render();
    }
    return;
  }
  if (e.key === 'Escape') { if (isFullscreen()) exitFullscreen(); else closeLb(); }
  if (e.key === 'ArrowRight') stepLb(1);
  if (e.key === 'ArrowLeft') stepLb(-1);
  if (e.key === ' ') { e.preventDefault(); const v = $('#lbVideo'); v.paused ? v.play() : v.pause(); }
});

/* ---------------- controls ---------------- */
$('#galTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  FILTER = b.dataset.f;
  $$('#galTabs button').forEach((x) => x.classList.toggle('active', x === b));
  render();
});
$('#galViews').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  VIEW = b.dataset.view;
  $$('#galViews button').forEach((x) => x.classList.toggle('active', x === b));
  render();
});
$('#galSort').addEventListener('change', (e) => { SORT = e.target.value; render(); });
$('#galRefresh').addEventListener('click', () => loadAll(true));
let qT = null;
$('#galSearch').addEventListener('input', (e) => {
  clearTimeout(qT);
  qT = setTimeout(() => { QUERY = e.target.value.trim(); render(); }, 180);
});

function parseDurLike(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const clock = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (clock) {
    const a = +clock[1], b = +clock[2], c = clock[3] != null ? +clock[3] : null;
    return c != null ? a * 3600 + b * 60 + c : a * 60 + b;
  }
  const m = /(\d+(?:\.\d+)?)\s*(m|min|s|sec|h|hr)/i.exec(s);
  if (m) { const n = +m[1], u = m[2].toLowerCase(); return n * (u[0] === 'h' ? 3600 : u[0] === 'm' ? 60 : 1); }
  return 0;
}

/* ---------------- boot ---------------- */
async function loadAll(refresh) {
  const status = $('#galStatus');
  status.className = 'gal-status';
  status.textContent = 'loading releases…';
  try {
    const rels = await loadReleases();
    VIDEOS = rels.map((rel) => {
      const video = videoOf(rel);
      const id = rel.tag_name.replace(/^rk-/i, '');
      const th = thumbsOf(rel).map((t) => t.browser_download_url);
      return {
        id,
        rel,
        thumbs: th,
        video: video ? video.browser_download_url : null,
        bytes: video ? video.size : 0,
        poster: posterOf(rel) ? posterOf(rel).browser_download_url : null,
        title: String(rel.name || id).replace(/^renderkit\s*·\s*/i, ''),
        notes: '',
        aspect: '', duration: 0, fps: '',
        dateIso: rel.published_at || rel.created_at,
        date: new Date(rel.published_at || rel.created_at || 0).getTime() || 0,
        cls: 'unknown'
      };
    });
    status.textContent = 'loading metadata…';
    const batch = 8;
    for (let i = 0; i < VIDEOS.length; i += batch) {
      await Promise.all(VIDEOS.slice(i, i + batch).map(async (v) => {
        const meta = await enrichFromDone(v.rel);
        if (!meta) return;
        const o = meta.output || {};
        v.aspect = o.aspect || (o.width && o.height ? (o.width > o.height ? '16:9' : o.width < o.height ? '9:16' : '1:1') : '');
        v.duration = Number(o.durationSeconds) || parseDurLike(meta.duration) || 0;
        v.fps = o.fps ? String(o.fps) : '';
        v.notes = meta.notes || meta.jobTitle || '';
      }));
    }
    VIDEOS.forEach((v) => { v.cls = classify(v); });
    render();
    toast(refresh ? 'Gallery refreshed — ' + VIDEOS.length + ' videos' : VIDEOS.length + ' videos loaded');
  } catch (e) {
    status.className = 'gal-status';
    status.textContent = 'could not load releases: ' + e.message + ' — refresh or check the repo';
  }
}
loadAll();
})();
