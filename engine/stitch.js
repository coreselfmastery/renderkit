#!/usr/bin/env node
'use strict';

/**
 * stitch.js — RenderKit v10 chunked long-form stitcher.
 *
 *   node engine/stitch.js --job queue/<id>.json --chunks out/<id> --out out/<id>-stitched
 *
 * Collects per-runner slice segments (seg-N.mp4 + chunk.json + optional
 * page-audio.wav + chunk-audio.json), hydrates resolved VO/BGM/SFX/speech/words
 * from chunk 0 (or synthesizes/aligns on demand), concats segments cleanly,
 * runs the full compose + QA + thumbnail + Release publish pipeline, and reports
 * live progress to progress/<id>.json.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { compose } = require('./src/compose');
const { outputSpec } = require('./src/render');
const { parseDuration, fmtDuration, isAutoDuration } = require('./src/util');
const { expandJobSynth } = require('./src/sfx');
const { runSpeechPipeline, groupWordsToCaptions } = require('./src/speech');
const { extractTimelineAudioTracks, resolveTimelineAnchors } = require('./src/timeline-prep');
const { createProgress } = require('./src/progress');
const { runQa } = require('./src/qa');
const { publishJob } = require('./src/publish');
const { generateThumbnails } = require('./src/thumbs');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--job') out.job = argv[++i];
    else if (a === '--chunks') out.chunks = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--segs') out.segs = (out.segs || []).concat([argv[++i]]);
    else throw new Error('unknown arg: ' + a);
  }
  if (!out.job) throw new Error('--job is required');
  return out;
}

/**
 * v12.4: hydrate + MERGE chunk audio. With slice-aware speech every chunk
 * worker only synthesized the VO for its own window, so each chunk dir holds
 * its own chunk-audio.json: vo entries carry ABSOLUTE start times, words are
 * that window's aligned words, and bgm/sfx sets (deterministic CPU synths,
 * identical on every worker) come from chunk 0. This merge:
 *   - concatenates vo entries from ALL chunks (deduped by src@start)
 *   - merges words across chunks (deduped by start+word, sorted)
 *   - regenerates captions ONCE from the merged words (single grouping
 *     pass — captions can never disagree with the merged word timeline)
 *   - merges __speech (voEnd = max, speechSegments/silences concatenated)
 *   - takes bgm/sfx/other audio from chunk 0 (or the first chunk that has it)
 * Legacy single-chunk-audio layouts (v11: only chunk 0 writes the file, full
 * script in every worker) hydrate exactly as before.
 */
