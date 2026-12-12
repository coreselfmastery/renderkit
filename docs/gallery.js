/* RenderKit v7 Gallery — every video AND graphic the farm made, four ways to browse.
 *
 * VIEWS (toolbar):  Shelves · Thumbs · Carousel · Banner
 *   Shelves  — v5 layout: Vertical / Horizontal / Square / Other shelves + v7 Designed graphics
 *   Thumbs   — v6 thumbnail gallery: a horizontal rail for vertical videos +
 *              a vertical rail for horizontal videos + a compact grid
 *   Carousel — v6: one big featured player + filmstrip below (arrows/wrap);
 *              v7: AUTOPLAYS a muted looping preview the moment it appears,
 *              unmute button, auto-rotate pauses while you watch
 *   Banner   — v6: single-post hero banner — the newest render, full-bleed
 *
 * v7: GRAPHIC releases (output.kind:"graphic" — AI thumbnails, banners,
 * logos, carousels, posts) display as REAL image releases; video cards prefer
 * the styled thumbnail candidates (bold-1.jpg…) over the plain poster; the
 * lightbox plays videos AND shows image releases with slide pickers.
 *
 * Hover-to-preview (v6 fix): hovering any card warms a muted looping video
 * with a visible spinner, retries once on failure, swaps the poster back on
 * leave, and never covers the badges. Tapping on touch opens the lightbox.
 * v7: the filmstrip thumbs (carousel/banner strips) hover-preview too.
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

/* v11.1: slim a full API release down to the fields the gallery actually
 * uses — keeps the localStorage cache far below the 5MB quota even with
 * 1000+ releases, and is the exact shape shipped in releases-index.json. */
function slimRelease(r) {
  return {
    tag_name: r.tag_name,
    name: r.name,
    published_at: r.published_at,
    created_at: r.created_at,
    html_url: r.html_url,
    draft: !!r.draft,
    prerelease: !!r.prerelease,
    assets: (r.assets || []).map((a) => ({ name: a.name, size: a.size, browser_download_url: a.browser_download_url }))
  };
}

