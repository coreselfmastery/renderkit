/* RenderKit v10 — AI-Agent-First Zero-Sandbox-Install + Kokoro/WhisperX/Silero Studio (vanilla JS, no dependencies)
 * v3: timeline JSON jobs, synth SFX names, stock+AI asset panel, live render
 * progress (progress/*.json), public release downloads, agentic console with
 * local commands + rkaction protocol. Keyless everything.
 * v7: GRAPHIC jobs (Design studio — thumbnails/banners/logos/carousels/posts)
 * + the Brand Kit (colors/typography/logo) wired into every builder. */
(function () {
'use strict';

const CFG = Object.assign({ owner: '', repo: 'renderkit', branch: 'main' }, window.RK_CONFIG || {});
const LS_KEY = 'renderkit.settings.v2';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
// v12: fill() hoisted to module scope — 395b2a6d deleted the local helper from
// refreshJobs() but kept all 8 call sites, killing the entire Jobs tab with
// `ReferenceError: fill is not defined` on every 9s poll. Module scope makes it
// impossible to orphan the call sites again.
const fill = (sel, html) => { const tb = $(sel + ' tbody'); if (tb) tb.innerHTML = html || '<tr><td colspan="5" class="hint">empty</td></tr>'; };

/* ---------------- utils ---------------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function b64(str) { return btoa(unescape(encodeURIComponent(str))); }
function unb64(str) { return decodeURIComponent(escape(atob(str))); }
function uid() { return 'rk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6); }
function fmtBytes(n) { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
function fmtDate(s) { try { return new Date(s).toLocaleString(); } catch (e) { return String(s); } }
function toast(msg, kind) {
  const t = document.createElement('div');
  t.className = 'toast ' + (kind || '');
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 9000 : 5000);
}
window.toast = toast;
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard', 'ok'); }
  catch (e) { toast('Clipboard blocked — copy manually', 'err'); }
}

/* duration parsing — same grammar as the engine */
function parseDur(v) {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return isFinite(v) ? v : NaN;
  const s = String(v).trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === '') return NaN;
  const clock = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,3}))?$/.exec(s);
  if (clock) {
    const a = +clock[1], b = +clock[2];
    const c = clock[3] != null ? +clock[3] : null;
    const f = clock[4] ? Number('0.' + clock[4]) : 0;
    return c != null ? a * 3600 + b * 60 + c + f : a * 60 + b + f;
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return +s >= 0 ? +s : NaN;
  const unitRe = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?![a-z])/g;
  let total = 0, m, matched = 0;
  while ((m = unitRe.exec(s)) !== null) {
    const u = m[2];
    let k = 1;
    if (u === 'ms') k = 0.001; else if (u[0] === 's') k = 1; else if (u[0] === 'm') k = 60; else k = 3600;
    total += +m[1] * k; matched++;
  }
  if (!matched) return NaN;
  if (s.replace(unitRe, '').replace(/[\s,]+/g, '') !== '') return NaN;
  return total;
}
function fmtDur(sec) {
  sec = Number(sec) || 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return m > 0 ? (m + ':' + (s < 10 ? '0' : '') + (Math.round(s * 10) / 10)) + 's' : (Math.round(sec * 10) / 10) + 's';
}

/* ---------------- settings + fork autodetect ---------------- */
function detectFromLocation() {
  try {
    const h = location.hostname || '';
    const m = /^([a-z0-9-]+)\.github\.io$/i.exec(h);
    if (m) {
      const repo = (location.pathname.split('/')[1] || '').replace(/\/$/, '');
      if (repo) return { owner: m[1], repo, branch: 'main', forked: true };
    }
  } catch (e) {}
  return null;
}
window.RK_GUI_REPO = (CFG.owner || 'coreselfmastery') + '/' + (CFG.repo || 'renderkit');
const DEFAULT_SETTINGS = (function () {
  const det = detectFromLocation();
  if (det) return { token: '', owner: det.owner, repo: det.repo, branch: 'main', detected: true, aiUrl: '', aiKey: '', aiModel: '' };
  return { token: '', owner: CFG.owner, repo: CFG.repo, branch: CFG.branch, aiUrl: '', aiKey: '', aiModel: '' };
})();
let settings = loadSettings();
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    if (!s.owner && DEFAULT_SETTINGS.detected) s.owner = DEFAULT_SETTINGS.owner;
    if (!s.repo && DEFAULT_SETTINGS.detected) s.repo = DEFAULT_SETTINGS.repo;
    return Object.assign({}, DEFAULT_SETTINGS, s);
  } catch (e) { return Object.assign({}, DEFAULT_SETTINGS); }
}
function saveSettings() { localStorage.setItem(LS_KEY, JSON.stringify(settings)); }
function repoPath() { return '/repos/' + settings.owner + '/' + settings.repo; }
function pagesUrl() { return 'https://' + settings.owner + '.github.io/' + settings.repo + '/'; }
function rawBase() { return 'https://raw.githubusercontent.com/' + settings.owner + '/' + settings.repo + '/' + settings.branch; }

