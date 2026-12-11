/* RenderKit v10 — voiceover.js — Kokoro Neural TTS (54+ voices + voice blend + multi-speaker)
 * + WhisperX / Silero VAD Speech AI Studio + reference-video timestamp extractor.
 */
(function () {
'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

const KOKORO_VOICES = [
  { id: 'af_heart', name: 'Heart (US F)', lang: 'en-us', gender: 'F', tone: 'warm expressive narrator' },
  { id: 'af_bella', name: 'Bella (US F)', lang: 'en-us', gender: 'F', tone: 'energetic storytelling' },
  { id: 'af_nicole', name: 'Nicole (US F)', lang: 'en-us', gender: 'F', tone: 'intimate calm whisper' },
  { id: 'af_sarah', name: 'Sarah (US F)', lang: 'en-us', gender: 'F', tone: 'crisp news & explainer' },
  { id: 'af_sky', name: 'Sky (US F)', lang: 'en-us', gender: 'F', tone: 'bright conversational' },
  { id: 'af_alloy', name: 'Alloy (US F)', lang: 'en-us', gender: 'F', tone: 'balanced modern host' },
  { id: 'af_aoede', name: 'Aoede (US F)', lang: 'en-us', gender: 'F', tone: 'melodic calm cinematic' },
  { id: 'af_jessica', name: 'Jessica (US F)', lang: 'en-us', gender: 'F', tone: 'confident commercial' },
  { id: 'af_kore', name: 'Kore (US F)', lang: 'en-us', gender: 'F', tone: 'articulate product demo' },
  { id: 'af_nova', name: 'Nova (US F)', lang: 'en-us', gender: 'F', tone: 'bold social hook' },
  { id: 'af_river', name: 'River (US F)', lang: 'en-us', gender: 'F', tone: 'smooth relaxed flow' },

  { id: 'am_michael', name: 'Michael (US M)', lang: 'en-us', gender: 'M', tone: 'authoritative documentary' },
  { id: 'am_adam', name: 'Adam (US M)', lang: 'en-us', gender: 'M', tone: 'punchy viral short' },
  { id: 'am_fenrir', name: 'Fenrir (US M)', lang: 'en-us', gender: 'M', tone: 'dramatic dark trailer' },
  { id: 'am_echo', name: 'Echo (US M)', lang: 'en-us', gender: 'M', tone: 'clean tech explainer' },
  { id: 'am_eric', name: 'Eric (US M)', lang: 'en-us', gender: 'M', tone: 'conversational podcast' },
  { id: 'am_liam', name: 'Liam (US M)', lang: 'en-us', gender: 'M', tone: 'youthful fast-paced' },
  { id: 'am_onyx', name: 'Onyx (US M)', lang: 'en-us', gender: 'M', tone: 'rich bass gravity' },
  { id: 'am_puck', name: 'Puck (US M)', lang: 'en-us', gender: 'M', tone: 'lively commentary' },
  { id: 'am_santa', name: 'Santa (US M)', lang: 'en-us', gender: 'M', tone: 'theatrical character' },

  { id: 'bf_emma', name: 'Emma (UK F)', lang: 'en-gb', gender: 'F', tone: 'polished British narrator' },
  { id: 'bf_isabella', name: 'Isabella (UK F)', lang: 'en-gb', gender: 'F', tone: 'refined documentary' },
  { id: 'bf_alice', name: 'Alice (UK F)', lang: 'en-gb', gender: 'F', tone: 'editorial luxury' },
  { id: 'bf_lily', name: 'Lily (UK F)', lang: 'en-gb', gender: 'F', tone: 'clear tutorial' },
  { id: 'bm_george', name: 'George (UK M)', lang: 'en-gb', gender: 'M', tone: 'classic BBC gravitas' },
  { id: 'bm_daniel', name: 'Daniel (UK M)', lang: 'en-gb', gender: 'M', tone: 'modern investigative' },
  { id: 'bm_fable', name: 'Fable (UK M)', lang: 'en-gb', gender: 'M', tone: 'expressive storytime' },
  { id: 'bm_lewis', name: 'Lewis (UK M)', lang: 'en-gb', gender: 'M', tone: 'crisp factual breakdown' },

  { id: 'jf_alpha', name: 'Alpha (JP F)', lang: 'ja', gender: 'F', tone: 'standard Japanese' },
  { id: 'jf_gongitsune', name: 'Gongitsune (JP F)', lang: 'ja', gender: 'F', tone: 'narrative essay' },
  { id: 'jf_nezumi', name: 'Nezumi (JP F)', lang: 'ja', gender: 'F', tone: 'bright youthful' },
  { id: 'jf_tebukuro', name: 'Tebukuro (JP F)', lang: 'ja', gender: 'F', tone: 'gentle storytelling' },
  { id: 'jm_kumo', name: 'Kumo (JP M)', lang: 'ja', gender: 'M', tone: 'calm Japanese male' },

  { id: 'zf_xiaobei', name: 'Xiaobei (ZH F)', lang: 'cmn', gender: 'F', tone: 'bright Mandarin' },
  { id: 'zf_xiaoni', name: 'Xiaoni (ZH F)', lang: 'cmn', gender: 'F', tone: 'warm explainer' },
  { id: 'zf_xiaoxiao', name: 'Xiaoxiao (ZH F)', lang: 'cmn', gender: 'F', tone: 'crisp conversational' },
  { id: 'zf_xiaoyi', name: 'Xiaoyi (ZH F)', lang: 'cmn', gender: 'F', tone: 'editorial Mandarin' },
  { id: 'zm_yunjian', name: 'Yunjian (ZH M)', lang: 'cmn', gender: 'M', tone: 'strong broadcast' },
  { id: 'zm_yunxi', name: 'Yunxi (ZH M)', lang: 'cmn', gender: 'M', tone: 'modern narrator' },
  { id: 'zm_yunxia', name: 'Yunxia (ZH M)', lang: 'cmn', gender: 'M', tone: 'dynamic short-form' },
  { id: 'zm_yunyang', name: 'Yunyang (ZH M)', lang: 'cmn', gender: 'M', tone: 'news anchor' },

  { id: 'ef_dora', name: 'Dora (ES F)', lang: 'es', gender: 'F', tone: 'warm Spanish narrator' },
  { id: 'em_alex', name: 'Alex (ES M)', lang: 'es', gender: 'M', tone: 'clear Spanish host' },
  { id: 'em_santa', name: 'Santa (ES M)', lang: 'es', gender: 'M', tone: 'baritone character' },

  { id: 'ff_siwis', name: 'Siwis (FR F)', lang: 'fr-fr', gender: 'F', tone: 'natural Parisian French' },

  { id: 'hf_alpha', name: 'Alpha (HI F)', lang: 'hi', gender: 'F', tone: 'clean Hindi narrator' },
  { id: 'hf_beta', name: 'Beta (HI F)', lang: 'hi', gender: 'F', tone: 'expressive Hindi' },
  { id: 'hm_omega', name: 'Omega (HI M)', lang: 'hi', gender: 'M', tone: 'deep Hindi doc' },
  { id: 'hm_psi', name: 'Psi (HI M)', lang: 'hi', gender: 'M', tone: 'crisp Hindi explainer' },

  { id: 'if_sara', name: 'Sara (IT F)', lang: 'it', gender: 'F', tone: 'melodic Italian' },
  { id: 'im_nicola', name: 'Nicola (IT M)', lang: 'it', gender: 'M', tone: 'articulate Italian male' },

  { id: 'pf_dora', name: 'Dora (PT F)', lang: 'pt-br', gender: 'F', tone: 'Brazilian Portuguese F' },
  { id: 'pm_alex', name: 'Alex (PT M)', lang: 'pt-br', gender: 'M', tone: 'Brazilian Portuguese M' },
  { id: 'pm_santa', name: 'Santa (PT M)', lang: 'pt-br', gender: 'M', tone: 'deep Portuguese' }
];

function scriptLines(text) {
  return String(text || '').split(/\n+|(?<=[.!?।。！？])\s+(?=[A-Z\["'\u0900-\u097F\u3040-\u9FFF])/).map((l) => l.trim()).filter(Boolean).slice(0, 60);
}

function activeKokoroSpec() {
  const v1 = ($('#voVoice') && $('#voVoice').value) || 'af_heart';
  const v2 = ($('#voBlend') && $('#voBlend').value) || '';
  const wPct = Number(($('#voBlendMix') && $('#voBlendMix').value) || 65);
  const speed = Number(($('#voSpeed') && $('#voSpeed').value) || 1.0);
  let spec = v1;
  if (v2 && v2 !== v1) {
    const w1 = (wPct / 100).toFixed(2).replace(/0$/, '');
    const w2 = ((100 - wPct) / 100).toFixed(2).replace(/0$/, '');
    spec = v1 + ':' + w1 + '+' + v2 + ':' + w2;
  }
  if (Math.abs(speed - 1.0) >= 0.02) spec += '@' + speed.toFixed(2);
  return spec;
}

function buildVoSrc(lineText, defaultSpec, engineMode) {
  const spk = /^\[([a-z]{1,2}_[a-z0-9_+-]+(?:@\d+(?:\.\d+)?)?)\]\s*([\s\S]+)$/i.exec(lineText.trim());
  if (spk) {
    return { src: 'kokoro:' + spk[1].toLowerCase() + ':' + spk[2].trim(), text: spk[2].trim(), voice: spk[1].toLowerCase() };
  }
  if (engineMode === 'tts') {
    const langSel = ($('#voLangFilter') && $('#voLangFilter').value) || '';
    const ttsLang = langSel && langSel !== 'all' ? langSel.split('-')[0] : '';
    const prefix = ttsLang && ttsLang !== 'en' ? 'tts-' + ttsLang + ':' : 'tts:';
    return { src: prefix + lineText, text: lineText, voice: 'tts' };
  }
  return { src: 'kokoro:' + defaultSpec + ':' + lineText, text: lineText, voice: defaultSpec };
}

function speakAudition(text, voiceId, speed) {
  try {
    if (!window.speechSynthesis) return false;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text || '').slice(0, 600));
    const v = String(voiceId || '');
    u.rate = Math.max(0.6, Math.min(1.8, Number(speed) || 1.0));
    u.pitch = /_[mf]|^[a-z]f_/.test(v) ? (/^[a-z]f_/.test(v) ? 1.08 : 0.88) : 1.0;
    const prefixMap = { a: 'en-US', b: 'en-GB', j: 'ja-JP', z: 'zh-CN', e: 'es-ES', f: 'fr-FR', h: 'hi-IN', i: 'it-IT', p: 'pt-BR' };
    if (v && prefixMap[v[0]]) u.lang = prefixMap[v[0]];
    window.speechSynthesis.speak(u);
    return true;
  } catch (e) { return false; }
}

function populateVoices() {
  const sel = $('#voVoice');
  const blend = $('#voBlend');
  const filter = $('#voLangFilter');
  const cat = $('#voCatalog');
  if (!sel) return;
  const lang = (filter && filter.value) || 'all';
  const curA = sel.value || 'af_heart';
  const curB = (blend && blend.value) || '';
  const list = KOKORO_VOICES.filter((v) => lang === 'all' || v.lang === lang);
  sel.innerHTML = list.map((v) => '<option value="' + v.id + '">' + esc(v.name + ' · ' + v.tone) + '</option>').join('');
  if (list.some((v) => v.id === curA)) sel.value = curA;
  else if (list.length) sel.value = list[0].id;

  if (blend) {
    blend.innerHTML = '<option value="">no blend (single voice)</option>' +
      KOKORO_VOICES.map((v) => '<option value="' + v.id + '">' + esc(v.id + ' — ' + v.name) + '</option>').join('');
    if (curB) blend.value = curB;
  }
  if (cat) {
    cat.innerHTML = list.map((v) =>
      '<button type="button" class="vo-swatch' + (sel.value === v.id ? ' active' : '') + '" data-vid="' + v.id + '" title="' + esc(v.tone) + '">' +
      '<b>' + esc(v.name) + '</b><span>' + esc(v.id + ' · ' + v.tone) + '</span></button>'
    ).join('');
    $$('#voCatalog .vo-swatch').forEach((btn) => {
      btn.addEventListener('click', () => {
        sel.value = btn.dataset.vid;
        $$('#voCatalog .vo-swatch').forEach((b) => b.classList.toggle('active', b === btn));
        const sp = Number(($('#voSpeed') && $('#voSpeed').value) || 1);
        speakAudition('RenderKit nine brings crisp neural voices and millisecond aligned captions.', btn.dataset.vid, sp);
        updateSpecEcho();
      });
    });
  }
  updateSpecEcho();
}

function updateSpecEcho() {
  const el = $('#voSpecEcho');
  if (!el) return;
  const eng = ($('#voEngine') && $('#voEngine').value) || 'kokoro';
  el.textContent = eng === 'tts' ? 'tts:<text>' : ('kokoro:' + activeKokoroSpec() + ':<text>');
  const mixVal = $('#voBlendMixVal');
  if (mixVal && $('#voBlendMix')) {
    const p = Number($('#voBlendMix').value) || 65;
    mixVal.textContent = p + '% / ' + (100 - p) + '%';
  }
  const spVal = $('#voSpeedVal');
  if (spVal && $('#voSpeed')) spVal.textContent = Number($('#voSpeed').value).toFixed(2) + '×';
}

async function generateVo() {
  const script = ($('#voScript') && $('#voScript').value.trim()) || '';
  if (!script) return toast('Paste a voiceover script first', 'err');
  const startAt = Number(($('#voStart') && $('#voStart').value) || 0) || 0;
  const engineMode = ($('#voEngine') && $('#voEngine').value) || 'kokoro';
  const speed = Number(($('#voSpeed') && $('#voSpeed').value) || 1.0) || 1.0;
  const defaultSpec = activeKokoroSpec();
  const lines = scriptLines(script);
  const speakSeconds = (window.RK_APIS && RK_APIS.speakSeconds) || ((t) => Math.max(0.6, String(t).trim().split(/\s+/).length / 2.7));
  let t = startAt;
  const voRows = [];
  const caps = [];
  for (const line of lines) {
    const built = buildVoSrc(line, defaultSpec, engineMode);
    const dur = Math.max(0.55, speakSeconds(built.text) / Math.max(0.6, speed));
    voRows.push({ src: built.src, start: +t.toFixed(2), volume: 1 });
    caps.push({ start: +t.toFixed(2), end: +(t + dur).toFixed(2), text: built.text });
    t += dur + 0.25;
  }
  if (window.RK_VO_FILL) { window.RK_VO_FILL(voRows, caps, t); }
  $('#voOut').innerHTML =
    '<p class="hint"><b>' + voRows.length + ' voiceover tracks</b> · est. ' + (t - startAt).toFixed(1) + 's narration · <code>' +
    esc(engineMode === 'tts' ? 'tts:' : 'kokoro:' + defaultSpec) + '</code> (WhisperX aligns exact word timings on render)</p>' +
    '<div class="vo-lines">' + voRows.slice(0, 10).map((v, i) =>
      '<span class="vo-chip mono" data-i="' + i + '" data-t="' + v.start + '">▶ ' + esc(caps[i].text.slice(0, 44)) + ' @' + v.start + 's</span>').join('') +
    (voRows.length > 10 ? '<span class="hint">… ' + (voRows.length - 10) + ' more</span>' : '') + '</div>';
  $$('#voOut .vo-chip').forEach((chip) => chip.addEventListener('click', () => {
    const idx = Number(chip.dataset.i);
    speakAudition(caps[idx] ? caps[idx].text : chip.textContent, $('#voVoice') && $('#voVoice').value, speed);
  }));
  toast('Voiceover drafted (' + engineMode.toUpperCase() + ' + WhisperX sync) — ' + voRows.length + ' tracks.', 'ok');
}

function previewVo() {
  const script = ($('#voScript') && $('#voScript').value.trim()) || '';
  if (!script) return toast('Paste a script first', 'err');
  const speed = Number(($('#voSpeed') && $('#voSpeed').value) || 1.0);
  const voice = ($('#voVoice') && $('#voVoice').value) || 'af_heart';
  speakAudition(script, voice, speed)
    ? toast('Previewing speech locally (render farm renders studio Kokoro neural audio)', 'ok')
    : toast('Browser speechSynthesis unavailable here', 'err');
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
        out.innerHTML = '<p class="hint">storage upload failed (' + esc(e.message) + ') — file saved locally instead</p>';
        RKStorage.download(blob, name);
      }
    }, 'image/jpeg', 0.92);
  }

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

function initVoiceStudio() {
  populateVoices();
  ['#voLangFilter', '#voVoice', '#voBlend', '#voBlendMix', '#voSpeed', '#voEngine'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener(sel === '#voLangFilter' ? 'change' : 'input', () => {
      if (sel === '#voLangFilter') populateVoices();
      else updateSpecEcho();
    });
  });
  const aud = $('#voAudition');
  if (aud) aud.addEventListener('click', () => {
    const v = ($('#voVoice') && $('#voVoice').value) || 'af_heart';
    const sp = Number(($('#voSpeed') && $('#voSpeed').value) || 1);
    const meta = KOKORO_VOICES.find((x) => x.id === v);
    speakAudition('Hello! I am ' + (meta ? meta.name : v) + ', ready for your next viral RenderKit video.', v, sp);
  });
}

window.RKVoice = {
  VOICES: KOKORO_VOICES,
  generateVo,
  previewVo,
  initRefVideo,
  initVoiceStudio,
  scriptLines,
  activeKokoroSpec
};
})();
