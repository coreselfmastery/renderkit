/* RenderKit v7 — apis.js — the unified API hub.
 *
 * Every stock / AI / voice / storage API the studio can call, in one place.
 * KEYLESS providers work for anyone with zero setup:
 *   images:  openverse · picsum · pollinations (AI) · wikimedia
 *   video:   wikimedia commons (CC footage)
 *   audio:   openverse audio (CC music/sfx)
 *   AI text: pollinations (openai-compatible, IP-rate-limited)
 *   voice:   "tts:" engine synthesis (Google TTS at render time — see engine/src/sfx.js)
 * KEYED providers activate when the key is saved in Settings (localStorage only):
 *   pexels · pixabay · unsplash (images + video) · custom OpenAI-compatible AI
 * STORAGE: GitHub repo storage via the preset key (docs/storage.js).
 *
 * All providers return the same shape: [{ thumb, full, alt, kind, meta }]
 * so the GUI, the Agent console and the AI can use them interchangeably.
 */
(function () {
'use strict';

const CFG = Object.assign({ owner: 'coreselfmastery', repo: 'renderkit', branch: 'main' }, window.RK_CONFIG || {});
const LS = 'renderkit.apis.v1';

function loadKeys() {
  try { return JSON.parse(localStorage.getItem(LS) || '{}'); } catch (e) { return {}; }
}
let KEYS = loadKeys();
function saveKeys() { try { localStorage.setItem(LS, JSON.stringify(KEYS)); } catch (e) {} }

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
async function jfetch(url, opts, timeoutMs) {
  const res = await fetch(url, Object.assign({ signal: AbortSignal.timeout(timeoutMs || 15000) }, opts || {}));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

/* =================== images =================== */
async function searchImages(query, source, opts) {
  opts = opts || {};
  const q = String(query || '').trim();
  if (source === 'picsum') {
    const seed = q.replace(/\W+/g, '-').toLowerCase() || 'rk';
    return [1, 2, 3, 4, 5, 6].map((i) => ({
      thumb: 'https://picsum.photos/seed/' + seed + i + '/320/180',
      full: 'https://picsum.photos/seed/' + seed + i + '/1600/900', alt: q + ' #' + i
    }));
  }
  if (source === 'pollinations') {
    const w = opts.w || 1920, h = opts.h || 1080;
    return [42, 43, 44, 45].map((s) => ({
      thumb: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(q) + '?width=320&height=' + Math.round(320 * h / w) + '&seed=' + s + '&nologo=true',
      full: 'https://image.pollinations.ai/prompt/' + encodeURIComponent(q) + '?width=' + w + '&height=' + h + '&seed=' + s + '&nologo=true', alt: 'seed ' + s
    }));
  }
  if (source === 'wikimedia') {
    const d = await jfetch('https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
      encodeURIComponent('filetype:bitmap ' + q) + '&gsrnamespace=6&gsrlimit=16&prop=imageinfo&iiprop=url|mime&iiurlwidth=640&format=json&origin=*');
    const pages = (d.query && d.query.pages) || {};
    const items = [];
    Object.keys(pages).forEach((k) => {
      const ii = (pages[k].imageinfo || [])[0];
      if (ii && (ii.thumburl || ii.url)) items.push({ thumb: ii.thumburl || ii.url, full: (ii.url || ii.thumburl), alt: String(pages[k].title || '').replace(/^File:/, '').slice(0, 60) });
    });
    return items;
  }
  if (source === 'pexels') {
    if (!KEYS.pexels) throw new Error('Pexels needs a free API key — Settings → API keys');
    const d = await jfetch('https://api.pexels.com/v1/search?query=' + encodeURIComponent(q) + '&per_page=16', { headers: { Authorization: KEYS.pexels } });
    return (d.photos || []).map((p) => ({ thumb: p.src.tiny || p.src.small, full: p.src.large2x || p.src.original, alt: (p.alt || '').slice(0, 60) || p.photographer, meta: { photographer: p.photographer, url: p.url } }));
  }
  if (source === 'pixabay') {
    if (!KEYS.pixabay) throw new Error('Pixabay needs a free API key — Settings → API keys');
    const d = await jfetch('https://pixabay.com/api/?key=' + encodeURIComponent(KEYS.pixabay) + '&q=' + encodeURIComponent(q) + '&per_page=16&image_type=photo');
    return (d.hits || []).map((h) => ({ thumb: h.previewURL, full: h.largeImageURL || h.webformatURL, alt: (h.tags || '').split(',').slice(0, 3).join(' '), meta: { user: h.user } }));
  }
  if (source === 'unsplash') {
    if (!KEYS.unsplash) throw new Error('Unsplash needs a free access key — Settings → API keys');
    const d = await jfetch('https://api.unsplash.com/search/photos?query=' + encodeURIComponent(q) + '&per_page=16', { headers: { Authorization: 'Client-ID ' + KEYS.unsplash } });
    return (d.results || []).map((r) => ({ thumb: (r.urls || {}).small, full: ((r.urls || {}).raw ? r.urls.raw + '&w=1920' : r.urls.regular), alt: (r.description || (r.alt_description || '')).slice(0, 60), meta: { author: (r.user || {}).name } }));
  }
  // default: openverse (CC)
  const d = await jfetch('https://api.openverse.org/v1/images/?q=' + encodeURIComponent(q) + '&page_size=16&mature=false' + (opts.orientation ? '&aspect_ratio=' + opts.orientation : ''));
  return (d.results || []).map((r) => ({ thumb: r.thumbnail || r.url, full: r.url, alt: (r.title || '').slice(0, 60), meta: { source: r.source } }));
}

/* =================== stock video =================== */
async function searchVideos(query, source) {
  const q = String(query || '').trim();
  if (source === 'pexels') {
    if (!KEYS.pexels) throw new Error('Pexels needs a free API key — Settings → API keys');
    const d = await jfetch('https://api.pexels.com/videos/search?query=' + encodeURIComponent(q) + '&per_page=16', { headers: { Authorization: KEYS.pexels } });
    return (d.videos || []).map((v) => {
      const f = (v.video_files || []).find((x) => x.quality === 'hd' && /mp4/.test(x.file_type)) || (v.video_files || [])[0] || {};
      const pic = v.image || (v.video_pictures || [])[0];
      return { thumb: (pic && pic.picture) || pic, full: f.link, alt: (v.user && v.user.name ? 'by ' + v.user.name : '') + ' · ' + (v.duration || 0) + 's', kind: 'video', meta: { duration: v.duration, w: f.width, h: f.height, url: v.url } };
    }).filter((x) => x.full);
  }
  if (source === 'pixabay') {
    if (!KEYS.pixabay) throw new Error('Pixabay needs a free API key — Settings → API keys');
    const d = await jfetch('https://pixabay.com/api/videos/?key=' + encodeURIComponent(KEYS.pixabay) + '&q=' + encodeURIComponent(q) + '&per_page=16');
    return (d.hits || []).map((h) => {
      const f = (h.videos || {}).large || (h.videos || {}).medium || (h.videos || {}).small || {};
      return { thumb: (f && f.thumbnail) || (h.videos && h.videos.medium && h.videos.medium.thumbnail) || '', full: f.url, alt: h.tags, kind: 'video', meta: { duration: h.duration, w: f.width, h: f.height } };
    }).filter((x) => x.full);
  }
  // wikimedia commons — keyless CC footage
  const d = await jfetch('https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
    encodeURIComponent('filetype:video ' + q) + '&gsrnamespace=6&gsrlimit=16&prop=imageinfo&iiprop=url|mime|size&format=json&origin=*');
  const pages = (d.query && d.query.pages) || {};
  const items = [];
  Object.keys(pages).forEach((k) => {
    const ii = (pages[k].imageinfo || [])[0];
    if (ii && ii.url && /\.(webm|ogv|mp4|mov)$/i.test(ii.url)) {
      items.push({
        thumb: ii.thumburl || '', full: ii.url, kind: 'video',
        alt: String(pages[k].title || '').replace(/^File:/, '').slice(0, 60),
        meta: { size: ii.size, mime: ii.mime, page: ii.descriptionurl }
      });
    }
  });
  return items;
}

/* =================== stock audio (CC) =================== */
async function searchAudio(query) {
  const d = await jfetch('https://api.openverse.org/v1/audio/?q=' + encodeURIComponent(query) + '&page_size=16&mature=false');
  return (d.results || []).map((r) => ({ thumb: r.thumbnail || '', full: r.url, kind: 'audio', alt: (r.title || '').slice(0, 60), meta: { author: (r.creator || r.author || '').slice(0, 40), license: r.license, duration: r.duration } }));
}

/* =================== AI text (keyless default) =================== */
async function aiChat(messages, opts) {
  opts = opts || {};
  // 1) custom endpoint if configured (has priority)
  const base = (settings_ai_base && settings_ai_base()) || (KEYS.openaiBase || '');
  const key = (settings_ai_key && settings_ai_key()) || (KEYS.openaiKey || '');
  const model = (settings_ai_model && settings_ai_model()) || (KEYS.openaiModel || '');
  if (base && key) {
    const res = await fetch(base.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(opts.timeoutMs || 90000),
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({ model: model || 'gpt-4o-mini', temperature: opts.temperature != null ? opts.temperature : 0.4, messages })
    });
    if (!res.ok) throw new Error('custom AI HTTP ' + res.status);
    const data = await res.json();
    return ((data.choices || [])[0] || {}).message || { content: '' };
  }
  // 2) keyless pollinations (openai-compatible)
  const seed = opts.seed || (Math.floor(Math.random() * 1e6));
  const res = await fetch('https://text.pollinations.ai/openai', {
    method: 'POST', signal: AbortSignal.timeout(opts.timeoutMs || 90000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: opts.pollinationsModel || 'openai', seed, temperature: opts.temperature != null ? opts.temperature : 0.4, messages })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const rate = /FREE_LIMIT|402/.test(body + res.status);
    throw new Error(rate ? 'keyless AI daily limit reached (resets at 00:00 UTC) — set a custom endpoint in Settings, or use the local /build' : ('keyless AI HTTP ' + res.status));
  }
  const data = await res.json();
  if (data.choices && data.choices[0]) return data.choices[0].message || { content: '' };
  if (typeof data === 'string') return { content: data };
  return { content: (data.content || '') };
}

/* =================== voiceover (browser preview + engine tts:) =================== */
function speakPreview(text, voiceHint) {
  if (!window.speechSynthesis) return false;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text).slice(0, 600));
    const vs = window.speechSynthesis.getVoices() || [];
    const want = String(voiceHint || '').toLowerCase();
    const pick = vs.find((v) => want && v.name.toLowerCase().includes(want)) ||
      vs.find((v) => /en[-_]/i.test(v.lang)) || vs[0];
    if (pick) u.voice = pick;
    u.rate = 1.0; u.pitch = 1.0;
    window.speechSynthesis.speak(u);
    return true;
  } catch (e) { return false; }
}
function stopSpeak() { try { window.speechSynthesis.cancel(); } catch (e) {} }
// estimate spoken seconds (≈2.7 words/s) — used to time VO rows + captions
function speakSeconds(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(0.6, words / 2.7);
}

