'use strict';

/**
 * timeline-prep.js — RenderKit v3: resolves a job's timeline media BEFORE the
 * timeline compiles to HTML.
 *
 *  - image tracks: src may be a URL / repo path / asset id, or:
 *        search: { query, source: "openverse|picsum|pixabay|unsplash|pexels", pick }
 *        gen:    { prompt, w, h, seed, model }     (keyless AI image via Pollinations)
 *    Downloaded, optionally run through the edit pipeline (removeBg/ImageMagick),
 *    then inlined into the compiled page as data URLs.
 *  - video tracks: frame-accurate sprite "filmstrip" extraction (multi-sheet,
 *    max 576 frames/track) + audio extraction auto-added to job.audio.
 *  - audio / bgm / vo tracks are merged into job.audio (synth names already
 *    expanded by sfx.js).
 *
 * Keyless by default: openverse (CC stock search) + picsum + pollinations AI.
 * PIXABAY_API_KEY / UNSPLASH_ACCESS_KEY / PEXELS_API_KEY env vars upgrade the
 * stock sources when present.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { downloadAsset, probe, stripPollinationsWatermark } = require('./assets');
const { fetchWithRetry, isPollinationsUrl, safeFetch } = require('./util');
const { applyImageEdit } = require('./media');
const { compileTimeline } = require('./timeline');
const { transcribeAndAlign, runVad, groupWordsToCaptions } = require('./speech');

const IMG_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i;
// v5: 576 -> 2304 frames/track (16 sheets × 12×16 tiles) — the v4 cap made
// long timeline video tracks impossible; use job.html <video> + the v5
// frame-exact video sync for unlimited-length stock compositing instead.
const MAX_FILM_FRAMES = 5400;
const FILM_COLS = 12, FILM_ROWS = 16;

const VIEWPORTS = {
  '16:9': { w: 1920, h: 1080 },
  '9:16': { w: 1080, h: 1920 },
  '1:1': { w: 1080, h: 1080 },
  '4:5': { w: 1080, h: 1350 },
  '3:4': { w: 1080, h: 1440 },
  '21:9': { w: 2560, h: 1080 },
  '2:1': { w: 2160, h: 1080 }
};

function optimizeImageForDataUrl(file, maxEdge, tmpDir) {
  try {
    const info = probe(file);
    if (!info || !info.w || !info.h) return file;
    const edge = Math.max(info.w, info.h);
    const limit = Math.max(1280, Number(maxEdge) || 2048);
    if (edge <= limit && fs.statSync(file).size < 1.8 * 1024 * 1024) return file;
    const ext = info.hasAlpha ? ".png" : ".jpg";
    const out = path.join(tmpDir, "opt-" + path.basename(file, path.extname(file)) + ext);
    const scaleExpr = info.w >= info.h
      ? "scale='min(iw," + limit + ")':-2"
      : "scale=-2:'min(ih," + limit + ")'";
    const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", file, "-vf", scaleExpr]
      .concat(info.hasAlpha ? [] : ["-q:v", "3"])
      .concat([out]);
    const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: 30000 });
    if (r.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 500) {
      return out;
    }
  } catch (e) {}
  return file;
}

function dataUrlFromFile(file) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).replace('.', '').toLowerCase() || 'png';
  const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
  return 'data:' + mime + ';base64,' + buf.toString('base64');
}

async function fetchJson(url, timeoutMs) {
  // v12.4: stock-search URLs are query-built from user search terms — all
  // hops go through the SSRF guard
  const res = await safeFetch(url, { timeoutMs: timeoutMs || 30000, maxBytes: 8 * 1024 * 1024 });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' — ' + url.slice(0, 120));
  return res.json();
}

/* ---------------- stock photo search ---------------- */
async function searchStockImage(q, opts) {
  const source = (opts.source || 'openverse').toLowerCase();
  const pick = Math.max(0, Number(opts.pick != null ? opts.pick : 0));
  const orient = opts.orientation; // 'wide' | 'square' | 'tall'
  const apiKeys = {
    pixabay: process.env.PIXABAY_API_KEY,
    unsplash: process.env.UNSPLASH_ACCESS_KEY,
    pexels: process.env.PEXELS_API_KEY
  };
  const urls = [];
  if (source === 'openverse') {
    const d = await fetchJson('https://api.openverse.org/v1/images/?q=' + encodeURIComponent(q) +
      '&page_size=20&mature=false' + (orient ? '&aspect_ratio=' + (orient === 'wide' ? 'wide' : orient === 'tall' ? 'tall' : 'square') : ''));
    (d.results || []).forEach((r) => {
      if (!r.url || /\.svg(?:$|[?#])/i.test(r.url)) return;
      if (r.width && r.height && Math.max(r.width, r.height) < 500) return;
      urls.push(r.url);
    });
    if (!urls.length) (d.results || []).forEach((r) => { if (r.url && !/\.svg(?:$|[?#])/i.test(r.url)) urls.push(r.url); });
  } else if (source === 'picsum') {
    // keyless random photography, query used as a deterministic seed
    const seed = encodeURIComponent(q).replace(/%/g, '').slice(0, 24) || 'rk';
    urls.push('https://picsum.photos/seed/' + encodeURIComponent(q).replace(/[^a-z0-9]+/gi, '-').slice(0, 40) + '/1600/900');
  } else if (source === 'pixabay') {
    if (!apiKeys.pixabay) throw new Error('pixabay needs env PIXABAY_API_KEY');
    const d = await fetchJson('https://pixabay.com/api/?key=' + apiKeys.pixabay + '&q=' + encodeURIComponent(q) + '&per_page=20&image_type=photo');
    (d.hits || []).forEach((h) => urls.push(h.largeImageURL || h.webformatURL));
  } else if (source === 'unsplash') {
    if (!apiKeys.unsplash) throw new Error('unsplash needs env UNSPLASH_ACCESS_KEY');
    const d = await fetchJson('https://api.unsplash.com/search/photos?query=' + encodeURIComponent(q) + '&per_page=20&orientation=' + (orient === 'tall' ? 'portrait' : 'landscape'),
      { headers: { Authorization: 'Client-ID ' + apiKeys.unsplash } });
    (d.results || []).forEach((r) => urls.push((r.urls || {}).raw ? r.urls.raw + '&w=1920' : r.urls && r.urls.regular));
  } else if (source === 'pexels') {
    if (!apiKeys.pexels) throw new Error('pexels needs env PEXELS_API_KEY');
    const d = await fetchJson('https://api.pexels.com/v1/search?query=' + encodeURIComponent(q) + '&per_page=20&orientation=' + (orient === 'tall' ? 'portrait' : 'landscape'),
      { headers: { Authorization: apiKeys.pexels } });
    (d.photos || []).forEach((p) => urls.push((p.src || {}).large2x || p.src && p.src.original));
  } else if (source === 'wikimedia') {
    // v6: keyless Wikimedia Commons (CC) — also the keyless VIDEO source via searchVideos()
    const res = await fetch('https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=' +
      encodeURIComponent('filetype:bitmap ' + q) +
      '&gsrnamespace=6&gsrlimit=20&prop=imageinfo&iiprop=url|mime&iiurlwidth=1600&format=json&origin=*',
      { headers: { 'User-Agent': 'RenderKit/6 (https://github.com/coreselfmastery/renderkit; video renderer)', 'Accept': 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('wikimedia HTTP ' + res.status);
    const d = await res.json();
    const pages = (d.query && d.query.pages) || {};
    Object.keys(pages).forEach((p) => {
      const ii = (pages[p].imageinfo || [])[0];
      if (ii && (ii.thumburl || ii.url) && !/svg|icon|logo/i.test(String(ii.mime || '') + pages[p].title) && (!ii.width || ii.width >= 480) && /image|photo|bitmap/i.test(String(pages[p].title || '') + (ii.mime || '')) !== false) {
        if (ii.thumburl) urls.push(ii.thumburl);
        else if (ii.url) urls.push(ii.url);
      }
    });
  } else if (source === 'pollinations') {
    const g = opts.gen || {};
    urls.push('https://image.pollinations.ai/prompt/' + encodeURIComponent(q) +
      '?width=' + (g.w || 1920) + '&height=' + (g.h || 1080) + '&seed=' + (g.seed || 42) + '&nologo=true&model=' + (g.model || 'flux'));
  } else {
    throw new Error('unknown stock source: ' + source + ' (openverse | picsum | wikimedia | pollinations | pixabay | unsplash | pexels)');
  }
  if (!urls.length) throw new Error('stock search "' + q + '" (' + source + ') returned no images');
  const chosen = urls[Math.min(pick, urls.length - 1)];
  return { url: chosen, candidates: urls.slice(0, 8), source };
}

/* ---------------- AI image generation (keyless) ---------------- */
async function genImage(gen) {
  const prompt = String(gen.prompt || gen.text || '').slice(0, 700);
  if (!prompt) throw new Error('gen.prompt required');
  const w = Number(gen.w) || 1920, h = Number(gen.h) || 1080;
  const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) +
    '?width=' + w + '&height=' + h + '&seed=' + (Number(gen.seed) || 42) + '&nologo=true&model=' + (gen.model || 'flux');
  return { url, prompt };
}

async function downloadTo(url, dest, opts) {
  // v9.0.2: pollinations burst-throttle retries (429/402/5xx) — 10 parallel
  // farm jobs x 3 gen images no longer abort a whole reel.
  const isPoll = isPollinationsUrl(url);
  const res = await fetchWithRetry(url, {
    timeoutMs: 120000,
    attempts: isPoll ? 6 : 3,
    baseDelayMs: isPoll ? 5000 : 2000,
    firstAttemptJitterMs: isPoll ? 6000 : 0,
  });
  if (!res.ok) throw new Error('image download HTTP ' + res.status + ' — ' + String(url).slice(0, 140));
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf || buf.length < 500) throw new Error('image download empty: ' + String(url).slice(0, 140));
  fs.writeFileSync(dest, buf);
  const finalPoll = isPoll || isPollinationsUrl(res.url);
  if (finalPoll && !(opts && opts.cropWatermark === false)) {
    stripPollinationsWatermark(dest, opts && opts.log);
  }
  return dest;
}

/* ---------------- filmstrip extraction for video tracks ---------------- */
function extractFilmstrip({ srcFile, trim0, trim1, fps, aspect, width, height, speed, tmpDir, key, log }) {
  const vp = (width > 0 && height > 0) ? { w: width, h: height } : (VIEWPORTS[aspect] || VIEWPORTS['16:9']);
  let tw = Math.min(960, vp.w);
  let th = Math.round(tw * vp.h / vp.w);
  if (tw % 2) tw++;
  if (th % 2) th++;
  const dur = trim1 - trim0;
  let filmFps = fps;
  let frames = Math.max(1, Math.ceil(dur * filmFps));
  if (frames > MAX_FILM_FRAMES) {
    filmFps = Math.max(8, Math.floor(MAX_FILM_FRAMES / Math.max(1, dur)));
    frames = Math.min(MAX_FILM_FRAMES, Math.max(1, Math.ceil(dur * filmFps)));
    if (log) log('filmstrip "' + key + '": long clip (' + dur.toFixed(1) + 's) auto-sampled @ ' + filmFps + 'fps (' + frames + ' frames)');
  }
  const effFps = filmFps * (speed || 1);
  const sheets = [];
  const perSheet = FILM_COLS * FILM_ROWS;
  const nSheets = Math.max(1, Math.ceil(frames / perSheet));
  for (let s = 0; s < nSheets; s++) {
    const sheetFrames = Math.min(perSheet, frames - s * perSheet);
    const rows = Math.max(1, Math.ceil(sheetFrames / FILM_COLS));
    const sheetPath = path.join(tmpDir, 'film-' + key + '-' + s + '.jpg');
    const seek = trim0 + (s * perSheet) / filmFps / (speed || 1);
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', String(seek), '-t', String(Math.max(0.05, (sheetFrames / filmFps) / (speed || 1))), '-i', srcFile,
      '-vf', 'fps=' + effFps + ',scale=' + tw + ':' + th + ':force_original_aspect_ratio=increase,crop=' + tw + ':' + th +
      ',setpts=PTS/(' + (speed || 1) + '),tile=' + FILM_COLS + 'x' + rows,
      '-frames:v', '1', '-q:v', '6', sheetPath];
    const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 180000 });
    if (r.error || r.status !== 0) {
      throw new Error('filmstrip extract failed for "' + key + '" sheet ' + s + ': ' + String(r.stderr || r.error || '').slice(0, 300));
    }
    sheets.push(dataUrlFromFile(sheetPath));
  }
  const posterPath = path.join(tmpDir, 'film-' + key + '-poster.jpg');
  spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(trim0), '-i', srcFile,
    '-vf', 'scale=' + tw + ':' + th + ':force_original_aspect_ratio=increase,crop=' + tw + ':' + th,
    '-frames:v', '1', '-q:v', '4', posterPath], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60000 });
  const poster = fs.existsSync(posterPath) ? dataUrlFromFile(posterPath) : null;
  return { sheets, poster, fw: tw, fh: th, cols: FILM_COLS, count: frames, fps: filmFps, trim0: 0, speed: speed || 1 };
}

function extractAudio({ srcFile, trim0, trim1, speed, tmpDir, key }) {
  const out = path.join(tmpDir, 'film-' + key + '-audio.wav');
  const atempo = [];
  if (speed && speed !== 1) {
    const s = Math.min(2, Math.max(0.5, speed));
    atempo.push('atempo=' + s);
  }
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-ss', String(trim0), '-t', String(Math.max(0.05, trim1 - trim0)), '-i', srcFile, '-vn']
    .concat(atempo.length ? ['-af', atempo.join(',')] : [])
    .concat(['-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', out]);
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  if (r.error || r.status !== 0) {
    const info = probe(srcFile);
    if (!info.hasAudio) return null; // silent source — fine
    throw new Error('audio extract failed for "' + key + '": ' + String(r.stderr || r.error || '').slice(0, 300));
  }
  return out;
}

function extractTimelineAudioTracks(job) {
  if (!job || !job.timeline || !Array.isArray(job.timeline.tracks) || job.__tlAudioExtracted) return;
  job.__tlAudioExtracted = true;
  const a = job.audio = job.audio || {};
  for (const tr of job.timeline.tracks) {
    if (!tr || !tr.src) continue;
    if ((tr.type === 'audio' || tr.type === 'sfx')) {
      a.sfx = a.sfx || [];
      const item = {
        src: tr.src,
        at: tr.at != null ? tr.at : (Number(tr.start) || 0),
        atWord: tr.atWord,
        atWordOccurrence: tr.atWordOccurrence,
        atSentence: tr.atSentence,
        volume: Number(tr.volume != null ? tr.volume : 0.8),
        pan: tr.pan, pitch: tr.pitch, reverb: tr.reverb, lowpass: tr.lowpass,
        __synth: tr.__synth
      };
      a.sfx.push(item);
    } else if (tr.type === 'bgm') {
      a.bgm = a.bgm || [];
      a.bgm.push({
        src: tr.src,
        start: Number(tr.start) || 0,
        end: tr.end != null ? tr.end : undefined,
        volume: Number(tr.volume != null ? tr.volume : 0.3),
        loop: tr.loop !== false,
        fadeIn: Number(tr.fadeIn != null ? tr.fadeIn : 0.3),
        fadeOut: Number(tr.fadeOut != null ? tr.fadeOut : 1.2),
        crossfade: tr.crossfade,
        __synth: tr.__synth
      });
    } else if (tr.type === 'vo') {
      a.vo = a.vo || [];
      a.vo.push({
        src: tr.src,
        start: Number(tr.start) || 0,
        end: tr.end != null ? Number(tr.end) : undefined,
        volume: Number(tr.volume != null ? tr.volume : 1),
        fadeIn: tr.fadeIn != null ? Number(tr.fadeIn) : undefined,
        fadeOut: tr.fadeOut != null ? Number(tr.fadeOut) : undefined,
        fx: tr.fx,
        chain: tr.chain,
        __kokoro: tr.__kokoro,
        __tts: tr.__tts,
        __voice: tr.__voice,
        __script: tr.__script,
        __speechLang: tr.__speechLang,
        __duration: tr.__duration
      });
    }
  }
}

/* ---------------- main prepare ---------------- */

/* v11 (L4): deterministic inline-SVG placeholder — used when a stock/gen/src image
 * download fails so the final video never shows a broken-image glyph (v10 leaked the
 * raw `tr.src` search string into <img src>). */
function placeholderImage(tr, key) {
  const label = String((tr && (tr.search && tr.search.query) || tr.gen && (tr.gen.prompt || tr.gen.text) || tr.src) || key || 'image')
    .slice(0, 48).replace(/[<>&"]/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#141a2e"/><stop offset="1" stop-color="#05070f"/></linearGradient></defs><rect width="1280" height="720" fill="url(#g)"/><circle cx="640" cy="330" r="86" fill="none" stroke="#2c3a63" stroke-width="10"/><rect x="600" y="290" width="80" height="80" fill="#2c3a63"/><text x="640" y="490" text-anchor="middle" font-family="Arial, sans-serif" font-size="40" fill="#8fa3d6">${label}</text><text x="640" y="545" text-anchor="middle" font-family="Arial, sans-serif" font-size="26" fill="#4a5a85">image unavailable</text></svg>`;
  return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
}

async function prepareTimeline({ job, tmpDir, jobDir, log }) {
  const tl = job.timeline;
  fs.mkdirSync(tmpDir, { recursive: true });
  const images = {};
  const films = {};
  const dur = Number(job.duration) || 0;
  const spec = (job.output || {});

  // ---- audio / sfx / bgm / vo tracks -> job.audio ----
  extractTimelineAudioTracks(job);

  // ---- image + video tracks (bounded parallel prep + aspect inheritance + size cap) ----
  const vpOut = (Number(spec.width) > 0 && Number(spec.height) > 0)
    ? { w: Number(spec.width), h: Number(spec.height) }
    : (VIEWPORTS[spec.aspect] || VIEWPORTS["16:9"]);
  const maxImgEdge = Math.max(1920, vpOut.w, vpOut.h);
  const globalStyle = String((job.farm && job.farm.style) || "").trim();
  const tracks = tl.tracks || [];
  const concurrency = Math.max(1, Math.min(4, Number(process.env.RK_PREP_CONCURRENCY) || 4));
  let cursor = 0;
  const prepWorker = async () => {
    while (cursor < tracks.length) {
      const i = cursor++;
      const tr = tracks[i];
      if (!tr) continue;
      const key = tr.id || ("t" + i);
      if (tr.type === "image") {
        let file = null;
        if (tr.search && tr.search.query) {
          try {
            const orient = tr.search.orientation || (vpOut.h > vpOut.w ? "tall" : vpOut.w === vpOut.h ? "square" : "wide");
            const r = await searchStockImage(tr.search.query, Object.assign({ orientation: orient }, tr.search));
            file = await downloadTo(r.url, path.join(tmpDir, "img-" + key + ".bin"), { cropWatermark: tr.cropWatermark, log });
            log("stock: \"" + tr.search.query + "\" @" + r.source + " -> " + path.basename(file) + " (" + Math.round(fs.statSync(file).size / 1024) + " KB)");
          } catch (e) {
            log("WARNING stock search failed for \"" + key + "\": " + e.message + " — placeholder used (v11 L4)");
            images[key] = placeholderImage(tr, key); continue;
          }
        } else if (tr.gen && (tr.gen.prompt || tr.gen.text)) {
          try {
            const gSpec = Object.assign({ w: vpOut.w, h: vpOut.h }, tr.gen);
            const rawP = String(gSpec.prompt || gSpec.text || "").trim();
            if (globalStyle && !rawP.toLowerCase().includes(globalStyle.toLowerCase())) {
              gSpec.prompt = rawP + ", " + globalStyle;
            }
            const g = await genImage(gSpec);
            file = await downloadTo(g.url, path.join(tmpDir, "img-" + key + ".bin"), { cropWatermark: tr.cropWatermark, log });
            log("gen: \"" + String(gSpec.prompt).slice(0, 60) + "\" -> " + path.basename(file) + " (" + Math.round(fs.statSync(file).size / 1024) + " KB)");
          } catch (e) {
            log("WARNING AI gen failed for \"" + key + "\": " + e.message + " — placeholder used (v11 L4)");
            images[key] = placeholderImage(tr, key); continue;
          }
        } else if (tr.src) {
          try {
            file = await downloadAsset(tr.src, tmpDir, jobDir, job);
          } catch (e) {
            log("WARNING image \"" + key + "\" failed: " + e.message + " — placeholder used (v11 L4)");
            images[key] = placeholderImage(tr, key); continue;
          }
        } else { images[key] = placeholderImage(tr, key); continue; }
        if (tr.edit && (tr.edit.removeBg || tr.edit.chroma || tr.edit.im || tr.edit.imArgs)) {
          try {
            const r = await applyImageEdit(file, tr.edit, tmpDir, log);
            file = r.file;
            log("edit \"" + key + "\": " + r.steps.map((s) => s.kind).join("+"));
          } catch (e) {
            log("WARNING edit failed for \"" + key + "\": " + e.message + " (using raw image)");
          }
        }
        file = optimizeImageForDataUrl(file, maxImgEdge, tmpDir);
        images[key] = dataUrlFromFile(file);
      } else if (tr.type === "video" && tr.src) {
        try {
          const srcFile = await downloadAsset(tr.src, tmpDir, jobDir, job);
          const info = probe(srcFile);
          if (!info.w) throw new Error("no video stream in " + String(tr.src).slice(0, 80));
          const trim = Array.isArray(tr.trim) ? [Number(tr.trim[0]) || 0, Number(tr.trim[1]) || info.duration] : [0, info.duration];
          const trim0 = Math.max(0, trim[0]);
          const trim1 = Math.min(info.duration || trim[1], trim[1]);
          const film = extractFilmstrip({
            srcFile, trim0, trim1: Math.max(trim0 + 0.04, trim1),
            fps: Number(spec.fps) || 30, aspect: spec.aspect || "16:9",
            width: Number(spec.width) || 0, height: Number(spec.height) || 0,
            speed: Number(tr.speed) || 1, tmpDir, key, log
          });
          film.audioFile = extractAudio({ srcFile, trim0, trim1, speed: Number(tr.speed) || 1, tmpDir, key });
          films[key] = film;
          if (film.audioFile) {
            const wantVidSpeech = tr.transcribe === true || (job.speech && job.speech.transcribe === true && !job.speech.src && !(job.audio.vo || []).length);
            // v11 (M8): b-roll speech is VO, not an SFX — ducking + DSP treat it right
            job.audio = job.audio || {}; job.audio.vo = job.audio.vo || [];
            job.audio.vo.push({ src: film.audioFile, start: Number(tr.start) || 0, volume: Number(tr.volume != null ? tr.volume : 0.8), __fromVideo: tr.src }); // v13 (B4): provenance so done/queue JSON can stay portable
            if (wantVidSpeech) {
              try {
                const spRes = transcribeAndAlign(film.audioFile, {
                  model: (job.speech && job.speech.model) || "base",
                  language: (job.speech && job.speech.language) || "auto",
                  align: !(job.speech && job.speech.align === false),
                  vad: !(job.speech && job.speech.vad === false)
                }, log);
                const off = Number(tr.start) || 0;
                if (Array.isArray(spRes.words) && spRes.words.length) {
                  job.words = (job.words || []).concat(spRes.words.map((w) => ({
                    word: w.word, start: Number((off + w.start).toFixed(3)), end: Number((off + w.end).toFixed(3)), score: w.score
                  })));
                  if (!Array.isArray(job.captions) || !job.captions.length) {
                    const _isP = ["9:16", "4:5", "3:4"].includes(String(spec.aspect || "")) || (Number(spec.height) > Number(spec.width));
                    job.captions = groupWordsToCaptions(job.words, (job.speech && job.speech.wordsPerCaption) || (_isP ? 3 : 4));
                  }
                  job.__speech = Object.assign(job.__speech || {}, {
                    engine: spRes.engine || "faster-whisper+whisperx",
                    language: spRes.language || "en",
                    wordCount: job.words.length,
                    speechSegments: (spRes.speechSegments || []).map((sg) => ({ start: +(off + sg.start).toFixed(3), end: +(off + sg.end).toFixed(3) })),
                    silences: (spRes.silences || []).map((sg) => ({ start: +(off + sg.start).toFixed(3), end: +(off + sg.end).toFixed(3) }))
                  });
                  log("speech AI (timeline video \"" + key + "\"): " + spRes.words.length + " words aligned");
                }
              } catch (errSp) {
                log("WARNING video speech transcribe skipped: " + errSp.message.slice(0, 120));
              }
            }
          }
          log("filmstrip \"" + key + "\": " + film.count + " frames, " + film.sheets.length + " sheet(s), audio " + (film.audioFile ? "yes" : "no"));
        } catch (e) {
          log("WARNING video track \"" + key + "\" failed: " + e.message + " — track skipped");
          films[key] = null;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, tracks.length)) }, () => prepWorker()));

  // ---- compile ----
  const html = compileTimeline(job, { media: { images, films } });
  job.html = html;
  job.__timelineCompiled = true;
  return job;
}


/* ---------------- audio-first timeline anchor resolver ---------------- */
function buildWordSentences(words) {
  const sents = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    sents.push({
      start: Number(cur[0].start) || 0,
      end: Number(cur[cur.length - 1].end) || (Number(cur[0].start) + 0.4),
      text: cur.map((w) => w.word).join(' '),
      words: cur
    });
    cur = [];
  };
  for (let i = 0; i < (words || []).length; i++) {
    const w = words[i];
    if (!w || !w.word) continue;
    if (cur.length) {
      const gap = (Number(w.start) || 0) - (Number(cur[cur.length - 1].end) || 0);
      if (gap > 0.5) flush();
    }
    cur.push(w);
    if (/[.!?…—]$/.test(String(w.word).trim())) flush();
  }
  flush();
  return sents;
}

function findWordCue(words, query, occurrence) {
  if (!Array.isArray(words) || !words.length || !query) return null;
  const q = String(query).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!q) return null;
  const occ = Math.max(1, Number(occurrence) || 1);
  let seen = 0;
  for (const w of words) {
    const cw = String(w.word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (cw === q) {
      seen++;
      if (seen === occ) return w;
    }
  }
  seen = 0;
  for (const w of words) {
    const cw = String(w.word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (cw.startsWith(q) || cw.includes(q)) {
      seen++;
      if (seen === occ) return w;
    }
  }
  return null;
}

function resolveTimelineAnchors(job, dur, log, opts) {
  if (!job || typeof job !== 'object') return;
  const origDur = opts && opts.origDur != null ? Number(opts.origDur) : null;
  const durExtended = origDur != null && Number.isFinite(origDur) && dur > origDur + 0.05;
  const words = Array.isArray(job.words) ? job.words : [];
  const sentences = buildWordSentences(words);
  const trackMap = {};
  let resolvedCount = 0;

  if (job.timeline && Array.isArray(job.timeline.tracks)) {
    const tracks = job.timeline.tracks;
    // v11 (L3): pre-register EVERY id BEFORE resolving starts — v10 built trackMap
    // incrementally, so an `after:` anchor referencing a LATER track resolved to 0.
    tracks.forEach((tr) => { if (tr && tr.id) trackMap[tr.id] = tr; });
    let lastBgIdx = -1;
    let lastBgEnd = -1;
    tracks.forEach((tr, idx) => {
      if (tr && (tr.type === 'image' || tr.type === 'video') && Number(tr.w == null ? 1 : tr.w) >= 0.9) {
        const e = Number(tr.end);
        if (Number.isFinite(e) && e >= lastBgEnd) { lastBgEnd = e; lastBgIdx = idx; }
      }
    });

    tracks.forEach((tr, idx) => {
      if (!tr || typeof tr !== 'object') return;
      if (tr.atWord != null) {
        const w = findWordCue(words, tr.atWord, tr.atWordOccurrence);
        if (w) { tr.start = Math.max(0, Number((Number(w.start) - 0.05).toFixed(3))); resolvedCount++; }
      } else if (tr.atSentence != null) {
        const sg = sentences[Math.max(0, Math.min(sentences.length - 1, Number(tr.atSentence) || 0))];
        if (sg) { tr.start = Math.max(0, Number((sg.start - 0.04).toFixed(3))); resolvedCount++; }
      } else if (typeof tr.start === 'string' && /^(auto|after)$/i.test(tr.start.trim())) {
        tr.start = (tr.after && trackMap[tr.after] && Number.isFinite(Number(trackMap[tr.after].end)))
          ? Number(trackMap[tr.after].end)
          : 0;
        resolvedCount++;
      }

      if (tr.untilWord != null) {
        const w = findWordCue(words, tr.untilWord, tr.untilWordOccurrence);
        if (w) { tr.end = Math.min(dur, Number((Number(w.end) + 0.22).toFixed(3))); resolvedCount++; }
      } else if (tr.untilSentence != null) {
        const sg = sentences[Math.max(0, Math.min(sentences.length - 1, Number(tr.untilSentence) || 0))];
        if (sg) { tr.end = Math.min(dur, Number((sg.end + 0.15).toFixed(3))); resolvedCount++; }
      } else if (typeof tr.end === 'string' && /^(auto|end)$/i.test(tr.end.trim())) {
        tr.end = dur;
        resolvedCount++;
      } else if (durExtended && tr.extendToEnd !== false) {
        const e = Number(tr.end);
        if (Number.isFinite(e) && ((e >= origDur - 0.35 && ['image', 'video', 'bgm', 'sticker', 'shape'].includes(tr.type)) || (idx === lastBgIdx && e >= origDur - 1.5))) {
          tr.end = dur;
          resolvedCount++;
        }
      }
      if (tr.end != null && tr.start != null && Number(tr.end) <= Number(tr.start)) {
        tr.end = Math.min(dur, Number(tr.start) + 0.5);
      }
      if (tr.id) trackMap[tr.id] = tr;
    });

    if (Array.isArray(job.timeline.transitions)) {
      job.timeline.transitions.forEach((tn) => {
        if (!tn || typeof tn !== 'object') return;
        if (tn.atWord != null) {
          const w = findWordCue(words, tn.atWord, tn.atWordOccurrence);
          if (w) { tn.at = Number(w.start); resolvedCount++; }
        } else if (tn.atSentence != null) {
          const sg = sentences[Math.max(0, Math.min(sentences.length - 1, Number(tn.atSentence) || 0))];
          if (sg) { tn.at = Number(sg.start); resolvedCount++; }
        } else if (typeof tn.at === 'string' && /^(end|auto)$/i.test(tn.at.trim())) {
          tn.at = Math.max(0, dur - (Number(tn.dur) || 0.4));
          resolvedCount++;
        }
      });
    }

    if (job.timeline.camera && Array.isArray(job.timeline.camera.keyframes) && job.timeline.camera.keyframes.length) {
      const kfs = job.timeline.camera.keyframes;
      kfs.forEach((kf) => {
        if (kf && typeof kf.t === 'string' && /^(end|auto)$/i.test(kf.t.trim())) { kf.t = dur; resolvedCount++; }
      });
      const lastKf = kfs[kfs.length - 1];
      if (durExtended && lastKf && Number(lastKf.t) >= origDur - 0.35) {
        lastKf.t = dur;
        resolvedCount++;
      }
    }
  }

  // Also resolve auto/end/word cues on job.audio.{sfx,bgm,vo}
  if (job.audio) {
    (job.audio.sfx || []).forEach((s) => {
      if (!s) return;
      if (s.atWord != null) { const w = findWordCue(words, s.atWord, s.atWordOccurrence); if (w) { s.at = Number(w.start); resolvedCount++; } }
      else if (s.atSentence != null) { const sg = sentences[Number(s.atSentence) || 0]; if (sg) { s.at = Number(sg.start); resolvedCount++; } }
      else if (typeof s.at === 'string' && /^(end|auto)$/i.test(s.at.trim())) { s.at = Math.max(0, dur - 0.5); resolvedCount++; }
    });
    (job.audio.bgm || []).forEach((b) => {
      if (!b) return;
      if (typeof b.end === 'string' && /^(end|auto)$/i.test(b.end.trim())) { b.end = dur; resolvedCount++; }
      else if (durExtended && b.end != null && Number(b.end) >= origDur - 0.35) { b.end = dur; resolvedCount++; }
    });
  }

  if (resolvedCount && log) {
    log('timeline anchors: resolved ' + resolvedCount + ' audio-first/auto timing cue(s) to dur=' + dur.toFixed(2) + 's');
  }
}

module.exports = { prepareTimeline, searchStockImage, genImage, extractFilmstrip, resolveTimelineAnchors, extractTimelineAudioTracks };
