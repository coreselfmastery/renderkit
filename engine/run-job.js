#!/usr/bin/env node
'use strict';

/**
 * RenderKit engine CLI — one job in, one finished video out.
 *
 *   node run-job.js --job <path-or-url> [--out DIR] [--frames DIR] [--keep-frames]
 *
 * Stages: load job -> validate -> media preprocessing (removeBg / ImageMagick
 * edits / watermark prep) -> parallel frame capture (N Chromium workers, one
 * per CPU core by default) -> compose with FFmpeg (audio mix + VO ducking +
 * layer overlays + encode) -> write manifest/result -> exit 0 on success.
 */

const fs = require('fs');
const path = require('path');
const { captureFrames, outputSpec } = require('./src/render');
const { compose } = require('./src/compose');
const { preprocessJobMedia, applyMediaReplacements } = require('./src/media');
const { parseDuration, fmtDuration, engineInfo, MIN_DURATION, MAX_DURATION } = require('./src/util');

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
    const res = await fetch(src, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('job URL fetch failed: HTTP ' + res.status);
    return { job: await res.json(), file: null };
  }
  const p = path.resolve(src);
  if (!fs.existsSync(p)) throw new Error('job file not found: ' + p);
  return { job: JSON.parse(fs.readFileSync(p, 'utf8')), file: p };
}

function validate(job) {
  const errors = [];
  const need = (cond, msg) => { if (!cond) errors.push(msg); };
  need(job && typeof job === 'object', 'job must be a JSON object');
  if (job && typeof job === 'object') {
    need(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(job.id || '')), 'id: required, pattern ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
    const o = job.output || {};
    need(['16:9', '9:16', '1:1'].includes(o.aspect), 'output.aspect: one of 16:9 | 9:16 | 1:1');
    need(['1080p', '4k'].includes(o.resolution), 'output.resolution: 1080p | 4k');
    need([24, 30, 60].includes(Number(o.fps)), 'output.fps: 24 | 30 | 60');
    need(['mp4', 'webm', 'gif', undefined].includes(o.format), 'output.format: mp4 | webm | gif');
    let d = null;
    try { d = parseDuration(job.duration); } catch (e) { errors.push('duration: ' + e.message + ' (accepts seconds, "mm:ss", "1m30s", "1.5m", "2m 30s"…)'); }
    if (d != null) need(d >= MIN_DURATION && d <= MAX_DURATION, 'duration: ' + MIN_DURATION + '..' + MAX_DURATION + ' seconds (i.e. up to 1 hour; minutes are fine: "2:30" = 2m 30s)');
    need(!!(job.html && String(job.html).trim()) || !!job.htmlUrl, 'html (inline document) or htmlUrl is required');
    if (job.engine && job.engine.workers != null) {
      need(Number.isInteger(Number(job.engine.workers)) && Number(job.engine.workers) >= 1 && Number(job.engine.workers) <= 8, 'engine.workers: integer 1..8');
    }
    if (job.audio && job.audio.autoSfx && job.audio.autoSfx.src) {
      need(['word', 'caption', undefined].includes(job.audio.autoSfx.per), 'audio.autoSfx.per: word | caption');
    }
  }
  if (errors.length) throw new Error('invalid job:\n  - ' + errors.join('\n  - '));
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('usage: node run-job.js --job <path|url> [--out DIR] [--frames DIR] [--keep-frames]');
    return;
  }

  const { job, file } = await loadJob(args.job);
  job.__file = file;
  validate(job);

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
  try {
    const info = engineInfo();
    const dur = parseDuration(job.duration);
    const spec = outputSpec(job);
    log('RenderKit v2 — job ' + id + ' (' + spec.format + ', ' + fmtDuration(dur) + ')');
    log('hardware: ' + info.cores + ' cores (' + info.model + ') · ' + info.memGB + ' GB RAM · ' + process.platform + ' ' + info.arch);

    // ---- stage: media preprocessing (removeBg / ImageMagick / watermark prep)
    const jobDir = path.dirname(job.__file || '.');
    const replacements = await preprocessJobMedia({ job, tmpDir: path.join(outDir, '.media'), jobDir, log });
    applyMediaReplacements(job, replacements);

    // ---- stage: parallel frame capture
    log('stage 1/3: capturing frames (parallel workers)');
    const framesDir = args.frames
      ? path.resolve(args.frames)
      : path.join(outDir, '.frames');

    const cap = await captureFrames({ job, framesDir, log });

    // ---- stage: compose
    log('stage 2/3: composing audio + layers + encode');
    const ext = spec.format === 'mp4' ? 'mp4' : spec.format;
    const outPath = path.join(outDir, id + '.' + ext);
    await compose({
      job, framesDir, outPath,
      W: spec.width, H: spec.height,
      dur: cap.duration, fps: cap.fps, log, workers: cap.workers
    });

    // ---- stage: manifest
    log('stage 3/3: manifest');
    const poster = path.join(outDir, id + '-poster.jpg');
    const firstFrame = path.join(framesDir, 'f000000.jpg');
    if (fs.existsSync(firstFrame)) fs.copyFileSync(firstFrame, poster);
    const size = fs.statSync(outPath).size;
    const audioCount = (job.audio && ((job.audio.vo || []).length + (job.audio.bgm || []).length + (job.audio.sfx || []).length)) || 0;
    const autoSfxCount = replacements ? 0 : 0;
    fs.writeFileSync(path.join(outDir, id + '.manifest.json'), JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      engine: 'RenderKit v2',
      output: {
        file: id + '.' + ext,
        bytes: size,
        durationSeconds: cap.duration,
        durationDisplay: fmtDuration(cap.duration),
        fps: cap.fps,
        width: spec.width,
        height: spec.height,
        aspect: spec.aspect,
        resolution: spec.resolution,
        format: spec.format,
        video: spec.format === 'webm' ? 'VP9 (row-mt, crf ' + (job.output.crf || 32) + ')'
          : spec.format === 'gif' ? 'animated GIF (palette)'
          : 'H.264 / yuv420p / CRF ' + (job.output.crf || 18) + ' / faststart',
        audio: audioCount ? (spec.format === 'gif' ? 'none (gif)'
          : spec.format === 'webm' ? 'Opus 160k stereo' + (audioCount && (job.audio.vo || []).length && (job.audio.bgm || []).length ? ' + VO ducking' : '')
          : 'AAC 192k stereo' + (audioCount && (job.audio.vo || []).length && (job.audio.bgm || []).length ? ' + VO ducking' : '')) : 'none'
      },
      render: {
        seconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
        workers: cap.workers,
        cores: info.cores,
        mediaEdits: (replacements && replacements.applied) || []
      },
      jobTitle: job.notes || job.id
    }, null, 2));

    result = { id, status: 'ok', file: id + '.' + ext, poster: path.basename(poster), bytes: size, durationSeconds: cap.duration, frames: cap.total, workers: cap.workers, format: spec.format };
    log('DONE ' + id + ' — ' + (size / 1048576).toFixed(2) + ' MB, ' + cap.total + ' frames, ' + ((Date.now() - t0) / 1000).toFixed(1) + 's total (' + cap.workers + ' capture worker(s))');
  } catch (e) {
    result = { id, status: 'error', error: String((e && e.message) || e) };
    log('FAILED: ' + result.error);
  } finally {
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2));
  }

  if (result.status !== 'ok') {
    console.error(JSON.stringify(result));
    process.exit(1);
  }
  console.log(JSON.stringify(result));
}

main().catch((e) => {
  console.error('[rk] fatal: ' + ((e && e.message) || e));
  process.exit(1);
});