function hydrateChunkAudio(job, chunks, tmpDir, log) {
  const cas = [];
  for (const c of chunks) {
    if (!c || !c.dir) continue;
    const caPath = path.join(c.dir, 'chunk-audio.json');
    if (!fs.existsSync(caPath)) continue;
    try { cas.push({ chunk: c, ca: JSON.parse(fs.readFileSync(caPath, 'utf8')) }); }
    catch (e) { log('chunk-audio.json unreadable in ' + path.basename(c.dir) + ': ' + e.message); }
  }
  if (!cas.length) return false;
  cas.sort((a, b) => (Number(a.ca.chunk) || 0) - (Number(b.ca.chunk) || 0));
  const base = cas[0];
  const ca0 = base.ca;
  if (ca0.duration && Number.isFinite(Number(ca0.duration))) job.duration = Number(ca0.duration);

  const resolveRel = (tr) => {
    if (tr && typeof tr.src === 'string' && !path.isAbsolute(tr.src) && !/^https?:\/\//i.test(tr.src) && !/^[a-z]+:/i.test(tr.src)) {
      const cand = path.resolve(base.chunk.dir, tr.src);
      if (fs.existsSync(cand)) tr.src = cand;
    }
    return tr;
  };

  const sliceAware = cas.some((x) => x.ca.window && Array.isArray(x.ca.audio && x.ca.audio.vo));
  if (!sliceAware) {
    // v11 layout: chunk 0's chunk-audio.json IS the full audio state
    if (ca0.words) job.words = ca0.words;
    if (ca0.captions) job.captions = ca0.captions;
    if (ca0.captionsStyle) job.captionsStyle = ca0.captionsStyle;
    if (ca0.__speech) job.__speech = ca0.__speech;
    if (ca0.__farm) job.__farm = ca0.__farm;
    if (ca0.audio) {
      job.audio = ca0.audio;
      ['vo', 'bgm', 'sfx'].forEach((kind) => {
        (job.audio[kind] || []).forEach(resolveRel);
      });
    }
    log('chunk-audio.json hydrated from ' + path.basename(base.chunk.dir));
    return true;
  }

  // ---- v12.4 slice-aware merge ------------------------------------------
  const vo = [];
  const seenVo = new Set();
  for (const { ca } of cas) {
    for (const tr of (ca.audio && ca.audio.vo) || []) {
      if (!tr || !tr.src) continue;
      const key = String(tr.src) + '@' + (Number(tr.start) || 0);
      if (seenVo.has(key)) continue;
      seenVo.add(key);
      vo.push(resolveRel(Object.assign({}, tr)));
    }
  }
  vo.sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));

  const words = [];
  const seenW = new Set();
  for (const { ca } of cas) {
    for (const w of ca.words || []) {
      if (!w || typeof w.word !== 'string') continue;
      const key = w.word + '@' + Number(w.start).toFixed(2);
      if (seenW.has(key)) continue;
      seenW.add(key);
      words.push(w);
    }
  }
  words.sort((a, b) => Number(a.start) - Number(b.start));

  const speech = {
    engine: (ca0.__speech && ca0.__speech.engine) || 'slice-merge',
    language: (ca0.__speech && ca0.__speech.language) || 'en',
    wordCount: words.length,
    speechSegments: [],
    silences: []
  };
  for (const { ca } of cas) {
    const s = ca.__speech || {};
    (s.speechSegments || []).forEach((x) => speech.speechSegments.push(x));
    (s.silences || []).forEach((x) => speech.silences.push(x));
  }
  speech.speechSegments.sort((a, b) => a.start - b.start);
  speech.silences.sort((a, b) => a.start - b.start);
  let voEnd = 0;
  for (const tr of vo) {
    const st = Number(tr.start) || 0;
    const d = Number(tr.__duration) || 0; // compose re-probes real durations at mix time
    if (st + d > voEnd) voEnd = st + d;
  }
  if (words.length) voEnd = Math.max(voEnd, Number(words[words.length - 1].end) || 0);
  speech.voEnd = Number(voEnd.toFixed(3));

  job.audio = Object.assign({}, ca0.audio || {}, { vo });
  ['bgm', 'sfx'].forEach((kind) => {
    ((job.audio || {})[kind] || []).forEach(resolveRel);
  });
  if (words.length) job.words = words;
  if (ca0.captionsStyle) job.captionsStyle = ca0.captionsStyle;
  const outSpecAspect = String((job.output && job.output.aspect) || '');
  const isPortrait = ['9:16', '4:5', '3:4'].includes(outSpecAspect) ||
    (Number(job.output && job.output.height) > 0 && Number(job.output && job.output.width) > 0 && Number(job.output.height) > Number(job.output.width));
  // Regenerate captions once from the merged words. If the AUTHOR supplied
  // captions (not speech-generated), keep them — chunk 0 carries them.
  const authorCaptions = (ca0.captions || []).length && !(ca0.__speech && ca0.__speech.wordCount);
  if (words.length && !authorCaptions) {
    job.captions = groupWordsToCaptions(words, Number((job.speech && job.speech.wordsPerCaption)) || (isPortrait ? 3 : 4));
    speech.captionCount = job.captions.length;
  } else if (ca0.captions) {
    job.captions = ca0.captions;
    speech.captionCount = job.captions.length;
  }
  if (ca0.__farm) job.__farm = ca0.__farm;
  job.__speech = speech;

  log('slice-aware chunk-audio merge: ' + cas.length + ' chunk(s) -> ' + vo.length + ' VO segment(s), ' +
    words.length + ' word(s), ' + (job.captions || []).length + ' caption(s), voEnd ' + voEnd.toFixed(1) + 's');
  return true;
}

async function resolveFallbackAudio(job, jobDir, mediaDir, log) {
  fs.mkdirSync(mediaDir, { recursive: true });
  extractTimelineAudioTracks(job);
  if (job.audio) {
    await expandJobSynth(job, mediaDir, log);
  }
  if (job.speech || (job.audio && (job.audio.vo || []).length)) {
    await runSpeechPipeline({ job, tmpDir: mediaDir, jobDir, log });
  }
  const dur = Number(job.duration) || 0;
  if (dur > 0) resolveTimelineAnchors(job, dur, log);
}