/* ---------------- GitHub API (token OPTIONAL) ---------------- */
async function api(path, opts = {}) {
  const headers = { 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (settings.token) headers['Authorization'] = 'Bearer ' + settings.token;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('https://api.github.com' + path, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try { const j = await res.json(); msg += ' — ' + (j.message || ''); } catch (e) {}
    if (res.status === 401) msg += settings.token ? ' (token invalid or expired)' : ' (this endpoint needs a token — set one in Settings)';
    if (res.status === 403) msg += settings.token ? ' (token missing a required permission scope?)' : ' (unauthenticated rate limit — set a token in Settings, or wait a minute)';
    if (res.status === 404) msg += ' (repo/branch not found — check owner/repo in Settings)';
    if (res.status === 409) msg += ' (conflict — file changed concurrently, retry)';
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  return res.json();
}
async function rawText(path) {
  const res = await fetch(rawBase() + '/' + path.replace(/^\/+/, ''));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

/* ---------------- tabs ---------------- */
$$('nav button').forEach((b) => b.addEventListener('click', () => activateTab(b.dataset.tab)));
function activateTab(name) {
  $$('nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('main > section').forEach((s) => { s.hidden = s.id !== 'tab-' + name; });
  if (name === 'jobs') refreshJobs();
  if (name === 'guide') loadGuide();
  if (name === 'assets') initAssetsTab();
  if (name === 'render') setTimeout(() => RKPreview.state && (RKPreview.state.lastRAF = 0), 0);
  if (name === 'design' && window.RK_DESIGN_LAYOUT) setTimeout(() => window.RK_DESIGN_LAYOUT(), 20);
  if (name === 'studio' && window.RKStudio && window.RKStudio.layout) setTimeout(() => window.RKStudio.layout(), 20);
  window.dispatchEvent(new Event('resize'));
}
window.activateTabRK = activateTab;

/* ---------------- dynamic rows ---------------- */
const ROW_DEFS = {
  assets: { mount: '#rowsAssets', fields: [
    { k: 'id', ph: 'badge', w: 100 }, { k: 'url', ph: 'https://… or assets/x.png', w: 260 },
    { k: 'kind', sel: ['', 'image', 'video', 'audio', 'json', 'font', 'text'], w: 82 },
    { k: 'removeBg', chk: 1, w: 62, title: 'AI background removal (rembg; chroma fallback)' },
    { k: 'chroma', ph: '#00ff00', w: 88, title: 'chroma key color (removeBg fallback)' },
    { k: 'im', ph: 'blur 6, vignette, grayscale…', w: 200, title: 'ImageMagick edit ops (comma separated)' } ] },
  layers: { mount: '#rowsLayers', fields: [
    { k: 'type', sel: ['image', 'video'], w: 84 }, { k: 'src', ph: 'URL / path / asset id', w: 240 },
    { k: 'start', num: 1, ph: '0', w: 58 }, { k: 'end', num: 1, ph: 'end', w: 58 },
    { k: 'x', num: 1, ph: '.5', w: 52 }, { k: 'y', num: 1, ph: '.5', w: 52 }, { k: 'w', num: 1, ph: '1', w: 52 },
    { k: 'opacity', num: 1, ph: '1', w: 60 }, { k: 'fit', sel: ['contain', 'cover'], w: 92 },
    { k: 'removeBg', chk: 1, w: 62, title: 'remove this layer image background' },
    { k: 'im', ph: 'photo edits…', w: 150, title: 'ImageMagick edit ops' } ] },
  vo: { mount: '#rowsVo', fields: [
    { k: 'src', ph: 'kokoro:af_heart:text / tts:text / URL / asset id', w: 340 }, { k: 'start', num: 1, ph: '0', w: 58 },
    { k: 'volume', num: 1, ph: '1', w: 62 }, { k: 'fadeIn', num: 1, ph: '0', w: 58 }, { k: 'fadeOut', num: 1, ph: '0', w: 60 } ] },
  bgm: { mount: '#rowsBgm', fields: [
    { k: 'src', ph: 'bgm:dark / URL / path / asset id', w: 300 }, { k: 'start', num: 1, ph: '0', w: 54 },
    { k: 'volume', num: 1, ph: '.25', w: 60 }, { k: 'loop', chk: 1, w: 44 }, { k: 'fadeIn', num: 1, ph: '.3', w: 52 }, { k: 'fadeOut', num: 1, ph: '1.5', w: 56 } ] },
  sfx: { mount: '#rowsSfx', fields: [
    { k: 'src', ph: 'sfx:impact / URL / asset id', w: 320 }, { k: 'at', num: 1, ph: 's', w: 62 }, { k: 'volume', num: 1, ph: '.8', w: 66 } ] },
  caps: { mount: '#rowsCaps', fields: [
    { k: 'start', num: 1, ph: '0', w: 60 }, { k: 'end', num: 1, ph: '3', w: 60 }, { k: 'text', ph: 'caption text…', w: 420 } ] }
};
function addRow(type, data) {
  const def = ROW_DEFS[type];
  const row = document.createElement('div');
  row.className = 'dyn-row';
  row.dataset.type = type;
  def.fields.forEach((f) => {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    let input;
    if (f.sel) {
      input = document.createElement('select');
      f.sel.forEach((o) => { const op = document.createElement('option'); op.value = o; op.textContent = o || '—'; input.appendChild(op); });
      input.value = data && data[f.k] != null ? data[f.k] : f.sel[0];
    } else if (f.chk) {
      input = document.createElement('input'); input.type = 'checkbox';
      input.checked = !!(data && (data[f.k] === true || (data.edit && data.edit[f.k])));
      if (f.title) input.title = f.title;
    } else {
      input = document.createElement('input');
      if (f.num) input.type = 'number'; else input.type = 'text';
      input.step = 'any';
      input.placeholder = f.ph || '';
      if (f.title) input.title = f.title;
      input.value = data && data[f.k] != null ? data[f.k] : '';
    }
    if (f.w) input.style.width = f.w + 'px';
    input.dataset.k = f.k;
    wrap.appendChild(input);
    row.appendChild(wrap);
  });
  const del = document.createElement('button');
  del.className = 'btn small danger del'; del.textContent = '✕';
  del.addEventListener('click', () => row.remove());
  row.appendChild(del);
  $(def.mount).appendChild(row);
}
function collectRows(type) {
  return $$(ROW_DEFS[type].mount + ' .dyn-row').map((row) => {
    const o = {};
    $$('input, select', row).forEach((i) => {
      if (!i.dataset.k) return;
      o[i.dataset.k] = i.type === 'checkbox' ? i.checked : (i.type === 'number' ? (i.value === '' ? undefined : Number(i.value)) : i.value);
    });
    return o;
  }).filter((o) => Object.values(o).some((v) => v !== '' && v !== undefined && v !== false));
}
function clearRows(type) { $$(ROW_DEFS[type].mount + ' .dyn-row').forEach((r) => r.remove()); }
$$('button[data-add]').forEach((b) => b.addEventListener('click', () => addRow(b.dataset.add)));

/* ---------------- duration inputs ---------------- */
function durFromInputs() {
  const raw = $('#fDurRaw') ? $('#fDurRaw').value.trim().toLowerCase() : '';
  if (raw === 'auto') return 'auto';
  const min = Number($('#fDurMin').value) || 0;
  const sec = Number($('#fDurSec').value) || 0;
  return Math.max(0, min * 60 + sec);
}
function setDurInputs(sec) {
  if (typeof sec === 'string' && sec.trim().toLowerCase() === 'auto') {
    if ($('#fDurRaw')) { $('#fDurRaw').value = 'auto'; $('#fDurRaw').classList.remove('bad-input'); }
    updateDurEcho();
    return;
  }
  if ($('#fDurRaw') && $('#fDurRaw').value.trim().toLowerCase() === 'auto') $('#fDurRaw').value = '';
  sec = Math.max(0, Number(sec) || 0);
  $('#fDurMin').value = Math.floor(sec / 60);
  $('#fDurSec').value = Math.round((sec % 60) * 10) / 10;
  updateDurEcho();
}
function updateDurEcho() {
  const d = durFromInputs();
  if (d === 'auto') {
    $('#fDurEcho').textContent = 'auto (engine fits exact VO speech length)';
    return;
  }
  const m = Math.floor(d / 60);
  const s = Math.round((d % 60) * 10) / 10;
  $('#fDurEcho').textContent = (m > 0 ? m + 'm ' : '') + s + 's · ' + (m > 0 ? m + ':' + (s < 10 ? '0' : '') + s : s) + (d >= 14400 ? ' (4h max)' : '');
  $('#fDurRaw').placeholder = d > 0 ? fmtDur(d).replace('s', 's e.g.') : '90 / 1:30 / 1m30s / auto';
}
['fDurMin', 'fDurSec'].forEach((id) => $('#' + id).addEventListener('input', () => {
  if ($('#fDurRaw') && $('#fDurRaw').value.trim().toLowerCase() === 'auto') $('#fDurRaw').value = '';
  updateDurEcho();
}));
$('#fDurRaw').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  if (v === '') { updateDurEcho(); return; }
  if (v.toLowerCase() === 'auto') { e.target.classList.remove('bad-input'); updateDurEcho(); return; }
  const d = parseDur(v);
  if (!isNaN(d)) {
    setDurInputs(d);
    e.target.classList.remove('bad-input');
  } else e.target.classList.add('bad-input');
});

/* ---------------- timeline state (Studio tab ↔ job) ---------------- */
let jobTimeline = null; // set by Studio "→ Use in Render tab" / examples / agent actions
window.RK_GUI_USE_TIMELINE = function (tl) {
  jobTimeline = tl;
  $('#fHtml').value = ''; // timeline replaces html
  refreshPreview();
  toast('Timeline attached to the job — ' + (tl.tracks || []).length + ' track(s). Preview it in the Render tab.', 'ok');
  activateTab('render');
};

/* browser-side preview compile for timeline jobs (search/gen -> preview URLs) */
function compilePreviewHtml(job) {
  if (!window.RKTimeline) return '';
  const j = JSON.parse(JSON.stringify(job));
  const _estDur = Number(j.duration) > 0 ? Number(j.duration) : 12;
  (j.timeline.tracks || []).forEach((tr) => {
    if (typeof tr.end === 'string' && /^(auto|end)$/i.test(tr.end)) tr.end = _estDur;
    if (typeof tr.start === 'string' && /^auto$/i.test(tr.start)) tr.start = 0;
    if (tr.type === 'image' && tr.search) {
      if (tr.search.source === 'pollinations') tr.src = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(tr.search.query) + '?width=1280&height=720&nologo=true';
      else tr.src = 'https://picsum.photos/seed/' + encodeURIComponent(String(tr.search.query).replace(/\W+/g, '-').slice(0, 40)) + '/1280/720';
      tr.search = undefined;
    } else if (tr.type === 'image' && tr.gen) {
      tr.src = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(tr.gen.prompt) + '?width=' + (tr.gen.w || 1280) + '&height=' + (tr.gen.h || 720) + '&seed=' + (tr.gen.seed || 42) + '&nologo=true';
      tr.gen = undefined;
    } else if (tr.type === 'image' && tr.src && !/^(https?:|data:)/.test(tr.src)) {
      tr.src = rawBase() + '/' + String(tr.src).replace(/^\/+/, '');
    } else if (tr.type === 'audio' && window.RKSfx && window.RKSfx.isSynth(tr.src)) {
      tr.src = 'data:,'; // engine handles synth; preview fires via RKSfx in preview.js
    } else if ((tr.type === 'bgm' || tr.type === 'vo') && window.RKSfx && window.RKSfx.isSynth(tr.src)) {
      tr.src = 'data:,';
    }
  });
  try { return window.RKTimeline.compileTimeline(j, { media: {} }); }
  catch (e) { toast('timeline compile error: ' + e.message, 'err'); return ''; }
}

/* ---------------- job collect / validate / fill ---------------- */
/* v7: graphic jobs (output.kind === 'graphic') round-trip through a hidden
 * #fGraphic JSON field — the Design tab writes it, collectJob merges it back
 * so the Render-tab submit path is identical for video and graphics. */
function graphicState() {
  const el = $('#fGraphic');
  if (!el || !el.value.trim()) return null;
  try { return JSON.parse(el.value); } catch (e) { return null; }
}
function setGraphicState(g) {
  const el = $('#fGraphic');
  if (el) el.value = g ? JSON.stringify(g) : '';
}
function collectJob() {
  const aspVal = $('#fAspect').value;
  const outObj = {
    aspect: aspVal === 'custom' ? 'custom' : aspVal,
    resolution: $('#fRes').value,
    fps: Number($('#fFps').value),
    format: $('#fFormat').value
  };
  if (aspVal === 'custom') {
    outObj.width = Math.max(16, Math.min(7680, Number($('#fWidth') && $('#fWidth').value) || 1920));
    outObj.height = Math.max(16, Math.min(7680, Number($('#fHeight') && $('#fHeight').value) || 1080));
  }
  const job = {
    id: $('#fId').value.trim(),
    createdAt: new Date().toISOString(),
    output: outObj,
    duration: durFromInputs(),
    html: $('#fHtml').value,
    background: $('#fBg').value || '#000000'
  };
  if (jobTimeline) job.timeline = jobTimeline;
  const thumbMode = $('#fThumbMode').value;
  if (thumbMode) {
    job.output.thumbnails = thumbMode === 'true' ? true : { count: 4, style: thumbMode };
    const tt = $('#fThumbTitle').value.trim();
    if (tt) job.output.thumbnails.title = tt;
  }
  const workers = $('#fWorkers').value;
  if (workers) job.engine = { workers: Number(workers) };
  if ($('#fBase').value.trim()) job.baseUrl = $('#fBase').value.trim();
  const settle = Number($('#fSettle').value); if (settle !== 300) job.settleMs = settle;
  if ($('#fScript').value.trim()) job.script = $('#fScript').value;
  if ($('#fNotes').value.trim()) job.notes = $('#fNotes').value;

  // assets (+ edit pipelines)
  const assets = collectRows('assets').map((a) => {
    const o = { id: a.id, url: a.url };
    if (a.kind) o.kind = a.kind;
    if (a.removeBg || (a.chroma && a.chroma.trim()) || (a.im && a.im.trim())) {
      const edit = {};
      if (a.removeBg) edit.removeBg = true;
      if (a.chroma && a.chroma.trim()) edit.chroma = a.chroma.trim();
      if (a.im && a.im.trim()) edit.im = a.im.split(',').map((x) => x.trim()).filter(Boolean);
      o.edit = edit;
    }
    return o;
  });
  if (assets.length) job.assets = assets;

  // layers (+ edit pipelines)
  const layers = collectRows('layers').map((l) => {
    const o = { type: l.type, src: l.src };
    ['start', 'end', 'x', 'y', 'w', 'opacity'].forEach((k) => { if (l[k] !== undefined) o[k] = l[k]; });
    if (l.fit) o.fit = l.fit;
    if (l.removeBg || (l.im && l.im.trim())) {
      const edit = {};
      if (l.removeBg) edit.removeBg = true;
      if (l.im && l.im.trim()) edit.im = l.im.split(',').map((x) => x.trim()).filter(Boolean);
      o.edit = edit;
    }
    return o;
  });
  if (layers.length) job.layers = layers;

  // audio (+ autoSfx + ducking)
  const audio = {};
  const vo = collectRows('vo'); if (vo.length) audio.vo = vo;
  const bgm = collectRows('bgm'); if (bgm.length) audio.bgm = bgm;
  const sfx = collectRows('sfx'); if (sfx.length) audio.sfx = sfx;
  if ($('#fAutoSfxSrc').value.trim()) {
    audio.autoSfx = { src: $('#fAutoSfxSrc').value.trim(), per: $('#fAutoSfxPer').value, volume: Number($('#fAutoSfxVol').value) || 0.5 };
  }
  const duckSel = $('#fDuck').value;
  const duckRatio = Number($('#fDuckRatio').value), duckTh = Number($('#fDuckTh').value);
  if (duckSel !== 'auto' || duckRatio !== 8 || duckTh !== 0.02) {
    audio.duck = { enabled: duckSel === 'on', ratio: duckRatio, threshold: duckTh };
  }
  if (Object.keys(audio).length) job.audio = audio;

  const caps = collectRows('caps');
  const spAlign = $('#spAlign') ? $('#spAlign').value : 'auto';
  const spTr = $('#spTranscribe') ? $('#spTranscribe').value : 'auto';
  const spVadCut = $('#spVadCut') ? !!$('#spVadCut').checked : false;
  const spAutoCaps = $('#spAutoCaps') ? !!$('#spAutoCaps').checked : true;
  const spModel = $('#spModel') ? $('#spModel').value : 'base';
  const spLang = $('#spLang') ? $('#spLang').value : 'auto';
  const spCapStyle = $('#spCaptionStyle') ? $('#spCaptionStyle').value : '';
  if (spAlign !== 'auto' || spTr !== 'auto' || spVadCut || !spAutoCaps || spModel !== 'base' || spLang !== 'auto' || spCapStyle) {
    job.speech = {
      align: spAlign === 'off' ? false : true,
      vad: true,
      vadCut: spVadCut || undefined,
      transcribe: spTr === 'on' ? true : (spTr === 'off' ? false : undefined),
      model: spModel !== 'base' ? spModel : undefined,
      language: spLang !== 'auto' ? spLang : undefined,
      autoCaptions: spAutoCaps,
      captionStyle: spCapStyle || undefined
    };
  }
  if (caps.length) {
    job.captions = caps.map((c) => ({ start: c.start || 0, end: c.end || 0, text: c.text || '' }));
    job.captionsStyle = { position: $('#capPos').value, size: Number($('#capSize').value) || 0.046, color: $('#capColor').value, background: $('#capBg').value };
    if (spCapStyle) { job.captionsStyle.style = spCapStyle; job.captionsStyle.styleMode = spCapStyle; }
  } else if (spCapStyle) {
    job.captionsStyle = { position: $('#capPos').value, size: Number($('#capSize').value) || 0.046, color: $('#capColor').value, background: $('#capBg').value, style: spCapStyle, styleMode: spCapStyle };
  }

  // watermark
  const wmText = $('#fWmText').value.trim(), wmSrc = $('#fWmSrc').value.trim();
  if (wmText || wmSrc) {
    job.watermark = { position: $('#fWmPos').value, w: Number($('#fWmW').value) || 0.22, opacity: Number($('#fWmOp').value) || 0.85, margin: Number($('#fWmMargin').value) || 0.03 };
    if (wmText) job.watermark.text = wmText;
    if (wmSrc) job.watermark.src = wmSrc;
  }

  // drive publish
  const gdFolder = $('#fGdFolder').value.trim(), gdName = $('#fGdName').value.trim(), gdShare = $('#fGdShare').value;
  if (gdFolder || gdName || gdShare === 'off') {
    job.publish = { gdrive: {} };
    if (gdFolder) job.publish.gdrive.folderId = gdFolder;
    if (gdName) job.publish.gdrive.filename = gdName;
    if (gdShare === 'off') job.publish.gdrive.share = false;
  }
  // v7: graphic passthrough (Design tab) — output.kind/width/height/format/graphic
  const g = graphicState();
  if (g && g.output && g.output.kind === 'graphic') {
    job.output = g.output;
    if (g.graphic) job.graphic = g.graphic;
    if (g.duration) job.duration = g.duration;
    delete job.output.thumbnails;
    delete job.audio;
    delete job.captions;
  }
  return sanitizeAndPolishJob(job);
}
window.RK_GUI_COLLECT = collectJob;

function validateJob(job) {
  const errs = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(job.id || '')) errs.push('id: required, [A-Za-z0-9._-], max 64 chars');
  if ((job.output || {}).kind === 'graphic') {
    // v7 graphic job: png/jpg stills at a fixed size — no video clock needed
    const o = job.output;
    if (!['png', 'jpg', 'jpeg', undefined].includes(o.format)) errs.push('graphic format must be png or jpg');
    if (!(Number(o.width) >= 16 && Number(o.width) <= 7680 && Number(o.height) >= 16 && Number(o.height) <= 7680)) errs.push('graphic size: 16..7680 px each');
    if (job.graphic && job.graphic.slides != null && !(job.graphic.slides >= 1 && job.graphic.slides <= 10)) errs.push('graphic.slides: 1..10');
    if (!(job.html && job.html.trim()) && !job.htmlUrl && !job.timeline) errs.push('html document, htmlUrl, or timeline required');
    if ((job.html || '').includes('<script') && !/<\/script>/i.test(job.html || '')) errs.push('html: unclosed <script> tag');
    return errs;
  }
  if (!['16:9', '9:16', '1:1', '4:5', '3:4', '21:9', '2:1', 'custom'].includes(job.output.aspect)) errs.push('aspect invalid');
  if (job.output.aspect === 'custom' && !(Number(job.output.width) >= 16 && Number(job.output.width) <= 7680 && Number(job.output.height) >= 16 && Number(job.output.height) <= 7680)) {
    errs.push('custom width & height must be 16..7680 px each');
  }
  if (!['1080p', '4k'].includes(job.output.resolution)) errs.push('resolution invalid');
  const vfps = Number(job.output.fps);
  if (!(Number.isInteger(vfps) && vfps >= 1 && vfps <= 240)) errs.push('fps must be an integer 1..240 (v11 lifted the 24/30/60 restriction)');
  if (!['mp4', 'webm', 'gif', 'mov'].includes(job.output.format)) errs.push('format must be mp4/webm/gif/mov');
  const isAutoDur = typeof job.duration === 'string' && job.duration.trim().toLowerCase() === 'auto';
  const hasVoForAuto = !!((job.audio && (job.audio.vo || []).length) || ((job.timeline && job.timeline.tracks || []).some((t) => t && (t.type === 'vo' || t.type === 'video'))) || (job.speech && (job.speech.src || job.speech.transcribe)));
  if (isAutoDur) {
    if (!hasVoForAuto) errs.push('duration "auto" requires a voiceover or speech track');
  } else if (!(job.duration >= 0.5 && job.duration <= 14400)) {
    errs.push('duration must be 0.5..14400 s or "auto" (up to 4h)');
  }
  if (!(job.html && job.html.trim()) && !job.htmlUrl && !job.timeline) errs.push('html document, htmlUrl, or timeline (Studio tab) required');
  if ((job.html || '').includes('<script') && !/<\/script>/i.test(job.html || '')) errs.push('html: unclosed <script> tag');
  if (job.timeline) {
    if (!Array.isArray(job.timeline.tracks)) errs.push('timeline.tracks: required array');
    (job.timeline.tracks || []).forEach((tr, i) => {
      if (!tr.type) errs.push('timeline track ' + i + ': type required');
      if (['image', 'video', 'audio', 'bgm', 'vo'].includes(tr.type) && !tr.src && !(tr.type === 'image' && (tr.search || tr.gen))) errs.push('timeline track ' + i + ' (' + tr.type + '): src / search / gen required');
      if (tr.type === 'text' && !tr.text) errs.push('timeline track ' + i + ' (text): text required');
      if (tr.type === 'counter' && tr.to == null) errs.push('timeline track ' + i + ' (counter): to required');
      if (tr.end != null && tr.start != null && typeof tr.end === 'number' && typeof tr.start === 'number' && !(tr.end > tr.start)) errs.push('timeline track ' + i + ': end must be > start');
    });
    (job.timeline.transitions || []).forEach((t, i) => { if (t.at == null || !t.type) errs.push('transition ' + i + ': at and type required'); });
  }
  (job.captions || []).forEach((c, i) => { if (!(c.end > c.start)) errs.push('caption ' + (i + 1) + ': end must be > start'); });
  (job.layers || []).forEach((l, i) => { if (!l.src) errs.push('layer ' + (i + 1) + ': src required'); });
  (job.assets || []).forEach((a, i) => { if (!a.id || !a.url) errs.push('asset ' + (i + 1) + ': id and url required'); });
  if (job.engine && job.engine.workers != null && !(job.engine.workers >= 1 && job.engine.workers <= 8)) errs.push('engine.workers: 1..8');
  return errs;
}

function sanitizeAndPolishJob(job) {
  if (!job || typeof job !== 'object') return job;
  const out = job.output || {};
  const isPortrait = ['9:16', '4:5', '3:4'].includes(String(out.aspect || '')) || (Number(out.height) > Number(out.width));
  const hasVo = !!((job.audio && (job.audio.vo || []).length) || ((job.timeline && job.timeline.tracks || []).some((t) => t && t.type === 'vo')) || (job.speech && job.speech.transcribe));
  if (job.speech && job.speech.captionStyle) {
    job.captionsStyle = Object.assign({ position: 'bottom', size: isPortrait ? 0.044 : 0.046, background: 'rgba(6,8,14,0.72)' }, job.captionsStyle || {});
    job.captionsStyle.style = job.speech.captionStyle;
    job.captionsStyle.styleMode = job.speech.captionStyle;
    if (isPortrait && job.speech.wordsPerCaption == null) job.speech.wordsPerCaption = 3;
  } else if (job.captionsStyle && job.captionsStyle.style && !job.captionsStyle.styleMode) {
    job.captionsStyle.styleMode = job.captionsStyle.style;
  }
  const hasCaps = (Array.isArray(job.captions) && job.captions.length > 0) || (hasVo && (!job.speech || job.speech.autoCaptions !== false));
  // Drop stale 1-item dummy captions when speech autoCaptions is enabled for a real VO
  if (hasVo && (!job.speech || job.speech.autoCaptions !== false) && Array.isArray(job.captions) && job.captions.length === 1 && Number(job.captions[0].end) <= 4) {
    delete job.captions;
  }
  const capPos = (job.captionsStyle && job.captionsStyle.position) || 'bottom';
  if (job.watermark && capPos === 'bottom' && job.watermark.position === 'bottom-center' && hasCaps) {
    job.watermark.position = 'bottom-right';
  }
  if (job.timeline && Array.isArray(job.timeline.tracks)) {
    const camHasKf = !!(job.timeline.camera && Array.isArray(job.timeline.camera.keyframes) && job.timeline.camera.keyframes.length >= 2);
    job.timeline.tracks.forEach((tr) => {
      if (!tr || typeof tr !== 'object') return;
      if ((tr.type === 'text' || tr.type === 'counter') && hasCaps && !tr.allowCaptionOverlap && (!Array.isArray(tr.keyframes) || !tr.keyframes.length)) {
        tr.style = tr.style || {};
        const y = Number(tr.style.y != null ? tr.style.y : 0.5);
        if (capPos === 'bottom' && y >= 0.65 && y <= 0.94) tr.style.y = 0.60;
        if (capPos === 'top' && y >= 0.05 && y <= 0.22) tr.style.y = 0.25;
      }
      if (tr.type === 'image' && tr.kenburns == null && (!Array.isArray(tr.keyframes) || !tr.keyframes.length) && !camHasKf) {
        const span = (typeof tr.end === 'number' && typeof tr.start === 'number') ? (tr.end - tr.start) : 4;
        if (span >= 3) tr.kenburns = true;
      }
    });
  }
  return job;
}
window.RK_SANITIZE_JOB = sanitizeAndPolishJob;

function fillForm(job) {
  job = sanitizeAndPolishJob(job);
  $('#fId').value = job.id || uid();
  if (job.output) {
    const hasCustom = (job.output.aspect === 'custom' || (Number(job.output.width) > 0 && Number(job.output.height) > 0)) && job.output.kind !== 'graphic';
    $('#fAspect').value = hasCustom ? 'custom' : (job.output.aspect || '16:9');
    if ($('#fCustomAspectWrap')) $('#fCustomAspectWrap').hidden = !hasCustom;
    if (hasCustom && $('#fWidth') && $('#fHeight')) {
      $('#fWidth').value = job.output.width || 1920;
      $('#fHeight').value = job.output.height || 1080;
    }
    $('#fRes').value = job.output.resolution || '1080p';
    $('#fFps').value = String(job.output.fps || 30);
    $('#fFormat').value = job.output.format || 'mp4';
  }
  // v7: graphic job state round-trip
  setGraphicState((job.output && job.output.kind === 'graphic')
    ? { output: job.output, graphic: job.graphic || null, duration: job.duration || 0.5 }
    : null);
  const th = job.output && job.output.thumbnails;
  $('#fThumbMode').value = th === true ? 'true' : (th && th.style) ? th.style : '';
  $('#fThumbTitle').value = (th && th.title) || '';
  setDurInputs((typeof job.duration === 'string' && job.duration.trim().toLowerCase() === 'auto') ? 'auto' : (parseDur(job.duration) || 6));
  $('#fHtml').value = job.html || '';
  $('#fBg').value = job.background || '#000000';
  $('#fSettle').value = job.settleMs != null ? job.settleMs : 300;
  $('#fBase').value = job.baseUrl || '';
  $('#fScript').value = job.script || '';
  $('#fNotes').value = job.notes || '';
  $('#fWorkers').value = (job.engine && job.engine.workers) ? String(job.engine.workers) : '';
  jobTimeline = job.timeline || null;
  if (jobTimeline && document.getElementById('tlJson')) {
    document.getElementById('tlJson').value = JSON.stringify(jobTimeline, null, 2);
  }
  ['assets', 'layers', 'vo', 'bgm', 'sfx', 'caps'].forEach(clearRows);
  (job.assets || []).forEach((a) => addRow('assets', Object.assign({}, a,
    a.edit ? { removeBg: !!a.edit.removeBg, chroma: a.edit.chroma || '', im: (a.edit.im || []).join(', ') } : {})));
  (job.layers || []).forEach((l) => addRow('layers', Object.assign({}, l,
    l.edit ? { removeBg: !!l.edit.removeBg, im: (l.edit.im || []).join(', ') } : {})));
  if (job.audio) {
    (job.audio.vo || []).forEach((t) => addRow('vo', t));
    (job.audio.bgm || []).forEach((t) => addRow('bgm', t));
    (job.audio.sfx || []).forEach((t) => addRow('sfx', t));
    const as = job.audio.autoSfx || {};
    $('#fAutoSfxSrc').value = as.src || '';
    $('#fAutoSfxPer').value = as.per || 'word';
    $('#fAutoSfxVol').value = as.volume != null ? as.volume : 0.5;
    const dk = job.audio.duck || {};
    $('#fDuck').value = dk.enabled === true ? 'on' : dk.enabled === false ? 'off' : 'auto';
    $('#fDuckRatio').value = dk.ratio != null ? dk.ratio : 8;
    $('#fDuckTh').value = dk.threshold != null ? dk.threshold : 0.02;
  } else {
    $('#fAutoSfxSrc').value = ''; $('#fDuck').value = 'auto';
  }
  const sp = job.speech || {};
  if ($('#spAlign')) $('#spAlign').value = sp.align === false ? 'off' : (sp.align === true ? 'on' : 'auto');
  if ($('#spTranscribe')) $('#spTranscribe').value = sp.transcribe === false ? 'off' : (sp.transcribe === true ? 'on' : 'auto');
  if ($('#spVadCut')) $('#spVadCut').checked = !!sp.vadCut;
  if ($('#spAutoCaps')) $('#spAutoCaps').checked = sp.autoCaptions !== false;
  if ($('#spModel')) $('#spModel').value = sp.model || 'base';
  if ($('#spLang')) $('#spLang').value = sp.language || 'auto';
  if ($('#spCaptionStyle')) $('#spCaptionStyle').value = sp.captionStyle || (job.captionsStyle && job.captionsStyle.style) || 'hormozi-pop';
  (job.captions || []).forEach((c) => addRow('caps', c));
  const cs = job.captionsStyle || {};
  $('#capPos').value = cs.position || 'bottom';
  $('#capSize').value = cs.size != null ? cs.size : 0.05;
  $('#capColor').value = cs.color || '#ffffff';
  $('#capBg').value = cs.background || 'rgba(0,0,0,0.55)';
  const wm = job.watermark || {};
  $('#fWmText').value = wm.text || '';
  $('#fWmSrc').value = wm.src || '';
  $('#fWmPos').value = wm.position || 'bottom-right';
  $('#fWmW').value = wm.w != null ? wm.w : 0.22;
  $('#fWmOp').value = wm.opacity != null ? wm.opacity : 0.85;
  $('#fWmMargin').value = wm.margin != null ? wm.margin : 0.03;
  const gd = (job.publish && job.publish.gdrive) || {};
  $('#fGdFolder').value = gd.folderId || '';
  $('#fGdName').value = gd.filename || '';
  $('#fGdShare').value = gd.share === false ? 'off' : 'on';
  updateDurEcho();
  refreshPreview();
  toast('Form filled from job JSON', 'ok');
}
window.RK_GUI_FILL = fillForm;

/* ---------------- preview wiring ---------------- */
let pvTimer = null;
function refreshPreview() {
  try {
    const job = collectJob();
    if (job.timeline && !job.html.trim()) {
      job.html = compilePreviewHtml(job); // preview via browser compiler
    }
    RKPreview.applyJob(job);
  } catch (e) { /* preview best-effort */ }
}
function debouncedRefreshPreview(ms) {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(refreshPreview, ms || 700);
}
window.RK_FORM_CHANGED = function (field, value) { updateDurEcho(); };
['fAspect', 'fRes', 'fFps', 'fThumbMode', 'fWidth', 'fHeight'].forEach((id) => {
  const el = $('#' + id);
  if (el) el.addEventListener('change', () => {
    if ($('#fCustomAspectWrap')) $('#fCustomAspectWrap').hidden = $('#fAspect').value !== 'custom';
    refreshPreview();
  });
});
$('#fHtml').addEventListener('input', () => debouncedRefreshPreview(900));
['fDurMin', 'fDurSec'].forEach((id) => $('#' + id).addEventListener('input', () => {
  const d = durFromInputs();
  try { RKPreview.updateDuration(d); } catch (e) {}
}));
$('#btnPreview').addEventListener('click', () => {
  const job = collectJob();
  const errs = validateJob(job);
  openModal('Job JSON' + (errs ? ' — ' + errs.length + ' problem(s)' : ' — valid'), JSON.stringify(job, null, 2), errs);
});
/* v12.6: tokenless CLOUD FRAMES — the relay's /v1/preview renders 3-12 real
 * frames. v12.7: when the relay has a warm preview host (RK_PREVIEW_URL) the
 * frames come back INLINE in the POST response (jpgB64, ~1-3s) — handled
 * first; otherwise it's the ~90s Actions/Pages path with URL frames. */
$('#btnCloudFrames').addEventListener('click', async () => {
  const relay = relayUrlEffective().replace(/\/$/, '');
  const job = collectJob();
  const errs = validateJob(job);
  if (errs && errs.length) { openModal('Job JSON — fix these first', JSON.stringify(job, null, 2), errs); return; }
  if (!relay) { toast('No relay configured — cloud frames need worker/relay.js', 'err'); return; }
  const dur = parseDur(job.duration) || 10;
  const at = [Math.min(2, dur * 0.25), Math.max(3, Math.round(dur / 2)), Math.max(4, dur - 1)].map((n) => Number(n.toFixed(1))).slice(0, 3);
  const btn = $('#btnCloudFrames');

  /* one renderer for both frame shapes: {t, url} (Pages) or {t, jpgB64} (warm host) */
  const showFrames = (frames, mode, ms) => {
    const src = (f) => f.url ? esc(f.url) : ('data:image/jpeg;base64,' + f.jpgB64);
    btn.disabled = false;
    btn.textContent = '☁ cloud frames (~90s)';
    openModal('Cloud frames — ' + job.id, frames.map((f) => 't=' + f.t + 's -> frame').join('\n'), null);
    const root = $('#modalRoot');
    const body = root.querySelector('.m-body');
    if (body) {
      body.innerHTML = '<p class="hint">' + (mode === 'warm-host'
        ? 'Rendered in ' + (ms != null ? (Math.round(ms / 100) / 10) + 's' : 'seconds') + ' by the warm preview host via the relay'
        : 'Rendered by the farm via the zero-token relay') + ' — timestamps ' + at.join('s, ') + 's</p>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px">' +
        frames.map((f) => '<a href="' + src(f) + '" target="_blank" rel="noopener" title="t=' + esc(f.t) + 's"><img src="' + src(f) + '" style="width:100%;border-radius:8px;border:1px solid var(--border2)" loading="lazy"></a>').join('') +
        '</div>';
    }
    toast('Cloud frames ready — ' + frames.length + ' frame(s)' + (mode === 'warm-host' ? ' (warm host)' : ''), 'ok');
  };

  btn.disabled = true; btn.textContent = '☁ requesting…';
  try {
    const res = await fetch(relay + '/v1/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ job, at })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
    if (d.state === 'ready' && Array.isArray(d.frames) && d.frames.length) {
      showFrames(d.frames, d.mode, d.renderedInMs);   // warm host — inline JPEG frames
      return;
    }
    btn.textContent = '☁ rendering… ~90s';
    const poll = setInterval(async () => {
      try {
        const r = await fetch(relay + '/v1/preview/' + encodeURIComponent(job.id), { cache: 'no-store' });
        if (!r.ok) return;
        const st = await r.json();
        if (st.state === 'ready' && Array.isArray(st.frames) && st.frames.length) {
          clearInterval(poll);
          showFrames(st.frames, st.mode, null);        // Pages URLs or KV-cached jpgB64
        }
      } catch (e) { /* keep polling */ }
    }, 6000);
    setTimeout(() => { clearInterval(poll); if (btn.disabled) { btn.disabled = false; btn.textContent = '☁ cloud frames (~90s)'; toast('Cloud frames timed out — check Actions / previews/', 'err'); } }, 300000);
  } catch (e) {
    toast('Cloud frames failed: ' + e.message, 'err');
    btn.disabled = false; btn.textContent = '☁ cloud frames (~90s)';
  }
});
$('#btnRegen').addEventListener('click', () => { $('#fId').value = uid(); });
/* v12.6: reel-length quick chips — reels stay reel-sized (60s default);
 * 100-minute monsters are benchmarks, not content. */
$$('button[data-dur]').forEach((b) => b.addEventListener('click', () => {
  const sec = Number(b.dataset.dur) || 60;
  $('#fDurMin').value = Math.floor(sec / 60);
  $('#fDurSec').value = Math.round((sec % 60) * 10) / 10;
  if ($('#fDurRaw')) { $('#fDurRaw').value = ''; $('#fDurRaw').classList.remove('bad-input'); }
  const d = durFromInputs();
  try { RKPreview.updateDuration(d); } catch (e) {}
  toast('Duration set to ' + fmtDur(d), 'ok');
}));
$$('button[data-preset]').forEach((b) => b.addEventListener('click', () => {
  const [a, r, f] = b.dataset.preset.split(',');
  $('#fAspect').value = a; $('#fRes').value = r; $('#fFps').value = f;
  refreshPreview();
}));
$('#fExample').addEventListener('change', async (e) => {
  const name = e.target.value;
  if (!name) return;
  try {
    const txt = await rawText('examples/' + name + '.json');
    fillForm(JSON.parse(txt));
  } catch (err) { toast('Could not load example: ' + err.message, 'err'); }
  e.target.value = '';
});

function openModal(title, text, errs) {
  const root = $('#modalRoot');
  root.innerHTML =
    '<div class="modal-back"><div class="modal">' +
    '<div class="m-head"><h2>' + esc(title) + '</h2><button class="btn small" id="mClose">✕ close</button></div>' +
    '<div class="m-body">' +
    (errs && errs.length ? '<ul class="err-list">' + errs.map((e) => '<li>' + esc(e) + '</li>').join('') + '</ul>' : '') +
    '<textarea class="code" spellcheck="false" readonly>' + esc(text) + '</textarea>' +
    '</div></div></div>';
  $('#mClose').addEventListener('click', () => { root.innerHTML = ''; });
  root.firstChild.addEventListener('click', (e) => { if (e.target === root.firstChild) root.innerHTML = ''; });
}

/* ---------------- keyless submit flow ---------------- */
function downloadJson(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function openKeylessFlow(job) {
  const root = $('#modalRoot');
  const gh = 'https://github.com/' + settings.owner + '/' + settings.repo;
  const uploadUrl = gh + '/upload/' + settings.branch + '/queue';
  const runUrl = gh + '/actions/workflows/render.yml';
  const forkUrl = gh + '/fork';
  root.innerHTML =
    '<div class="modal-back"><div class="modal">' +
    '<div class="m-head"><h2>Keyless submit — no GitHub token needed</h2><button class="btn small" id="mClose">✕ close</button></div>' +
    '<div class="m-body">' +
    '<p class="hint" style="margin:0 0 10px">Your job is ready. Three browser steps (GitHub web UI, zero API keys):</p>' +
    '<ol style="line-height:2;font-size:13.5px">' +
    '<li><button class="btn small good" id="klDl">⬇ download queue/' + esc(job.id) + '.json</button> — the complete render job</li>' +
    '<li><a href="' + uploadUrl + '" target="_blank" rel="noopener"><b>open the repo upload page ↗</b></a> — drag the file in, “Commit changes” directly on the website (no API).</li>' +
    '<li><a href="' + runUrl + '" target="_blank" rel="noopener"><b>open the Render workflow ↗</b></a> — click “Run workflow” (sweep renders ALL pending jobs in parallel). Even without this, the 30-minute safety sweep picks your job up automatically.</li>' +
    '</ol>' +
    '<p class="hint">Want strangers/other agents to use YOUR copy of RenderKit with zero tokens? <a href="' + forkUrl + '" target="_blank" rel="noopener">Fork / use as template</a> — their fork runs on its own free built-in GITHUB_TOKEN, GUI included.</p>' +
    '<p class="hint">For fully-automated commits+dispatch from this GUI, paste a token in <b>Settings</b> anytime.</p>' +
    '</div></div></div>';
  $('#mClose').addEventListener('click', () => { root.innerHTML = ''; });
  $('#klDl').addEventListener('click', () => { downloadJson(job.id + '.json', job); toast('Downloaded ' + job.id + '.json — upload it at the repo upload page', 'ok'); });
  root.firstChild.addEventListener('click', (e) => { if (e.target === root.firstChild) root.innerHTML = ''; });
}

/* ---------------- v5 relay submit (zero-token, Worker-held PAT) ---------------- */
async function submitViaRelay(job) {
  const relay = relayUrlEffective().replace(/\/$/, '');
  if (!relay) return null; // no relay configured — direct API path
  try {
    // v11 (M39): the relay key is read from config.js (RK_CONFIG.relayKey —
    // set it when you deploy worker/relay.js) or the browser's localStorage.
    const key = (cfg.relayKey || '') || localStorage.getItem('renderkit.relayKey') || '';
    const res = await fetch(relay + '/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, job })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.queued) {
      toast('Relay rejected the job (' + (d.error || res.status) + ') — falling back to direct submit', 'err');
      return null;
    }
    toast('Submitted through the relay — zero tokens in this browser', 'ok');
    return d;
  } catch (e) {
    toast('Relay unreachable — falling back to direct submit', 'err');
    return null;
  }
}

/* ---------------- submit ---------------- */
async function commitJobFile(job) {
  const path = 'queue/' + job.id + '.json';
  const body = { message: 'renderkit: queue ' + job.id, content: b64(JSON.stringify(job, null, 2)) };
  try {
    const existing = await api(repoPath() + '/contents/' + path);
    if (existing && existing.sha) body.sha = existing.sha;
  } catch (e) { /* 404 = new file, no sha needed */ }
  const res = await api(repoPath() + '/contents/' + path, { method: 'PUT', body });
  return res.commit.sha;
}
async function dispatchRender() {
  await api(repoPath() + '/dispatches', {
    method: 'POST',
    body: { event_type: 'renderkit-render' }
  });
}

const pollState = { timer: null, sha: null, runId: null, done: false };

$('#btnSubmit').addEventListener('click', async () => {
  const job = collectJob();
  const errs = validateJob(job);
  if (errs.length) { openModal('Job JSON — fix these first', JSON.stringify(job, null, 2), errs); return; }
  // v5: relay first (zero-token path when configured), then preset/token, then keyless
  const relayed = await submitViaRelay(job);
  if (relayed) {
    pollState.sha = null; pollState.runId = null; pollState.done = false;
    startRelayPolling(job, relayed);
    return;
  }
  if (!settings.token) { openKeylessFlow(job); return; }
  const btn = $('#btnSubmit'); btn.disabled = true; btn.textContent = 'Submitting…';
  resetStatusUI();
  try {
    setStep('stCommit', 'running', 'committing queue/' + job.id + '.json …');
    const sha = await commitJobFile(job);
    setStep('stCommit', 'ok', 'committed <a href="https://github.com/' + settings.owner + '/' + settings.repo + '/blob/' + settings.branch + '/queue/' + job.id + '.json" target="_blank" rel="noopener">queue/' + job.id + '.json</a>');
    setStep('stDispatch', 'ok', 'auto-triggered instant parallel run via push');
    setStep('stRun', 'running', 'starting live runner…');
    startPolling(sha, job.id);
    if (window.RK_REFRESH_LIVE_ACTIONS) setTimeout(window.RK_REFRESH_LIVE_ACTIONS, 1500);
  } catch (e) {
    toast('Submit failed: ' + e.message, 'err');
    setStep('stDispatch', 'bad', e.message.slice(0, 300));
    setStep('stRun', 'bad', 'not started');
  } finally { btn.disabled = false; btn.textContent = '▶ Render'; }
});

$('#btnBatch').addEventListener('click', () => {
  const root = $('#modalRoot');
  root.innerHTML =
    '<div class="modal-back"><div class="modal">' +
    '<div class="m-head"><h2>Batch submit</h2><button class="btn small" id="mClose">✕ close</button></div>' +
    '<div class="m-body">' +
    '<p class="hint">Paste an array of job JSONs (or pick .json files). All are committed in ONE commit, then one sweep renders them in parallel (up to 20 concurrent runners, rest auto-queued). 100? 500? — the sweep cap is 100 per run; dispatch again for the next wave, or raise it in the workflow.</p>' +
    '<input type="file" id="bFiles" accept=".json,application/json" multiple style="margin:8px 0">' +
    '<textarea id="bText" class="code" spellcheck="false" placeholder=\'[ { "id": "rk-…", … }, { … } ]\'></textarea>' +
    '<div style="margin-top:12px"><button class="btn primary" id="bGo">Submit batch</button></div>' +
    '</div></div></div>';
  $('#mClose').addEventListener('click', () => { root.innerHTML = ''; });
  $('#bFiles').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const jobs = [];
    for (const f of files) { try { jobs.push(JSON.parse(await f.text())); } catch (err) { toast(f.name + ': not JSON — ' + err.message, 'err'); } }
    $('#bText').value = JSON.stringify(jobs, null, 2);
  });
  $('#bGo').addEventListener('click', async () => {
    let jobs;
    try { jobs = JSON.parse($('#bText').value); } catch (e) { toast('Invalid JSON array: ' + e.message, 'err'); return; }
    if (!Array.isArray(jobs) || !jobs.length) { toast('Need a non-empty array of jobs', 'err'); return; }
    const bad = [];
    const seen = new Set();
    jobs.forEach((j, i) => {
      const errs = validateJob(j);
      if (errs.length) bad.push('#' + (i + 1) + ' (' + (j.id || '?') + '): ' + errs.join('; '));
      if (seen.has(j.id)) bad.push('#' + (i + 1) + ': duplicate id ' + j.id);
      seen.add(j.id);
    });
    if (bad.length) { toast('Fix first: ' + bad.slice(0, 3).join(' | '), 'err'); return; }
    if (!settings.token) {
      downloadJson('renderkit-batch-' + Date.now().toString(36) + '.json', jobs);
      openKeylessFlow(jobs[0]);
      root.innerHTML = '';
      toast('No token set — downloaded the batch file(s); commit queue/ via the web upload page', 'ok');
      return;
    }
    const go = $('#bGo'); go.disabled = true; go.textContent = 'Committing…';
    try {
      resetStatusUI();
      setStep('stCommit', 'running', 'committing ' + jobs.length + ' job file(s)…');
      const sha = await commitMany(jobs.map((j) => ({ path: 'queue/' + j.id + '.json', content: JSON.stringify(j, null, 2) })), 'renderkit: queue ' + jobs.length + ' job(s)');
      setStep('stCommit', 'ok', 'committed ' + jobs.length + ' job(s)');
      setStep('stDispatch', 'ok', 'auto-triggered parallel sweep via push');
      setStep('stRun', 'running', 'waiting for run…');
      startPolling(sha, jobs.map((j) => j.id).join(', '));
      root.innerHTML = '';
      toast('Batch of ' + jobs.length + ' submitted', 'ok');
    } catch (e) {
      toast('Batch failed: ' + e.message, 'err');
      setStep('stCommit', 'bad', e.message.slice(0, 300));
    } finally { go.disabled = false; go.textContent = 'Submit batch'; }
  });
});

async function commitMany(files, message) {
  const head = await api(repoPath() + '/git/ref/heads/' + settings.branch);
  const baseCommit = await api(repoPath() + '/git/commits/' + head.object.sha);
  const tree = await api(repoPath() + '/git/trees', {
    method: 'POST',
    body: { base_tree: baseCommit.tree.sha, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) }
  });
  const commit = await api(repoPath() + '/git/commits', {
    method: 'POST', body: { message: message, tree: tree.sha, parents: [head.object.sha] }
  });
  await api(repoPath() + '/git/refs/heads/' + settings.branch, { method: 'PATCH', body: { sha: commit.sha } });
  return commit.sha;
}

