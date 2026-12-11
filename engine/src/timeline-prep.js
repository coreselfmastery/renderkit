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
const { downloadAsset, probe } = require('./assets');
const { fetchWithRetry, isPollinationsUrl } = require('./util');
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

function dataUrlFromFile(file) {
  const buf = fs.readFileSync(file);
  const ext = path.extname(file).replace('.', '').toLowerCase() || 'png';
  const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
  return 'data:' + mime + ';base64,' + buf.toString('base64');
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs || 30000) });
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
    (d.results || []).forEach((r) => { if (r.url) urls.push(r.url); });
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
      if (ii && (ii.thumburl || ii.url) && /image|photo|bitmap/i.test(String(pages[p].title || '') + (ii.mime || '')) !== false) {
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

async function downloadTo(url, dest) {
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

/* ---------------- main prepare ---------------- */
async function prepareTimeline({ job, tmpDir, jobDir, log }) {
  const tl = job.timeline;
  fs.mkdirSync(tmpDir, { recursive: true });
  const images = {};
  const films = {};
  const dur = Number(job.duration) || 0;
  const spec = (job.output || {});

  // ---- audio / bgm / vo tracks -> job.audio ----
  const a = job.audio = job.audio || {};
  for (const tr of tl.tracks || []) {
    if (tr.type === 'audio' && tr.src) {
      a.sfx = a.sfx || [];
      a.sfx.push({ src: tr.src, at: Number(tr.at != null ? tr.at : tr.start) || 0, volume: Number(tr.volume != null ? tr.volume : 0.8) });
    } else if (tr.type === 'bgm' && tr.src) {
      a.bgm = a.bgm || [];
      a.bgm.push({ src: tr.src, start: Number(tr.start) || 0, volume: Number(tr.volume != null ? tr.volume : 0.3), loop: tr.loop !== false, fadeIn: Number(tr.fadeIn != null ? tr.fadeIn : 0.3), fadeOut: Number(tr.fadeOut != null ? tr.fadeOut : 1.2) });
    } else if (tr.type === 'vo' && tr.src) {
      a.vo = a.vo || [];
      a.vo.push({
        src: tr.src,
        start: Number(tr.start) || 0,
        end: tr.end != null ? Number(tr.end) : undefined,
        volume: Number(tr.volume != null ? tr.volume : 1),
        fadeIn: tr.fadeIn != null ? Number(tr.fadeIn) : undefined,
        fadeOut: tr.fadeOut != null ? Number(tr.fadeOut) : undefined,
        fx: tr.fx,
        __kokoro: tr.__kokoro,
        __tts: tr.__tts,
        __voice: tr.__voice,
        __script: tr.__script,
        __speechLang: tr.__speechLang,
        __duration: tr.__duration
      });
    }
  }

  // ---- image + video tracks ----
  for (let i = 0; i < (tl.tracks || []).length; i++) {
    const tr = tl.tracks[i];
    const key = tr.id || ('t' + i);
    if (tr.type === 'image') {
      let file = null;
      if (tr.search && tr.search.query) {
        try {
          const r = await searchStockImage(tr.search.query, Object.assign({}, tr.search));
          file = await downloadTo(r.url, path.join(tmpDir, 'img-' + key + '.bin'));
          log('stock: "' + tr.search.query + '" @' + r.source + ' -> ' + path.basename(file) + ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)');
        } catch (e) {
          log('WARNING stock search failed for "' + key + '": ' + e.message + ' — track skipped');
          images[key] = ''; continue;
        }
      } else if (tr.gen && (tr.gen.prompt || tr.gen.text)) {
        try {
          const g = await genImage(tr.gen);
          file = await downloadTo(g.url, path.join(tmpDir, 'img-' + key + '.bin'));
          log('gen: "' + String(tr.gen.prompt).slice(0, 60) + '" -> ' + path.basename(file) + ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)');
        } catch (e) {
          log('WARNING AI gen failed for "' + key + '": ' + e.message + ' — track skipped');
          images[key] = ''; continue;
        }
      } else if (tr.src) {
        try {
          file = await downloadAsset(tr.src, tmpDir, jobDir, job);
        } catch (e) {
          log('WARNING image "' + key + '" failed: ' + e.message + ' — track skipped');
          images[key] = ''; continue;
        }
      } else { images[key] = ''; continue; }

      // edit pipeline (removeBg / ImageMagick)
      if (tr.edit && (tr.edit.removeBg || tr.edit.chroma || tr.edit.im || tr.edit.imArgs)) {
        try {
          const r = await applyImageEdit(file, tr.edit, tmpDir, log);
          file = r.file;
          log('edit "' + key + '": ' + r.steps.map((s) => s.kind).join('+'));
        } catch (e) {
          log('WARNING edit failed for "' + key + '": ' + e.message + ' (using raw image)');
        }
      }
      if (!IMG_RE.test(file) && !/\.bin$/.test(file)) { /* keep — mime sniffed at data url time */ }
      images[key] = dataUrlFromFile(file);
    } else if (tr.type === 'video' && tr.src) {
      try {
        const srcFile = await downloadAsset(tr.src, tmpDir, jobDir, job);
        const info = probe(srcFile);
        if (!info.w) throw new Error('no video stream in ' + String(tr.src).slice(0, 80));
        const trim = Array.isArray(tr.trim) ? [Number(tr.trim[0]) || 0, Number(tr.trim[1]) || info.duration] : [0, info.duration];
        const trim0 = Math.max(0, trim[0]);
        const trim1 = Math.min(info.duration || trim[1], trim[1]);
        const film = extractFilmstrip({
          srcFile, trim0, trim1: Math.max(trim0 + 0.04, trim1),
          fps: Number(spec.fps) || 30, aspect: spec.aspect || '16:9',
          width: Number(spec.width) || 0, height: Number(spec.height) || 0,
          speed: Number(tr.speed) || 1, tmpDir, key, log
        });
        film.audioFile = extractAudio({ srcFile, trim0, trim1, speed: Number(tr.speed) || 1, tmpDir, key });
        films[key] = film;
        if (film.audioFile) {
          job.audio = job.audio || {}; job.audio.sfx = job.audio.sfx || [];
          job.audio.sfx.push({ src: film.audioFile, at: Number(tr.start) || 0, volume: Number(tr.volume != null ? tr.volume : 0.8) });
          const wantVidSpeech = tr.transcribe === true || (job.speech && job.speech.transcribe === true && !job.speech.src && !(job.audio.vo || []).length);
          if (wantVidSpeech) {
            try {
              const spRes = transcribeAndAlign(film.audioFile, {
                model: (job.speech && job.speech.model) || 'base',
                language: (job.speech && job.speech.language) || 'auto',
                align: !(job.speech && job.speech.align === false),
                vad: !(job.speech && job.speech.vad === false)
              }, log);
              const off = Number(tr.start) || 0;
              if (Array.isArray(spRes.words) && spRes.words.length) {
                job.words = (job.words || []).concat(spRes.words.map((w) => ({
                  word: w.word, start: Number((off + w.start).toFixed(3)), end: Number((off + w.end).toFixed(3)), score: w.score
                })));
                if (!Array.isArray(job.captions) || !job.captions.length) {
                  job.captions = groupWordsToCaptions(job.words, (job.speech && job.speech.wordsPerCaption) || 4);
                }
                job.__speech = Object.assign(job.__speech || {}, {
                  engine: spRes.engine || 'faster-whisper+whisperx',
                  language: spRes.language || 'en',
                  wordCount: job.words.length,
                  speechSegments: (spRes.speechSegments || []).map((sg) => ({ start: +(off + sg.start).toFixed(3), end: +(off + sg.end).toFixed(3) })),
                  silences: (spRes.silences || []).map((sg) => ({ start: +(off + sg.start).toFixed(3), end: +(off + sg.end).toFixed(3) }))
                });
                log('speech AI (timeline video "' + key + '"): ' + spRes.words.length + ' words aligned');
              }
            } catch (errSp) {
              log('WARNING video speech transcribe skipped: ' + errSp.message.slice(0, 120));
            }
          }
        }
        log('filmstrip "' + key + '": ' + film.count + ' frames, ' + film.sheets.length + ' sheet(s), audio ' + (film.audioFile ? 'yes' : 'no'));
      } catch (e) {
        log('WARNING video track "' + key + '" failed: ' + e.message + ' — track skipped');
        films[key] = null;
      }
    }
  }

  // ---- compile ----
  const html = compileTimeline(job, { media: { images, films } });
  job.html = html;
  job.__timelineCompiled = true;
  return job;
}

module.exports = { prepareTimeline, searchStockImage, genImage, extractFilmstrip };
