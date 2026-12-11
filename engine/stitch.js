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
const { runSpeechPipeline } = require('./src/speech');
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

function hydrateChunkAudio(job, chunks, tmpDir, log) {
  const c0 = chunks[0];
  if (c0 && c0.dir) {
    const caPath = path.join(c0.dir, 'chunk-audio.json');
    if (fs.existsSync(caPath)) {
      const ca = JSON.parse(fs.readFileSync(caPath, 'utf8'));
      if (ca.duration && Number.isFinite(Number(ca.duration))) job.duration = Number(ca.duration);
      if (ca.words) job.words = ca.words;
      if (ca.captions) job.captions = ca.captions;
      if (ca.captionsStyle) job.captionsStyle = ca.captionsStyle;
      if (ca.__speech) job.__speech = ca.__speech;
      if (ca.__farm) job.__farm = ca.__farm;
      if (ca.audio) {
        job.audio = ca.audio;
        ['vo', 'bgm', 'sfx'].forEach((kind) => {
          (job.audio[kind] || []).forEach((tr) => {
            if (tr && typeof tr.src === 'string' && !path.isAbsolute(tr.src) && !/^https?:\/\//i.test(tr.src) && !/^[a-z]+:/i.test(tr.src)) {
              const cand = path.resolve(c0.dir, tr.src);
              if (fs.existsSync(cand)) tr.src = cand;
            }
          });
        });
      }
      log('chunk-audio.json hydrated from ' + path.basename(c0.dir));
      return true;
    }
  }
  return false;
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
        release = await publishJob({ job, outDir, result: { seconds: ((Date.now() - t0) / 1000).toFixed(1) }, log, qa });
      } catch (e) {
        log('publish failed: ' + e.message);
      }
    }
    const size = fs.statSync(outPath).size;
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
      render: { seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), chunks: chunks.length },
      jobTitle: job.notes || job.id
    }, null, 2));
    log('DONE ' + job.id + ' — ' + (size / 1048576).toFixed(2) + ' MB, ' + chunks.length + ' chunks stitched, ' +
        ((Date.now() - t0) / 1000).toFixed(1) + 's' + (release ? ', published' : ''));
    await prog.report('done', { percent: 100, note: 'stitched OK', seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), download: release ? release.downloads[0] : undefined });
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
