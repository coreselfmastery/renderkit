#!/usr/bin/env node
'use strict';

/**
 * RenderKit engine CLI — one job in, one finished render out. (v7)
 *
 *   node run-job.js --job <path-or-url> [--out DIR] [--frames DIR] [--keep-frames]
 *
 * Stages: load job -> validate -> synth SFX expansion -> timeline prep ->
 * audio DSP bridge (v4) -> media preprocessing (removeBg / ImageMagick /
 * watermark prep) -> 3-frame preflight (v4) + asset probe (v5) -> parallel
 * frame capture (N Chromium workers, piped into per-worker FFmpeg encoders —
 * v4; v5: subframe shutter blur + draft mode) -> compose with FFmpeg (audio mix
 * + lookahead ducking + -14 LUFS mastering + layer FX + LUT / motion blur /
 * stems / seamless loop + encode) -> v5 automated QA gate + contact sheet ->
 * thumbnails -> PUBLISH Release per job (inside the worker) -> manifest.
 *
 * v7: GRAPHIC jobs (output.kind === 'graphic') skip audio/compose/QA and run
 * captureStills() instead — AI thumbnails, banners, logos, carousel slides,
 * single/Instagram posts exported as PNG/JPG images on the same release farm.
 */

const fs = require('fs');
const path = require('path');
const { captureFrames, captureStills, outputSpec, ASPECTS, listSfxNames } = require('./src/render');
const { compose } = require('./src/compose');
const { preprocessJobMedia, applyMediaReplacements } = require('./src/media');
const { parseDuration, fmtDuration, engineInfo, isAutoDuration, MIN_DURATION, MAX_DURATION, safeFetch, splitFrames, splitFramesCost } = require('./src/util');
const { probe } = require('./src/assets');
const { expandJobSynth } = require('./src/sfx');
const { runSpeechPipeline } = require('./src/speech');
const { prepareTimeline, resolveTimelineAnchors } = require('./src/timeline-prep');
const { createProgress } = require('./src/progress');
const { generateThumbnails } = require('./src/thumbs');
const { runFarm, scanFarmTasks, parseCloneSrc } = require('../farm/run-farm');
const { getModel } = require('../farm/models');
const { computeAudioDSP } = require('./src/audio-dsp');
const { publishJob } = require('./src/publish');
const { runQa } = require('./src/qa');
const { VO_FX } = require('./src/compose');
const { applyLook, listTokens } = require('./src/looks');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--job') out.job = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--frames') out.frames = argv[++i];
    else if (a === '--keep-frames') out.keepFrames = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error('unknown arg: ' + a);
  }
  if (!out.help && !out.job) throw new Error('--job is required');
  return out;
}

async function loadJob(src) {
  if (/^https?:\/\//i.test(src)) {
    // v12.4: SSRF guard on --job <url> (user input; same rules as htmlUrl)
    const res = await safeFetch(src, { timeoutMs: 60000, maxBytes: 4 * 1024 * 1024 });
    if (!res.ok) throw new Error('job URL fetch failed: HTTP ' + res.status);
    return { job: await res.json(), file: null };
  }
  let p = path.resolve(src);
  if (!fs.existsSync(p)) {
    const cand = [
      path.resolve(process.cwd(), src),
      path.resolve(__dirname, "../", src),
      path.resolve("/tmp/rk2", src),
      path.resolve("/tmp/rk2/queue", path.basename(src))
    ];
    for (const c of cand) {
      if (fs.existsSync(c)) { p = c; break; }
    }
  }
  if (!fs.existsSync(p)) throw new Error('job file not found: ' + p);
  return { job: JSON.parse(fs.readFileSync(p, "utf8")), file: p };
}

