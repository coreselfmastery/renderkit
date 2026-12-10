/* RenderKit v5 Gallery — every video the farm made, playable + downloadable.
 * Self-contained: reads the public releases API (with the preset key when
 * available for rate limits), enriches each entry from done/<id>.json via
 * raw.githubusercontent (no API quota), groups Vertical / Horizontal / Square
 * shelves exactly like a creator gallery, and plays videos straight from the
 * GitHub Release CDN in a lightbox.
 *
 * v5: hover-to-preview — hovering a card autoplays the video muted inline
 * (poster swaps back on mouseleave), so the whole shelf feels alive.
 */
(function () {
'use strict';

const CFG = Object.assign({ owner: 'coreselfmastery', repo: 'renderkit', branch: 'main' }, window.RK_CONFIG || {});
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
  for (let page = 1; page <= 2; page++) {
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

/* ---------------- state ---------------- */
let VIDEOS = [];      // {id,title,rel,video,poster,aspect,duration,bytes,date,notes}
let FILTER = 'all';
let QUERY = '';
let SORT = 'new';
let LB_INDEX = -1;

function classify(v) {
  const a = (v.aspect || '').replace(/\s/g, '');
  if (a === '9:16') return '9:16';
  if (a === '16:9') return '16:9';
  if (a === '1:1') return '1:1';
  if (a) return a; // 4:5, 21:9, custom…
  // metadata missing — infer from the title (old jobs often say "(vertical)")
  const t = (v.title + ' ' + (v.notes || '')).toLowerCase();
  if (/reel|vertical|shorts|tiktok|9:16/.test(t)) return '9:16';
  if (/horizontal|youtube|16:9/.test(t)) return '16:9';
  return 'unknown';
}

/* ---------------- render ---------------- */
const SHELF_DEFS = [
  { key: '9:16', title: 'Vertical Reels · 9:16', icon: '▮', desc: 'TikTok / Reels / Shorts — vertical renders' },
  { key: '16:9', title: 'Horizontal · 16:9', icon: '▭', desc: 'YouTube / landscape renders' },
  { key: '1:1', title: 'Square · 1:1', icon: '◻', desc: 'Feed squares' },
  { key: 'other', title: 'Other ratios', icon: '⊞', desc: '4:5, 21:9, custom canvases' }
];

function filtered() {
  let list = VIDEOS.filter((v) => v.video); // must have a playable file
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
  if (FILTER === 'all' && !QUERY) {
    // shelf view: vertical + horizontal + square + other (the v4 gallery layout)
    for (const def of SHELF_DEFS) {
      const inShelf = (def.key === 'other')
        ? list.filter((v) => !['9:16', '16:9', '1:1', 'unknown'].includes(v.cls))
        : list.filter((v) => v.cls === def.key);
      if (!inShelf.length) continue;
      html += shelfHtml(def, inShelf);
    }
    // unknown-aspect videos (older jobs) get their own shelf
    const unknowns = list.filter((v) => v.cls === 'unknown');
    if (unknowns.length) {
      html += shelfHtml({ key: 'unknown', title: 'Unsorted renders', icon: '?', desc: 'aspect metadata missing (older jobs)' }, unknowns);
    }
  } else {
    html += shelfHtml({ key: 'view', title: 'Gallery view', icon: '▤', desc: QUERY ? 'matching “' + esc(QUERY) + '”' : 'filtered' }, list);
  }
  shelves.innerHTML = html || '<div class="gal-status">nothing here</div>';

  $$('[data-play]').forEach((el) => el.addEventListener('click', (e) => {
    e.stopPropagation();
    openLb(Number(el.dataset.play));
  }));
  bindHoverPreview();
  updateStats(list);
}

/* ---------------- v5 hover-to-preview autoplay ---------------- */
function bindHoverPreview() {
  if (!(window.RK_CONFIG || {}).galleryHoverPlay) return;
  $$('.vcard-thumb').forEach((thumb) => {
    const idx = Number(thumb.dataset.play);
    const v = VIDEOS[idx];
    if (!v || !v.video) return;
    let hv = null;
    let poster = null;
    const warm = () => {
      if (hv) return hv;
      poster = thumb.querySelector('img');
      hv = document.createElement('video');
      hv.src = v.video;
      hv.muted = true;
      hv.loop = true;
      hv.playsInline = true;
      hv.preload = 'none';
      hv.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:1;');
      if (poster) poster.style.display = 'none';
      thumb.insertBefore(hv, poster || thumb.firstChild);
      return hv;
    };
    thumb.addEventListener('mouseenter', () => {
      const vid = warm();
      vid.style.display = '';
      if (poster) poster.style.display = 'none';
      vid.currentTime = 0;
      vid.play().catch(() => {});
    });
    thumb.addEventListener('mouseleave', () => {
      if (!hv) return;
      hv.pause();
      if (poster) poster.style.display = '';
      hv.style.display = 'none';
    });
  });
}

function shelfHtml(def, items) {
  const cards = items.map((v) => cardHtml(v, VIDEOS.indexOf(v))).join('');
  return (
    '<section class="shelf" data-key="' + esc(def.key) + '">' +
    '<div class="shelf-head">' +
    '<h2><span class="shelf-ic">' + def.icon + '</span>' + esc(def.title) + '</h2>' +
    '<span class="shelf-count">' + items.length + ' video' + (items.length === 1 ? '' : 's') + '</span>' +
    '<span class="shelf-desc">' + esc(def.desc) + '</span>' +
    '</div>' +
    '<div class="shelf-grid">' + cards + '</div>' +
    '</section>'
  );
}

function updateStats(list) {
  const all = list.length ? list : VIDEOS;
  const dur = all.reduce((a, v) => a + (Number(v.duration) || 0), 0);
  const bytes = all.reduce((a, v) => a + (Number(v.bytes) || 0), 0);
  $('#statCount').textContent = all.length;
  $('#statDur').textContent = dur >= 3600 ? (dur / 3600).toFixed(1) + ' h' : Math.round(dur / 60) + ' min';
  $('#statSize').textContent = fmtBytes(bytes);
}

/* ---------------- lightbox ---------------- */
function openLb(i) {
  const list = filtered();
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
  $('#lbPrev').style.display = list.length > 1 ? '' : 'none';
  $('#lbNext').style.display = list.length > 1 ? '' : 'none';
  $('#lb').hidden = false;
  document.body.style.overflow = 'hidden';
}
function closeLb() {
  const vid = $('#lbVideo');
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
  // find position of current in filtered list, step with wrap
  let pos = list.findIndex((v) => v === VIDEOS[LB_INDEX]);
  if (pos < 0) pos = 0;
  const next = list[(pos + dir + list.length) % list.length];
  openLb(VIDEOS.indexOf(next));
}
$('#lbClose').addEventListener('click', closeLb);
$('#lbBack').addEventListener('click', closeLb);
$('#lbPrev').addEventListener('click', () => stepLb(-1));
$('#lbNext').addEventListener('click', () => stepLb(1));
$('#lbCopyUrl').addEventListener('click', async () => {
  const v = VIDEOS[LB_INDEX];
  if (!v) return;
  try { await navigator.clipboard.writeText(v.video); toast('Direct URL copied — paste it anywhere'); }
  catch (e) { toast('Clipboard blocked — copy from the address bar', 'err'); }
});
document.addEventListener('keydown', (e) => {
  if ($('#lb').hidden) {
    if (e.key === '/' && document.activeElement !== $('#galSearch')) { e.preventDefault(); $('#galSearch').focus(); }
    return;
  }
  if (e.key === 'Escape') closeLb();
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
      return {
        id,
        rel,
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
    // enrich in parallel batches (raw.githubusercontent — no API quota)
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
