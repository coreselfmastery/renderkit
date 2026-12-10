/* RenderKit v7 — voiceover.js — voiceover generator + reference-video timestamp tool.
 *
 * 1) VOICEOVER GENERATOR (keyless): paste a script → the engine speaks it at
 *    render time with "tts:" sources (engine/src/sfx.js — Google TTS chunks +
 *    ffmpeg concat, deterministic). Preview in the browser via speechSynthesis.
 *    Generates timed audio.vo rows + matching captions automatically.
 *
 * 2) REFERENCE VIDEO (long video upload + timestamps): load any long video
 *    (file or URL), scrub/jump to timestamps, capture the exact frame →
 *    uploads it to GitHub repo storage (RKStorage) → usable as a timeline
 *    image track / asset. "grab @ 12.34s" is the timestamp thing.
 */
(function () {
'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

/* ---------------- VOICEOVER ---------------- */
function scriptLines(text) {
  return String(text || '').split(/\n+|(?<=[.!?])\s+(?=[A-Z])/).map((l) => l.trim()).filter(Boolean).slice(0, 30);
}

async function generateVo() {
  const script = ($('#voScript') && $('#voScript').value.trim()) || '';
  if (!script) return toast('Paste a voiceover script first', 'err');
  const startAt = Number(($('#voStart') && $('#voStart').value) || 0) || 0;
  const lines = scriptLines(script);
  const speakSeconds = (window.RK_APIS && RK_APIS.speakSeconds) || ((t) => Math.max(0.6, String(t).trim().split(/\s+/).length / 2.7));
  let t = startAt;
  const voRows = [];
  const caps = [];
  for (const line of lines) {
    const dur = speakSeconds(line);
    voRows.push({ src: 'tts:' + line, start: +t.toFixed(2), volume: 1 });
    caps.push({ start: +t.toFixed(2), end: +(t + dur).toFixed(2), text: line });
    t += dur + 0.35;
  }
  // fill the GUI: audio.vo rows + captions
  if (window.RK_VO_FILL) { window.RK_VO_FILL(voRows, caps, t); }
  $('#voOut').innerHTML =
    '<p class="hint"><b>' + voRows.length + ' voiceover tracks</b> · ' + (t - startAt).toFixed(1) + 's narration · keyless (engine tts:)</p>' +
    '<div class="vo-lines">' + voRows.slice(0, 8).map((v) =>
      '<span class="vo-chip mono" data-t="' + v.start + '">▶ ' + esc(String(v.src).replace(/^tts:/, '').slice(0, 44)) + ' @' + v.start + 's</span>').join('') +
    (voRows.length > 8 ? '<span class="hint">… ' + (voRows.length - 8) + ' more</span>' : '') + '</div>';
  $$('#voOut .vo-chip').forEach((chip) => chip.addEventListener('click', () => {
    // preview this line with browser speech (engine uses tts: at render time)
    const line = String(chip.textContent).replace(/^▶\s*/, '').split(/\s@[\d.]+s?$/)[0].trim();
    if (window.RK_APIS) RK_APIS.speakPreview(line);
  }));
  toast('Voiceover drafted — ' + voRows.length + ' tts: tracks + captions timed. Check the Audio card.', 'ok');
}

function previewVo() {
  const script = ($('#voScript') && $('#voScript').value.trim()) || '';
  if (!script) return toast('Paste a script first', 'err');
  if (window.RK_APIS) { RK_APIS.speakPreview(script) ? toast('Speaking in the browser (engine uses tts: at render)') : toast('speechSynthesis unavailable here', 'err'); }
}

/* ---------------- REFERENCE VIDEO + TIMESTAMPS ---------------- */
let refVid = null;
function initRefVideo() {
  const panel = $('#refPanel');
  if (!panel) return;
  const vid = $('#refVideo');
  refVid = vid;
  const times = [];
  const list = $('#refTimes');

  const fmt = (t) => t.toFixed(2) + 's';

  function renderList() {
    list.innerHTML = times.map((t, i) =>
      '<div class="ref-row"><span class="mono">' + fmt(t) + '</span>' +
      '<button class="btn tiny" data-j="' + i + '">jump</button>' +
      '<button class="btn tiny primary" data-g="' + i + '">grab frame</button>' +
      '<button class="btn tiny danger" data-x="' + i + '">✕</button></div>').join('') || '<p class="hint">Add timestamps while you scrub — every entry becomes a frame grab.</p>';
    $$('#refTimes [data-j]').forEach((b) => b.addEventListener('click', () => { vid.currentTime = times[Number(b.dataset.j)]; }));
    $$('#refTimes [data-g]').forEach((b) => b.addEventListener('click', () => grabFrame(times[Number(b.dataset.g)])));
    $$('#refTimes [data-x]').forEach((b) => b.addEventListener('click', () => { times.splice(Number(b.dataset.x), 1); renderList(); }));
  }

  $('#refAdd').addEventListener('click', () => {
    if (!vid.src) return toast('Load a reference video first', 'err');
    const t = +vid.currentTime.toFixed(2);
    if (!times.includes(t)) times.push(t);
    times.sort((a, b) => a - b);
    renderList();
  });
  $('#refGrabNow').addEventListener('click', () => {
    if (!vid.src) return toast('Load a reference video first', 'err');
    grabFrame(+vid.currentTime.toFixed(2));
  });
  $('#refAuto').addEventListener('click', () => {
    if (!vid.src || !isFinite(vid.duration)) return toast('Load a reference video first', 'err');
    const every = Number(($('#refEvery') && $('#refEvery').value) || 5) || 5;
    times.length = 0;
    for (let t = 0; t < vid.duration; t += every) times.push(+t.toFixed(2));
    renderList();
    toast(times.length + ' timestamps @ every ' + every + 's — grab the frames you want', 'ok');
  });

  async function grabFrame(t) {
    if (!vid.src) return;
    vid.currentTime = t;
    await new Promise((ok) => { const h = () => { vid.removeEventListener('seeked', h); ok(); }; vid.addEventListener('seeked', h); setTimeout(ok, 1200); });
    const c = document.createElement('canvas');
    const scale = Math.min(1, 1280 / (vid.videoWidth || 1280));
    c.width = Math.max(2, Math.round((vid.videoWidth || 1280) * scale));
    c.height = Math.max(2, Math.round((vid.videoHeight || 720) * scale));
    c.getContext('2d').drawImage(vid, 0, 0, c.width, c.height);
    c.toBlob(async (blob) => {
      if (!blob) return toast('Frame grab failed', 'err');
      const name = 'ref-' + (window.RK_REF_NAME ? window.RK_REF_NAME() : 'video') + '-' + String(t).replace('.', '_') + 's.jpg';
      const out = $('#refOut');
      out.innerHTML = '<p class="hint">uploading ' + esc(name) + '…</p>';
      try {
        if (!window.RKStorage || !RKStorage.ready()) throw new Error('storage not ready');
        const r = await RKStorage.put(name, blob);
        out.innerHTML = '<p class="hint"><b>' + esc(r.name) + '</b> uploaded → <span class="mono">' + esc(r.url) + '</span></p>' +
          '<div class="row"><button class="btn tiny primary" id="refTrack">→ image track @ ' + t + 's</button>' +
          '<button class="btn tiny" id="refAsset">→ asset</button></div>';
        const add = (mode) => { if (window.RK_REF_USE) window.RK_REF_USE(r.url, t, mode); };
        $('#refTrack').addEventListener('click', () => add('track'));
        $('#refAsset').addEventListener('click', () => add('asset'));
        toast('Frame @ ' + fmt(t) + ' captured + uploaded to repo storage', 'ok');
      } catch (e) {
        // fallback: local download so nothing is lost
        out.innerHTML = '<p class="hint">storage upload failed (' + esc(e.message) + ') — file saved locally instead</p>';
        RKStorage.download(blob, name);
      }
    }, 'image/jpeg', 0.92);
  }

  // load sources
  $('#refLoad').addEventListener('click', () => {
    const url = ($('#refUrl') && $('#refUrl').value.trim()) || '';
    if (url) { vid.src = url; vid.play().catch(() => {}); }
  });
  $('#refUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#refLoad').click(); });
  $('#refFile').addEventListener('change', (e) => {
    const f = (e.target.files || [])[0];
    if (f) { vid.src = URL.createObjectURL(f); $('#refNameEcho').textContent = f.name + ' · ' + (f.size / 1048576).toFixed(1) + ' MB'; }
  });
  vid.addEventListener('loadedmetadata', () => {
    $('#refMeta').textContent = (vid.videoWidth || 0) + '×' + (vid.videoHeight || 0) + ' · ' + (vid.duration || 0).toFixed(1) + 's — scrub, then Add timestamp';
    times.length = 0; renderList();
  });

  renderList();
}

window.RKVoice = { generateVo, previewVo, initRefVideo, scriptLines };
})();