/* =================== tiny AI (optional, lazy) =================== */
let rmbgLoading = null;
async function removeBgBrowser(file) {
  if (!rmbgLoading) {
    rmbgLoading = import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2/dist/transformers.min.js');
  }
  const TF = await rmbgLoading;
  if (!TF || !TF.pipeline) throw new Error('tiny AI model unavailable (transformers.js failed to load)');
  if (!window.__rkRmbg) {
    window.__rkRmbg = await TF.pipeline('background-removal', 'briaai/RMBG-1.4', { progress_callback: () => {} });
  }
  const out = await window.__rkRmbg(file);
  if (typeof out === 'string') return out;
  if (out && typeof out.toBlob === 'function') return URL.createObjectURL(await out.toBlob());
  return out;
}

/* =================== status table =================== */
async function status() {
  // v12.6: the Cloudflare relay is the first-class zero-token path — ping it
  // LIVE so the API hub always tells the truth about the CF integration
  // (submit, cloud preview, SSE watch, /v1/limits all hang off it).
  let relayOk = false, relayHint = 'not configured';
  const relay = String(((window.RK_CONFIG || {}).relayUrl) || '');
  if (relay) {
    try {
      const h = await jfetch(relay.replace(/\/$/, '') + '/health', {}, 8000);
      relayOk = !!(h && h.ok);
      relayHint = relayOk ? ('live · ' + (((h.rateLimit || {}).backend === 'kv') ? 'kv rate-limit tier' : 'isolate rate-limit tier')) : 'unreachable';
    } catch (e) { relayHint = 'unreachable'; }
  }
  const rows = [
    ['renderkit-relay', 'zero-token submit · SSE watch · cloud preview · /v1 (Cloudflare Worker)', relayOk, relayHint],
    ['openverse', 'CC stock images (default)', true, ''],
    ['wikimedia', 'CC images + VIDEO footage', true, ''],
    ['openverse-audio', 'CC music & sfx search', true, ''],
    ['picsum', 'keyless photo fallback', true, ''],
    ['pollinations-img', 'keyless AI image gen', true, ''],
    ['pollinations-ai', 'keyless AI director (text)', true, ''],
    ['kokoro:', 'Kokoro ONNX neural TTS (54+ voices, blends, render farm)', true, ''],
    ['whisperx + faster-whisper', 'CPU transcription + word-level timestamps', true, ''],
    ['silero-vad', 'neural speech & silence detection + auto-jumpcut', true, ''],
    ['tts:', 'keyless voiceover synthesis fallback', true, ''],
    ['ffmpeg SFX synth', '31 sounds + 3 bgm beds — local, plus 94-file baked studio pack via sfx://<name>', true, ''],
    ['pexels', 'stock images + video', !!KEYS.pexels, KEYS.pexels ? 'live' : 'Settings → API keys'],
    ['pixabay', 'stock images + video', !!KEYS.pixabay, KEYS.pixabay ? 'live' : 'Settings → API keys'],
    ['unsplash', 'stock images', !!KEYS.unsplash, KEYS.unsplash ? 'live' : 'Settings → API keys'],
    ['GitHub storage', 'repo uploads via preset key', !!(window.RKStorage && window.RKStorage.ready && window.RKStorage.ready()), 'storage.js'],
    ['GitHub API', 'renders backend', true, '']
  ];
  return rows;
}

window.RK_APIS = {
  keys: () => KEYS,
  setKey: (k, v) => { KEYS[k] = v; saveKeys(); },
  searchImages, searchVideos, searchAudio, aiChat,
  speakPreview, stopSpeak, speakSeconds, removeBgBrowser, status,
  sources: {
    images: ['openverse', 'wikimedia', 'picsum', 'pollinations', 'pexels', 'pixabay', 'unsplash'],
    video: ['wikimedia', 'pexels', 'pixabay']
  }
};

/* bridge: let app.js settings override the stored keys (single source of truth = localStorage apis) */
function settings_ai_base() { try { const s = JSON.parse(localStorage.getItem('renderkit.settings.v2') || '{}'); return s.aiUrl || ''; } catch (e) { return ''; } }
function settings_ai_key() { try { const s = JSON.parse(localStorage.getItem('renderkit.settings.v2') || '{}'); return s.aiKey || ''; } catch (e) { return ''; } }
function settings_ai_model() { try { const s = JSON.parse(localStorage.getItem('renderkit.settings.v2') || '{}'); return s.aiModel || ''; } catch (e) { return ''; } }
})();