/* ---------------- run polling + artifacts ---------------- */
function resetStatusUI() {
  if (pollState.timer) clearInterval(pollState.timer);
  Object.assign(pollState, { timer: null, sha: null, runId: null, done: false });
  ['stCommit', 'stDispatch', 'stRun'].forEach((id) => setStep(id, '', '—'));
  $('#artifactWrap').style.display = 'none';
  $('#artifactTable tbody').innerHTML = '';
  $('#pipelineSummary').innerHTML = '<p class="hint">No active run.</p>';
}
function setStep(id, cls, html) {
  const el = $('#' + id);
  el.className = cls === 'ok' ? 'ok' : cls === 'bad' ? 'bad' : cls;
  el.innerHTML = html;
}
/* v12.6: watch via the relay SSE stream (/v1/jobs/{id}/events — one
 * connection, zero polling storms) when the relay is configured, with the
 * raw-GitHub polling path kept as an automatic fallback. */
function startRelayPolling(job, relayed) {
  resetStatusUI();
  setStep('stCommit', 'ok', 'queued via relay — <span class="mono">queue/' + esc(job.id) + '.json</span>');
  setStep('stDispatch', 'ok', 'the 30-min sweep (or a push to queue/) triggers the render farm automatically');
  const relay = relayUrlEffective().replace(/\/$/, '');
  const paint = (p) => {
    if (!p || !p.percent) return;
    $('#pipelineSummary').innerHTML =
      '<p style="margin:4px 0"><span class="badge running"><span class="b-led"></span>' +
      esc(p.stage || 'rendering') + ' — ' + Math.round(p.percent) + '%</span></p>' +
      '<p class="hint">' + esc(p.note || '') + '</p>';
  };
  const finish = async (p) => {
    clearInterval(pollState.timer); pollState.timer = null;
    // one final /v1/jobs read for the complete state (downloads list, wall time)
    let full = p || {};
    if (relay) {
      try { const r = await fetch(relay + '/v1/jobs/' + encodeURIComponent(job.id)); if (r.ok) full = await r.json(); } catch (e) {}
    }
    setStep('stRun', 'ok', 'rendered — <a href="' + esc(full.releaseUrl || full.download || (relayed.progress || '')) + '" target="_blank" rel="noopener">release ↗</a>' +
      (full.renderSec ? ' <span class="hint">(rendered in ' + fmtDur(full.renderSec) + (full.realtimeX ? ' · ' + Number(full.realtimeX).toFixed(1) + '× realtime' : '') + ')</span>' : ''));
    toast('Rendered! ' + (full.download ? 'Downloading…' : 'Check the Gallery'), 'ok');
    if (full.download) window.open(full.download, '_blank', 'noopener');
    refreshJobs();
  };
  const fail = (note) => {
    clearInterval(pollState.timer); pollState.timer = null;
    setStep('stRun', 'bad', 'failed — ' + esc(note || ''));
    toast('Render failed — see failed/<id>.json', 'err');
  };
  // SSE first — it is the documented no-polling path
  if (relay && window.EventSource) {
    try {
      const es = new EventSource(relay + '/v1/jobs/' + encodeURIComponent(job.id) + '/events');
      let seen = 0;
      es.addEventListener('progress', (ev) => { try { paint(JSON.parse(ev.data)); } catch (e) {} });
      es.addEventListener('done', () => { es.close(); finish(); });
      es.addEventListener('failed', () => { es.close(); fail(); });
      es.addEventListener('bye', () => { es.close(); startRawPolling(job.id, paint, finish, fail); }); // 30-min cap handed back
      es.onerror = () => { if (++seen > 4) { es.close(); startRawPolling(job.id, paint, finish, fail); } }; // relay hiccup -> poll
      pollState.timer = 'sse'; // marker: no interval to clear twice
      return;
    } catch (e) { /* SSE blocked -> poll */ }
  }
  startRawPolling(job.id, paint, finish, fail);
}
function startRawPolling(jobId, paint, finish, fail) {
  const raw = 'https://raw.githubusercontent.com/' + settings.owner + '/' + settings.repo + '/' + settings.branch + '/progress/' + encodeURIComponent(jobId) + '.json';
  let last = -1;
  pollState.timer = setInterval(async () => {
    try {
      const res = await fetch(raw + '?t=' + Date.now());
      if (!res.ok) return;
      const p = await res.json();
      if (!p || !p.percent) return;
      if (p.percent !== last) { last = p.percent; paint(p); }
      if (p.stage === 'done' || p.percent >= 100) { clearInterval(pollState.timer); pollState.timer = null; finish(p); return; }
      if (p.stage === 'failed') { clearInterval(pollState.timer); pollState.timer = null; fail(p.note); return; }
    } catch (e) { /* transient raw fetch failure — keep polling */ }
  }, 4000);
}