async function main() {
  const args = parseArgs(process.argv);
  const jobFile = path.resolve(args.job);
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  job.__file = jobFile;
  const jobDir = path.dirname(jobFile);
  const outDir = path.resolve(args.out || path.join('out', job.id + '-stitched'));
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, 'render.log');
  const lines = [];
  const log = (m) => {
    const line = '[' + new Date().toISOString().slice(11, 19) + '] ' + m;
    lines.push(line);
    console.log('[rk-stitch] ' + m);
    try { fs.writeFileSync(logFile, lines.join('\n') + '\n'); } catch (e) {}
  };

  const upload = (process.env.RK_PROGRESS_REPO && process.env.GITHUB_TOKEN)
    ? { repo: process.env.RK_PROGRESS_REPO, runId: process.env.RK_RUN_ID || null, token: process.env.GITHUB_TOKEN }
    : null;
  const prog = createProgress({ jobId: job.id, outDir, upload: upload && process.env.RK_PROGRESS !== '0' ? upload : null, log });

  const t0 = Date.now();
  try {
    const spec = outputSpec(job);
    const chunksDir = path.resolve(args.chunks || path.join(outDir, '..', job.id));

    // ---- collect chunk segments in order --------------------------------
    const chunks = [];
    const chunkDirs = fs.existsSync(chunksDir)
      ? fs.readdirSync(chunksDir)
        .filter((d) => /^chunk-?/i.test(d) || /^renderkit-.+chunk/i.test(d))
        .map((d) => path.join(chunksDir, d))
      : [];
    const scanDir = (dir) => {
      if (!fs.existsSync(dir)) return null;
      let meta = path.join(dir, 'chunk.json');
      let baseDir = dir;
      // Handle accidental nested chunk-N/chunk-N directory structure safely
      if (!fs.existsSync(meta)) {
        const sub = path.join(dir, path.basename(dir));
        if (fs.existsSync(path.join(sub, 'chunk.json'))) {
          baseDir = sub;
          meta = path.join(sub, 'chunk.json');
        } else {
          return null;
        }
      }
      const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
      const seg = path.join(baseDir, m.seg || 'seg-0.mp4');
      if (!fs.existsSync(seg)) return null;
      const pageAudio = path.join(baseDir, 'page-audio.wav');
      return { dir: baseDir, meta: m, seg, pageAudio: fs.existsSync(pageAudio) ? pageAudio : null };
    };
    for (const d of chunkDirs) {
      const c = scanDir(d);
      if (c) chunks.push(c);
    }
    if (!chunks.length && args.segs) {
      for (const s of args.segs) {
        if (fs.existsSync(s)) chunks.push({ dir: path.dirname(path.resolve(s)), meta: { chunk: chunks.length }, seg: path.resolve(s), pageAudio: null });
      }
    }
    chunks.sort((a, b) => (a.meta.chunk || 0) - (b.meta.chunk || 0));
    if (chunks.length < 2) throw new Error('stitch needs >= 2 chunk segments (found ' + chunks.length + ')');

    const meta0 = chunks[0].meta;
    const fps = meta0.fps || spec.fps;
    const W = meta0.width || spec.width;
    const H = meta0.height || spec.height;
    // v11 (M25): chunks store their REAL capture spec (supersample: 2 captures at
    // 2x). v10 forced captureWidth=W, so supersampled chunk jobs exported at 2x
    // the requested resolution (4x bitrate) and the Lanczos downscale never ran.
    const capW = (meta0.spec && Number(meta0.spec.captureWidth)) || W;
    const capH = (meta0.spec && Number(meta0.spec.captureHeight)) || H;
    const hydrated = hydrateChunkAudio(job, chunks, path.join(outDir, '.media'), log);
    let dur = isAutoDuration(job.duration) ? (Number(meta0.duration) || 0) : parseDuration(job.duration);
    if (!dur || !Number.isFinite(dur)) dur = Number(meta0.duration) || chunks.reduce((s, c) => s + (Number(c.meta.duration) || 0), 0) || 10;
    job.duration = dur;

    log('RenderKit v11 STITCH — job ' + job.id + ' (' + fmtDuration(dur) + ', ' + chunks.length + ' chunks)');
    if (!hydrated) {
      await resolveFallbackAudio(job, jobDir, path.join(outDir, '.media'), log);
    } else if (job.audio || job.timeline) {
      // v13 (B4/T3): hydrated chunk-audio may still carry SYMBOLIC synth names
      // (hand-edited jobs, legacy layouts) — resolve them here instead of dying
      // at compose time with "asset not found: bgm:dark".
      const symbolic = [];
      const a2 = job.audio || {};
      ['vo', 'bgm', 'sfx'].forEach((k) => (a2[k] || []).forEach((t) => { if (t && typeof t.src === 'string' && /^(sfx|synth|bgm|tts|kokoro):/i.test(t.src.trim())) symbolic.push(t.src); }));
      ((job.timeline || {}).tracks || []).forEach((t) => { if (t && (t.type === 'audio' || t.type === 'bgm' || t.type === 'vo') && typeof t.src === 'string' && /^(sfx|synth|bgm|tts|kokoro):/i.test(String(t.src).trim())) symbolic.push(t.src); });
      if (symbolic.length) {
        log('stitch: resolving ' + symbolic.length + ' symbolic audio src(s) left over in chunk-audio (' + [...new Set(symbolic)].slice(0, 4).join(', ') + ')');
        await expandJobSynth(job, path.join(outDir, '.media'), log);
      }
    }
    if (chunks.some((c) => c.pageAudio)) {
      job.__pageAudio = chunks.find((c) => c.pageAudio).pageAudio;
      log('page audio from chunk worker armed');
    }

    // ---- stitch: concat + full compose + QA + publish --------------------
    await prog.report('compose', { percent: 88, note: 'stitching ' + chunks.length + ' chunks + audio mastering' });
    const outPath = path.join(outDir, job.id + '.' + (spec.format || 'mp4'));
    await compose({
      job, framesDir: outDir, outPath,
      W, H, dur, fps, log,
      workers: chunks.length,
      capture: { segments: chunks.map((c) => c.seg), spec: Object.assign({}, spec, { captureWidth: capW, captureHeight: capH }) }
    });
    log('stitched -> ' + outPath + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');

    // ---- v12.5: fit the deliverable under the GitHub release cap -----------
    // CRF-10 capture is near-lossless: 100 min of 1080p lands at ~5 GB, over
    // the 1.5 GB release limit, so publish skipped the video and the agent got
    // the poster. Re-encode a delivery copy at a bitrate that fits.
    // v12.6: render.js now CAPTURES at that delivery bitrate upfront for jobs
    // whose CRF-10 master would exceed the cap (chunk.json capBitrateKbps) —
    // the concat below already fits and this whole re-encode pass is skipped.
    const RELEASE_CAP = 1.45 * 1024 * 1024 * 1024;
    if (meta0.capBitrateKbps) {
      log('size cap: chunks were captured at ' + meta0.capBitrateKbps + ' kbps (release-cap aware) — concat should fit, re-encode pass skipped');
    }
    let outBytes = fs.statSync(outPath).size;
    if (outBytes > RELEASE_CAP && (spec.format || 'mp4') !== 'gif') {
      const audioKbps = 192;
      const targetKbps = Math.max(400, Math.floor((RELEASE_CAP * 8 / Math.max(dur, 1)) / 1000 * 0.90) - audioKbps);
      const preset = dur > 1800 ? 'ultrafast' : 'veryfast';
      log('size cap: ' + (outBytes / 1073741824).toFixed(2) + ' GB > 1.45 GB — re-encoding delivery copy at ' +
          targetKbps + ' kbps (' + preset + ')');
      await prog.report('compose', { percent: 90, note: 're-encoding to fit the 1.5 GB release cap (' + targetKbps + ' kbps)' });
      const fitPath = path.join(outDir, job.id + '.fit.' + (spec.format || 'mp4'));
      const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', outPath,
        '-c:v', 'libx264', '-preset', preset,
        '-b:v', targetKbps + 'k', '-maxrate', Math.floor(targetKbps * 1.25) + 'k', '-bufsize', Math.floor(targetKbps * 2) + 'k',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', audioKbps + 'k', '-movflags', '+faststart', fitPath],
        { stdio: 'inherit', timeout: 55 * 60 * 1000 });
      if (r.status === 0 && fs.existsSync(fitPath) && fs.statSync(fitPath).size > 0) {
        fs.renameSync(fitPath, outPath);
        outBytes = fs.statSync(outPath).size;
        log('size cap: delivery copy ' + (outBytes / 1048576).toFixed(1) + ' MB');
      } else {
        log('size cap: WARNING re-encode failed — publish will skip the oversized video');
      }
    }

    // ---- QA gate --------------------------------------------------------
    let qa = null;
    if ((job.output || {}).qa !== false) {
      await prog.report('qa', { percent: 91, note: 'QA gate on stitched video' });
      qa = runQa({ video: outPath, dur, fps, outDir, log });
      log('qa gate: ' + (qa.ok ? 'PASS' : 'FAIL'));
      if (!qa.ok && (job.output || {}).qaAllowFail !== true) {
        throw new Error('QA gate blocked stitched publish: ' + ((qa.reasons && qa.reasons.length) ? qa.reasons.join('; ') : 'checks failed'));
      }
    }

    // ---- poster + thumbnails ---------------------------------------------
    const poster = path.join(outDir, job.id + '-poster.jpg');
    try { spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', outPath, '-frames:v', '1', '-q:v', '3', poster], { timeout: 60000 }); } catch (e) {}
    let thumbs = [];
    if (job.output && job.output.thumbnails) {
      await prog.report('thumbs', { percent: 94, note: 'generating thumbnails' });
      thumbs = generateThumbnails({ video: outPath, duration: dur, outDir, spec, cfg: Object.assign({ title: job.notes || job.id }, job.output.thumbnails === true ? {} : job.output.thumbnails), log });
    }

    // ---- publish ---------------------------------------------------------
    let release = null;
    if (process.env.RK_PUBLISH_REPO && process.env.GITHUB_TOKEN && job.publish !== false) {
      await prog.report('publish', { percent: 97, note: 'publishing stitched release' });
      try {
        release = await publishJob({ job, outDir, result: { seconds: ((Date.now() - t0) / 1000).toFixed(1), durationSec: Number(job.duration) || 0 }, log, qa });
      } catch (e) {
        log('publish failed: ' + e.message);
      }
    }
    const size = fs.statSync(outPath).size;
    const stitchSec = Number(((Date.now() - t0) / 1000).toFixed(1));
    // v13 (B5): THIS process only ever measures the STITCH phase — the honest
    // claim→release wall clock lives in progress.claimedAt (plan.js). Use it
    // for renderSec whenever we can see it, and label the phase seconds for
    // what they are (the 2.4-min run that reported "117s render" was this
    // number posing as the whole render).
    const claimAtMs = prog.claimedAt ? Date.parse(prog.claimedAt()) : 0;
    const wallSec = claimAtMs > 0 ? Math.max(1, Math.round((Date.now() - claimAtMs) / 1000)) : null;
    fs.writeFileSync(path.join(outDir, job.id + '.manifest.json'), JSON.stringify({
      id: job.id,
      createdAt: new Date().toISOString(),
      engine: 'RenderKit v11 (chunked stitch)',
      chunks: chunks.length,
      qa: qa || undefined,
      output: {
        file: path.basename(outPath), bytes: size,
        durationSeconds: dur, fps, width: W, height: H,
        format: spec.format,
        thumbnails: thumbs.map((t) => path.basename(t.file))
      },
      render: {
        seconds: stitchSec, // DEPRECATED alias of stitchSec (kept for old readers)
        stitchSec, // the stitch phase ONLY (concat + compose + QA + publish tail)
        renderSec: wallSec || undefined, // claim→release wall clock (the honest number)
        chunks: chunks.length,
        realtimeX: Number(job.duration) > 0 ? Number((Number(job.duration) / (wallSec || stitchSec)).toFixed(2)) : undefined
      },
      jobTitle: job.notes || job.id
    }, null, 2));
    log('DONE ' + job.id + ' — ' + (size / 1048576).toFixed(2) + ' MB, ' + chunks.length + ' chunks stitched' +
        ', stitch phase ' + stitchSec + 's' + (wallSec ? ', claim→release renderSec ' + wallSec + 's' : '') + (release ? ', published' : ''));
    await prog.report('done', {
      percent: 100,
      note: (release && release.tooLarge)
        ? 'stitched OK — video exceeded the 1.5 GB release cap and was NOT published (configure R2)'
        : 'stitched OK',
      seconds: stitchSec, // phase seconds (stitch); renderSec below is the wall clock
      renderSec: wallSec || undefined, // v13 (B5): claim→release when the claim line is visible
      phaseSec: stitchSec,
      download: release ? (release.download || release.downloads[0]) : undefined
    });
  } catch (e) {
    log('FAILED: ' + ((e && e.message) || e));
    await prog.report('failed', { percent: 100, note: String((e && e.message) || e).slice(0, 300) }).catch(() => {});
    throw e;
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[rk-stitch] fatal: ' + ((e && e.message) || e));
    process.exit(1);
  });
}

module.exports = { hydrateChunkAudio, resolveFallbackAudio };