async function loadReleases() {
  const keep = (all) => all.filter((r) => /^rk-/i.test(r.tag_name || '') && !(r.draft || r.prerelease));
  const cachePut = (releases) => {
    try { localStorage.setItem('renderkit.gallery.cache', JSON.stringify({ t: Date.now(), releases })); } catch (e) {}
  };
  const cacheGet = () => {
    try {
      const c = JSON.parse(localStorage.getItem('renderkit.gallery.cache') || 'null');
      if (c && Array.isArray(c.releases) && c.releases.length) return c.releases;
    } catch (e) {}
    return null;
  };
  // v11.1 (gallery 403 fix): the old API-only path burned 10+ unauthenticated
  // calls per visit — the shared 60 req/hr per-IP limit meant visitors who
  // refreshed a few times saw an EMPTY gallery for an hour. Load order now:
  //   1) releases-index.json — a static index the farm workflow keeps fresh,
  //      served straight from these Pages (zero API calls, works for everyone)
  //   2) the GitHub REST API (authenticated when a Studio token is present)
  //   3) the last successful load cached in this browser
  try {
    const res = await fetch('releases-index.json', { cache: 'no-store' });
    if (res.ok) {
      const idx = await res.json();
      if (idx && Array.isArray(idx.releases) && idx.releases.length) {
        cachePut(idx.releases);
        return keep(idx.releases);
      }
    }
  } catch (e) { /* no static index (older deploy) — fall through */ }
  try {
    // v11 (M23): v10 capped at 3 pages (300 releases) — the oldest renders silently
    // vanished from "every video ever made". Now loads up to 10 pages (1000) and
    // stops as soon as a page runs dry.
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const d = await api('/repos/' + REPO + '/releases?per_page=100&page=' + page);
      if (!Array.isArray(d) || !d.length) break;
      all.push(...d);
      if (d.length < 100) break;
    }
    if (all.length) {
      cachePut(all.map(slimRelease));
      return keep(all);
    }
  } catch (e) { /* rate-limited / offline — fall through to the cache */ }
  const cached = cacheGet();
  if (cached) return keep(cached);
  throw new Error('HTTP 403 — index, API and local cache all unavailable');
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
/* v7: graphic releases — the real rendered image files (png/jpg slides) */
function imagesOf(rel) {
  return (rel.assets || []).filter((x) => /\.(png|jpe?g)$/i.test(x.name)).map((x) => x.browser_download_url);
}
function ratioGuess(w, h) {
  const r = w / h;
  const known = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:5': 4 / 5, '3:4': 3 / 4, '21:9': 21 / 9, '2:1': 2, '3:1': 3, '2.4:1': 2.4, '2:3': 2 / 3 };
  let best = null, bestD = 1e9;
  for (const k in known) { const d = Math.abs(known[k] - r); if (d < bestD) { bestD = d; best = k; } }
  return bestD < 0.05 ? best : (r > 1.1 ? 'wide' : r < 0.9 ? 'tall' : '1:1');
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
  // v7: graphic (image) releases are first-class items alongside the videos
  let list = VIDEOS.filter((v) => v.video || (v.kind === 'graphic' && v.images && v.images.length));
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
/* v7: best poster for a card = the AI-designed thumbnail candidate first,
 * then the plain poster, then (graphics) the rendered image itself. */
function cardImg(v) {
  if (v.kind === 'graphic') return (v.images && v.images[0]) || v.poster || '';
  return (v.thumbs && v.thumbs[0]) || v.poster || '';
}
function cardHtml(v, idx) {
  const graphic = v.kind === 'graphic';
  const badge = graphic ? ('design · ' + (v.aspect || v.cls || ''))
    : v.cls === '9:16' ? '9:16 vertical' : v.cls === '16:9' ? '16:9' : v.cls === '1:1' ? '1:1' : (v.aspect || '—');
  const dur = (!graphic && v.duration) ? fmtDur(v.duration) : '';
  const img = cardImg(v);
  return (
    '<article class="vcard' + (graphic ? ' graphic' : '') + '" data-i="' + idx + '" data-cls="' + esc(v.cls) + '">' +
    '<div class="vcard-thumb" data-play="' + idx + '">' +
    (img
      ? '<img src="' + esc(img) + '" alt="' + esc(v.title) + '" loading="lazy">'
      : (!graphic ? '<video src="' + esc(v.video) + '" preload="metadata" muted playsinline></video>' : '<div class="vcard-noimg">' + esc((v.title || v.id).slice(0, 26)) + '</div>')) +
    '<span class="vcard-badge">' + esc(badge) + '</span>' +
    (dur ? '<span class="vcard-dur">' + esc(dur) + '</span>' : '') +
    (graphic ? '<span class="vcard-slides">❏ ' + ((v.images || []).length || 1) + '</span>' : '') +
    '<div class="vcard-hover"><span>▶ ' + (graphic ? 'view' : 'play') + '</span></div>' +
    '<div class="vcard-spin" hidden></div>' +
    '</div>' +
    '<div class="vcard-body">' +
    '<div class="vcard-title" title="' + esc(v.title) + '">' + esc(v.title) + '</div>' +
    '<div class="vcard-meta">' +
    '<span>' + fmtDate(v.dateIso) + '</span>' +
    (v.bytes ? '<span>· ' + fmtBytes(v.bytes) + '</span>' : '') +
    (v.aspect ? '<span>· ' + esc(v.aspect) + (v.fps && !graphic ? ' ' + v.fps + 'fps' : '') + '</span>' : '') +
    (v.look ? '<span class="vcard-look" title="look tokens (engine/src/looks.js)">· ' + esc(v.look) + '</span>' : '') +
    (v.recipe ? '<span class="vcard-recipe" title="structure recipe (recipes/index.json)">· ' + esc(v.recipe) + '</span>' : '') +
    '</div>' +
    '<div class="vcard-actions">' +
    '<button class="mini primary" data-play="' + idx + '">' + (graphic ? '▶ View' : '▶ Play') + '</button>' +
    '<a class="mini" href="' + esc(graphic ? (v.images && v.images[0]) || v.video : v.video) + '" download>⬇ Download</a>' +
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
    status.textContent = 'no releases found yet — render something in the Studio or Design tab and it lands here automatically';
    status.className = 'gal-status muted';
    shelves.innerHTML = '';
    updateStats([]);
    return;
  }
  status.textContent = list.length ? ('' + list.length + ' render' + (list.length === 1 ? '' : 's') + (QUERY || FILTER !== 'all' ? ' in view · ' + VIDEOS.length + ' total' : '')) : 'nothing matches this filter';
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
  if (bFull) bFull.addEventListener('click', () => goFullscreen($('#bannerVideo') || $('#bannerImage')));
  const bVid = $('#bannerVideo');
  if (bVid) bVid.play().catch(() => {});
  updateStats(list);
}

/* ---------------- stats ---------------- */
function updateStats(list) {
  const all = Array.isArray(list) ? list : VIDEOS;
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
    // v7: designed graphics shelf first — the AI thumbnail/banner/logo/carousel/post releases
    const graphics = list.filter((v) => v.kind === 'graphic');
    if (graphics.length) {
      html += shelfHtml({ key: 'graphic', title: 'Designed graphics — AI thumbnails · banners · logos · carousels · posts', icon: '❏', desc: 'rendered PNG/JPG image releases (Design studio)' }, graphics);
    }
    for (const def of SHELF_DEFS) {
      const inShelf = (def.key === 'other')
        ? list.filter((v) => v.kind !== 'graphic' && !['9:16', '16:9', '1:1', 'unknown'].includes(v.cls))
        : list.filter((v) => v.kind !== 'graphic' && v.cls === def.key);
      if (!inShelf.length) continue;
      html += shelfHtml(def, inShelf);
    }
    const unknowns = list.filter((v) => v.cls === 'unknown' && v.kind !== 'graphic');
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
    '<span class="shelf-count">' + items.length + (def.key === 'graphic' ? ' graphic' : ' item') + (items.length === 1 ? '' : 's') + '</span>' +
    '<span class="shelf-desc">' + esc(def.desc) + '</span>' +
    '</div>' +
    '<div class="shelf-grid">' + cards + '</div>' +
    '</section>'
  );
}