function startPolling(sha, jobIds) {
  pollState.sha = sha;
  const started = Date.now();
  pollState.timer = setInterval(async () => {
    try {
      if (!pollState.runId) {
        const runs = await api(repoPath() + '/actions/runs?per_page=15');
        // v11 (M40): exact sha first; fall back to any Render run CREATED since
        // the submit (a concurrent commit used to hide the run and time out the
        // matcher at 3 min, making agents resubmit duplicates).
        const exact = (runs.workflow_runs || []).find((r) => r.head_sha === pollState.sha && r.name === 'Render');
        const near = (runs.workflow_runs || []).find((r) => r.name === 'Render' && r.event !== 'schedule' &&
          Math.abs(new Date(r.created_at).getTime() - started) < 240000);
        const run = exact || near;
        if (run) {
          pollState.runId = run.id;
          setStep('stRun', 'ok', '<a href="' + run.html_url + '" target="_blank" rel="noopener">run #' + run.run_number + '</a> — <span id="runState">' + esc(run.status) + '</span>');
          $('#artifactWrap').style.display = '';
        } else if (Date.now() - started > 180000) {
          setStep('stRun', 'bad', 'no run appeared after 3 min — check <a href="https://github.com/' + settings.owner + '/' + settings.repo + '/actions" target="_blank" rel="noopener">Actions</a> (dispatch permission?)');
          clearInterval(pollState.timer);
        }
        return;
      }
      const run = await api(repoPath() + '/actions/runs/' + pollState.runId);
      const stateEl = $('#runState');
      if (stateEl) stateEl.textContent = run.status + (run.conclusion ? ' → ' + run.conclusion : '');
      const jobsData = await api(repoPath() + '/actions/runs/' + pollState.runId + '/jobs?per_page=100');
      const rj = jobsData.jobs || [];
      const doneCount = rj.filter((j) => j.status === 'completed').length;
      $('#pipelineSummary').innerHTML =
        '<p style="margin:4px 0"><span class="badge ' + (run.conclusion === 'success' ? 'success' : run.conclusion ? 'failure' : run.status === 'in_progress' ? 'running' : 'queued') + '"><span class="b-led"></span>' +
        esc(run.conclusion || run.status) + '</span></p>' +
        '<p class="hint">' + doneCount + '/' + rj.length + ' runner jobs finished · submitted: <span class="mono">' + esc(String(jobIds).slice(0, 120)) + '</span></p>' +
        '<p class="hint"><a href="' + run.html_url + '" target="_blank" rel="noopener">open run ↗</a> · live percent in the <b>Jobs</b> tab</p>';
      if (settings.token) {
        try {
          const arts = await api(repoPath() + '/actions/runs/' + pollState.runId + '/artifacts?per_page=100');
          renderArtifacts('#artifactTable', arts.artifacts || []);
        } catch (e) { /* artifacts API requires auth */ }
      }
      if (run.status === 'completed') {
        clearInterval(pollState.timer); pollState.timer = null;
        setStep('stRun', run.conclusion === 'success' ? 'ok' : 'bad', '<a href="' + run.html_url + '" target="_blank" rel="noopener">run #' + run.run_number + '</a> — ' + esc(run.conclusion || 'completed'));
        toast('Run ' + run.conclusion, run.conclusion === 'success' ? 'ok' : 'err');
        if (String(jobIds).split(',').length === 1) refreshJobs();
      }
    } catch (e) { /* transient network / rate limit — keep polling */ }
  }, settings.token ? 4000 : 15000);
}
function renderArtifacts(tableSel, artifacts) {
  const tb = $(tableSel + ' tbody');
  tb.innerHTML = artifacts.map((a) => {
    const curl = 'curl -L -H "Authorization: Bearer $TOKEN" -o ' + a.name + '.zip https://api.github.com' + repoPath() + '/actions/artifacts/' + a.id + '/zip';
    const gh = 'gh api ' + repoPath() + '/actions/artifacts/' + a.id + '/zip > ' + a.name + '.zip';
    return '<tr><td class="mono">' + esc(a.name) + '</td><td>' + fmtBytes(a.size_in_bytes) + (a.expired ? ' <span class="badge failure">expired</span>' : '') + '</td>' +
      '<td>' +
      '<button class="btn small good" data-dl="' + a.id + '" data-name="' + esc(a.name) + '" ' + (a.expired ? 'disabled' : '') + '>download</button> ' +
      '<button class="btn small" data-curl="' + esc(curl) + '">curl</button> ' +
      '<button class="btn small" data-gh="' + esc(gh) + '">gh</button>' +
      '</td></tr>';
  }).join('') || '<tr><td colspan="3" class="hint">none yet…</td></tr>';
  $$('button[data-dl]', tb).forEach((b) => b.addEventListener('click', () => downloadArtifact(Number(b.dataset.dl), b.dataset.name)));
  $$('button[data-curl]', tb).forEach((b) => b.addEventListener('click', () => copy(b.dataset.curl)));
  $$('button[data-gh]', tb).forEach((b) => b.addEventListener('click', () => copy(b.dataset.gh)));
}
async function downloadArtifact(id, name) {
  try {
    toast('Downloading ' + name + ' …');
    const headers = { 'Accept': 'application/vnd.github+json' };
    if (settings.token) headers['Authorization'] = 'Bearer ' + settings.token;
    const res = await fetch('https://api.github.com' + repoPath() + '/actions/artifacts/' + id + '/zip', { headers });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name + '.zip';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    toast('Saved ' + name + '.zip', 'ok');
  } catch (e) {
    toast('Browser download failed (' + e.message + ') — use curl/gh, or the public release link in the Jobs tab', 'err');
  }
}

/* ---------------- Jobs tab (v3: live progress + public downloads) ---------------- */
// v11 (H11): one git-trees call replaces 3 directory listings + ~N per-file
// fetches per refresh (v10 burned ~150 API calls per Jobs-tab refresh, every 6
// seconds — 25 req/s against the 5,000/hour authenticated limit). Listings are
// cached 25 s, per-file metadata 60 s: a steady poll now costs ~1 call.
const __rkTreeCache = new Map();   // dir -> { list, at }
const __rkMetaCache = new Map();   // 'dir/file' -> { entry, at }
let __rkTreeAt = 0;
let __rkTreePromise = null;
async function __rkTree() {
  if (Date.now() - __rkTreeAt < 25000 && __rkTreePromise) return __rkTreePromise;
  __rkTreeAt = Date.now();
  __rkTreePromise = api(repoPath() + '/git/trees/' + encodeURIComponent(settings.branch || 'main') + '?recursive=1&cachebust=' + __rkTreeAt)
    .then((tree) => {
      const byDir = {};
      for (const e of (tree && tree.tree) || []) {
        const m = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+\.json)$/.exec(e.path || '');
        if (!m) continue;
        (byDir[m[1]] = byDir[m[1]] || []).push({ name: m[2], sha: e.sha });
      }
      for (const [d, list] of Object.entries(byDir)) __rkTreeCache.set(d, { list, at: Date.now() });
      return true;
    })
    .catch(() => true); // tree unavailable -> fall back below
  return __rkTreePromise;
}
let __rkRuns = { at: 0, list: [] };
// v12: shared 90s TTL cache for /actions/runs — the ONLY api.github.com call
// left in the Jobs loop. Unauthenticated budget is 60 req/hr/IP; at 9s polls
// this alone 403'd the tab within a minute (400/hr). Static indexes carry
// the tables; the runs list simply goes 90s-stale instead of rate-limited.
async function getRunsList(force) {
  if (!force && __rkRuns.list.length && Date.now() - __rkRuns.at < 90000) return __rkRuns.list;
  const runs = await api(repoPath() + '/actions/runs?per_page=15');
  __rkRuns = { at: Date.now(), list: runs.workflow_runs || [] };
  return __rkRuns.list;
}
async function listDirJson(dir, max) {
  // v12: static index first — docs/<dir>-index.json off the Pages CDN, zero
  // api.github.com calls (the 123-requests-per-refresh 403 storm is gone).
  // Same {name, meta} shape as the API path; falls back to the API when the
  // index is missing (first deploy) or the fetch fails.
  try {
    const r = await fetch(dir + '-index.json?t=' + Date.now(), { cache: 'no-store' });
    if (r.ok) {
      const idx = await r.json();
      if (idx && Array.isArray(idx.files) && idx.files.length) {
        return idx.files.slice(0, max || 30);
      }
    }
  } catch (e) { /* fall through to the API path */ }
  await __rkTree();
  const cached = __rkTreeCache.get(dir);
  let files;
  if (cached && Date.now() - cached.at < 25000) {
    files = cached.list.slice();
  } else {
    const list = await api(repoPath() + '/contents/' + dir + '?per_page=100').catch(() => []);
    files = (Array.isArray(list) ? list : []).map((x) => ({ name: x.name }));
  }
  const out = [];
  for (const f of files.filter((x) => x.name.endsWith('.json')).slice(0, max || 30)) {
    const ck = dir + '/' + f.name;
    const c = __rkMetaCache.get(ck);
    if (c && Date.now() - c.at < 60000) { out.push(c.entry); continue; }
    try {
      const d = await api(repoPath() + '/contents/' + dir + '/' + f.name);
      const entry = { name: f.name.replace(/\.json$/, ''), meta: JSON.parse(unb64(d.content)) };
      __rkMetaCache.set(ck, { entry, at: Date.now() });
      out.push(entry);
    } catch (e) { out.push({ name: f.name.replace(/\.json$/, ''), meta: {} }); }
  }
  return out;
}
let jobsPollTimer = null;
async function refreshJobs() {
  if (window.__rkJobsBusy) return; // v11 (H11): never overlap Jobs-tab refreshes
  window.__rkJobsBusy = true;
  try {
    const q = await listDirJson('queue', 100);
    fill('#queueTable', q.map((x) =>
      '<tr><td class="mono">' + esc(x.name) + '</td><td>' + esc(fmtDate(x.meta.createdAt)) + '</td>' +
      '<td>' + esc((x.meta.output || {}).aspect + ' ' + ((x.meta.output || {}).resolution || '') + ' ' + ((x.meta.output || {}).fps || '') + 'fps ' + ((x.meta.output || {}).format || 'mp4')) + '</td>' +
      '<td>' + esc(fmtDur(parseDur(x.meta.duration) || 0)) + '</td>' +
      '<td>' + esc(x.meta.attempts || 0) + '</td></tr>').join(''));
  } catch (e) { fill('#queueTable', '<tr><td colspan="5" class="hint">' + esc(e.message) + '</td></tr>'); }
  try {
    const d = await listDirJson('done', 250); // v12.4: ALL finished renders (160+ and growing)
    fill('#doneTable', d.map((x) => {
      const dl = (x.meta.release && x.meta.release.downloads) || [];
      const rel = x.meta.release;
      // v12.6: videos count time — duration + wall-clock + realtime factor
      const durSec = parseDur(x.meta.duration) || 0;
      const rSec = Number(x.meta.renderSec) || 0;
      const rtX = Number(x.meta.realtimeX) || 0;
      const timeCell = rSec
        ? fmtDur(rSec) + (rtX ? ' <span class="hint">(' + rtX.toFixed(1) + '× rt)</span>' : '')
        : '<span class="hint">—</span>';
      return '<tr><td class="mono">' + esc(x.name) + '</td><td>' + esc(fmtDate(x.meta.renderedAt)) + '</td>' +
        '<td>' + (durSec ? esc(fmtDur(durSec)) : '<span class="hint">—</span>') + '</td>' +
        '<td>' + timeCell + '</td>' +
        '<td>' + fmtBytes((x.meta.artifact || {}).sizeBytes) + '</td>' +
        '<td>' + (dl.length
          ? '<a class="btn tiny good" href="' + esc(dl[0]) + '" download>⬇ video</a> ' + (rel ? '<a href="' + esc(rel.url) + '" target="_blank" rel="noopener">release ↗</a>' : '')
          : (x.meta.artifact ? '<span class="hint">artifact (run #' + esc(x.meta.runId || '?') + ')</span>' : '')) + '</td></tr>';
    }).join(''));
  } catch (e) { fill('#doneTable', ''); }
  try {
    const f = await listDirJson('failed', 100);
    fill('#failedTable', f.map((x) =>
      '<tr><td class="mono">' + esc(x.name) + '</td><td>' + esc(x.meta.attempts || '?') + '</td>' +
      '<td><a href="https://github.com/' + settings.owner + '/' + settings.repo + '/actions/runs/' + (x.meta.runId || '') + '" target="_blank" rel="noopener">#' + esc(x.meta.runId || '?') + '</a></td></tr>').join(''));
  } catch (e) { fill('#failedTable', ''); }
  try {
    const runs = { workflow_runs: await getRunsList() };
    const list = runs.workflow_runs || [];
    updateLiveActionsBadge(list);
    // Fetch live job/step breakdown for up to 5 active runs in parallel
    const activeRuns = list.filter((r) => r.status === 'in_progress' || r.status === 'queued' || r.status === 'pending').slice(0, 5);
    const jobDetails = {};
    await Promise.all(activeRuns.map(async (r) => {
      try {
        const jd = await api(repoPath() + '/actions/runs/' + r.id + '/jobs?per_page=20');
        const jobs = jd.jobs || [];
        const runningJob = jobs.find((j) => j.status === 'in_progress') || jobs[0];
        const step = runningJob && (runningJob.steps || []).find((s) => s.status === 'in_progress');
        const doneCount = jobs.filter((j) => j.status === 'completed').length;
        jobDetails[r.id] = { total: jobs.length, done: doneCount, step: step ? step.name : (runningJob ? runningJob.name : '') };
      } catch (e) {}
    }));
    fill('#runsTable', list.map((r) => {
      const det = jobDetails[r.id];
      const elapsed = r.updated_at && r.created_at ? Math.max(0, Math.round((new Date(r.updated_at) - new Date(r.created_at)) / 1000)) : 0;
      const stepHint = det ? ('<div class="hint" style="margin:2px 0 0">' + esc(det.done + '/' + det.total + ' jobs' + (det.step ? ' · ' + det.step : '')) + '</div>') : '';
      return '<tr><td class="mono">#' + r.run_number + ' <span class="hint">' + esc(r.name || '') + '</span></td><td>' + esc(r.event) + '</td>' +
        '<td><span class="badge ' + (r.conclusion === 'success' ? 'success' : r.conclusion ? 'failure' : r.status === 'in_progress' ? 'running' : 'queued') + '"><span class="b-led"></span>' + esc(r.conclusion || r.status) + '</span>' + stepHint + '</td>' +
        '<td>' + esc(fmtDate(r.created_at)) + (elapsed ? ' <span class="hint">(' + elapsed + 's)</span>' : '') + '</td>' +
        '<td><button class="btn small" data-run="' + r.id + '">artifacts</button> <a class="btn small" href="' + r.html_url + '" target="_blank" rel="noopener">logs ↗</a></td></tr>';
    }).join(''));
    $$('#runsTable button[data-run]').forEach((b) => b.addEventListener('click', async () => {
      $('#runIdInput').value = b.dataset.run;
      loadRunArtifacts(Number(b.dataset.run));
    }));
  } catch (e) { fill('#runsTable', '<tr><td colspan="5" class="hint">' + esc(e.message) + '</td></tr>'); }
  finally { window.__rkJobsBusy = false; } // v11 (H11): release the in-flight guard
  refreshProgressTable();
  if (!jobsPollTimer) jobsPollTimer = setInterval(() => {
    // v11 (H11): pause while the tab is hidden or another refresh is in flight
    if (document.hidden || $('#tab-jobs').hidden || window.__rkJobsBusy) return;
    refreshJobs();
  }, 9000);
}
async function refreshProgressTable() {
  const tb = $('#progressTable tbody');
  if (!tb) return;
  const rows = [];
  let list = null;
  try {
    const r = await fetch('progress-index.json?t=' + Date.now(), { cache: 'no-store' });
    if (r.ok) {
      const idx = await r.json();
      if (idx && Array.isArray(idx.files)) list = idx.files.map((f) => ({ name: f.name + '.json', p: f.meta }));
    }
  } catch (e) {}
  if (!list) {
    try {
      const apiList = await api(repoPath() + '/contents/progress?per_page=100');
      list = await Promise.all((Array.isArray(apiList) ? apiList : []).filter((x) => x.name.endsWith('.json')).slice(0, 25).map(async (f) => {
        try { const d = await api(repoPath() + '/contents/progress/' + f.name); return { name: f.name, p: JSON.parse(unb64(d.content)) }; }
        catch (e) { return null; }
      }));
      list = list.filter(Boolean);
    } catch (e) {
      tb.innerHTML = '<tr><td colspan="8" class="hint">progress/ not readable: ' + esc(e.message.slice(0, 80)) + '</td></tr>';
      return;
    }
  }
    if (!list.length) { tb.innerHTML = '<tr><td colspan="8" class="hint">no active renders — progress files appear when a render starts</td></tr>'; return; }
    for (const f of list.slice(0, 60)) { // v12.4: was 25 — the index carries all actives now
      try {
        const p = f.p || {};
        const pct = Math.round(Number(p.percent) || 0);
        const stage = String(p.stage || '?');
        const stageCls = stage === 'done' ? 'ok' : stage === 'failed' ? 'bad' : 'run';
        const eta = Number(p.etaSec);
        const farmNote = stage === 'farm' && p.note ? (' · <b style="color:#62f0c6">' + esc(String(p.note).slice(0, 80)) + '</b>') : '';
        rows.push('<tr><td class="mono">' + esc(p.id || f.name.replace(/\.json$/, '')) + '</td>' +
          '<td><span class="badge ' + (stage === 'done' ? 'success' : stage === 'failed' ? 'failure' : 'running') + '"><span class="b-led"></span>' + esc(stage) + '</span></td>' +
          '<td style="min-width:110px"><div class="pbar"><div class="pfill ' + stageCls + '" style="width:' + pct + '%"></div><span class="ptxt">' + pct + '%</span></div></td>' +
          '<td class="mono">' + (p.framesDone != null ? p.framesDone + '/' + (p.framesTotal || '?') : '—') + '</td>' +
          '<td class="mono">' + (p.minutesRendered != null ? p.minutesRendered + 'm' : '—') + '</td>' +
          '<td class="mono">' + (isFinite(eta) && eta > 0 && stage !== 'done' ? '≤' + (eta > 90 ? Math.round(eta / 60) + 'm' : eta + 's') : '—') + '</td>' +
          '<td class="hint" style="max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + (p.note ? esc(String(p.note).slice(0, 90)) : '—') + farmNote + '</td>' +
          '<td class="hint">' + esc(fmtDate(p.updatedAt)) + (p.download ? ' · <a href="' + esc(p.download) + '" download>⬇</a>' : '') + '</td></tr>');
      } catch (e) { /* skip unreadable */ }
    }
    tb.innerHTML = rows.join('') || '<tr><td colspan="8" class="hint">no active renders</td></tr>';
}

function updateLiveActionsBadge(runs) {
  const b = $('#liveActionsBadge');
  const txt = $('#liveActionsText');
  if (!b || !txt) return;
  const active = (runs || []).filter((r) => r.status === 'in_progress' || r.status === 'queued' || r.status === 'pending' || r.status === 'waiting');
  b.classList.toggle('is-active', active.length > 0);
  txt.textContent = active.length ? (active.length + ' action' + (active.length === 1 ? '' : 's') + ' live') : 'actions idle';
}
async function refreshLiveActionsBadge() {
  try {
    const runs = await getRunsList();
    updateLiveActionsBadge(runs);
  } catch (e) {}
}
window.RK_REFRESH_LIVE_ACTIONS = refreshLiveActionsBadge;
const lab = $('#liveActionsBadge');
if (lab) lab.addEventListener('click', () => activateTab('jobs'));
setTimeout(refreshLiveActionsBadge, 1200);
setInterval(() => { if (!document.hidden) refreshLiveActionsBadge(); }, 15000); // v11 (H11): pause when hidden