function validate(job) {
  const errors = [];
  const need = (cond, msg) => { if (!cond) errors.push(msg); };
  need(job && typeof job === 'object', 'job must be a JSON object');
  if (job && typeof job === 'object') {
    need(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(job.id || '')), 'id: required, pattern ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
    const o = job.output || {};
    // v11 (L7): aspect/resolution are optional — outputSpec fully defaults them
    // (16:9 / 1080p). v10 rejected minimal jobs the engine itself could render.
    need(o.aspect == null || ASPECTS.includes(o.aspect) || (Number(o.width) > 0 && Number(o.height) > 0),
      'output.aspect: one of ' + ASPECTS.join(' | ') + ' — or set custom width & height');
    if (o.aspect === 'custom' && !(Number(o.width) > 0 && Number(o.height) > 0)) {
      errors.push('output.aspect: "custom" requires output.width & output.height');
    }
    if (Number(o.width) > 0 && Number(o.height) > 0) {
      need(Number(o.width) >= 16 && Number(o.width) <= 7680 && Number(o.height) >= 16 && Number(o.height) <= 7680,
        'output.width/height: 16..7680 px each');
    }
    need(o.resolution == null || ['1080p', '4k'].includes(o.resolution) || (Number(o.width) > 0 && Number(o.height) > 0), 'output.resolution: 1080p | 4k (or custom width/height)');
    need(Number.isInteger(Number(o.fps)) && Number(o.fps) >= 1 && Number(o.fps) <= 240, 'output.fps: integer 1..240 (cinematic 24, broadcast 50/60, gaming 120)');
    const isGraphic = o.kind === 'graphic';
    need(isGraphic || ['graphic', 'video', undefined].includes(o.kind), 'output.kind: graphic | video (default: video)');
    need(isGraphic
      ? ['png', 'jpg', 'jpeg', undefined].includes(o.format)
      : ['mp4', 'webm', 'gif', 'mov', undefined].includes(o.format),
      'output.format: ' + (isGraphic ? 'png (default) | jpg — for graphic jobs' : 'mp4 | webm | gif | mov'));
    if (isGraphic) {
      need(!(o.transparent === true && (o.format || 'png') !== 'png' && o.format !== undefined), 'output.transparent: graphic transparency requires format png');
      if (job.graphic && typeof job.graphic === 'object') {
        if (job.graphic.slides != null) need(Number(job.graphic.slides) >= 1 && Number(job.graphic.slides) <= 10, 'graphic.slides: 1..10 (carousel/post slides)');
        if (Array.isArray(job.graphic.times)) need(job.graphic.times.every((t) => Number.isFinite(Number(t)) && Number(t) >= 0), 'graphic.times: array of seconds (>= 0)');
      }
    } else {
      need(['mp4', 'webm', 'gif', 'mov', undefined].includes(o.format), 'output.format: mp4 | webm | gif | mov');
    }
    if (o.transparent === true && !isGraphic) need(['webm', 'mov', undefined].includes(o.format), 'output.transparent: requires webm (VP9 alpha) or mov (ProRes 4444)');
    if (o.motionBlur != null) need(Number(o.motionBlur) >= 2 && Number(o.motionBlur) <= 16, 'output.motionBlur: 2..16 (shutter frames)');
    if (o.supersample != null) need([1, 2, true, false].includes(o.supersample), 'output.supersample: 1 | 2');
    if (Array.isArray(o.aspects)) {
      need(o.aspects.length >= 2 && o.aspects.length <= 4, 'output.aspects: 2..4 of 16:9 | 9:16 | 1:1 | 4:5');
      o.aspects.forEach((a) => need(ASPECTS.includes(a), 'output.aspects entry must be a known aspect: ' + ASPECTS.join(' | ')));
    }
    if (o.subframes != null) need([2, 3].includes(Number(o.subframes)), 'output.subframes: 2 | 3 (sub-exposure shutter blur)');
    if (o.draft != null) need(o.draft === true || o.draft === false, 'output.draft: boolean (540p @ 15fps fast preview)');
    if (o.codec != null) need(['hevc', 'prores', undefined].includes(o.codec), 'output.codec: hevc | prores (default: h264)');
    if (o.grain != null) need(Number(o.grain) >= 0 && Number(o.grain) <= 32, 'output.grain: 0..32');
    if (o.chroma != null) need(Number(o.chroma) >= 0 && Number(o.chroma) <= 12, 'output.chroma: 0..12 px');
    if (job.seed != null) need(Number.isFinite(Number(job.seed)) && job.seed >= 0, 'seed: non-negative number (deterministic re-renders)');
    let d = null;
    const autoDur = isAutoDuration(job.duration);
    const hasSpeechOrVo = !!((job.audio && Array.isArray(job.audio.vo) && job.audio.vo.length) ||
      (job.timeline && Array.isArray(job.timeline.tracks) && job.timeline.tracks.some((t) => t && (t.type === 'vo' || t.type === 'video'))) ||
      (job.speech && (job.speech.src || job.speech.transcribe)));
    if (autoDur) {
      need(hasSpeechOrVo || isGraphic, 'duration: "auto" requires a voiceover, video, or speech track to size against');
    } else {
      try { d = parseDuration(job.duration); } catch (e) { errors.push('duration: ' + e.message + ' (accepts seconds, "mm:ss", "1m30s", "1.5m", "2m 30s", or "auto")'); }
      if (d != null) need(d >= MIN_DURATION && d <= MAX_DURATION, 'duration: ' + MIN_DURATION + '..' + MAX_DURATION + ' seconds (i.e. up to 4 hours; minutes are fine: "2:30" = 2m 30s)');
      if (d == null && isGraphic) { /* graphic jobs get a default duration below — no error */ }
    }
    need(!!(job.html && String(job.html).trim()) || !!job.htmlUrl || !!job.timeline, 'html (inline document), htmlUrl, or timeline (v3 multi-track timeline) is required');
    if (job.timeline && typeof job.timeline !== 'object') errors.push('timeline: must be an object with tracks[]');
    if (job.timeline && !Array.isArray(job.timeline.tracks)) errors.push('timeline.tracks: required array (image/video/text/shape/counter/audio/bgm/vo tracks)');
    if (job.output && job.output.thumbnails != null && typeof job.output.thumbnails === 'object') {
      need(Number(job.output.thumbnails.count) >= 1 && Number(job.output.thumbnails.count) <= 8, 'output.thumbnails.count: 1..8');
    }
    if (job.engine && job.engine.workers != null) {
      need(Number.isInteger(Number(job.engine.workers)) && Number(job.engine.workers) >= 1 && Number(job.engine.workers) <= 8, 'engine.workers: integer 1..8');
    }
    if (job.audio && job.audio.autoSfx && job.audio.autoSfx.src) {
      need(['word', 'caption', undefined].includes(job.audio.autoSfx.per), 'audio.autoSfx.per: word | caption');
    }
    const VO_FX_KEYS = Object.keys(VO_FX).concat(['studio', 'podcast', 'phone', 'radio', 'trailer', 'stadium']);
    for (const t of (job.audio && job.audio.vo) || []) {
      if (t.fx) need(VO_FX_KEYS.includes(String(t.fx)), 'audio.vo[].fx: one of ' + VO_FX_KEYS.join(' | '));
    }
    for (const t of (job.audio && job.audio.bgm) || []) {
      if (t.end != null) need(Number(t.end) > (Number(t.start) || 0), 'audio.bgm[].end must be > start');
      if (t.crossfade != null) need(Number(t.crossfade) >= 0.1 && Number(t.crossfade) <= 8, 'audio.bgm[].crossfade: 0.1..8 seconds');
    }
    if (job.speech != null) {
      need(typeof job.speech === 'object', 'speech: must be an object');
      if (job.speech.model != null) need(['tiny', 'base', 'small', 'medium', 'large-v3', undefined].includes(job.speech.model), 'speech.model: tiny | base | small | medium | large-v3');
    }
    // ---- v9: Kaggle GPU farm validation -----------------------------------
    if (job.farm != null) {
      need(typeof job.farm === 'object', 'farm: must be an object (farm.enabled, farm.parallel, farm.images/sfx/bgm/voice[])');
      const F = job.farm;
      if (F.enabled != null) need(F.enabled === true || F.enabled === false, 'farm.enabled: boolean');
      if (F.parallel != null) need(Number.isInteger(Number(F.parallel)) && Number(F.parallel) >= 1 && Number(F.parallel) <= 16, 'farm.parallel: integer 1..16 (concurrent Kaggle kernels)');
      if (F.timeoutMinutes != null) need(Number.isFinite(Number(F.timeoutMinutes)) && Number(F.timeoutMinutes) >= 5 && Number(F.timeoutMinutes) <= 600, 'farm.timeoutMinutes: 5..600');
      if (F.engine != null) need(['kaggle', 'auto', 'pollinations'].includes(String(F.engine).toLowerCase()), 'farm.engine: kaggle | auto | pollinations');
      const checkArr = (key, fn) => {
        const arr = F[key];
        if (arr == null) return;
        need(Array.isArray(arr), 'farm.' + key + ': array required');
        (arr || []).forEach((t, i) => fn(t, 'farm.' + key + '[' + i + ']'));
      };
      checkArr('images', (t, w) => {
        need(t && typeof t === 'object' && !!String(t.prompt || '').trim(), w + '.prompt: required text');
        if (t.model != null) need(!!getModel('image', t.model), w + '.model: zimage-turbo | sdxl');
        if (t.w != null) need(Number(t.w) >= 256 && Number(t.w) <= 7680, w + '.w: 256..7680');
        if (t.h != null) need(Number(t.h) >= 256 && Number(t.h) <= 7680, w + '.h: 256..7680');
        if (t.count != null) need(Number(t.count) >= 1 && Number(t.count) <= 8, w + '.count: 1..8');
        if (t.steps != null) need(Number(t.steps) >= 1 && Number(t.steps) <= 50, w + '.steps: 1..50');
      });
      checkArr('sfx', (t, w) => {
        need(t && typeof t === 'object' && !!String(t.prompt || '').trim(), w + '.prompt: required text');
        if (t.model != null) need(!!getModel('sfx', t.model), w + '.model: mmaudio');
        if (t.seconds != null) need(Number(t.seconds) >= 1 && Number(t.seconds) <= 20, w + '.seconds: 1..20');
      });
      checkArr('bgm', (t, w) => {
        need(t && typeof t === 'object' && !!String(t.prompt || '').trim(), w + '.prompt: required text');
        if (t.model != null) need(!!getModel('bgm', t.model), w + '.model: acestep');
        if (t.seconds != null) need(Number(t.seconds) >= 10 && Number(t.seconds) <= 600, w + '.seconds: 10..600');
      });
      checkArr('voice', (t, w) => {
        need(t && typeof t === 'object' && !!String(t.text || '').trim(), w + '.text: required script');
      });
    }
    // inline farm sources must be well-formed
    const genPromptOk = (s) => !!String(s).replace(/^gen:\s*/i, '').trim();
    const A = job.audio || {};
    (A.sfx || []).forEach((t, i) => {
      if (t && typeof t.src === 'string' && /^gen:/i.test(t.src)) need(genPromptOk(t.src), 'audio.sfx[' + i + '].src gen:<prompt>: prompt is empty');
    });
    (A.bgm || []).forEach((t, i) => {
      if (t && typeof t.src === 'string' && /^gen:/i.test(t.src)) need(genPromptOk(t.src), 'audio.bgm[' + i + '].src gen:<prompt>: prompt is empty');
    });
    (A.vo || []).forEach((t, i) => {
      if (t && typeof t.src === 'string' && /^clone:/i.test(t.src)) {
        const body = t.src.replace(/^clone:\s*/i, '').trim();
        need(!!body, 'audio.vo[' + i + '].src clone:<text>: script text is empty');
      }
    });
    ((job.timeline || {}).tracks || []).forEach((tr, i) => {
      if (!tr) return;
      if (tr.type === 'image' && tr.gen) need(!!String(tr.gen.prompt || tr.gen.text || '').trim(), 'timeline.tracks[' + i + '].gen.prompt: required');
      if (typeof tr.src === 'string' && /^gen:/i.test(tr.src)) need(genPromptOk(tr.src), 'timeline.tracks[' + i + '].src gen:<prompt>: prompt is empty');
      if (typeof tr.src === 'string' && /^clone:/i.test(tr.src)) {
        const body = tr.src.replace(/^clone:\s*/i, '').trim();
        need(!!body, 'timeline.tracks[' + i + '].src clone:<text>: script text is empty');
      }
    });
    if (Array.isArray(job.words)) {
      job.words.forEach((w) => need(w && typeof w.word === 'string' && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end)), 'words[]: every entry needs {word, start, end}'));
    }
    if (job.webhook != null) {
      need(/^https?:\/\//i.test(String(job.webhook)), 'webhook: must be an http(s) URL');
    }
  }
  if (errors.length) throw new Error('invalid job:\n  - ' + errors.join('\n  - '));
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('usage: node run-job.js --job <path|url> [--out DIR] [--frames DIR] [--keep-frames]');
    console.log('env: RK_WORKERS=N (capture workers) · RK_PROGRESS_REPO=owner/repo + GITHUB_TOKEN (live progress commits) ·');
    console.log('     RK_PUBLISH_REPO=owner/repo + GITHUB_TOKEN + RK_RUN_ID (v4 per-job release publish) ·');
    console.log('     PIXABAY_API_KEY / UNSPLASH_ACCESS_KEY / PEXELS_API_KEY (stock search upgrades — keyless: openverse/picsum/pollinations) ·');
    console.log('     KAGGLE_API_TOKEN (v10 — new API token, beats everything) OR KAGGLE_USERNAME + KAGGLE_KEY (v9 GPU farm) — the committed');
    console.log('     farm/kaggle.json also arms the farm automatically (see farm/kaggle.js for the full ladder) ·');
    console.log('     RK_FARM=0 (disable the farm, force keyless fallbacks)');
    return;
  }

  let { job, file } = await loadJob(args.job);
  job.__file = file;
  // v7: graphic jobs default to a tiny duration (still capture, no video clock needed)
  if ((job.output || {}).kind === 'graphic' && job.duration == null) job.duration = 0.5;
  if ((job.output || {}).kind === 'graphic') {
    job.output.fps = job.output.fps || 30;
  }
  validate(job);

  // v13 (B3): strict timeline validation BEFORE any farm GPU, speech synth or
  // capture — compileTimeline enforces it too, but failing here costs 0s instead
  // of 11 wasted minutes (the {type:"bg" case burned a full capture).
  if (job.timeline) {
    const { validateTimeline } = require('./src/timeline');
    const tlErrs = validateTimeline(job);
    if (tlErrs.length) {
      throw new Error('invalid timeline (v13 strict mode):\n  - ' + tlErrs.join('\n  - '));
    }
  }

  // v12.4: composable look tokens (recipes pair structures with these).
  // There is deliberately NO default look — jobs opt in with job.look{...}.
  if (job.look) job = applyLook(job);

  // v13 (C5): recipes are now validated (schema + lint) and consumed — log the
  // pairing so render.log records which structure the job declared.
  if (job.recipe) {
    try {
      const recipes = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'recipes', 'index.json'), 'utf8'));
      const r = (recipes.recipes || recipes).find?.((x) => x && x.id === job.recipe) || null;
      console.log('[rk] recipe: ' + job.recipe + (r ? ' (' + (r.format || 'format?') + ', ' + ((r.slots || []).length || '?') + ' slots)' : ' — WARNING: not in recipes/index.json'));
    } catch (e) { console.log('[rk] recipe: ' + job.recipe + ' (index unavailable)'); }
  }

  // v11 (C8): normalize string durations ('1:30', '2m 30s', '1.5m') to seconds IMMEDIATELY
  // after validation — v10 kept the raw string on the job object, so window.__RK__.duration
  // became NaN, rk.scene()/sceneBeat() fell back to 10s, and jobs rendered blank with zero errors.
  if (typeof job.duration === 'string' && !isAutoDuration(job.duration)) {
    const parsedDur = parseDuration(job.duration);
    if (Number.isFinite(parsedDur)) job.duration = parsedDur;
  }
  if (typeof job.duration !== 'number' && job.duration != null && (job.output || {}).kind !== 'graphic') {
    // last-resort guard: nothing non-numeric reaches the page bootstrap
    job.duration = 6;
  }

  const id = job.id;
  const outDir = path.resolve(args.out || path.join('out', id));
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, 'render.log');
  const lines = [];
  const log = (m) => {
    const line = '[' + new Date().toISOString().slice(11, 19) + '] ' + m;
    lines.push(line);
    console.log('[rk] ' + m);
    try { fs.writeFileSync(logFile, lines.join('\n') + '\n'); } catch (e) {}
  };

  const t0 = Date.now();
  let result = { id, status: 'error' };
  // live progress (v3/v4): writes progress.json locally + commits to progress/<id>.json
  const upload = (process.env.RK_PROGRESS_REPO && process.env.GITHUB_TOKEN)
    ? { repo: process.env.RK_PROGRESS_REPO, runId: process.env.RK_RUN_ID || null, token: process.env.GITHUB_TOKEN }
    : null;
  const isNonZeroChunk = Number(process.env.RK_SLICES || 0) > 1 && Number(process.env.RK_SLICE || 0) > 0;
  const prog = createProgress({ jobId: id, outDir, upload: (upload && process.env.RK_PROGRESS !== '0' && !isNonZeroChunk) ? upload : null, log });
  try {
    const info = engineInfo();
    const requestedAutoDur = isAutoDuration(job.duration);
    const fitDurToSpeech = requestedAutoDur || !!(job.autoDuration || (job.speech && job.speech.fitDuration));
    let origDur = requestedAutoDur ? null : parseDuration(job.duration);
    let dur = origDur;
    const spec = outputSpec(job);

    // ---- v12.4: slice-aware speech window (BEFORE any TTS runs) ------------
    // The runner rendering RK_SLICE/RK_SLICES owns [t0,t1) of the timeline.
    // expandJobSynth + runSpeechPipeline use this window to synthesize/align
    // ONLY the sentences that start inside it — across the 20-runner fleet the
    // script is spoken exactly once instead of 20× (the v11 deep long-form
    // waste: gw-doc-goldwindow burned full-script Kokoro+WhisperX in every
    // chunk worker). Windows use the SAME splitFrames math render.js uses at
    // capture, and are only frozen for jobs whose duration is final up front
    // (explicit, no fitDuration): auto-duration jobs keep the v11 full-script
    // path because their true length is only known AFTER speech.
    const RK_SLICES_N = Number(process.env.RK_SLICES || 0);
    let speechWindow = null;
    if (RK_SLICES_N > 1 && Number.isFinite(dur) && !requestedAutoDur && !fitDurToSpeech) {
      const sliceIdx = Math.min(Math.max(0, Number(process.env.RK_SLICE || 0)), RK_SLICES_N - 1);
      const totalFrames = Math.max(1, Math.round(dur * spec.fps));
      const chunkSegs = splitFramesCost(job, totalFrames, RK_SLICES_N, spec.fps); // v13 (F1): cost-balanced + identical to render.js slice bounds
      const seg = chunkSegs[sliceIdx];
      if (seg) {
        speechWindow = { i: sliceIdx, n: RK_SLICES_N, t0: seg.start / spec.fps, t1: seg.end / spec.fps };
        job.__speechWindow = speechWindow;
      }
    }

    log('RenderKit v11 — job ' + id + ' (' + (spec.format) + ', ' + (requestedAutoDur ? 'auto' : fmtDuration(dur)) + ')' + (job.seed != null ? ' [seed ' + job.seed + ']' : ''));
    log('hardware: ' + info.cores + ' cores (' + info.model + ') · ' + info.memGB + ' GB RAM · ' + process.platform + ' ' + info.arch);
    await prog.report('prepare', { percent: 2, note: job.timeline ? 'timeline job' : 'html job', durationSeconds: dur || 0, fps: spec.fps, workers: null });

    // ---- stage (v9): Kaggle GPU farm — AI images / SFX / BGM / voice clones
    //  generated on T4 x2 kernels, results mapped straight back into the job.
    //  Zero-cost fast path for jobs without farm tasks; full keyless fallback
    //  (pollinations / synth SFX / synth BGM / kokoro) when unconfigured.
    const jobDir = path.dirname(job.__file || '.');
    const mediaDir = path.join(outDir, '.media');
    const farm = await runFarm({
      job, tmpDir: mediaDir, jobDir, log, window: speechWindow,
      onProgress: (note) => prog.report('farm', { percent: 5, note: String(note).slice(0, 120) })
    });
    if (farm && (farm.ran || (farm.fallbacks && farm.fallbacks.length))) job.__farm = farm;
    // v11 (M30): farm fallbacks are a QUALITY CLIFF — pollinations/synth instead of
    // SDXL/MMAudio/ACE-Step/ZONOS3. Say it in the manifest AND the log, loudly.
    if (farm && farm.fallbacks && farm.fallbacks.length) {
      log('FARM NOTE: ' + farm.fallbacks.length + ' asset(s) rendered on the keyless fallback path (lower quality) — task ids: ' +
        farm.fallbacks.slice(0, 8).map((f) => f.id).join(', ') + (farm.fallbacks.length > 8 ? '…' : ''));
    }

    // ---- stage 0 (v3): synth SFX expansion + audio-first duration + timeline preparation ----
    if (job.audio || job.timeline) {
      await expandJobSynth(job, mediaDir, log, { window: speechWindow });
    }
    if (job.speech || (job.audio && (job.audio.vo || []).length) || (job.timeline && (job.timeline.tracks || []).some((t) => t.type === 'vo'))) {
      await prog.report('speech', { percent: 4, note: speechWindow ? ('v12 slice-aware speech (window ' + speechWindow.t0.toFixed(0) + '–' + speechWindow.t1.toFixed(0) + 's of ' + Math.round(dur) + 's)') : 'v9 Speech AI (WhisperX + faster-whisper + Silero VAD)' });
      await runSpeechPipeline({ job, tmpDir: mediaDir, jobDir, log, window: speechWindow });
    }

    // Audio-first duration resolution: measure true synthesized/aligned VO length before compiling timeline/scene
    let measuredVoEnd = Number(job.__speech && job.__speech.voEnd) || 0;
    const inspectVoEnd = (arr) => {
      for (const t of arr || []) {
        if (!t || !t.src) continue;
        const st = Number(t.start) || 0;
        let td = Number(t.__duration) || 0;
        if (!td && typeof t.src === 'string' && fs.existsSync(t.src)) {
          try { td = Number(probe(t.src).duration) || 0; t.__duration = td; } catch (e) {}
        }
        if (t.end != null && Number.isFinite(Number(t.end))) td = Math.min(td || (Number(t.end) - st), Math.max(0, Number(t.end) - st));
        if (st + td > measuredVoEnd) measuredVoEnd = st + td;
      }
    };
    inspectVoEnd(job.audio && job.audio.vo);
    inspectVoEnd((job.timeline && job.timeline.tracks || []).filter((t) => t && t.type === 'vo'));

    const tailPad = Number((job.speech && job.speech.tailPad != null) ? job.speech.tailPad : 0.45);
    if (requestedAutoDur) {
      let maxTrackEnd = 0;
      if (job.timeline && Array.isArray(job.timeline.tracks)) {
        for (const t of job.timeline.tracks) {
          const e = Number(t && t.end);
          if (Number.isFinite(e) && e > maxTrackEnd) maxTrackEnd = e;
        }
      }
      const rawDur = measuredVoEnd > 0 ? (measuredVoEnd + tailPad) : (maxTrackEnd > 0 ? maxTrackEnd : 6);
      dur = Math.max(MIN_DURATION, Math.min(MAX_DURATION, Math.ceil(rawDur * 10) / 10));
      job.duration = dur;
      log('duration (auto): resolved to ' + dur.toFixed(2) + 's (VO end ' + measuredVoEnd.toFixed(2) + 's + ' + tailPad + 's tail)');
    } else if (fitDurToSpeech && measuredVoEnd > 0 && measuredVoEnd + tailPad > dur) {
      if (speechWindow) {
        // v12.4: chunked capture windows are frozen from THIS dur — extending
        // it here would shift every chunk boundary AFTER speech was windowed,
        // opening gaps at the seams. Freeze and warn instead.
        log('duration (fitDuration): kept ' + dur.toFixed(2) + 's (chunked capture windows are frozen pre-speech in v12.4; VO tail may trim — set an explicit duration)');
      } else {
        const prevDur = dur;
        dur = Math.max(MIN_DURATION, Math.min(MAX_DURATION, Math.ceil((measuredVoEnd + tailPad) * 10) / 10));
        job.duration = dur;
        log('duration (fitDuration): extended ' + prevDur.toFixed(2) + 's -> ' + dur.toFixed(2) + 's to prevent VO cutoff');
      }
    } else if (measuredVoEnd > dur + 0.15) {
      log('WARNING: voiceover ends at ' + measuredVoEnd.toFixed(2) + 's > job.duration (' + dur.toFixed(2) + 's) — trailing narration will be cut off; use "duration": "auto" or "speech.fitDuration": true');
    }

    if (job.timeline) {
      resolveTimelineAnchors(job, dur, log, { origDur });
      await prog.report('media', { percent: 6, note: 'resolving timeline media (stock/AI/images/videos)' });
      await prepareTimeline({ job, tmpDir: mediaDir, jobDir, log });
      await prog.report('media', { percent: 12, note: 'timeline compiled' });
    }

    // ---- stage (v4): deterministic audio DSP bridge -------------------
    const audioDSP = await computeAudioDSP({ job, dur, fps: spec.fps, jobDir, log });
    if (audioDSP && audioDSP.summary) {
      // v13 (C11): agent-facing audio analysis (loudness est, silences, onsets,
      // centroid) — lands in the manifest + done/<id>.json via slimDone.
      job.__audioSummary = audioDSP.summary;
      log('audio: ' + JSON.stringify(audioDSP.summary));
    }
    const sfxNames = listSfxNames();
    if (sfxNames.length) log('sfx pack: ' + sfxNames.length + ' baked studio sounds available (sfx://<name>)');
    const extra = {
      audio: audioDSP,
      viewport: null, // filled per-aspect below
      sfxNames
    };

    // ---- stage: media preprocessing (removeBg / ImageMagick / watermark prep)
    const replacements = await preprocessJobMedia({ job, tmpDir: mediaDir, jobDir, log });
    applyMediaReplacements(job, replacements);

    // ---- v7: GRAPHIC jobs — stills only, no audio / compose / QA / poster ----
    if ((job.output || {}).kind === 'graphic') {
      await prog.report('capture', { percent: 15, note: 'graphic still capture (PNG/JPG)' });
      const cap = await captureStills({
        job, outDir, log, extra,
        onProgress: (frac, done, total) => prog.report('capture', { percent: 15 + Math.round(frac * 70), framesDone: done, framesTotal: total, note: 'slide ' + done + '/' + total })
      });
      const size = cap.files.reduce((a, f) => a + fs.statSync(f).size, 0);
      log('stage: manifest (graphic)');
      fs.writeFileSync(path.join(outDir, id + '.manifest.json'), JSON.stringify({
        id,
        createdAt: new Date().toISOString(),
        engine: 'RenderKit v11',
        output: {
          kind: 'graphic',
          files: cap.files.map((f) => path.basename(f)),
          bytes: size,
          width: cap.spec.width,
          height: cap.spec.height,
          aspect: cap.spec.aspect,
          format: cap.format,
          slides: cap.files.length,
          transparent: cap.spec.transparent || undefined
        },
        render: {
          seconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
          workers: 1,
          mode: 'stills',
          mediaEdits: (replacements && replacements.applied) || [],
          timeline: job.timeline ? true : undefined,
          preflight: 'ok'
        },
        jobTitle: job.notes || job.id
      }, null, 2));

      let release = null;
      if (process.env.RK_PUBLISH_REPO && process.env.GITHUB_TOKEN && job.publish !== false) {
        await prog.report('publish', { percent: 97, note: 'publishing graphic release' });
        try {
          release = await publishJob({ job, outDir, result: { seconds: ((Date.now() - t0) / 1000).toFixed(1), durationSec: Number(job.duration) || 0 }, log, qa: null });
        } catch (e) {
          log('publish: failed (finalize will fall back) — ' + e.message);
        }
      }
      result = {
        id, status: 'ok', kind: 'graphic',
        files: cap.files.map((f) => path.basename(f)),
        bytes: size, format: cap.format, slides: cap.files.length,
        release: release ? { url: release.releaseUrl, downloads: release.downloads } : undefined
      };
      log('DONE ' + id + ' — graphic, ' + cap.files.length + ' image(s), ' + (size / 1024).toFixed(1) + ' KB' + (release ? ', published' : ''));
      await prog.report('done', { percent: 100, note: cap.files.length + ' image(s) rendered', download: release ? (release.download || release.downloads[0]) : undefined });
    } else if (process.env.RK_SLICES && Number(process.env.RK_SLICES) > 1) {
      job.__slice = { i: Number(process.env.RK_SLICE || 0), n: Number(process.env.RK_SLICES) };
      const chunkSpec = outputSpec(job);
      extra.viewport = { w: chunkSpec.viewport ? chunkSpec.viewport.w : chunkSpec.width, h: chunkSpec.viewport ? chunkSpec.viewport.h : chunkSpec.height };
      log('RenderKit v11 CHUNK ' + (job.__slice.i + 1) + '/' + job.__slice.n + ' — job ' + id);
      if (job.__slice.i === 0) {
        await prog.report('capture', { percent: 15, framesTotal: Math.round(dur * chunkSpec.fps), note: 'chunked capture (1/' + job.__slice.n + ')' });
      }
      const framesDir0 = path.join(outDir, '.frames');
      const cap0 = await captureFrames({
        job, framesDir: framesDir0, log, outDir, extra,
        onProgress: job.__slice.i === 0
          ? (frac, done, total) => prog.report('capture', { percent: 15 + Math.round(frac * 70), framesDone: done, framesTotal: total, note: 'chunk 1/' + job.__slice.n })
          : undefined
      });
      const seg0 = (cap0.segments || [])[0];
      if (!seg0) throw new Error('chunk produced no segment');
      fs.writeFileSync(path.join(outDir, 'chunk.json'), JSON.stringify({
        id, chunk: job.__slice.i, chunks: job.__slice.n,
        seg: path.basename(seg0), fps: cap0.fps,
        duration: cap0.duration, total: cap0.total,
        width: cap0.spec.width, height: cap0.spec.height, spec: cap0.spec,
        // v12.6: set when the chunk was captured at the release-cap delivery
        // bitrate — stitch.js then knows the concat already fits (no re-encode)
        capBitrateKbps: cap0.capBitrateKbps || undefined
      }, null, 2));
      if (job.__pageAudio && fs.existsSync(job.__pageAudio)) {
        fs.copyFileSync(job.__pageAudio, path.join(outDir, 'page-audio.wav'));
      }
      // v12.4: EVERY chunk writes its own chunk-audio.json — with slice-aware
      // speech each worker only holds the VO it synthesized for its own window,
      // so the stitcher MERGES vo entries + words + captions across chunks
      // (chunk 0 additionally carries the full bgm/sfx sets, which are cheap
      // deterministic CPU synths identical on every worker).
      {
        const chunkAudioDir = path.join(outDir, 'audio');
        fs.mkdirSync(chunkAudioDir, { recursive: true });
        const copyTrackSrc = (srcVal, tag) => {
          if (typeof srcVal !== 'string' || !srcVal || /^https?:\/\//i.test(srcVal) || /^(sfx|bgm|synth|tts|kokoro|clone|ai|gen):/i.test(srcVal)) return srcVal;
          const abs = path.isAbsolute(srcVal) ? srcVal : path.resolve(jobDir, srcVal);
          if (!fs.existsSync(abs)) return srcVal;
          const ext = path.extname(abs) || '.wav';
          const dstName = tag + ext;
          fs.copyFileSync(abs, path.join(chunkAudioDir, dstName));
          return 'audio/' + dstName;
        };
        const stripSliceMarkers = (tr) => {
          if (!tr || typeof tr !== 'object') return tr;
          delete tr.__chunkSkip;
          delete tr.__chunkWindow;
          delete tr.__origStart;
          if (tr.__chunkLocalStart != null) delete tr.__chunkLocalStart; // start is already absolute
          return tr;
        };
        const clonedAudio = job.audio ? JSON.parse(JSON.stringify(job.audio)) : null;
        if (clonedAudio) {
          ['vo', 'bgm', 'sfx'].forEach((kind) => {
            if (Array.isArray(clonedAudio[kind])) {
              clonedAudio[kind] = clonedAudio[kind]
                .filter((tr) => !(tr && tr.__chunkSkip)) // this worker never spoke these — another chunk owns them
                .map((tr, ti) => {
                  if (tr && tr.src) tr.src = copyTrackSrc(tr.src, kind + '-' + ti + '-' + (tr.__origStart != null ? tr.__origStart : tr.start || 0));
                  return stripSliceMarkers(tr);
                });
            }
          });
        }
        const nWords = Array.isArray(job.words) ? job.words.length : 0;
        fs.writeFileSync(path.join(outDir, 'chunk-audio.json'), JSON.stringify({
          id,
          chunk: job.__slice.i,
          chunks: job.__slice.n,
          window: job.__speechWindow || undefined,
          duration: dur,
          audio: clonedAudio,
          words: job.words || undefined,
          captions: job.captions || undefined,
          captionsStyle: job.captionsStyle || undefined,
          __speech: job.__speech || undefined,
          __farm: job.__farm || undefined
        }, null, 2));
        if (speechWindow) {
          log('slice-aware speech: this worker synthesized ' + ((clonedAudio && clonedAudio.vo) || []).length +
            ' VO segment(s), ' + nWords + ' aligned word(s) for window [' + speechWindow.t0.toFixed(1) + ', ' + speechWindow.t1.toFixed(1) + ')s — chunk-audio.json written for stitch merge');
        }
      }
      log('chunk done: ' + path.basename(seg0) + ' (stitch job will finalize)');
      result = { id, status: 'chunk', chunk: job.__slice.i, chunks: job.__slice.n, seg: path.basename(seg0) };
      // chunk workers never publish/finish the job itself
    } else {
    // ---- the render pipeline, once per aspect (multi-aspect aware) -----
    // v11 (M45): validation allows 2..4 aspects — render all four (v10 silently
    // sliced to 3 with no log line, so the 4th deliverable just never appeared).
    const aspects = (Array.isArray(job.output.aspects) && job.output.aspects.length > 1)
      ? job.output.aspects.filter((a, i, arr) => arr.indexOf(a) === i).slice(0, 4)
      : [null];
    const outputs = [];
    let posterFile = null;

    for (let ai = 0; ai < aspects.length; ai++) {
      const aspectOverride = aspects[ai];
      if (aspectOverride && aspectOverride !== job.output.aspect) {
        job.output.aspect = aspectOverride;
        if (job.output.width || job.output.height) {
          delete job.output.width;
          delete job.output.height;
        }
        log('multi-aspect: rendering ' + aspectOverride + ' (' + (ai + 1) + '/' + aspects.length + ')');
      }
      const runSpec = outputSpec(job);
      // v11 (M27): pass the CSS viewport (what the page sees) plus dpr/output px
      extra.viewport = { w: runSpec.viewport.w, h: runSpec.viewport.h };
      extra.dpr = runSpec.deviceScaleFactor;
      extra.outputWidth = runSpec.width;
      extra.outputHeight = runSpec.height;

      // ---- stage: parallel frame capture (piped in v4) ----
      log('stage 1/4: capturing frames (' + (runSpec.transparent ? 'alpha PNG' : 'piped JPEG -> segment encoders') + ')');
      await prog.report('capture', { percent: 15, framesTotal: Math.round(dur * runSpec.fps), note: 'Chromium frame capture' });
      const framesDir = args.frames
        ? path.resolve(args.frames)
        : path.join(outDir, '.frames');

      const cap = await captureFrames({
        job, framesDir, log, outDir, extra,
        onProgress: (frac, done, total) => {
          prog.report('capture', { percent: 15 + Math.round(frac * 70), framesDone: done, framesTotal: total, minutesRendered: Math.round((done / runSpec.fps) * 10) / 10 });
        }
      });

      // ---- stage: compose
      log('stage 2/4: composing audio + layers + encode');
      await prog.report('compose', { percent: 88, note: 'FFmpeg mix + encode' });
      const ext = runSpec.format === 'mp4' ? 'mp4' : runSpec.format;
      const suffix = aspects.length > 1 ? '-' + String(aspectOverride).replace(':', 'x') : '';
      const outPath = path.join(outDir, id + suffix + '.' + ext);
      const res = await compose({
        job, framesDir, outPath,
        W: runSpec.width, H: runSpec.height,
        dur: cap.duration, fps: cap.fps, log, workers: cap.workers, capture: cap
      });

      // ---- stage (v5): automated QA gate + contact sheet -----------------
      const jobOut = job.output || {};
      let qa = null;
      if (jobOut.qa !== false) {
        await prog.report('qa', { percent: 90, note: 'v9 quality gate (decode/PTS/AV-sync/freeze/black + contact sheet)' });
        qa = runQa({ video: outPath, dur: cap.duration, fps: cap.fps, outDir, log });
        log('qa gate: ' + (qa.ok ? 'PASS' : 'FAIL') + ' — ' + JSON.stringify(qa.checks).slice(0, 280));
        if (!qa.ok && jobOut.qaAllowFail !== true) {
          throw new Error('QA gate blocked publish: ' + ((qa.reasons && qa.reasons.length) ? qa.reasons.join('; ') : 'checks failed'));
        }
        if (!qa.ok && jobOut.qaAllowFail === true) {
          log('qa gate: FAIL waived because output.qaAllowFail === true');
        }
      }
      outputs.push({
        file: path.basename(outPath), outPath, spec: runSpec,
        capture: cap, stems: (res && res.stems) || [], qa
      });

      // poster: first frame of a segment (pipe) or first frames file (disk)
      if (ai === 0) {
        const poster = path.join(outDir, id + '-poster.jpg');
        posterFile = poster;
        try {
          const seg0 = (cap.segments || [])[0];
          if (seg0) {
            const { spawnSync } = require('child_process');
            spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', seg0, '-frames:v', '1', '-q:v', '3', poster], { timeout: 60000 });
          }
          const firstFrame = path.join(framesDir, 'f000000.jpg');
          if (!fs.existsSync(poster) && fs.existsSync(firstFrame)) fs.copyFileSync(firstFrame, poster);
        } catch (e) {}
      }

      // ---- stage (v3): thumbnails ----------------------------------
      const thumbCfg = job.output && job.output.thumbnails;
      if (thumbCfg) {
        log('stage 3/4: thumbnails');
        await prog.report('thumbs', { percent: 94, note: 'generating thumbnail candidates' });
        const cfg = thumbCfg === true ? {} : thumbCfg;
        const thumbs = generateThumbnails({
          video: outPath, duration: cap.duration, outDir, spec: runSpec,
          cfg: Object.assign({ title: job.notes || job.id }, cfg), log
        });
        log('thumbs: ' + thumbs.length + ' candidate(s)');
        outputs[outputs.length - 1].thumbnails = thumbs;
      }
      // cleanup per-aspect intermediates (keep-frames opt-out)
      if (!args.keepFrames) {
        try { fs.rmSync(framesDir, { recursive: true, force: true }); } catch (e) {}
        outputs.forEach((o) => (o.capture.segments || []).forEach((s) => { try { fs.rmSync(s, { force: true }); } catch (e) {} }));
      }
    }

    const main = outputs[0];
    log('stage 4/4: manifest');
    const size = fs.statSync(main.outPath).size;
    const audioCount = (job.audio && ((job.audio.vo || []).length + (job.audio.bgm || []).length + (job.audio.sfx || []).length)) || 0;
    const allThumbs = (main.thumbnails || []);
    fs.writeFileSync(path.join(outDir, id + '.manifest.json'), JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      engine: 'RenderKit v11',
      qa: (outputs[0] && outputs[0].qa) || undefined,
      output: {
        file: main.file,
        bytes: size,
        durationSeconds: main.capture.duration,
        durationDisplay: fmtDuration(main.capture.duration),
        fps: main.capture.fps,
        width: main.spec.width,
        height: main.spec.height,
        aspect: main.spec.aspect,
        resolution: main.spec.resolution,
        format: main.spec.format,
        supersample: main.spec.supersample > 1 ? 2 : undefined,
        transparent: main.spec.transparent || undefined,
        aspects: aspects.length > 1 ? aspects : undefined,
        thumbnails: allThumbs.map((t) => path.basename(t.file)),
        video: main.spec.transparent
          ? (main.spec.format === 'mov' ? 'ProRes 4444 yuva444p10le (alpha)' : 'VP9 yuva420p (alpha)')
          : main.spec.format === 'webm' ? 'VP9 (row-mt, crf ' + (job.output.crf || 32) + ')'
          : main.spec.format === 'gif' ? 'animated GIF (palette)'
          : 'H.264 / yuv420p / CRF ' + (job.output.crf || 18) + ' / faststart',
        audio: audioCount ? (main.spec.format === 'gif' ? 'none (gif)'
          : main.spec.format === 'webm' ? 'Opus 160k stereo' + (audioCount && (job.audio.vo || []).length && (job.audio.bgm || []).length ? ' + VO ducking' : '')
          : 'AAC 192k stereo' + (audioCount && (job.audio.vo || []).length && (job.audio.bgm || []).length ? ' + VO ducking' : '') + (audioCount ? ' + loudnorm -14 LUFS' : '')) : 'none'
      },
      render: {
        seconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
        workers: main.capture.workers,
        cores: info.cores,
        mode: main.capture.mode,
        mediaEdits: (replacements && replacements.applied) || [],
        timeline: job.timeline ? true : undefined,
        sfxSynth: (job.audio && (job.audio.sfx || []).filter((s) => s.__synth).length) || 0,
        audioDSP: extra.audio ? true : undefined,
        audioSummary: (extra.audio && extra.audio.summary) || undefined, // v13 (C11)
        speech: job.__speech || undefined,
        farm: job.__farm ? {
          usedKaggle: job.__farm.usedKaggle,
          kernels: (job.__farm.kernels || []).map((k) => ({ modality: k.modality, ref: k.ref, url: k.url, ok: k.ok, outputs: k.outputs, seconds: k.seconds })),
          outputs: job.__farm.outputs,
          fallbacks: (job.__farm.fallbacks || []).length || undefined,
          seconds: job.__farm.seconds
        } : undefined,
        sfxPack: (extra.sfxNames || []).length || undefined,
        preflight: 'ok',
        qa: (outputs[0] && outputs[0].qa) ? (outputs[0].qa.ok ? 'pass' : (job.output && job.output.qaAllowFail ? 'fail-waived' : 'fail')) : undefined
      },
      jobTitle: job.notes || job.id
    }, null, 2));

    // ---- stage (v4): publish Release per job, right here --------------
    let release = null;
    if (process.env.RK_PUBLISH_REPO && process.env.GITHUB_TOKEN && job.publish !== false) {
      await prog.report('publish', { percent: 97, note: 'publishing public release' });
      try {
        release = await publishJob({ job, outDir, result: { seconds: ((Date.now() - t0) / 1000).toFixed(1), durationSec: Number(job.duration) || 0 }, log, qa: (outputs[0] && outputs[0].qa) || null });
      } catch (e) {
        log('publish: failed (finalize will fall back) — ' + e.message);
      }
    }

    result = {
      id, status: 'ok', file: main.file, poster: posterFile ? path.basename(posterFile) : undefined, bytes: size,
      durationSeconds: main.capture.duration, frames: main.capture.total, workers: main.capture.workers,
      format: main.spec.format, mode: main.capture.mode,
      files: outputs.map((o) => o.file),
      thumbnails: allThumbs.map((t) => path.basename(t.file)),
      release: release ? { url: release.releaseUrl, downloads: release.downloads } : undefined
    };
    log('DONE ' + id + ' — ' + (size / 1048576).toFixed(2) + ' MB, ' + main.capture.total + ' frames, ' +
        ((Date.now() - t0) / 1000).toFixed(1) + 's total (' + main.capture.workers + ' capture worker(s)' +
        (release ? ', published' : '') + ')');
    await prog.report('done', { percent: 100, note: 'rendered OK', seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), download: release ? (release.download || release.downloads[0]) : undefined });
    } // end full-pipeline else (non-chunked path)
  } catch (e) {
    result = { id, status: 'error', error: String((e && e.message) || e) };
    log('FAILED: ' + result.error);
    await prog.report('failed', { percent: 100, note: String((e && e.message) || e).slice(0, 300) }).catch(() => {});
    // v11 (M44): fire the job webhook on FAILURE too (single-shot before; pipelines
    // waiting on job.webhook hung forever and never learned the render died).
    try {
      if (job && job.webhook && /^https?:\/\//i.test(String(job.webhook))) {
        const body = JSON.stringify({ id, status: 'error', error: String((e && e.message) || e).slice(0, 500) });
        await safeFetch(job.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body, timeoutMs: 10000, maxBytes: 1024 * 1024, maxRedirects: 2 }).catch(() => null);
        log('webhook: failure POSTed');
      }
    } catch (we) {}
  } finally {
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2));
  }

  if (result.status !== 'ok' && result.status !== 'chunk') {
    console.error(JSON.stringify(result));
    process.exit(1);
  }
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[rk] fatal: ' + ((e && e.message) || e));
    process.exit(1);
  });
}

module.exports = { validate, loadJob };