/* ---------------- view: thumbs (v6 thumbnail gallery) ---------------- */
function thumbsViewHtml(list) {
  const verts = list.filter((v) => v.cls === '9:16');
  const horiz = list.filter((v) => v.cls === '16:9' || v.cls === '1:1' || v.cls === 'other' || v.cls === 'unknown');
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
  const dur = (!v.kind && v.duration) ? fmtDur(v.duration) : '';
  const img = cardImg(v);
  return (
    '<article class="rcard' + (v.kind === 'graphic' ? ' graphic' : '') + '" data-cls="' + esc(v.cls) + '">' +
    '<div class="vcard-thumb" data-play="' + idx + '">' +
    (img ? '<img src="' + esc(img) + '" loading="lazy" alt="">' : (!v.kind ? '<video src="' + esc(v.video) + '" preload="metadata" muted playsinline></video>' : '<div class="vcard-noimg">' + esc((v.title || v.id).slice(0, 26)) + '</div>')) +
    '<span class="vcard-badge">' + esc(v.kind === 'graphic' ? 'design' : (v.cls || v.aspect || '')) + '</span>' +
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
  const img = (v.thumbs && v.thumbs[0]) || v.poster || (v.kind === 'graphic' && v.images && v.images[0]) || '';
  return (
    '<article class="tcard' + (v.kind === 'graphic' ? ' graphic' : '') + '" data-cls="' + esc(v.cls) + '">' +
    '<div class="vcard-thumb" data-play="' + idx + '">' +
    (img ? '<img src="' + esc(img) + '" loading="lazy" alt="">' : (!v.kind ? '<video src="' + esc(v.video) + '" preload="metadata" muted playsinline></video>' : '<div class="vcard-noimg">' + esc((v.title || v.id).slice(0, 26)) + '</div>')) +
    '<div class="vcard-hover"><span>▶</span></div>' +
    '<div class="vcard-spin" hidden></div>' +
    '</div>' +
    '<div class="tcard-name" title="' + esc(v.title) + '">' + esc(v.title) + '</div>' +
    '<div class="tcard-meta">' + fmtDate(v.dateIso) + (v.duration && !v.kind ? ' · ' + fmtDur(v.duration) : '') + '</div>' +
    '</article>'
  );
}

/* ---------------- view: carousel (v6 · v7 autoplay preview) ---------------- */
function carouselHtml(list) {
  if (!list.length) return '';
  const v = list[Math.min(CAR_INDEX, list.length - 1)];
  const idx = VIDEOS.indexOf(v);
  const dur = (!v.kind && v.duration) ? fmtDur(v.duration) : '';
  const graphic = v.kind === 'graphic';
  // v7: featured stage — graphic items show the rendered image; videos
  // AUTOPLAY a muted looping preview (click ▸ sound to unmute and watch)
  const stage = graphic
    ? '<img id="carImage" src="' + esc((v.images && v.images[0]) || '') + '" alt="">'
    : '<video id="carVideo" src="' + esc(v.video) + '"' + (v.poster ? ' poster="' + esc(v.poster) + '"' : '') + ' controls playsinline preload="metadata" autoplay muted loop></video>';
  return (
    '<section class="carousel">' +
    '<div class="car-stage">' +
    stage +
    '<button class="car-nav prev" id="carPrev" title="previous">‹</button>' +
    '<button class="car-nav next" id="carNext" title="next">›</button>' +
    (graphic ? '' : '<button class="car-full car-mute" id="carMute" title="toggle sound">🔇 sound</button>') +
    '<button class="car-full" id="carFull" title="fullscreen">⤢</button>' +
    '</div>' +
    '<div class="car-info">' +
    '<h2 class="car-title">' + esc(v.title) + '</h2>' +
    '<div class="car-meta">' +
    '<span>' + esc(v.aspect || v.cls) + (v.fps && !graphic ? ' · ' + v.fps + 'fps' : '') + (graphic ? ' · PNG/JPG' : '') + '</span>' +
    (dur ? '<span>· ' + dur + '</span>' : '') +
    '<span>· ' + fmtBytes(v.bytes) + '</span>' +
    '<span>· ' + esc(fmtDate(v.dateIso)) + '</span>' +
    '<span class="mono">· ' + esc(v.id) + '</span></div>' +
    '<div class="car-actions">' +
    '<a class="lb-btn primary" href="' + esc(graphic ? (v.images && v.images[0]) || v.video : v.video) + '" download>⬇ Download ' + (graphic ? 'image' : 'MP4') + '</a>' +
    '<button class="lb-btn" data-play="' + idx + '">⛶ open in lightbox</button>' +
    '<a class="lb-btn" href="' + esc(v.rel.html_url) + '" target="_blank" rel="noopener">release ↗</a>' +
    '</div></div>' +
    '<div class="car-strip">' + list.map((w, i) =>
      '<button class="car-thumb' + (i === Math.min(CAR_INDEX, list.length - 1) ? ' sel' : '') + '" data-car="' + i + '" data-pv="' + VIDEOS.indexOf(w) + '"' +
      '><img src="' + esc(cardImg(w) || '') + '" alt="" loading="lazy"><span class="car-idx">' + (i + 1) + '</span></button>').join('') + '</div>' +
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
    const stage = $('#carVideo') || $('#carImage');
    goFullscreen(stage);
  });
  $$('.car-thumb').forEach((b) => b.addEventListener('click', () => { CAR_INDEX = Number(b.dataset.car); render(); }));
  // v7: AUTOPLAY muted preview in the carousel — it runs the moment it's
  // rendered; the sound button (or the player controls) unmute it; auto-rotate
  // waits while you watch it or hover the stage.
  const v = $('#carVideo');
  let soundOn = false;
  if (v) {
    v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true;
    v.play().catch(() => {});
    const muteBtn = $('#carMute');
    const paintMute = () => { if (muteBtn) muteBtn.textContent = soundOn ? '🔊 sound on' : '🔇 sound'; };
    if (muteBtn) muteBtn.addEventListener('click', () => {
      soundOn = !soundOn;
      v.muted = !soundOn;
      if (soundOn) { v.loop = false; v.play().catch(() => {}); }
      paintMute();
    });
    paintMute();
    v.addEventListener('play', () => { if (!v.paused) soundOn = !v.muted; paintMute(); });
  }
  // auto-rotate every 7s — paused while the visitor watches (sound on),
  // hovers the stage, or the tab is hidden. v7: autoplay-muted previews keep
  // rotating; sound-on means somebody is actually watching.
  clearInterval(CAR_TIMER);
  CAR_TIMER = setInterval(() => {
    if (VIEW !== 'carousel' || document.hidden) return;
    const vid = document.getElementById('carVideo');
    if (vid && !vid.muted && !vid.paused) return; // someone is watching with sound
    const stage = document.querySelector('.car-stage');
    if (stage && stage.matches(':hover')) return;
    const l = filtered();
    if (!l.length) return;
    CAR_INDEX = (CAR_INDEX + 1) % l.length;
    render();
  }, 7000);
  // touch swipe on the carousel stage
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

/* ---------------- view: banner (v6 single-post hero · v7 graphic-aware) ---------------- */
function bannerHtml(list) {
  if (!list.length) return '';
  const v = list[0]; // newest
  const idx = VIDEOS.indexOf(v);
  const dur = (!v.kind && v.duration) ? fmtDur(v.duration) : '';
  const graphic = v.kind === 'graphic';
  const stage = graphic
    ? '<img id="bannerImage" src="' + esc((v.images && v.images[0]) || '') + '" alt="">'
    : '<video id="bannerVideo" src="' + esc(v.video) + '"' + (v.poster ? ' poster="' + esc(v.poster) + '"' : '') + ' controls playsinline preload="metadata" autoplay muted loop></video>';
  return (
    '<section class="banner">' +
    '<div class="banner-stage">' +
    stage +
    '<button class="car-full" id="bannerFull" title="fullscreen">⤢</button>' +
    '</div>' +
    '<div class="banner-side">' +
    '<div class="banner-kicker">' + (graphic ? 'LATEST GRAPHIC' : 'LATEST RELEASE') + '</div>' +
    '<h1 class="banner-title">' + esc(v.title) + '</h1>' +
    '<div class="car-meta">' +
    '<span>' + esc(v.aspect || v.cls) + (v.fps && !graphic ? ' · ' + v.fps + 'fps' : '') + (graphic ? ' · PNG/JPG' : '') + '</span>' +
    (dur ? '<span>· ' + dur + '</span>' : '') +
    '<span>· ' + fmtBytes(v.bytes) + '</span>' +
    '<span>· ' + esc(fmtDate(v.dateIso)) + '</span></div>' +
    '<p class="banner-notes">' + esc((v.notes || (graphic
      ? 'Designed by the RenderKit v8 graphics studio — code-rendered PNG/JPG release, public download forever.'
      : 'Rendered by the RenderKit farm — deterministic, zero-setup, public download URL forever.')).slice(0, 200)) + '</p>' +
    '<div class="car-actions">' +
    '<a class="lb-btn primary" href="' + esc(graphic ? (v.images && v.images[0]) || v.video : v.video) + '" download>⬇ Download ' + (graphic ? 'image' : 'MP4') + '</a>' +
    '<button class="lb-btn" data-play="' + idx + '">⛶ open in lightbox</button>' +
    '<a class="lb-btn" href="' + esc(v.rel.html_url) + '" target="_blank" rel="noopener">release ↗</a>' +
    '</div></div>' +
    '<div class="banner-strip">' + list.slice(0, 14).map((w, i) =>
      '<button class="car-thumb' + (i === 0 ? ' sel' : '') + '" data-play="' + VIDEOS.indexOf(w) + '" data-pv="' + VIDEOS.indexOf(w) + '"' +
      '><img src="' + esc(cardImg(w) || '') + '" alt="" loading="lazy"></button>').join('') + '</div>' +
    '</section>'
  );
}

/* ---------------- hover preview (v6 fixed · v7 strip thumbs) ---------------- */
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
      hv.preload = 'auto';            // start buffering the moment of first hover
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
        // one retry with a 700ms delay (first-hover buffering hiccup)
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
  // v7: filmstrip thumbs (carousel + banner strips) hover-preview too — move
  // the mouse over a strip thumbnail and that video runs right there, muted.
  $$('.car-thumb[data-pv]').forEach((btn) => {
    const v = VIDEOS[Number(btn.dataset.pv)];
    if (!v || !v.video) return;
    let hv = null;
    const img = btn.querySelector('img');
    btn.addEventListener('mouseenter', () => {
      if (hv) { hv.style.display = ''; try { hv.currentTime = 0; } catch (e) {} hv.play().catch(() => {}); return; }
      hv = document.createElement('video');
      hv.src = v.video;
      hv.muted = true; hv.loop = true; hv.playsInline = true; hv.preload = 'metadata';
      hv.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:1;');
      btn.appendChild(hv);
      hv.play().catch(() => {});
    });
    btn.addEventListener('mouseleave', () => {
      if (hv) { hv.pause(); hv.style.display = 'none'; }
    });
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

/* ---------------- lightbox (videos AND graphic images) ---------------- */
function thumbsFor(v) {
  if (v.kind === 'graphic') return (v.images || []);
  return (v.thumbs || []).slice(0, 4);
}
function openLb(i) {
  if (i < 0 || i >= VIDEOS.length) return;
  LB_INDEX = i;
  const v = VIDEOS[i];
  const graphic = v.kind === 'graphic' || (!v.video && v.images && v.images.length);
  $('#lbTitle').textContent = v.title;
  const vid = $('#lbVideo');
  const img = $('#lbImage');
  if (graphic) {
    // v7: image release — show the rendered design, slides in the thumb row
    vid.style.display = 'none';
    img.style.display = 'block';
    img.src = (v.images && v.images[0]) || '';
  } else {
    img.style.display = 'none';
    vid.style.display = 'block';
    vid.src = v.video;
    if (v.poster) vid.setAttribute('poster', v.poster); else vid.removeAttribute('poster');
    vid.play().catch(() => {});
  }
  $('#lbMeta').innerHTML =
    '<span>' + esc(v.aspect || '?') + (v.fps && !graphic ? ' · ' + v.fps + 'fps' : '') + (graphic ? ' · graphic' : '') + '</span>' +
    (v.duration && !graphic ? '<span>· ' + fmtDur(v.duration) + '</span>' : '') +
    '<span>· ' + fmtBytes(v.bytes) + '</span>' +
    '<span>· ' + esc(fmtDate(v.dateIso)) + '</span>' +
    '<span class="mono lb-id">· ' + esc(v.id) + '</span>';
  const mainUrl = graphic ? ((v.images && v.images[0]) || '') : v.video;
  $('#lbDownload').href = mainUrl;
  $('#lbDownload').setAttribute('download', (v.title.replace(/[^\w-]+/g, '_').slice(0, 50) || v.id) + (String(mainUrl).match(/\.\w+$/) || [graphic ? '.png' : '.mp4'])[0]);
  $('#lbDownload').textContent = graphic ? '⬇ Download image' : '⬇ Download MP4';
  $('#lbRelease').href = v.rel.html_url;
  const extras = (v.rel.assets || []).filter((a) => a.name !== (v.video && v.video.split('/').pop()));
  const all = $('#lbReplay');
  if (extras.length) {
    all.style.display = '';
    all.href = v.rel.html_url;
    all.textContent = '⬇ all ' + ((v.rel.assets || []).length) + ' files';
  } else { all.style.display = 'none'; }
  // v7: slide/candidate picker — graphic slides or the video's designed thumbnails
  const row = $('#lbThumbs');
  const tset = thumbsFor(v);
  if (tset.length > 1) {
    row.innerHTML = tset.map((u, n) =>
      '<button class="lb-thumb' + (n === 0 ? ' sel' : '') + '" data-src="' + esc(u) + '"><img src="' + esc(u) + '" alt="" loading="lazy"></button>').join('');
    $$('#lbThumbs .lb-thumb').forEach((b) => b.addEventListener('click', () => {
      $$('#lbThumbs .lb-thumb').forEach((x) => x.classList.toggle('sel', x === b));
      const src = b.dataset.src;
      if (graphic) { img.src = src; $('#lbDownload').href = src; }
      else { vid.setAttribute('poster', src); }
    }));
  } else row.innerHTML = '';
  const list = filtered();
  $('#lbPrev').style.display = list.length > 1 ? '' : 'none';
  $('#lbNext').style.display = list.length > 1 ? '' : 'none';
  $('#lb').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeLb() {
  const vid = $('#lbVideo');
  const img = $('#lbImage');
  if (isFullscreen()) exitFullscreen();
  vid.pause();
  vid.removeAttribute('src');
  vid.load();
  img.removeAttribute('src');
  $('#lbThumbs').innerHTML = '';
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
  const copySrc = v.kind === 'graphic' ? ((v.images && v.images[0]) || v.poster || v.rel.html_url) : (v.video || v.rel.html_url);
  try { await navigator.clipboard.writeText(copySrc); toast('Direct URL copied — paste it anywhere'); }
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
        kind: '',
        images: [],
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
    let doneSet = null;
    try {
      const idx = await api('/repos/' + REPO + '/contents/done?ref=' + encodeURIComponent(CFG.branch));
      if (Array.isArray(idx)) doneSet = new Set(idx.map((e) => e && e.name).filter(Boolean));
    } catch (e) {}
    const batch = 8;
    for (let i = 0; i < VIDEOS.length; i += batch) {
      await Promise.all(VIDEOS.slice(i, i + batch).map(async (v) => {
        if (doneSet && !doneSet.has(v.id + '.json')) return;
        const meta = await enrichFromDone(v.rel);
        if (!meta) return;
        const o = meta.output || {};
        // v7: graphic releases — the AI-designed image jobs (Design studio)
        if (o.kind === 'graphic') {
          v.kind = 'graphic';
          v.images = imagesOf(v.rel);
          const vidAsset = (v.rel.assets || []).find((a) => /\.(mp4|webm|mov|gif)$/i.test(a.name));
          v.bytes = v.bytes || (v.rel.assets || []).reduce((s, a) => s + a.size, 0);
          v.aspect = (o.width && o.height) ? ratioGuess(o.width, o.height) : (o.aspect || '');
          v.duration = 0;
          v.fps = '';
          v.notes = meta.notes || meta.jobTitle || '';
          return;
        }
        v.aspect = o.aspect || (o.width && o.height ? (o.width > o.height ? '16:9' : o.width < o.height ? '9:16' : '1:1') : '');
        v.duration = Number(o.durationSeconds) || parseDurLike(meta.duration) || 0;
        v.fps = o.fps ? String(o.fps) : '';
        v.notes = meta.notes || meta.jobTitle || '';
        // v13 (C4): __look finally surfaces — palette/type/motion chips on the
        // gallery card (tokens from done/<id>.json, written by applyLook)
        const lk = meta.__look && meta.__look.tokens;
        if (lk) v.look = [lk.palette, lk.type, lk.motion].filter(Boolean).join('/');
        if (meta.recipe) v.recipe = meta.recipe;
      }));
    }
    VIDEOS.forEach((v) => { v.cls = classify(v); });
    render();
    toast(refresh ? 'Gallery refreshed — ' + VIDEOS.length + ' renders' : VIDEOS.length + ' renders loaded');
  } catch (e) {
    status.className = 'gal-status';
    status.textContent = 'could not load releases: ' + e.message + ' — refresh or check the repo';
  }
}
loadAll();
})();
