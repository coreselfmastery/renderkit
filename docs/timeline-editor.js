/* RenderKit v6 — timeline-editor.js — visual multi-track timeline editor.
 *
 * A real editing surface for the timeline JSON (Studio tab):
 *   · lanes grouped by track type (visuals / text / shapes+counters / audio)
 *   · clips DRAG to move, edge handles TRIM, double-click edits properties
 *   · drop image/video/audio FILES straight onto the canvas → tracks
 *     (uploads to GitHub repo storage via the preset key → real render URLs)
 *   · + buttons add default clips; Del removes the selected clip
 *   · import / export / copy JSON; AI edit box (natural language → timeline)
 *   · every change writes back to the JSON textarea (two-way sync)
 *
 * Pure DOM + Pointer Events, zero dependencies, mobile-friendly (touch drag).
 */
(function () {
'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

const LANES = [
  { id: 'visual', title: 'Visuals — image / video', types: ['image', 'video'], color: '#7c5cff' },
  { id: 'text', title: 'Text — kinetic type', types: ['text'], color: '#22d3a7' },
  { id: 'obj', title: 'Graphics, stickers & shapes', types: ['sticker', 'graphic', 'shape', 'counter'], color: '#ffd54a' },
  { id: 'audio', title: 'Audio — sfx / bgm / vo', types: ['audio', 'bgm', 'vo'], color: '#ff5c7d' }
];

function trackLane(tr) {
  for (const l of LANES) if (l.types.includes(tr.type)) return l.id;
  return 'obj';
}

const E = {
  root: null, model: null, sel: -1, zoom: 1, pxPerSec: 0,
  getDuration() {
    try { if (window.RK_GUI_DURATION) return Math.max(4, Number(window.RK_GUI_DURATION()) || 60); } catch (e) {}
    const d = (E.model && (E.model.duration || (E.model.tracks || []).reduce((m, t) => Math.max(m, Number(t.end) || Number(t.start) || 0), 0))) || 0;
    return Math.max(8, Math.ceil(d) || 60);
  }
};

/* ---------------- model <-> JSON ---------------- */
function readJson() {
  const ta = $('#tlJson');
  if (!ta) return null;
  try {
    const o = JSON.parse(ta.value);
    if (o && Array.isArray(o.tracks)) return o;
  } catch (e) {}
  return null;
}
function notifySelect() {
  if (window.RK_STUDIO_SELECT) {
    try { window.RK_STUDIO_SELECT(E.sel, E.model); } catch (e) {}
  }
}
function writeJson() {
  const ta = $('#tlJson');
  if (!ta || !E.model) return;
  ta.value = JSON.stringify(E.model, null, 2);
  if (window.RK_STUDIO_EDITOR_CHANGED) window.RK_STUDIO_EDITOR_CHANGED();
  notifySelect();
}

/* ---------------- render ---------------- */
function refresh(fromJson) {
  if (fromJson !== false) {
    const m = readJson();
    if (m) E.model = m;
    else E.model = E.model || { background: '#05060a', tracks: [] };
  }
  const dur = E.getDuration();
  E.pxPerSec = Math.max(6, (E.root.clientWidth - 190) / dur * E.zoom);
  const secs = dur * E.zoom;
  E.root.innerHTML = '';

  // toolbar
  const bar = document.createElement('div');
  bar.className = 'tle-bar';
  bar.innerHTML =
    '<span class="tle-title">Visual editor</span>' +
    LANES.map((l) => '<button class="btn tiny" data-add="' + l.types[0] + '">+ ' + l.title.split('—')[0].trim() + '</button>').join('') +
    '<span class="tle-sp"></span>' +
    '<button class="btn tiny" id="tleZoomOut" title="zoom out">–</button>' +
    '<button class="btn tiny" id="tleZoomIn" title="zoom in">+</button>' +
    '<button class="btn tiny" id="tleImport" title="import a timeline JSON file">⬆ import</button>' +
    '<button class="btn tiny" id="tleExport" title="export timeline JSON file">⬇ export</button>' +
    '<button class="btn tiny" id="tleCopy" title="copy JSON to clipboard">⧉ copy</button>' +
    '<span class="tle-hint">drag clips · drag edges to trim · double-click to edit · drop media files here</span>';
  E.root.appendChild(bar);

  // canvas + lanes
  const wrap = document.createElement('div');
  wrap.className = 'tle-canvas';
  const ruler = document.createElement('div');
  ruler.className = 'tle-ruler';
  let rHtml = '<div class="tle-lane-label"></div><div class="tle-track" style="width:' + (secs * E.pxPerSec) + 'px">';
  for (let s = 0; s <= secs; s += (secs > 90 ? 10 : secs > 40 ? 5 : 2)) {
    rHtml += '<span class="tle-tick" style="left:' + (s * E.pxPerSec) + 'px">' + s + 's</span>';
  }
  rHtml += '</div>';
  ruler.innerHTML = rHtml;
  wrap.appendChild(ruler);

  LANES.forEach((lane) => {
    const row = document.createElement('div');
    row.className = 'tle-lane';
    row.dataset.lane = lane.id;
    row.innerHTML = '<div class="tle-lane-label" style="--lane:' + lane.color + '">' + esc(lane.title) + '</div><div class="tle-track" style="width:' + (secs * E.pxPerSec) + 'px"></div>';
    const track = row.querySelector('.tle-track');
    (E.model.tracks || []).forEach((tr, i) => {
      if (trackLane(tr) !== lane.id) return;
      track.appendChild(clipEl(tr, i, lane.color));
    });
    wrap.appendChild(row);
  });
  // transitions lane
  const trRow = document.createElement('div');
  trRow.className = 'tle-lane';
  trRow.dataset.lane = 'transitions';
  trRow.innerHTML = '<div class="tle-lane-label" style="--lane:#38bdf8">Transitions &amp; Cuts</div><div class="tle-track" style="width:' + (secs * E.pxPerSec) + 'px"></div>';
  const trTrack = trRow.querySelector('.tle-track');
  (E.model.transitions || []).forEach((tn, ti) => {
    const m = document.createElement('button');
    m.type = 'button';
    m.className = 'tle-tr-pin';
    m.style.left = ((Number(tn.at) || 0) * E.pxPerSec) + 'px';
    m.textContent = '◆ ' + (tn.type || 'fade');
    m.title = 'Click to remove transition ' + tn.type + ' @ ' + tn.at + 's';
    m.addEventListener('click', (ev) => {
      ev.stopPropagation();
      E.model.transitions.splice(ti, 1);
      writeJson();
      refresh(false);
    });
    trTrack.appendChild(m);
  });
  wrap.appendChild(trRow);
  E.root.appendChild(wrap);

  // ai edit box
  const ai = document.createElement('div');
  ai.className = 'tle-ai';
  ai.innerHTML =
    '<input id="tleAiInput" placeholder="AI edit: make it punchier — bigger text, whoosh at every cut, 2s shorter…">' +
    '<button class="btn small primary" id="tleAiGo">✦ AI edit</button>' +
    '<span class="tle-hint" id="tleAiMsg"></span>';
  E.root.appendChild(ai);
  bindBar(bar);
  bindAi();
}

function clipEl(tr, i, color) {
  const start = Number(tr.start) || 0;
  const end = Number(tr.end != null ? tr.end : (tr.type === 'audio' ? start + 0.5 : start + 3));
  const el = document.createElement('div');
  el.className = 'tle-clip' + (E.sel === i ? ' sel' : '');
  el.dataset.i = i;
  el.style.left = (start * E.pxPerSec) + 'px';
  el.style.width = Math.max(14, (end - start) * E.pxPerSec) + 'px';
  el.style.setProperty('--clip', color);
  const label = (tr.type === 'sticker' || tr.type === 'graphic') ? ((tr.preset || tr.sticker || 'sticker') + (tr.text ? ': ' + tr.text : '')).slice(0, 40) :
    tr.type === 'text' ? (tr.text || '').slice(0, 40) :
    tr.type === 'audio' || tr.type === 'bgm' || tr.type === 'vo' ? String(tr.src || '').slice(0, 34) :
    tr.type === 'counter' ? (tr.prefix || '') + (tr.to || '') + (tr.suffix || '') :
    tr.type === 'shape' ? (tr.shape || 'shape') : (tr.src || tr.search && tr.search.query || tr.gen && tr.gen.prompt || '').slice(0, 40);
  el.innerHTML = '<span class="tle-clip-h l"></span><span class="tle-clip-h r"></span>' +
    '<span class="tle-clip-type">' + esc(tr.type) + '</span><span class="tle-clip-label">' + esc(label) + '</span>';
  el.title = esc(tr.type + ' ' + start + 's → ' + end + 's — drag to move, edges to trim, dblclick to edit');
  return el;
}

/* ---------------- interactions ---------------- */
function bindBar(bar) {
  $$('#tlEditor .tle-bar [data-add]').forEach((b) => b.addEventListener('click', () => {
    const type = b.dataset.add;
    const dur = E.getDuration();
    const base = { start: Math.min(2, dur - 4), end: Math.min(6, dur), type };
    const dflt = {
      image: Object.assign({ z: -30, w: 1, fit: 'cover', kenburns: true, search: { query: 'cinematic background', source: 'openverse', pick: 0 } }, base),
      video: Object.assign({ z: -20, w: 1, fit: 'cover', src: 'https://upload.wikimedia.org/wikipedia/commons/transcoded/8/88/Big_Buck_Bunny_alt.webm/Big_Buck_Bunny_alt.webm.360p.webm' }, base),
      text: Object.assign({ text: 'NEW TEXT', kinetic: 'popWords', stagger: 0.08, style: { size: 7, color: '#fff', family: 'Archivo Black', y: 0.4 } }, base),
      shape: Object.assign({ shape: 'bar', style: { color: '#7c5cff', x: 0.5, y: 0.5, w: 0.4, h: 0.02 } }, base),
      counter: Object.assign({ from: 0, to: 1000000, prefix: '$', style: { size: 8, color: '#22d3a7', family: 'Archivo Black', y: 0.5 } }, base),
      audio: Object.assign({ src: 'sfx:impact', at: base.start + 0.2, volume: 0.8 }, base),
      bgm: Object.assign({ src: 'bgm:dark', volume: 0.3 }, base),
      vo: Object.assign({ src: 'tts:Hello from RenderKit', volume: 1 }, base)
    }[type];
    if (!dflt) return;
    E.model.tracks.push(dflt);
    E.sel = E.model.tracks.length - 1;
    writeJson(); refresh(false);
  }));
  $('#tleZoomIn').addEventListener('click', () => { E.zoom = Math.min(4, E.zoom * 1.4); refresh(false); });
  $('#tleZoomOut').addEventListener('click', () => { E.zoom = Math.max(0.4, E.zoom / 1.4); refresh(false); });
  $('#tleExport').addEventListener('click', () => {
    if (window.RKStorage) RKStorage.download(JSON.stringify(E.model, null, 2), 'renderkit-timeline.json');
  });
  $('#tleImport').addEventListener('click', () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json,application/json';
    inp.onchange = () => {
      const f = (inp.files || [])[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => {
        try {
          const o = JSON.parse(String(r.result));
          if (!o.tracks) throw new Error('no tracks[]');
          $('#tlJson').value = JSON.stringify(o, null, 2);
          E.sel = -1; refresh(true);
          if (window.RK_STUDIO_EDITOR_CHANGED) window.RK_STUDIO_EDITOR_CHANGED();
          toast('Timeline imported — ' + o.tracks.length + ' tracks', 'ok');
        } catch (e) { toast('Import failed: ' + e.message, 'err'); }
      };
      r.readAsText(f);
    };
    inp.click();
  });
  $('#tleCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(E.model, null, 2)); toast('Timeline JSON copied', 'ok'); }
    catch (e) { toast('Clipboard blocked', 'err'); }
  });
}

function bindAi() {
  const go = $('#tleAiGo');
  if (!go) return;
  go.addEventListener('click', aiEdit);
  $('#tleAiInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); aiEdit(); } });
}
async function aiEdit() {
  const q = $('#tleAiInput').value.trim();
  const msg = $('#tleAiMsg');
  if (!q) return;
  if (!window.RK_APIS) { msg.textContent = 'apis.js not loaded'; return; }
  msg.textContent = 'thinking…';
  const goBtn = $('#tleAiGo');
  goBtn.disabled = true;
  try {
    const sys = 'You are RenderKit Studio v8 timeline editor (CapCut-class). Supports sticker{preset:subscribe|like-bell|badge-live|arrow-up|arrow-right|arrow-curve|lower-third|callout|progress-bar|star-burst|check-badge|flame|crown|sparkle-frame|pill-tag|glass-card|emoji,text,sub,style{x,y,w,h,rotate,accent,color,bg},keyframes:[{t,x,y,scale,rotate,opacity,ease}]}, text with kinetic:hormozi|karaoke|bounce|glitchText|popWords|charSlide|typewriter|wobble|focus|shake|fade, transitions:whip|rgbSplit|blur|circleOpen|ink|glitch|flash|zoom|wipe|slide|burn|fade|paper. Original v6 guide:  You receive the current timeline JSON and ONE instruction. Return the COMPLETE updated timeline JSON only — no prose, no markdown fences. Keep every field style the same. Allowed vocabulary: tracks types image{search{query,source,pick}|gen{prompt,w,h,seed}|src,z,w,fit,kenburns,blur}, video{src,trim,speed}, text{text,kinetic:popWords|charSlide|typewriter|wobble|focus|shake|fade,stagger,emphasis[],style{size,color,family,y,x,w,caps,emphColor,stroke,shadow}}, shape{shape:rect|bar|circle|underline,style{color,x,y,w,h}}, counter{from,to,prefix,suffix,format}, audio{src:"sfx:NAME",at,volume}, bgm{src:"bgm:dark|tense|lofi",start,volume}, vo{src:"tts:text",start,volume}. Also camera.keyframes[{t,zoom,x,y}], fx{grain,vignette,letterbox}, transitions[{at,type,dur}], background, fonts. sfx names: tick click pop snap blip typewriter hat whoosh swoosh riser downer impact boom subdrop kick drumhit punch coin cash ding bell sparkle alarm shutter glitch zap laser heartbeat airhorn bass. Respond with JSON only.';
    const reply = await RK_APIS.aiChat([
      { role: 'system', content: sys },
      { role: 'user', content: 'Instruction: ' + q + '\n\nCurrent timeline JSON:\n' + JSON.stringify(E.model) }
    ], { temperature: 0.3 });
    const txt = String((reply && reply.content) || '').trim().replace(/^```(json)?\s*|\s*```$/g, '');
    const o = JSON.parse(txt);
    if (!o.tracks) throw new Error('AI reply had no tracks[]');
    E.model = o;
    $('#tlJson').value = JSON.stringify(o, null, 2);
    E.sel = -1; refresh(false);
    if (window.RK_STUDIO_EDITOR_CHANGED) window.RK_STUDIO_EDITOR_CHANGED();
    msg.textContent = 'applied — ' + o.tracks.length + ' tracks';
    toast('AI edit applied — check the JSON and preview', 'ok');
  } catch (e) {
    msg.textContent = '';
    toast('AI edit failed: ' + e.message, 'err');
  } finally { goBtn.disabled = false; }
}

/* pointer interactions: delegate on canvas */
function bindPointer(root) {
  root.addEventListener('pointerdown', (ev) => {
    const clip = ev.target.closest('.tle-clip');
    if (!clip) { E.sel = -1; notifySelect(); refresh(false); return; }
    const i = Number(clip.dataset.i);
    const tr = E.model.tracks[i];
    if (!tr) return;
    E.sel = i;
    clip.classList.add('sel');
    notifySelect();
    const mode = ev.target.classList.contains('l') ? 'trimL' : ev.target.classList.contains('r') ? 'trimR' : 'move';
    const start0 = Number(tr.start) || 0;
    // v11 (H12): 'end'/'auto' anchors resolve to the timeline duration —
    // Number('end') was NaN and the drag corrupted tracks to null.
    const __dur = E.getDuration ? E.getDuration() : 60;
    const end0 = Number(tr.end != null ? tr.end : start0 + 3) || (tr.end === 'end' || tr.end === 'auto' || tr.end == null ? Math.max(__dur, start0 + 3) : start0 + 3);
    const x0 = ev.clientX;
    let moved = false;
    clip.setPointerCapture(ev.pointerId);
    const onMove = (e2) => {
      const dt = (e2.clientX - x0) / E.pxPerSec;
      if (Math.abs(e2.clientX - x0) > 3) moved = true;
      let s = start0, en = end0;
      if (mode === 'move') { s = start0 + dt; en = end0 + dt; }
      else if (mode === 'trimL') { s = start0 + dt; }
      else { en = end0 + dt; }
      // snap to 0.1s, clamp, keep >= 0.2s
      s = Math.max(0, Math.round(s * 10) / 10);
      en = Math.max(s + 0.2, Math.round(en * 10) / 10);
      clip.style.left = (s * E.pxPerSec) + 'px';
      clip.style.width = Math.max(14, (en - s) * E.pxPerSec) + 'px';
      tr.__preview = [s, en];
    };
    const onUp = () => {
      clip.removeEventListener('pointermove', onMove);
      clip.removeEventListener('pointerup', onUp);
      clip.removeEventListener('pointercancel', onUp);
      if (tr.__preview) {
        const [s, en] = tr.__preview;
        if (mode === 'move' || true) {
          if (tr.type === 'audio' && tr.at != null && tr.start == null) { tr.at = +s.toFixed(2); delete tr.end; delete tr.start; }
          else { tr.start = +s.toFixed(2); tr.end = +en.toFixed(2); }
        }
        delete tr.__preview;
        writeJson();
      }
      if (mode === 'move' && !moved && !window.RK_V8_INSPECTOR) openProps(i);
      refresh(false);
      notifySelect();
    };
    clip.addEventListener('pointermove', onMove);
    clip.addEventListener('pointerup', onUp);
    clip.addEventListener('pointercancel', onUp);
  });
  root.addEventListener('dblclick', (ev) => {
    const clip = ev.target.closest('.tle-clip');
    if (clip) openProps(Number(clip.dataset.i));
  });
}

/* property popover */
function openProps(i) {
  const tr = E.model && E.model.tracks[i];
  if (!tr) return;
  const old = $('#tleProps');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'tleProps';
  box.className = 'tle-props';
  box.innerHTML =
    '<div class="tle-props-head"><b>' + esc(tr.type) + ' clip</b><span class="tle-hint">edit the JSON, Apply writes it back</span></div>' +
    '<textarea class="code small" spellcheck="false"></textarea>' +
    '<div class="row" style="margin-top:8px">' +
    '<button class="btn small primary" data-a="apply">Apply</button>' +
    '<button class="btn small" data-a="delete">Delete clip</button>' +
    '<button class="btn small" data-a="close">Close</button></div>';
  const ta = box.querySelector('textarea');
  ta.value = JSON.stringify(tr, null, 1);
  E.root.appendChild(box);
  box.querySelector('[data-a="apply"]').addEventListener('click', () => {
    try {
      const o = JSON.parse(ta.value);
      if (o.type !== tr.type) toast('type changed to ' + o.type + ' — ok, it moved lanes', 'ok');
      E.model.tracks[i] = o;
      writeJson(); refresh(false); box.remove();
    } catch (e) { toast('Invalid JSON: ' + e.message, 'err'); }
  });
  box.querySelector('[data-a="delete"]').addEventListener('click', () => {
    E.model.tracks.splice(i, 1);
    E.sel = -1;
    writeJson(); refresh(false); box.remove();
  });
  box.querySelector('[data-a="close"]').addEventListener('click', () => box.remove());
  ta.focus();
}

/* ---------------- drag & drop media ---------------- */
function bindDrop(root) {
  root.addEventListener('dragover', (e) => { e.preventDefault(); root.classList.add('drag'); });
  root.addEventListener('dragleave', () => root.classList.remove('drag'));
  root.addEventListener('drop', async (e) => {
    e.preventDefault();
    root.classList.remove('drag');
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
    if (!files.length) return;
    let start = 2;
    for (const f of files.slice(0, 6)) {
      const isImg = /^image\//.test(f.type || '');
      const isVid = /^video\//.test(f.type || '');
      const isAud = /^audio\//.test(f.type || '');
      if (!isImg && !isVid && !isAud) continue;
      toast('Uploading ' + f.name + ' to repo storage…', 'ok');
      let src = URL.createObjectURL(f); // preview fallback
      try {
        if (window.RKStorage && RKStorage.ready()) {
          const r = await RKStorage.put(f.name, f);
          src = r.url;
        }
      } catch (err) { toast('storage upload failed — local preview only (' + err.message + ')', 'err'); }
      if (isImg) E.model.tracks.push({ type: 'image', src, start, end: start + 4, z: -30, w: 1, fit: 'cover', kenburns: true });
      else if (isVid) E.model.tracks.push({ type: 'video', src, start, end: start + 4, z: -20, w: 1, fit: 'cover' });
      else E.model.tracks.push({ type: isAud ? 'audio' : 'audio', src, at: start, volume: 0.8 });
      start += 4.2;
    }
    writeJson();
    refresh(false);
  });
}

/* ---------------- init ---------------- */
function init() {
  E.root = $('#tlEditor');
  if (!E.root) return;
  refresh(true);
  bindPointer(E.root);
  bindDrop(E.root);
  window.addEventListener('resize', () => { if (E.root) refresh(false); });
}

window.RKTimelineEditor = {
  init,
  refresh,
  select(i) { E.sel = i; refresh(false); notifySelect(); },
  getSelected() { return E.sel; },
  getModel() { return E.model; },
  setModel(m, reloadPreview) {
    E.model = m;
    writeJson();
    refresh(false);
    if (reloadPreview && window.RKStudio && window.RKStudio.previewCurrent) window.RKStudio.previewCurrent(true);
  }
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
})();