$('#btnRefreshJobs').addEventListener('click', refreshJobs);
$('#btnLoadArtifacts').addEventListener('click', () => {
  const id = Number($('#runIdInput').value.trim());
  if (id) loadRunArtifacts(id);
});
async function loadRunArtifacts(runId) {
  try {
    const arts = await api(repoPath() + '/actions/runs/' + runId + '/artifacts?per_page=100');
    renderArtifacts('#runArtifactsTable', arts.artifacts || []);
  } catch (e) { toast('Could not load artifacts: ' + e.message + ' (needs a token in Settings)', 'err'); }
}

/* ---------------- Assets tab ---------------- */
let assetsInit = false;
function initAssetsTab() {
  if (!assetsInit) { assetsInit = true; buildSfxBank(); checkApiStatus(); }
}
function buildSfxBank() {
  const bank = $('#sfxBank'), bb = $('#bgmBank');
  if (!window.RKSfx || !bank || !bb) return;
  const names = window.RKSfx.names();
  bank.innerHTML = names.filter((n) => !['dark', 'tense', 'lofi'].includes(n)).map((n) =>
    '<button class="btn tiny sfx-pill" data-sfx="' + n + '">▶ ' + esc(n) + '</button>').join('');
  bb.innerHTML = ['dark', 'tense', 'lofi'].map((n) =>
    '<button class="btn tiny sfx-pill" data-bgm="' + n + '">♪ bgm:' + esc(n) + '</button> <button class="btn tiny" data-bgmstop="1">■ stop</button>').join('');
  $$('[data-sfx]', bank).forEach((b) => b.addEventListener('click', () => {
    window.RKSfx.play(b.dataset.sfx, 0.9);
  }));
  $$('[data-bgm]', bb).forEach((b) => b.addEventListener('click', () => {
    window.RKSfx.stopAll(); window.RKSfx.startBgm(b.dataset.bgm, 0.3);
  }));
  $$('[data-bgmstop]', bb).forEach((b) => b.addEventListener('click', () => window.RKSfx.stopAll()));
}
async function checkApiStatus() {
  const tb = $('#apiStatusTable tbody');
  if (!tb) return;
  // v6: the API hub owns the table
  if (window.RK_APIS) {
    const rows = await RK_APIS.status();
    // v12.6: 'unreachable' for down services (the relay), 'set key' only for
    // services that genuinely need a key.
    const live = (v, hint) => v === true ? '<span class="badge success"><span class="b-led"></span>live · keyless</span>'
      : v ? '<span class="badge success"><span class="b-led"></span>live</span>'
      : (hint && !/Settings/.test(hint) ? '<span class="badge failure">unreachable</span>' : '<span class="badge queued">set key</span>');
    tb.innerHTML = rows.map((r) => '<tr><td class="mono">' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td><td class="hint">' + live(r[2], r[3]) + (r[3] ? ' <span class="hint">' + esc(r[3]) + '</span>' : '') + '</td></tr>').join('');
    return;
  }
  const rows = [
    ['openverse', 'CC stock search (default)', check(() => fetch('https://api.openverse.org/v1/images/?q=test&page_size=1', { signal: AbortSignal.timeout(8000) }).then((r) => r.ok))],
    ['picsum', 'keyless photo fallback', check(() => fetch('https://picsum.photos/seed/x/10/10', { signal: AbortSignal.timeout(8000) }).then((r) => r.ok))],
    ['pollinations', 'keyless AI image gen', check(() => fetch('https://image.pollinations.ai/prompt/test?width=64&height=64&nologo=true', { signal: AbortSignal.timeout(30000) }).then((r) => r.ok))],
    ['pixabay', 'stock search upgrade', Promise.resolve(null)],   // secret-gated
    ['unsplash', 'stock search upgrade', Promise.resolve(null)],
    ['pexels', 'stock search upgrade', Promise.resolve(null)],
    ['ffmpeg SFX synth', '34 sounds + 3 bgm beds — local', Promise.resolve(true)],
    ['GitHub API', 'repo + renders backend', check(() => api(repoPath()).then(() => true).catch(() => false))]
  ];
  function check(fn) { return fn().catch(() => false); }
  tb.innerHTML = rows.map((r) => '<tr><td class="mono">' + r[0] + '</td><td>' + r[1] + '</td><td class="hint">checking…</td></tr>').join('');
  await Promise.all(rows.map(async (r, i) => {
    const v = await r[2];
    const cell = tb.children[i] && tb.children[i].children[2];
    if (!cell) return;
    if (v === null) cell.innerHTML = '<span class="badge queued">repo secret</span> <span class="hint">set PIXABAY_API_KEY etc. to enable</span>';
    else if (v) cell.innerHTML = '<span class="badge success"><span class="b-led"></span>live · keyless</span>';
    else cell.innerHTML = '<span class="badge failure">unreachable</span>';
  }));
}

async function stockSearch(query, source) {
  // v6: everything routes through the API hub (apis.js) — same sources + keyless upgrades
  if (window.RK_APIS) {
    try { return await RK_APIS.searchImages(query, source); }
    catch (e) { if (!/needs a free API key/.test(e.message)) throw e; toast(e.message, 'err'); return []; }
  }
  if (source === 'picsum') {
    return [{ thumb: 'https://picsum.photos/seed/' + encodeURIComponent(query.replace(/\W+/g, '-')) + '/320/180', full: 'https://picsum.photos/seed/' + encodeURIComponent(query.replace(/\W+/g, '-')) + '/1600/900', alt: query }];
  }
  if (source === 'pollinations') {
    return [{ thumb: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(query) + '?width=320&height=180&nologo=true', full: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(query) + '?width=1920&height=1080&nologo=true', alt: query }];
  }
  // openverse (CORS-friendly public CC search)
  const res = await fetch('https://api.openverse.org/v1/images/?q=' + encodeURIComponent(query) + '&page_size=12&mature=false', { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const d = await res.json();
  return (d.results || []).map((r) => ({ thumb: r.thumbnail || r.url, full: r.url, alt: (r.title || '').slice(0, 60) }));
}
function renderAssetGrid(el, items, onPick) {
  el.innerHTML = items.map((it, i) =>
    '<div class="asset-cell" data-i="' + i + '"><img src="' + esc(it.thumb) + '" alt="' + esc(it.alt || '') + '" loading="lazy"><span class="asset-cap">' + esc(it.alt || '') + '</span></div>'
  ).join('') || '<p class="hint">no results — try another query/source</p>';
  $$('.asset-cell', el).forEach((c) => c.addEventListener('click', () => onPick(items[Number(c.dataset.i)])));
}
$('#stGo') && $('#stGo').addEventListener('click', async () => {
  const q = $('#stQuery').value.trim(), src = $('#stSource').value;
  if (!q) return toast('type a query first', 'err');
  $('#stResults').innerHTML = '<p class="hint">searching ' + esc(src) + '…</p>';
  try {
    const items = await stockSearch(q, src);
    renderAssetGrid($('#stResults'), items, (it) => {
      addRow('assets', { id: 'img' + Date.now().toString(36).slice(-4), url: it.full, kind: 'image' });
      toast('Added as asset — find it in the Render tab "Named assets"', 'ok');
    });
  } catch (e) { $('#stResults').innerHTML = '<p class="hint">search failed: ' + esc(e.message) + ' — try picsum/pollinations</p>'; }
});
$('#genGo') && $('#genGo').addEventListener('click', () => {
  const p = $('#genPrompt').value.trim();
  if (!p) return toast('type a prompt first', 'err');
  const size = ($('#genSize').value || '1920x1080').split('x');
  const seed = Number($('#genSeed').value) || 42;
  const variants = [seed, seed + 1, seed + 2, seed + 3];
  const items = variants.map((s) => ({
    thumb: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(p) + '?width=320&height=' + Math.round(320 * size[1] / size[0]) + '&seed=' + s + '&nologo=true',
    full: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(p) + '?width=' + size[0] + '&height=' + size[1] + '&seed=' + s + '&nologo=true',
    alt: 'seed ' + s
  }));
  renderAssetGrid($('#genResults'), items, (it) => {
    addRow('assets', { id: 'gen' + Date.now().toString(36).slice(-4), url: it.full, kind: 'image' });
    toast('Added as asset (URL is deterministic — the engine regenerates the same image at render time)', 'ok');
  });
});

/* bgm quick links — v12: never silently no-op. If WebAudio is unavailable we
   still SHOW the user what would have been previewed instead of a dead link. */
['tryBgmDark', 'tryBgmTense', 'tryBgmLofi'].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.cursor = 'pointer';
  el.addEventListener('click', (e) => {
    e.preventDefault();
    const name = id.replace('tryBgm', '').toLowerCase();
    if (!window.RKSfx || !window.RKSfx.startBgm) {
      toast('bgm:' + name + ' — synthesized bed; audio preview unavailable in this browser, but the engine renders it at render time', 'ok');
      return;
    }
    window.RKSfx.stopAll();
    window.RKSfx.startBgm(name, 0.3);
    toast('Previewing bgm:' + name + ' — synthesized in your browser; the engine synthesizes the same bed at render time', 'ok');
  });
});
const osb = document.getElementById('openSfxBank');
if (osb) osb.addEventListener('click', (e) => { e.preventDefault(); activateTab('assets'); const bank = $('#sfxBank'); if (bank) bank.scrollIntoView({ behavior: 'smooth', block: 'center' }); });

/* ---------------- guide ---------------- */
let guideLoaded = false;
async function loadGuide() {
  if (guideLoaded) return;
  try {
    const res = await fetch('guide.html');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    $('#guideContent').innerHTML = await res.text();
    guideLoaded = true;
  } catch (e) {
    $('#guideContent').innerHTML = '<p>Guide failed to load (' + esc(e.message) + '). Read it in the repo: <a href="https://github.com/' + settings.owner + '/' + settings.repo + '/blob/' + settings.branch + '/README.md" target="_blank" rel="noopener">README.md</a></p>';
  }
}

/* =====================================================================
 * AGENT CONSOLE (agentic harness — local commands + optional model)
 * =================================================================== */
const HELP_TEXT =
'**RenderKit Agent Console v9** — AI Agents: zero sandbox installs needed!\n' +
'Local commands (all run live in this browser / on the RenderKit farm):\n' +
'`/help` — this list\n' +
'`/kokoro af_heart Hello world` — synthesize studio Kokoro Neural TTS VO + captions (supports blends like `af_heart:0.6+am_michael:0.4@1.1`)\n' +
'`/speech vadCut=on style=hormozi-pop` — toggle WhisperX word alignment, faster-whisper transcription & Silero VAD jumpcut\n' +
'`/sfxlist` — all 34 synth sound names\n' +
'`/sfx whoosh` — hear one\n' +
'`/search city skyline night` — stock images (openverse / wikimedia / pexels…)\n' +
'`/video drone city aerial` — STOCK FOOTAGE search (wikimedia keyless)\n' +
'`/audio cinematic drums` — CC music & SFX search (openverse audio)\n' +
'`/voice The market crashed in 1987…` — draft timed tts: voiceover tracks + captions\n' +
'`/gen cinematic gold vault` — AI-generate images (keyless)\n' +
'`/farm` — v10.1 KAGGLE GPU FARM: SDXL (Karras 24-step) / Z-Image-Turbo / MMAudio / ACE-Step + premade Kokoro voices + snippets for `ai:` / `gen:` sources\n' +
'`/storage` — list your repo uploads (GitHub storage)\n' +
'`/thumbs neon|viral|code|bold` — set thumbnail style on the job\n' +
'`/design viral thumbnail: WHY BITCOIN WILL HIT $500K` — v7 GRAPHICS: drafts a thumbnail/banner/logo/carousel/post in the Design tab (AI or code template)\n' +
'`/brand` — show the Brand Kit (colors · typography · logo)\n' +
'`/timeline finance-doc` — load a full timeline preset into the Studio editor\n' +
'`/timeline-list` — list the 13 presets\n' +
'`/example v3-finance-doc` — load a full example job into the Render form\n' +
'`/schema` — the job JSON cheat-sheet\n' +
'`/build a 12s vertical reel about compound interest with word ticks` — local builder: drafts a complete timeline job (graphics auto-route to /design)\n' +
'`/progress` — live render progress table\n' +
'`/done` — finished jobs + public download links\n' +
'`/submit` — validate & submit the current job (the preset key does it automatically)\n' +
'Any other message goes to the built-in keyless AI (Pollinations); a custom OpenAI-compatible endpoint (Settings) always wins. The model can also emit ```rkaction {"do":"..."} ``` blocks executed here: fill / search / video / voice / gen / timeline / thumbs / design / storage / submit.';

function chatPush(role, html) {
  const box = $('#chatMsgs');
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  if (role === 'user') div.textContent = html;
  else div.innerHTML = renderMarkdownLite(html);
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}
function renderMarkdownLite(text) {
  // minimal: `code`, **bold**, line breaks, ```blocks``` handled by caller
  // v11 (L6): some callers pre-escape with esc() — normalize those entities once
  // first so output never shows double-escaped &#39;/&amp; artifacts.
  let s = esc(String(text).replace(/&(amp|lt|gt|quot|#39);/g, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }[m])));
  // v11 (M24): v10 UN-ESCAPED fenced bodies before innerHTML — a fenced block
  // containing raw HTML became live DOM (XSS with access to localStorage tokens).
  // Fenced code stays escaped inside <pre>.
  s = s.replace(/```(\w*)\n([\s\S]*?)```/g, (m, l, body) => '<pre>' + body + '</pre>');
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/\n/g, '<br>');
  return s;
}
function extractActions(reply) {
  const out = [];
  const re = /```rkaction\s*([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(String(reply || '')))) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (Array.isArray(parsed)) out.push(...parsed);
      else if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch (e) {}
  }
  return out;
}
function extractAction(reply) {
  const all = extractActions(reply);
  return all.length ? all[0] : null;
}

async function handleCommand(cmdline) {
  const [rawCmd, ...rest] = cmdline.trim().split(/\s+/);
  const arg = cmdline.trim().slice(rawCmd.length).trim();
  const cmd = rawCmd.toLowerCase();
  if (!cmd.startsWith('/')) return null; // not a local command
  switch (cmd) {
    case '/help': return HELP_TEXT;
    case '/sfxlist': {
      const n = window.RKSfx ? window.RKSfx.names() : [];
      return '**31 SFX** (use as `sfx:<name>`):\n' + n.filter((x) => !['dark', 'tense', 'lofi'].includes(x)).join(', ') +
        '\n\n**3 BGM beds** (use as `bgm:<name>`): dark, tense, lofi';
    }
    case '/sfx': {
      if (window.RKSfx) window.RKSfx.play(arg.toLowerCase(), 0.9);
      return 'playing `sfx:' + arg + '` (WebAudio preview — the engine synthesizes it with ffmpeg at render time)';
    }
    case '/search': {
      const src = rest[0] && /^(openverse|wikimedia|picsum|pollinations|pexels|pixabay|unsplash)$/i.test(rest[0]) ? rest.shift() : 'openverse';
      // v11 (M21): `arg` was computed BEFORE the source token was shifted, so
      // '/search wikimedia golden gate bridge' searched 'wikimedia golden gate bridge'.
      const q = rest.join(' ').trim();
      const items = await stockSearch(q, src).catch((e) => { throw new Error('search failed: ' + e.message); });
      chatPush('assistant', '**' + src + ' results** for "' + esc(q) + '" — click an image to add it as an asset:');
      const grid = document.createElement('div');
      grid.className = 'asset-grid';
      renderAssetGrid(grid, items, (it) => {
        addRow('assets', { id: 'img' + Date.now().toString(36).slice(-4), url: it.full, kind: 'image' });
        toast('Asset added (Render tab)', 'ok');
      });
      $('#chatMsgs').appendChild(grid);
      $('#chatMsgs').scrollTop = 1e9;
      return null;
    }
    case '/video': { // v6 — STOCK FOOTAGE search (keyless wikimedia; pexels/pixabay with keys)
      if (!window.RK_APIS) return 'apis.js not loaded';
      const items = await RK_APIS.searchVideos(arg, 'wikimedia').catch((e) => []);
      if (!items.length) return 'no footage found — try another query';
      chatPush('assistant', '**stock footage** (wikimedia, keyless) for "' + esc(arg) + '" — click to add as a timeline VIDEO track:');
      const grid = document.createElement('div');
      grid.className = 'asset-grid';
      renderAssetGrid(grid, items, (it) => {
        if (window.RK_ADD_STOCK_VIDEO) window.RK_ADD_STOCK_VIDEO(it.full, it.meta || {});
        else addRow('assets', { id: 'vid' + Date.now().toString(36).slice(-4), url: it.full, kind: 'video' });
      });
      $('#chatMsgs').appendChild(grid);
      $('#chatMsgs').scrollTop = 1e9;
      return null;
    }
    case '/audio': { // v6 — CC music / SFX search
      if (!window.RK_APIS) return 'apis.js not loaded';
      const items = await RK_APIS.searchAudio(arg).catch((e) => []);
      if (!items.length) return 'no audio found — try another query';
      chatPush('assistant', '**CC audio** (openverse) for "' + esc(arg) + '" — click to add as a BGM track:');
      const grid = document.createElement('div');
      grid.className = 'asset-grid';
      renderAssetGrid(grid, items, (it) => {
        addRow('bgm', { src: it.full, volume: 0.3 });
        toast('BGM track added (Audio card)', 'ok');
      });
      $('#chatMsgs').appendChild(grid);
      $('#chatMsgs').scrollTop = 1e9;
      return null;
    }
    case '/kokoro':
    case '/voice': { // v9 — draft Kokoro Neural TTS (or tts:) voiceover + WhisperX-aligned captions
      if (!arg) return 'usage: /kokoro [voice_id[@speed]] <narration text> — e.g. `/kokoro af_heart:0.6+am_michael:0.4@1.1 Wait until you see this chart.`';
      if (!window.RK_VO_FILL) return 'voiceover.js not loaded';
      const tokens = arg.trim().split(/\s+/);
      let voiceSpec = (window.RKVoice && RKVoice.activeKokoroSpec && RKVoice.activeKokoroSpec()) || 'af_heart';
      let script = arg.trim();
      if (/^[a-z]{1,2}_[a-z0-9_+.:-]+(?:@\d+(?:\.\d+)?)?$/i.test(tokens[0]) && tokens.length > 1) {
        voiceSpec = tokens[0].toLowerCase();
        script = tokens.slice(1).join(' ');
      }
      const secs = (window.RK_APIS && RK_APIS.speakSeconds) || ((t) => Math.max(0.6, String(t).split(/\s+/).length / 2.7));
      const lines = String(script).split(/\n+|(?<=[.!?])\s+(?=[A-Z])/).map((x) => x.trim()).filter(Boolean).slice(0, 40);
      let t = 0; const voRows = []; const caps = [];
      for (const line of lines) {
        const d = secs(line);
        voRows.push({ src: 'kokoro:' + voiceSpec + ':' + line, start: +t.toFixed(2), volume: 1 });
        caps.push({ start: +t.toFixed(2), end: +(t + d).toFixed(2), text: line });
        t += d + 0.25;
      }
      window.RK_VO_FILL(voRows, caps, t);
      return 'drafted **' + voRows.length + ' Kokoro voiceover track(s)** (`' + voiceSpec + '`, WhisperX word-aligned) + ' + caps.length + ' captions (' + t.toFixed(1) + 's narration).';
    }
    case '/speech': { // v9 — toggle WhisperX / faster-whisper / Silero VAD settings
      const a = (arg || '').toLowerCase();
      if ($('#spVadCut') && /vadcut|jumpcut|cut/.test(a)) $('#spVadCut').checked = !/off|false/.test(a);
      if ($('#spTranscribe') && /transcribe/.test(a)) $('#spTranscribe').value = /off/.test(a) ? 'off' : 'on';
      if ($('#spAlign') && /align/.test(a)) $('#spAlign').value = /off/.test(a) ? 'off' : 'on';
      const stM = /style[=:]([a-z-]+)/.exec(a);
      if (stM && $('#spCaptionStyle')) $('#spCaptionStyle').value = stM[1];
      return 'v9 Speech AI updated: align=' + ($('#spAlign') ? $('#spAlign').value : 'auto') +
        ', transcribe=' + ($('#spTranscribe') ? $('#spTranscribe').value : 'auto') +
        ', vadCut=' + ($('#spVadCut') ? $('#spVadCut').checked : false) +
        ', captionStyle=' + ($('#spCaptionStyle') ? $('#spCaptionStyle').value : 'hormozi-pop');
    }
    case '/storage': { // v6 — list repo uploads
      if (!window.RKStorage) return 'storage.js not loaded';
      const files = await RKStorage.list().catch((e) => []);
      if (!files.length) return 'no uploads yet — drop files on the Studio timeline editor or use the Assets tab';
      return '**' + files.length + ' uploads** (GitHub repo storage — permanent raw URLs):\n' +
        files.slice(0, 15).map((f) => '- `' + f.name + '` · ' + fmtBytes(f.size || 0)).join('\n');
    }
    case '/thumbs': { // v6 — set thumbnail style on the current job
      const styles = ['bold', 'dark', 'neon', 'clean', 'minimal', 'viral', 'code'];
      const s = (arg || '').toLowerCase().trim();
      if (!styles.includes(s)) return 'usage: /thumbs ' + styles.join(' | ');
      const el = $('#fThumbMode');
      const title = ($('#fThumbTitle') && $('#fThumbTitle').value) || '';
      if (el) {
        el.value = s === 'bold' ? 'true' : s === 'dark' ? 'dark' : s === 'neon' ? 'neon' : s === 'clean' ? 'clean' : s;
        if (el.value !== s) { el.value = s; } // custom styles pass through if the select has them
      }
      // ensure custom styles survive by writing the hidden job override
      window.RK_THUMBS_STYLE = s;
      return 'thumbnail style set to **' + s + '** (' + (title || 'uses notes/job title') + ') — 4 candidates render with the video.';
    }
    case '/farm': {
      chatPush('assistant', '**v10.1 Kaggle GPU Farm (Premade Voices Only)** — `ai:` / `gen:` sources render on auto-pushed T4 x2 notebooks (SDXL Karras 24-step default / opt-in Z-Image-Turbo · MMAudio SFX · ACE-Step v1.5 music). Voiceover uses **54+ premade Kokoro neural voices** on fast CPU (no voice cloning GPU burn).\n' +
        '```json\n' +
        '{ "farm": { "parallel": 2, "style": "35mm editorial film photography, natural contrast, crisp focus",\n' +
        '            "images": [{ "id": "hero", "prompt": "aerial drone view over glowing volcanic caldera at dawn, sharp relief", "seed": 11 }] },\n' +
        '  "audio": { "sfx": [{ "src": "gen:deep cinematic sub impact", "at": 0.2 }],\n' +
        '            "bgm": [{ "src": "gen:modern documentary electronic pulse, instrumental", "volume": 0.28 }],\n' +
        '            "vo":  [{ "src": "kokoro:af_heart:0.6+am_michael:0.4:Narrate this farm render.", "start": 0.35 }] },\n' +
        '  "timeline": { "tracks": [{ "type": "image", "gen": { "prompt": "macro silicon processor wafer under clean amber studio light", "engine": "kaggle" }, "start": 0, "end": 4 }] } }\n' +
        '```\n' +
        'Aspect ratio (1080x1920 vs 1920x1080) inherits automatically from `output.aspect`. Full spec: Farm tab + llms.txt.');
      break;
    }
    case '/gen': {
      const items = [42, 43, 44, 45].map((seed) => ({
        thumb: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(arg) + '?width=320&height=180&seed=' + seed + '&nologo=true',
        full: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(arg) + '?width=1920&height=1080&seed=' + seed + '&nologo=true',
        alt: 'seed ' + seed
      }));
      chatPush('assistant', '**AI images** (pollinations, keyless) — click to add as asset:');
      const grid = document.createElement('div');
      grid.className = 'asset-grid';
      renderAssetGrid(grid, items, (it) => {
        addRow('assets', { id: 'gen' + Date.now().toString(36).slice(-4), url: it.full, kind: 'image' });
        toast('Asset added (Render tab)', 'ok');
      });
      $('#chatMsgs').appendChild(grid);
      $('#chatMsgs').scrollTop = 1e9;
      return null;
    }
    case '/timeline-list': {
      const p = window.RKStudio && window.RKStudio.PRESETS;
      return p ? '**' + Object.keys(p).length + ' timeline presets**:\n' + Object.keys(p).map((k) => '- `' + k + '`').join('\n') : 'studio not loaded';
    }
    case '/timeline': {
      const p = (window.RKStudio && window.RKStudio.PRESETS) || {};
      const key = arg.toLowerCase().replace(/\s+/g, '-');
      if (!p[key]) return 'unknown preset — try /timeline-list';
      const tl = p[key];
      document.getElementById('tlJson').value = JSON.stringify(tl, null, 2);
      window.RK_GUI_USE_TIMELINE(tl);
      return 'timeline preset **' + key + '** loaded into the Studio editor AND attached to the job. Preview it in the Render tab. Edit the JSON in Studio, then "→ Use in Render tab".';
    }
    case '/example': {
      try {
        const txt = await rawText('examples/' + arg.replace(/^v3-?/, '') + '.json');
        fillForm(JSON.parse(txt));
        return 'example **' + arg + '** loaded into the Render form';
      } catch (e) { return 'example not found — the list is in the Render tab example picker'; }
    }
    case '/schema': {
      return '```json\n' + JSON.stringify({
        id: 'rk-myvideo', createdAt: new Date().toISOString(),
        output: { aspect: '16:9', resolution: '1080p', fps: 30, format: 'mp4', thumbnails: { count: 4, style: 'bold', title: 'THUMB TITLE' } },
        duration: '12', engine: { workers: 4 },
        timeline: {
          background: '#05060a',
          fonts: [{ family: 'Archivo Black', gfont: true }],
          camera: { keyframes: [{ t: 0, zoom: 1 }, { t: 12, zoom: 1.08, x: .04, y: -.02 }] },
          parallax: 1, fx: { grain: .05, vignette: .5, letterbox: .05 },
          tracks: [
            { type: 'image', search: { query: '…', source: 'openverse', pick: 0 }, start: 0, end: 6, z: -30, w: 1, fit: 'cover', kenburns: true },
            { type: 'image', gen: { prompt: '…', w: 1920, h: 1080, seed: 42 }, start: 6, end: 12, z: -30, w: 1, fit: 'cover' },
            { type: 'text', text: 'KINETIC HEADLINE', start: .3, end: 4, kinetic: 'popWords', stagger: .08, emphasis: ['HEADLINE'], style: { size: 9, color: '#fff', family: 'Archivo Black', y: .4 } },
            { type: 'counter', from: 0, to: 2500000000, start: .5, end: 8, prefix: '$', style: { size: 12, color: '#7df9ff', y: .62 } },
            { type: 'shape', shape: 'underline', start: .5, end: 4, style: { color: '#ffd54a', x: .5, y: .52, w: .4 } },
            { type: 'audio', src: 'sfx:impact', at: .1, volume: .9 },
            { type: 'audio', src: 'sfx:whoosh', at: 5.9, volume: .7 },
            { type: 'bgm', src: 'bgm:dark', start: 0, volume: .3 },
            { type: 'vo', src: 'https://…/vo.mp3', start: 0, volume: 1 }
          ],
          transitions: [{ at: 6, type: 'ink', dur: .6 }]
        },
        audio: { vo: [{ src: '…', start: 0 }], bgm: [{ src: 'bgm:dark', volume: .28 }], sfx: [{ src: 'sfx:impact', at: 2 }], autoSfx: { src: 'sfx:tick', per: 'caption', volume: .16 }, duck: { enabled: true } },
        captions: [{ start: .2, end: 2.4, text: 'caption text' }],
        watermark: { text: '© me', position: 'bottom-right' },
        publish: { gdrive: { folderId: '…' } }
      }, null, 1).slice(0, 12000) + '\n```\n\n**v9 Speech AI block (`speech` + `kokoro:`)**:\n```json\n' + JSON.stringify({
        audio: { vo: [{ src: 'kokoro:af_heart:0.6+am_michael:0.4@1.1:Your hook line here.', start: 0, volume: 1 }] },
        speech: { align: true, vad: true, vadCut: true, transcribe: false, model: 'base', language: 'en', autoCaptions: true, captionStyle: 'hormozi-pop', wordsPerCaption: 4 }
      }, null, 1) + '\n```\n\n**v7 graphic job** (thumbnail / banner / logo / carousel / post / story — rendered as still PNG/JPG):\n```json\n' + JSON.stringify({
        id: 'rk-mygraphic',
        notes: 'design · thumbnail — MY BIG TITLE',
        output: { kind: 'graphic', width: 1280, height: 720, fps: 30, format: 'png' },
        graphic: { slides: 3 },
        duration: 1.5,
        html: '<!doctype html>…static design; slides marked data-slide="0..2"…',
        background: '#000000',
        settleMs: 400
      }, null, 1) + '\n```';
    }
    case '/build': {
      // v7: graphic requests (thumbnail/banner/logo/carousel/post) route to the Design studio
      if (/\b(thumbnail|banner|logo|carousel|instagram post|ig post|single post|story cover|reel cover|twitter header|x header)\b/i.test(arg || '')) {
        return handleCommand('/design ' + (arg || '').replace(/^\s*build\s+/i, ''));
      }
      const job = localBuilder(arg || cmdline);
      fillForm(job);
      return 'drafted a complete **timeline job** from your description and loaded it into the form. Check the preview, adjust anything, then `/submit`.\n\n- aspect: ' + job.output.aspect + ' · duration: ' + job.duration + 's (v10: full-length by default — scene tracks cover every second)\n- chapters: ' + (job.timeline.tracks || []).filter((t) => t.type === 'image').length + ' · tracks: ' + (job.timeline.tracks || []).length + ' · sfx: ' + (job.timeline.tracks || []).filter((t) => t.type === 'audio').length + ' · bgm: ' + ((job.timeline.tracks || []).some((t) => t.type === 'bgm') ? 'yes' : 'no') + (job.engine && job.engine.chunked ? ' · chunked x' + job.engine.chunked : '');
    }
    case '/design': { // v7 — graphics: thumbnail/banner/logo/carousel/post/story
      if (!window.RK_DESIGN_APPLY) return 'design.js not loaded';
      if (!arg) return 'usage: /design viral thumbnail: WHY BITCOIN WILL HIT $500K — types: thumbnail · banner · logo · carousel · post · portrait · story · twitter';
      const cfg = RK_DESIGN_APPLY(arg);
      return 'drafted a **' + (cfg.type) + ' graphic** (' + cfg.style + ' style) in the Design tab — check the preview, then "→ Send to Render tab" or "▶ Render now". The AI director can also write these from any chat prompt (output.kind: "graphic").';
    }
    case '/brand': { // v7 — show the brand kit
      const s = (window.RKBrand && RKBrand.summary && RKBrand.summary()) || '';
      if (!window.RKBrand) return 'brand.js not loaded';
      if (!s) { activateTab('brand'); return 'Brand Kit is empty — the Brand tab is open: set name, colors, fonts and logo. Every AI prompt, template and builder reads it automatically.'; }
      activateTab('brand');
      return '**Brand Kit (active)**\n' + s + '\n\nInjected into: AI-director prompts · Design-tab templates · the local builder — unless a prompt overrides it.';
    }
    case '/progress': { refreshProgressTable(); activateTab('jobs'); return 'opening the Jobs tab — live progress table'; }
    case '/done': { refreshJobs(); activateTab('jobs'); return 'opening the Jobs tab — done table has public ⬇ links'; }
    case '/submit': {
      const job = collectJob();
      const errs = validateJob(job);
      if (errs.length) return '✗ fix first:\n' + errs.map((e) => '- ' + e).join('\n');
      $('#btnSubmit').click();
      return 'submitting ' + job.id + '… (keyless flow if no token is set)';
    }
    default:
      return 'unknown command — /help lists everything';
  }
}

/* local builder: description -> complete timeline job (deterministic heuristics)
 * v10 FIX: agents used to build 10-30s videos (duration regex only matched
 * "N s|sec", capped at 60, ignored "1 min"/"1:30"/"2 minutes"; and a single
 * 6s image track covered almost nothing). Now: full duration grammar
 * (min/sec/clock/1m30s/hour), default FULL 1-MINUTE video, cap 10 min with
 * auto chunk fan-out >= 4 min, and chaptered image tracks covering the WHOLE
 * timeline (one scene per ~6s with its own search query). */
function parseAgentDuration(desc, fallback) {
  const d = String(desc || '').toLowerCase().replace(/,/g, ' ');
  // "1:30" / "2:05" / "1:30:00" clock spellings
  const clock = /(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?/.exec(d);
  if (clock) {
    const a = +clock[1], b = +clock[2], c = clock[3] != null ? +clock[3] : null;
    return c != null ? a * 3600 + b * 60 + c : a * 60 + b;
  }
  // "1h 5m", "2 hours", "90 seconds", "1 min", "45 secs", "1m30s", "half a minute"
  if (/half a minute|half-minute/.test(d)) return 30;
  let total = 0, matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/g;
  let m;
  while ((m = re.exec(d))) {
    const n = parseFloat(m[1]);
    const u = m[2].toLowerCase();
    total += n * (u[0] === 'h' ? 3600 : u[0] === 'm' ? 60 : 1);
    matched = true;
  }
  if (matched) return total;
  if (/\b(one|a single|full)\s+minute\b/.test(d) || /\b1\s*minute\b/.test(d)) return 60;
  return fallback;
}
function localBuilder(desc) {
  const d = String(desc || '').toLowerCase();
  const vertical = /(vertical|reel|short|tiktok|9:16)/.test(d);
  const fast = !(d.includes('slow') || /(lofi|chill|calm)/.test(d));
  // v10: full duration grammar; agents default to a FULL 1-minute video
  const durRaw = parseAgentDuration(desc, 60);
  const dur = Math.min(600, Math.max(4, Math.round(durRaw * 10) / 10));
  const topic = (desc || 'the story').replace(/\b(a|an|the)\b/gi, '').replace(/\b(fast|quick|vertical|reel|short|minute|minutes|seconds?|long|video)\b/gi, '').replace(/\d+[:msh]?\d*\s*(min|sec|hour)?s?\b/gi, '').trim() || 'money';
  // v7: brand kit drives the local builder's fonts + colors when active
  const BR = (window.RKBrand && RKBrand.get()) || null;
  const headingFont = (BR && BR.fonts && BR.fonts.heading) || 'Archivo Black';
  const accentColor = (BR && BR.colors && BR.colors.accent) || '#7df9ff';
  const primaryColor = (BR && BR.colors && BR.colors.primary) || '#7c5cff';
  // v10: chaptered scenes covering the WHOLE duration (~6s each, varied stock)
  const chapterLen = Math.max(4, Math.min(8, Math.round(dur / Math.max(4, Math.ceil(dur / 6)))));
  const nChapters = Math.max(1, Math.ceil(dur / chapterLen));
  const shotFramings = [
    'wide establishing landscape view',
    'close-up hardware or object detail',
    'editorial architectural interior',
    'aerial overhead perspective',
    'studio portrait lighting subject',
    'precision craft process action',
    'high-contrast silhouette horizon',
    'clean minimalist composition'
  ];
  const imgTracks = [];
  for (let c = 0; c < nChapters; c++) {
    imgTracks.push({
      type: 'image',
      search: { query: (topic.slice(0, 44) + ' ' + shotFramings[c % shotFramings.length]).slice(0, 72), source: 'openverse', pick: c % 4 },
      start: c * chapterLen, end: Math.min(dur, (c + 1) * chapterLen),
      z: -30, w: 1, fit: 'cover', kenburns: true
    });
  }
  const cleanWords = topic.split(/\s+/).filter(Boolean);
  const shortTitle = cleanWords.slice(0, 5).join(' ').toUpperCase() || 'FEATURED STORY';
  const headlineSlots = [
    shortTitle,
    (cleanWords.slice(0, 3).join(' ').toUpperCase() || 'CHAPTER 01') + ' ORIGINS',
    'CORE DATA SIGNAL',
    'REAL-WORLD PROOF',
    'THE SHIFT',
    'NEXT FRONTIER',
    'FINAL VERDICT'
  ];
  const textTracks = [];
  for (let c = 0; c < nChapters; c++) {
    const t = headlineSlots[c % headlineSlots.length];
    const bandY = vertical ? (c % 2 === 0 ? 0.24 : 0.30) : (c % 2 === 0 ? 0.28 : 0.36);
    textTracks.push({
      type: 'text', text: t, start: c * chapterLen + 0.15, end: c === nChapters - 1 ? 'end' : Math.min(dur, (c + 1) * chapterLen) - 0.15,
      kinetic: c % 2 === 0 ? 'popWords' : 'fade', stagger: fast ? 0.055 : 0.08,
      maxLines: vertical ? 3 : 2,
      style: { size: vertical ? 5.6 : 7.6, color: c === 0 ? '#ffffff' : accentColor, family: headingFont, stroke: '#000000', strokeWidth: 0.35, y: bandY }
    });
  }
  const baseSentences = [
    topic + ' is moving faster than almost anyone expected.',
    (fast ? 'Watch closely, because the middle shift explains everything.' : 'When you break down the timeline, the pattern becomes unmistakable.'),
    'First came the early signal that most observers ignored.',
    'Then the scale compounded week after week until the old ceiling broke.',
    'Look at the numbers rising across the entire system right now.',
    'That single inflection point changed how every team builds from here.'
  ];
  const targetWords = Math.max(18, Math.round(dur * 2.4));
  let voParts = [], wCount = 0, si = 0;
  while (wCount < targetWords && si < 24) {
    const sent = baseSentences[si % baseSentences.length];
    voParts.push(sent);
    wCount += sent.split(/\s+/).length;
    si++;
  }
  const voScript = voParts.join(' ').slice(0, 1400);
  const tl = {
    background: (BR && BR.colors && BR.colors.bg) || '#05060a',
    fonts: [{ family: headingFont, gfont: true }],
    camera: { keyframes: [{ t: 0, zoom: 1 }, { t: 'end', zoom: 1 + (fast ? 0.09 : 0.05), x: 0.03, y: -0.02 }] },
    parallax: fast ? 1.3 : 1,
    fx: { grain: 0.04, vignette: 0.45, letterbox: vertical ? 0 : 0.04 },
    tracks: [
      ...imgTracks.map((im, idx) => idx === imgTracks.length - 1 ? Object.assign({}, im, { end: 'end' }) : im),
      ...textTracks,
      { type: 'sticker', preset: 'progress-bar', start: 0, end: 'end', z: 45, style: { x: 0.5, y: 0.035, w: 0.9, h: 0.012, accent: accentColor } },
      { type: 'shape', shape: 'underline', start: 0.4, end: Math.min(dur * 0.45, 7), style: { color: primaryColor, x: 0.5, y: 0.48, w: 0.38 } },
      { type: 'audio', src: 'sfx:impact', at: 0.05, volume: 0.85 },
      ...(fast ? [{ type: 'audio', src: 'sfx:whoosh', at: dur * 0.25, volume: 0.65 }, { type: 'audio', src: 'sfx:zap', at: dur * 0.5, volume: 0.55 }] : []),
      { type: 'vo', src: 'kokoro:af_heart:' + voScript, start: 0.15, volume: 1 },
      { type: 'bgm', src: fast ? 'bgm:dark' : 'bgm:lofi', start: 0, end: 'end', volume: 0.25 },
      { type: 'audio', src: 'sfx:boom', at: 'end', volume: 0.75 }
    ],
    transitions: Array.from({ length: Math.max(0, nChapters - 1) }, (_, i) => ({ at: (i + 1) * chapterLen, type: i % 2 ? 'whip' : 'ink', dur: 0.4 }))
  };
  const job = {
    id: uid(), createdAt: new Date().toISOString(),
    notes: 'agent build: ' + topic.slice(0, 40) + ((BR && RKBrand.hasBrand && RKBrand.hasBrand()) ? ' · brand kit' : ''),
    output: { aspect: vertical ? '9:16' : '16:9', resolution: '1080p', fps: 30, format: 'mp4', thumbnails: { count: 4, style: 'bold', title: shortTitle.slice(0, 30) } },
    duration: dur,
    timeline: tl,
    speech: { align: true, vad: true, fitDuration: true, autoCaptions: true, wordsPerCaption: vertical ? 3 : 4, captionStyle: 'hormozi-pop' },
    captionsStyle: { position: 'bottom', style: 'hormozi-pop', styleMode: 'hormozi-pop', size: vertical ? 0.044 : 0.046, background: 'rgba(6,8,14,0.72)' },
    audio: { autoSfx: { src: 'sfx:tick', per: 'caption', volume: 0.16 }, duck: { enabled: true } }
  };
  // v10: long-form >= 4 min -> automatic chunked fan-out (parallel runners)
  if (dur >= 240) job.engine = Object.assign(job.engine || {}, { chunked: Math.min(10, Math.max(2, Math.ceil(dur / 120))) });
  return job;
}

const RK_SYSTEM_PROMPT =
  'You are RenderKit Agent v10.1 — AI Agents: DO NOT install anything on your sandbox; drive live RenderKit Pages, Schema, Kokoro Premade Neural Voices (54+ voices), WhisperX, faster-whisper, Silero VAD, the armed Kaggle T4x2 GPU farm (ai:/gen: sources) and the GitHub parallel render farm directly via queue/<id>.json.\n' +
  'V10.1 FULL CREATIVE FREEDOM + ZERO-TEMPLATE RULE: RenderKit is a blank deterministic canvas engine. Prefer custom raw HTML/Canvas/SVG/Three.js scenes for infographics, motion graphics, kinetic data stories, and explainers using the v10.1 Code-to-Motion toolkit (window.rk), OR crisp CapCut-style timeline JSON for photography/video cuts.\n' +
  'V10.1 CODE-TO-MOTION TOOLKIT (window.rk inside custom html scenes):\n' +
  '  rk.preloadAssets() (registers window.renderkitReady image loader), rk.getAssetImage(id),\n' +
  '  rk.layoutStage(W, H, { safe:"captions" }) -> { portrait, safe, header, stage, split(ratio), cards(count) },\n' +
  '  rk.drawMediaCover(ctx, assetId, rect, { kenBurns, driftX, progress, scrim:"bottom"|0.65, radius }),\n' +
  '  rk.drawCard(ctx, rect, { bg, border, accent, radius }), rk.drawChart(ctx, rect, data, { type:"bars"|"line"|"ring", progress, accent }),\n' +
  '  rk.drawProgressTrack(ctx, rect, p, { accent }), rk.drawPill(ctx, x, y, label, opts), rk.transitionOverlay(ctx, W, H, p, "flash"|"wipe"|"fade"),\n' +
  '  rk.scene(list, t), rk.sentences(), rk.sceneBeat(t, count), rk.seg(t, a, b), rk.drawText(ctx, text, x, y, maxW, opts), rk.fitText(el).\n' +
  'SCRIPT-TO-VISUAL ALIGNMENT LAW (CRITICAL): Every image prompt or search query MUST depict the concrete, literal object, place, or action spoken in that exact sentence ("inflation shrinks groceries" -> "overhead shot of half-empty shopping basket beside rising grocery price tags, warm store lighting"). NEVER write generic mood words like "abstract concept", "cinematic background", or "futuristic neon". Reuse consistent look/palette via top-level farm.style and farm.negativePrompt.\n' +
  'PREMADE VOICES ONLY (NO VOICE CLONING): Use Kokoro neural voices via "kokoro:<voice_id>[@speed]:<text>" (54+ voices across 9 languages + dual blends like "kokoro:af_heart:0.6+am_michael:0.4@1.06:Script" + multi-speaker "kokoro:multi:[af_heart]Line 1 [am_michael]Line 2") or "tts:<text>" fallback. Never emit legacy voice cloning.\n' +
  'KAGGLE GPU FARM (v10.1 — armed in-repo, fast & aspect-accurate): "ai:<prompt>" / farm.images[] / timeline track.gen run SDXL Base 1.0 (dpmpp_2m_karras 24 steps, inherited 9:16/16:9 aspect, shared HF weight preload, anti-watermark negative prompt) or opt-in model:"zimage-turbo"; "gen:<prompt>" runs MMAudio (SFX) & ACE-Step v1.5 (BGM). Default farm.parallel=2 prevents Kaggle 2-GPU session cancellations. Without Kaggle, keyless fallbacks always render.\n' +
  'VIDEO LENGTH & CONTINUOUS MOTION LAW: Build full-length stories (default 60s when unspecified; "duration":"auto" when VO drives the cut; up to 4h with engine.chunked >= 4m). Never leave a static frame for >6s — drive continuous camera/kenburns/chart/canvas motion in the upper stage every beat.\n' +
  'SAFE ZONES & NON-OVERLAPPING LAYOUT: Reserve bottom y=0.72..0.94 for captions (wordsPerCaption: 3 on 9:16, 4 on 16:9). Keep headlines, counters, cards, and charts in non-overlapping bands inside y=0.10..0.68.\n' +
  'TIMELINE & GRAPHIC JOBS: Timeline tracks support image, video, text (hormozi|karaoke|popWords|focus|typewriter|shake|fade), shape, sticker (17 presets), counter, audio (sfx:NAME), bgm (bgm:dark|tense|lofi), vo (kokoro:...). Graphic jobs use output.kind:"graphic" with static html.\n' +
  '2-PASS VISUAL QA: Run node engine/preflight-job.js queue/<id>.json --strict --browser before committing; for complex scenes use draft:true first to inspect contact-sheet.jpg.\n' +
  'When asked for a video, output ONE complete ```json block (raw Code-to-Motion HTML or timeline).';
let chatHistory = [];
/* v7: the brand kit rides along with every AI-director call */
function systemPrompt() {
  const b = (window.RKBrand && RKBrand.summary && RKBrand.summary()) || '';
  return RK_SYSTEM_PROMPT + (b ? '\nBRAND KIT (active — use these colors/fonts/logo unless the prompt explicitly overrides): ' + b : '');
}
function renderChatMsg(role, content) {
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  if (role === 'user') { div.textContent = content; }
  else {
    const parts = String(content).split(/```/);
    parts.forEach((p, i) => {
      if (i % 2 === 0) {
        if (p.trim()) { const s = document.createElement('span'); s.innerHTML = renderMarkdownLite(p.trim()); div.appendChild(s); }
      } else {
        const body = p.replace(/^[a-zA-Z]*\n/, '');
        const pre = document.createElement('pre'); pre.textContent = body;
        div.appendChild(pre);
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === 'object' && (parsed.html || parsed.output || parsed.timeline)) {
            const b = document.createElement('button');
            b.className = 'btn small good';
            b.textContent = '→ fill Render form';
            b.addEventListener('click', () => { try { fillForm(parsed); activateTab('render'); } catch (e) { toast('Not a valid job: ' + e.message, 'err'); } });
            div.appendChild(b);
          }
        } catch (e) { /* not JSON */ }
      }
    });
  }
  $('#chatMsgs').appendChild(div);
  $('#chatMsgs').scrollTop = $('#chatMsgs').scrollHeight;
}
async function executeAction(act) {
  if (!act || !act.do) return '*(empty action)*';
  switch (act.do) {
    case 'search': {
      const items = await stockSearch(act.query || '', act.source || 'openverse').catch((e) => []);
      const grid = document.createElement('div');
      grid.className = 'asset-grid';
      renderAssetGrid(grid, items, (it) => addRow('assets', { id: 'img' + Date.now().toString(36).slice(-4), url: it.full, kind: 'image' }));
      chatPush('assistant', '**search results** for "' + esc(act.query || '') + '" — click to add as asset:');
      $('#chatMsgs').appendChild(grid);
      return null;
    }
    case 'video': return handleCommand('/video ' + (act.query || 'aerial city'));
    case 'kokoro': return handleCommand('/kokoro ' + (act.voice ? act.voice + ' ' : '') + (act.script || act.text || act.query || ''));
    case 'speech': return handleCommand('/speech ' + (act.args || (act.vadCut ? 'vadCut=on ' : '') + (act.captionStyle ? 'style=' + act.captionStyle : '')));
    case 'voice': return handleCommand('/voice ' + (act.script || act.text || act.query || ''));
    case 'gen': return handleCommand('/gen ' + (act.prompt || 'abstract'));
    case 'timeline': return handleCommand('/timeline ' + (act.preset || 'finance-doc'));
    case 'thumbs': return handleCommand('/thumbs ' + (act.style || 'neon'));
    case 'design': { // v7 — graphics studio action
      const out = await handleCommand('/design ' + (act.desc || act.query || act.text || act.title || ''));
      return out || 'design drafted in the Design tab';
    }
    case 'storage': return handleCommand('/storage');
    case 'fill': {
      if (act.job) { fillForm(act.job); return 'job filled into the Render form — check the preview'; }
      return 'action.fill needs a job object';
    }
    case 'add_track': {
      const m = (window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel()) || { background: '#05060a', tracks: [] };
      m.tracks = m.tracks || [];
      if (!act.track) return 'add_track needs track object';
      m.tracks.push(act.track);
      if (window.RKTimelineEditor && RKTimelineEditor.setModel) RKTimelineEditor.setModel(m, true);
      if (window.RK_GUI_USE_TIMELINE) window.RK_GUI_USE_TIMELINE(m);
      return 'added ' + (act.track.preset || act.track.type) + ' track (total ' + m.tracks.length + ')';
    }
    case 'update_track': {
      const m = window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel();
      const idx = Number(act.index);
      if (!m || !m.tracks || !m.tracks[idx]) return 'track #' + idx + ' not found';
      const tr = m.tracks[idx];
      const p = act.patch || {};
      if (p.style) { tr.style = Object.assign(tr.style || {}, p.style); delete p.style; }
      Object.assign(tr, p);
      RKTimelineEditor.setModel(m, true);
      if (window.RK_GUI_USE_TIMELINE) window.RK_GUI_USE_TIMELINE(m);
      return 'updated track #' + idx;
    }
    case 'delete_track': {
      const m = window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel();
      const idx = Number(act.index);
      if (!m || !m.tracks || !m.tracks[idx]) return 'track #' + idx + ' not found';
      m.tracks.splice(idx, 1);
      RKTimelineEditor.setModel(m, true);
      return 'deleted track #' + idx;
    }
    case 'add_keyframe': {
      const m = window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel();
      const idx = Number(act.index);
      if (!m || !m.tracks || !m.tracks[idx]) return 'track #' + idx + ' not found';
      const tr = m.tracks[idx];
      tr.keyframes = tr.keyframes || [];
      tr.keyframes.push(act.keyframe || { t: 1, scale: 1.15, ease: 'spring' });
      tr.keyframes.sort((a, b) => a.t - b.t);
      RKTimelineEditor.setModel(m, true);
      return 'added keyframe to track #' + idx;
    }
    case 'add_transition': {
      const m = (window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel()) || { background: '#05060a', tracks: [] };
      m.transitions = m.transitions || [];
      m.transitions.push(act.transition || { at: 3, type: 'whip', dur: 0.4 });
      if (window.RKTimelineEditor && RKTimelineEditor.setModel) RKTimelineEditor.setModel(m, true);
      return 'added ' + ((act.transition && act.transition.type) || 'whip') + ' transition';
    }
    case 'set_fx': {
      const m = (window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel()) || { background: '#05060a', tracks: [] };
      m.fx = Object.assign(m.fx || {}, act.fx || {});
      if (window.RKTimelineEditor && RKTimelineEditor.setModel) RKTimelineEditor.setModel(m, true);
      return 'updated timeline FX';
    }
    case 'viral_polish': {
      const m = (window.RKTimelineEditor && RKTimelineEditor.getModel && RKTimelineEditor.getModel()) || { background: '#05060a', tracks: [] };
      m.tracks = m.tracks || [];
      const dur = m.tracks.reduce((mx, t) => Math.max(mx, Number(t.end) || 0), 6);
      if (!m.tracks.some((t) => t.preset === 'progress-bar')) {
        m.tracks.push({ type: 'sticker', preset: 'progress-bar', start: 0, end: dur, z: 45, style: { x: 0.5, y: 0.035, w: 0.9, h: 0.014, accent: '#22d3a7' } });
      }
      m.tracks.forEach((t) => {
        if (t.type === 'text' && (!t.kinetic || t.kinetic === 'fade')) {
          t.kinetic = 'hormozi';
          t.style = Object.assign({ emphColor: '#ffd54a', stroke: '#000', strokeWidth: 0.35 }, t.style || {});
        }
      });
      const fakeJob = sanitizeAndPolishJob({ output: { aspect: '9:16' }, captionsStyle: { position: 'bottom', styleMode: 'hormozi-pop', style: 'hormozi-pop' }, timeline: m });
      m.fx = Object.assign({ grain: 0.04, vignette: 0.4 }, m.fx || {});
      if (window.RKTimelineEditor && RKTimelineEditor.setModel) RKTimelineEditor.setModel(m, true);
      return 'applied viral v8 polish (progress bar + hormozi kinetic captions + vignette)';
    }
    case 'status': {
      refreshJobs();
      activateTab('jobs');
      return 'opened Jobs & Live Actions monitor';
    }
    case 'submit': return handleCommand('/submit');
    default: return 'unknown action: ' + act.do;
  }
}
$('#btnChatSend').addEventListener('click', sendChat);
$('#chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
async function sendChat() {
  const text = $('#chatInput').value.trim();
  if (!text) return;
  $('#chatInput').value = '';
  chatPush('user', text);
  chatHistory.push({ role: 'user', content: text });
  // 1) local commands — work with NO endpoint configured
  if (text.startsWith('/')) {
    const out = await handleCommand(text).catch((e) => '✗ ' + e.message);
    if (out != null) chatPush('assistant', out);
    return;
  }
  // 2) v6 AI mode — keyless Pollinations by default, custom endpoint wins
  if (window.RK_APIS && !((settings.aiUrl || (RK_APIS.keys() || {}).openaiBase) && (settings.aiKey || (RK_APIS.keys() || {}).openaiKey))) {
    // keyless AI director
    const btn = $('#btnChatSend'); btn.disabled = true;
    const thinking = document.createElement('div');
    thinking.className = 'msg assistant'; thinking.textContent = '…';
    $('#chatMsgs').appendChild(thinking);
    try {
      const reply = await RK_APIS.aiChat([{ role: 'system', content: systemPrompt() }].concat(chatHistory.slice(-12)), { temperature: 0.4 });
      thinking.remove();
      renderChatMsg('assistant', reply.content || '(empty reply)');
      chatHistory.push({ role: 'assistant', content: reply.content || '' });
      const acts = extractActions(reply.content || '');
      for (const act of acts) {
        chatPush('assistant', '⚡ executing action: `' + esc(JSON.stringify(act).slice(0, 120)) + '`');
        const out = await executeAction(act).catch((e) => '✗ ' + e.message);
        if (out) chatPush('assistant', out);
      }
    } catch (e) {
      thinking.remove();
      const out = await handleCommand('/build ' + text).catch(() => null);
      if (out) { chatPush('assistant', 'AI offline (' + esc(e.message) + ') — the local builder still works:\n\n' + out); }
      else chatPush('assistant', 'AI failed: ' + esc(e.message) + ' — try `/build ' + text.replace(/`/g, '') + '`');
    } finally { btn.disabled = false; }
    return;
  }
  // 3) no AI hub at all (very old cache) — local fallback
  if (!settings.aiUrl || !settings.aiKey) {
    const out = await handleCommand('/build ' + text).catch((e) => null);
    if (out) { chatPush('assistant', out); return; }
    chatPush('assistant', 'No AI endpoint configured — but the local harness still works: try `/build ' + text.replace(/`/g, '') + '` to draft a job, or set an OpenAI-compatible endpoint in Settings.');
    return;
  }
  const btn = $('#btnChatSend'); btn.disabled = true;
  const thinking = document.createElement('div');
  thinking.className = 'msg assistant'; thinking.textContent = '…';
  $('#chatMsgs').appendChild(thinking);
  try {
    const res = await fetch(settings.aiUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + settings.aiKey },
      body: JSON.stringify({ model: settings.aiModel || 'gpt-4o-mini', temperature: 0.4, messages: [{ role: 'system', content: systemPrompt() }].concat(chatHistory.slice(-12)) })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
    const data = await res.json();
    const reply = ((data.choices || [])[0] || {}).message || {};
    thinking.remove();
    renderChatMsg('assistant', reply.content || '(empty reply)');
    chatHistory.push({ role: 'assistant', content: reply.content || '' });
    // execute embedded actions (agent harness)
    const acts = extractActions(reply.content || '');
    for (const act of acts) {
      chatPush('assistant', '⚡ executing action: `' + esc(JSON.stringify(act).slice(0, 120)) + '`');
      const out = await executeAction(act).catch((e) => '✗ ' + e.message);
      if (out) chatPush('assistant', out);
    }
  } catch (e) {
    thinking.textContent = 'Error: ' + e.message;
    toast('AI request failed: ' + e.message, 'err');
  } finally { btn.disabled = false; }
}

/* ---------------- settings UI ---------------- */
function syncSettingsUI() {
  $('#sToken').value = settings.token;
  $('#sOwner').value = settings.owner;
  $('#sRepo').value = settings.repo;
  $('#sBranch').value = settings.branch;
  $('#sAiUrl').value = settings.aiUrl;
  $('#sAiKey').value = settings.aiKey;
  $('#sAiModel').value = settings.aiModel;
}
$('#btnSaveSettings').addEventListener('click', () => {
  settings.token = $('#sToken').value.trim();
  settings.owner = $('#sOwner').value.trim() || CFG.owner;
  settings.repo = $('#sRepo').value.trim() || CFG.repo;
  settings.branch = $('#sBranch').value.trim() || 'main';
  saveSettings(); updateRepoHints();
  toast('Settings saved', 'ok');
  testConnection(false);
});
$('#btnSaveAi').addEventListener('click', () => {
  settings.aiUrl = $('#sAiUrl').value.trim();
  settings.aiKey = $('#sAiKey').value.trim();
  settings.aiModel = $('#sAiModel').value.trim();
  saveSettings();
  toast('AI settings saved', 'ok');
});
$('#btnShowToken').addEventListener('click', () => {
  const i = $('#sToken'); i.type = i.type === 'password' ? 'text' : 'password';
});
/* v12.6: relay settings — URL override + keyed-tier secret. The key lives in
 * localStorage 'renderkit.relayKey' (exactly what submitViaRelay reads); the
 * URL override lets a fork point at its own Worker without editing config.js. */
function relayUrlEffective() {
  return String(localStorage.getItem('renderkit.relayUrl') || CFG.relayUrl || '');
}
(function () {
  const sUrl = $('#sRelayUrl'), sKey = $('#sRelayKey');
  sUrl.value = relayUrlEffective();
  sKey.value = localStorage.getItem('renderkit.relayKey') || '';
  $('#btnSaveRelay').addEventListener('click', () => {
    const u = sUrl.value.trim();
    if (u) { localStorage.setItem('renderkit.relayUrl', u); window.RK_CONFIG.relayUrl = u; }
    else { localStorage.removeItem('renderkit.relayUrl'); window.RK_CONFIG.relayUrl = CFG.relayUrl || ''; }
    const k = sKey.value;
    if (k) localStorage.setItem('renderkit.relayKey', k); else localStorage.removeItem('renderkit.relayKey');
    toast('Relay settings saved — ' + (window.RK_CONFIG.relayUrl ? window.RK_CONFIG.relayUrl.replace(/^https?:\/\//, '').slice(0, 40) : 'none'), 'ok');
  });
  $('#btnCheckRelay').addEventListener('click', async () => {
    const base = relayUrlEffective().replace(/\/$/, '');
    const info = $('#relayTierInfo');
    if (!base) { info.textContent = 'No relay URL configured.'; return; }
    info.textContent = 'checking ' + base + ' …';
    try {
      const [h, l] = await Promise.all([
        fetch(base + '/health', { signal: AbortSignal.timeout(10000) }).then((r) => r.json()),
        fetch(base + '/v1/limits', { signal: AbortSignal.timeout(10000) }).then((r) => r.json())
      ]);
      const keyed = !!(sKey.value || '').trim();
      info.innerHTML = '<b>' + (h.ok ? 'LIVE' : 'unhealthy') + '</b> · repo ' + esc(h.repo || '') +
        ' · rate limit ' + ((h.rateLimit || {}).perIpPerHour || '?') + '/hour/IP (' + ((h.rateLimit || {}).backend === 'kv' ? 'durable KV' : 'isolate') + ')' +
        ' · your tier: <b>' + (keyed ? 'keyed (farm + full limits)' : 'anonymous (10/h, no farm)') + '</b>' +
        ' · body cap ' + Math.round((((l || {}).submit || {}).bodyBytes || 0) / 1000) + 'KB · previews ' + (((l || {}).preview || {}).etaSec || 90) + 's';
      toast('Relay is live', 'ok');
    } catch (e) {
      info.textContent = 'relay unreachable: ' + e.message + ' — PAT submission still works';
      toast('Relay unreachable — PAT path unaffected', 'err');
    }
  });
})();
$('#btnWipe').addEventListener('click', () => {
  localStorage.removeItem(LS_KEY);
  settings = loadSettings(); syncSettingsUI(); updateRepoHints();
  setConn(false, 'not connected');
  toast('Local data wiped', 'ok');
});
$('#btnTestConn').addEventListener('click', () => testConnection(true));
async function testConnection(verbose) {
  setConn(false, 'checking…');
  try {
    if (settings.token) {
      const user = await api('/user');
      let extra = '';
      try {
        const r = await api(repoPath());
        extra = ' · ' + (r.private ? 'private' : 'public') + ' repo';
        if (r.permissions && !r.permissions.push) extra += ' · ⚠ no push';
      } catch (e) { extra = ' · repo ' + settings.owner + '/' + settings.repo + ' not accessible'; }
      setConn(true, '@' + user.login + extra);
      if (verbose) toast('Connected as @' + user.login + extra, 'ok');
    } else {
      const r = await api(repoPath());
      const pub = r && !r.private;
      setConn(!!pub, pub ? 'public · keyless' : 'private repo (token needed)');
      if (verbose) toast(pub ? 'Public repo reachable — keyless mode active (no token needed)' : 'Repo is private — set a token', pub ? 'ok' : 'err');
    }
  } catch (e) {
    setConn(false, 'failed: ' + e.message.slice(0, 60));
    if (verbose) toast('Connection failed: ' + e.message, 'err');
  }
}
function setConn(ok, text) {
  $('#connBadge').classList.toggle('ok', ok);
  $('#connText').textContent = text;
}
function updateRepoHints() {
  const hr = $('#hintRepo'); // v12.6: guard — the span now lives in the cloud-preview hint only
  if (hr) hr.textContent = settings.owner + '/' + settings.repo + ' @ ' + settings.branch;
  $('#footRepo').href = 'https://github.com/' + settings.owner + '/' + settings.repo;
  $('#footActions').href = 'https://github.com/' + settings.owner + '/' + settings.repo + '/actions';
  $('#footSchema').href = 'https://github.com/' + settings.owner + '/' + settings.repo + '/blob/' + settings.branch + '/schema/renderkit-job.schema.json';
  window.RK_GUI_REPO = settings.owner + '/' + settings.repo;
  $('#keylessBanner').hidden = !!settings.token;
  const forkNote = DEFAULT_SETTINGS.detected ? 'Fork detected (' + esc(settings.owner) + '/' + esc(settings.repo) + ') — renders run on YOUR free built-in GITHUB_TOKEN. ' : '';
  $('#keylessBody').innerHTML = forkNote +
    'Preview works fully offline. Press Render to get the job file + one-click links to commit it via the GitHub web UI (or set a token for the automated flow). Every finished video also gets a <b>public release download</b> — see the Jobs tab.';
}

/* =====================================================================
 * V6 BRIDGES — voiceover fills, reference-video frame grabs, stock video
 * tracks, storage panel, API-key settings. The new modules (apis.js,
 * storage.js, voiceover.js, timeline-editor.js) call these hooks.
 * =================================================================== */
window.RK_VO_FILL = function (voRows, caps, totalSec) {
  // 1) VO rows in the Audio card
  clearRows('vo');
  voRows.forEach((r) => addRow('vo', r));
  // 2) captions
  clearRows('caps');
  caps.forEach((c) => addRow('caps', c));
  // 3) duration >= narration
  const cur = durFromInputs();
  if (totalSec && totalSec > cur) { setDurInputs(Math.ceil(totalSec + 1)); updateDurEcho(); }
  activateTab('render');
};
window.RK_REF_USE = function (url, t, mode) {
  if (mode === 'track') {
    // inject into the timeline JSON if present, else add as asset
    const ta = document.getElementById('tlJson');
    if (ta && ta.value.trim().startsWith('{')) {
      try {
        const o = JSON.parse(ta.value);
        o.tracks = o.tracks || [];
        o.tracks.push({ type: 'image', src: url, start: +t.toFixed(2), end: +(t + 4).toFixed(2), z: -30, w: 1, fit: 'cover', kenburns: true });
        ta.value = JSON.stringify(o, null, 2);
        if (window.RKTimelineEditor && RKTimelineEditor.refresh) RKTimelineEditor.refresh(true);
        if (window.RK_GUI_USE_TIMELINE) window.RK_GUI_USE_TIMELINE(o);
        toast('Image track @ ' + t + 's added to the timeline', 'ok');
        return;
      } catch (e) { /* fall through to asset */ }
    }
    addRow('assets', { id: 'ref' + Date.now().toString(36).slice(-4), url, kind: 'image' });
    toast('Added as asset (Render tab) — build a timeline to place it at ' + t + 's', 'ok');
  } else {
    addRow('assets', { id: 'ref' + Date.now().toString(36).slice(-4), url, kind: 'image' });
    toast('Asset added (Render tab → Named assets)', 'ok');
  }
};
window.RK_ADD_STOCK_VIDEO = function (url, meta) {
  const ta = document.getElementById('tlJson');
  const dur = (meta && meta.duration) || 5;
  if (ta && ta.value.trim().startsWith('{')) {
    try {
      const o = JSON.parse(ta.value);
      o.tracks = o.tracks || [];
      const start = Math.max(0, (o.tracks.reduce((m, t) => Math.max(m, Number(t.end) || Number(t.start) || 0), 0)));
      o.tracks.push({ type: 'video', src: url, start, end: start + Math.min(10, dur), z: -20, w: 1, fit: 'cover' });
      ta.value = JSON.stringify(o, null, 2);
      if (window.RKTimelineEditor && RKTimelineEditor.refresh) RKTimelineEditor.refresh(true);
      toast('Video track added to the timeline (' + (meta && meta.w ? meta.w + '×' + meta.h : 'stock footage') + ')', 'ok');
      return;
    } catch (e) {}
  }
  addRow('assets', { id: 'vid' + Date.now().toString(36).slice(-4), url, kind: 'video' });
  toast('Added as asset — build a timeline to use it as a video track', 'ok');
};
window.RK_REF_NAME = function () { return (document.getElementById('fId') || {}).value || 'video'; };

/* v6 UI panels (Assets tab): stock VIDEO + stock AUDIO + storage */
(function () {
  const svGo = document.getElementById('svGo');
  if (svGo) svGo.addEventListener('click', async () => {
    const q = document.getElementById('svQuery').value.trim();
    const src = (document.getElementById('svSource') || {}).value || 'wikimedia';
    if (!q) return toast('type a query first', 'err');
    document.getElementById('svResults').innerHTML = '<p class="hint">searching ' + esc(src) + '…</p>';
    if (!window.RK_APIS) return;
    try {
      const items = await RK_APIS.searchVideos(q, src);
      renderAssetGrid(document.getElementById('svResults'), items, (it) => {
        if (window.RK_ADD_STOCK_VIDEO) window.RK_ADD_STOCK_VIDEO(it.full, it.meta || {});
        else addRow('assets', { id: 'vid' + Date.now().toString(36).slice(-4), url: it.full, kind: 'video' });
      });
      document.getElementById('svResults').insertAdjacentHTML('afterbegin', '<p class="hint">' + items.length + ' clips — click one to add it as a timeline VIDEO track</p>');
    } catch (e) { document.getElementById('svResults').innerHTML = '<p class="hint">search failed: ' + esc(e.message) + '</p>'; }
  });
  const auGo = document.getElementById('auGo');
  if (auGo) auGo.addEventListener('click', async () => {
    const q = document.getElementById('auQuery').value.trim();
    if (!q) return toast('type a query first', 'err');
    document.getElementById('auResults').innerHTML = '<p class="hint">searching openverse audio…</p>';
    if (!window.RK_APIS) return;
    try {
      const items = await RK_APIS.searchAudio(q);
      renderAssetGrid(document.getElementById('auResults'), items, (it) => {
        addRow('bgm', { src: it.full, volume: 0.3 });
        toast('Added as BGM track (Audio card)', 'ok');
      });
      document.getElementById('auResults').insertAdjacentHTML('afterbegin', '<p class="hint">' + items.length + ' CC tracks — click to add as BGM</p>');
    } catch (e) { document.getElementById('auResults').innerHTML = '<p class="hint">search failed: ' + esc(e.message) + '</p>'; }
  });
  const stGo = document.getElementById('btnStoreUpload');
  if (stGo) stGo.addEventListener('click', async () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.onchange = async () => {
      const f = (inp.files || [])[0];
      if (!f) return;
      if (!window.RKStorage) return toast('storage.js not loaded', 'err');
      stGo.disabled = true;
      try {
        const r = await RKStorage.put(f.name, f);
        const list = document.getElementById('storageList');
        if (list) list.insertAdjacentHTML('afterbegin',
          '<div class="sto-row"><span class="mono">' + esc(r.name) + '</span><span class="hint">' + fmtBytes(f.size) + ' · <a href="' + esc(r.url) + '" target="_blank" rel="noopener">raw URL ↗</a></span>' +
          '<button class="btn tiny" data-use="' + esc(r.url) + '">→ asset</button></div>');
        $$('#storageList [data-use]').forEach((b) => b.addEventListener('click', () => {
          addRow('assets', { id: 'up' + Date.now().toString(36).slice(-4), url: b.dataset.use, kind: /^video/i.test(f.type) ? 'video' : 'image' });
          toast('Asset added (Render tab)', 'ok');
        }));
        toast('Uploaded to repo storage — permanent URL', 'ok');
        refreshStorageList();
      } catch (e) { toast('upload failed: ' + e.message, 'err'); }
      finally { stGo.disabled = false; }
    };
    inp.click();
  });
  async function refreshStorageList() {
    const host = document.getElementById('storageList');
    if (!host || !window.RKStorage) return;
    const files = await RKStorage.list().catch(() => []);
    if (!files.length) { host.innerHTML = '<p class="hint">nothing uploaded yet — every upload gets a permanent raw.githubusercontent URL usable in any timeline src</p>'; return; }
    host.innerHTML = files.slice(0, 12).map((f) =>
      '<div class="sto-row"><span class="mono">' + esc(f.name) + '</span><span class="hint">' + fmtBytes(f.size || 0) + ' · <a href="' + esc(f.url || '') + '" target="_blank" rel="noopener">raw URL ↗</a></span>' +
      '<button class="btn tiny" data-use="' + esc(f.url || '') + '">→ asset</button></div>').join('');
    $$('#storageList [data-use]').forEach((b) => b.addEventListener('click', () => {
      addRow('assets', { id: 'up' + Date.now().toString(36).slice(-4), url: b.dataset.use, kind: 'image' });
      toast('Asset added (Render tab)', 'ok');
    }));
  }
  refreshStorageList();
  if (window.RKVoice && window.RKVoice.initRefVideo) window.RKVoice.initRefVideo();
  if (window.RKVoice && window.RKVoice.initVoiceStudio) window.RKVoice.initVoiceStudio();
  const voGen = document.getElementById('voGenerate');
  if (voGen) voGen.addEventListener('click', () => { if (window.RKVoice) RKVoice.generateVo(); });
  const voPrev = document.getElementById('voPreview');
  if (voPrev) voPrev.addEventListener('click', () => { if (window.RKVoice) RKVoice.previewVo(); });
})();

/* v6: API keys settings save (pexels / pixabay / unsplash / custom AI) */
(function () {
  const b = document.getElementById('btnSaveApiKeys');
  if (!b) return;
  b.addEventListener('click', () => {
    if (!window.RK_APIS) return toast('apis.js not loaded', 'err');
    ['pexels', 'pixabay', 'unsplash', 'elevenlabs'].forEach((k) => {
      const el = document.getElementById('key_' + k);
      if (el) RK_APIS.setKey(k, el.value.trim());
    });
    toast('API keys saved (localStorage — used by this browser only)', 'ok');
    if (typeof checkApiStatus === 'function') checkApiStatus();
  });
  // prefill from storage
  if (window.RK_APIS) {
    const k = RK_APIS.keys();
    ['pexels', 'pixabay', 'unsplash', 'elevenlabs'].forEach((id) => {
      const el = document.getElementById('key_' + id);
      if (el) el.value = k[id] || '';
    });
  }
})();

/* v6: duration feed for the timeline editor */
window.RK_GUI_DURATION = function () { try { return durFromInputs() || 60; } catch (e) { return 60; } };

/* v7: Render-tab shortcut into the Design studio */
(function () {
  const b = document.getElementById('btnDesignPreset');
  if (!b) return;
  b.addEventListener('click', () => {
    activateTab('design');
    const t = (document.getElementById('dzTitle') || {});
    if (t && !t.value) {
      t.value = (($('#fThumbTitle') || {}).value || ($('#fNotes') || {}).value || 'YOUR NEXT VIDEO').slice(0, 60);
      if (window.RK_DESIGN_APPLY) RK_DESIGN_APPLY('thumbnail ' + t.value);
    }
  });
})();

/* ---------------- init ---------------- */
$('#fId').value = uid();
syncSettingsUI();
updateRepoHints();
updateDurEcho();
setDurInputs(6);
if (window.RKPreview && RKPreview.init) RKPreview.init();
if (window.RKStudio && RKStudio.init) RKStudio.init();
if (settings.token) testConnection(false);
else testConnection(false);
chatPush('assistant', HELP_TEXT.split('\n').slice(0, 4).join('\n') + '\n(full list: `/help`)');
const btnAgentCopy = document.getElementById('btnCopyAgentPrompt');
if (btnAgentCopy) btnAgentCopy.addEventListener('click', () => {
  copy(
    'RENDERKIT v11 — AI AGENT ZERO-INSTALL BRIEF:\n' +
    'DO NOT install or download anything on your local sandbox. Use live RenderKit Pages directly:\n' +
    '- Live Studio: https://' + settings.owner + '.github.io/' + settings.repo + '/\n' +
    '- Agent Spec: https://' + settings.owner + '.github.io/' + settings.repo + '/agent.html\n' +
    '- Machine Manual: https://' + settings.owner + '.github.io/' + settings.repo + '/llms.txt\n' +
    '- JSON Schema: https://raw.githubusercontent.com/' + settings.owner + '/' + settings.repo + '/main/schema/renderkit-job.schema.json\n\n' +
    'Capabilities (pre-baked in cloud farm): Kokoro Neural TTS (54+ voices + blends: kokoro:af_heart:0.6+am_michael:0.4@1.1:<text>), WhisperX wav2vec2 word-level timestamps (job.words[]), faster-whisper CPU int8 transcription, Silero VAD speech/silence detection + auto-jumpcut (speech.vadCut:true), unlimited HTML5/Canvas/WebGL2/Three.js/GSAP/D3/Pyodide, CapCut multi-track Studio, custom WxH aspects, up to 4h duration, public GitHub Releases.'
  );
});
const btnGoAg = document.getElementById('btnGoAgentTab');
if (btnGoAg) btnGoAg.addEventListener('click', () => activateTab('ai'));

/* ---------------- v12.4: ?job=<id> deep link (P3.22) ----------------
 * The relay returns studio: .../?job=<id> — open it and the GUI loads that
 * job straight into the form. Sources, in order: queue/<id>.json (live),
 * raw done/<id>.json (finished; heavy html is stripped in done/ — timeline
 * jobs still refill completely), and the done-index meta as a last resort. */
(async function deepLink() {
  try {
    const m = /[?&]job=([A-Za-z0-9][A-Za-z0-9._-]{0,63})/.exec(window.location.search);
    if (!m) return;
    const id = m[1];
    const base = 'https://raw.githubusercontent.com/' + settings.owner + '/' + settings.repo + '/' + (settings.branch || 'main') + '/';
    let job = null, src = '';
    for (const [path, label] of [['queue/' + id + '.json', 'queue'], ['done/' + id + '.json', 'done']]) {
      try {
        const r = await fetch(base + path, { cache: 'no-store' });
        if (r.ok) { job = await r.json(); src = label; break; }
      } catch (e) {}
    }
    if (!job) {
      toast('Deep link: no queue/ or done/ file for "' + id + '" — it may have been cleaned up (30-day retention)', 'err');
      return;
    }
    if (window.RK_GUI_FILL) { try { RK_GUI_FILL(job); } catch (e) { toast('Deep link: form fill failed — ' + e.message, 'err'); } }
    activateTab('render');
    toast('Loaded job ' + id + ' from ' + src + ' — check the preview, then ▶ Render or edit freely', 'ok');
    if (!job.html && (job.htmlBytes || job.htmlOmitted)) {
      toast('Note: this is a finished html job — done/ files omit the inline html (repo stays lean). Timeline jobs refill completely.', 'err');
    }
    const pv = document.getElementById('pvReload');
    if (pv) setTimeout(() => { try { pv.click(); } catch (e) {} }, 400);
  } catch (e) { /* deep link is best-effort */ }
})();
const btnGoKok = document.getElementById('btnGoKokoroStudio');
if (btnGoKok) btnGoKok.addEventListener('click', () => {
  activateTab('render');
  const h = document.getElementById('voStudioHead');
  if (h) {
    const det = h.closest('details');
    if (det) det.open = true;
    h.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
});
})();
