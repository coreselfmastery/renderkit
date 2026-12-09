#!/usr/bin/env node
'use strict';

/**
 * RenderKit engine CLI — one job in, one finished video out.
 *
 *   node run-job.js --job <path-or-url> [--out DIR] [--frames DIR] [--keep-frames]
 *
 * Stages: load job -> validate -> capture frames (Playwright/Chromium, virtual
 * time) -> compose with FFmpeg (audio mix + layer overlays + H.264 encode)
 * -> write manifest/result -> exit 0 on success, 1 on failure.
 */

const fs = require('fs');
const path = require('path');
const { captureFrames, outputSpec } = require('./src/render');
const { compose } = require('./src/compose');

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
    const d = Number(job.duration);
    need(isFinite(d) && d >= 0.5 && d <= 600, 'duration: 0.5..600 seconds');
    need(!!(job.html && String(job.html).trim()) || !!job.htmlUrl, 'html (inline document) or htmlUrl is required');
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
    log('RenderKit v1 — job ' + id);
    const spec = outputSpec(job);
    const framesDir = args.frames
      ? path.resolve(args.frames)
      : path.join(outDir, '.frames');

    log('stage 1/3: capturing frames');
    const cap = await captureFrames({ job, framesDir, log });

    log('stage 2/3: composing audio + layers + encode');
    const outPath = path.join(outDir, id + '.mp4');
    await compose({
      job, framesDir, outPath,
      W: spec.width, H: spec.height,
      dur: cap.duration, fps: cap.fps, log
    });

    log('stage 3/3: manifest');
    const poster = path.join(outDir, id + '-poster.jpg');
    const firstFrame = path.join(framesDir, 'f000000.jpg');
    if (fs.existsSync(firstFrame)) fs.copyFileSync(firstFrame, poster);
    const size = fs.statSync(outPath).size;
    fs.writeFileSync(path.join(outDir, id + '.manifest.json'), JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      output: {
        file: id + '.mp4',
        bytes: size,
        durationSeconds: cap.duration,
        fps: cap.fps,
        width: spec.width,
        height: spec.height,
        aspect: spec.aspect,
        resolution: spec.resolution,
        video: 'H.264 / yuv420p / CRF 18 / faststart',
        audio: (job.audio && ((job.audio.vo || []).length + (job.audio.bgm || []).length + (job.audio.sfx || []).length)) ? 'AAC 192k stereo' : 'none'
      },
      renderSeconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
      jobTitle: job.notes || job.id
    }, null, 2));

    result = { id, status: 'ok', file: id + '.mp4', poster: path.basename(poster), bytes: size, durationSeconds: cap.duration, frames: cap.total };
    log('DONE ' + id + ' — ' + (size / 1048576).toFixed(2) + ' MB, ' + cap.total + ' frames, ' + ((Date.now() - t0) / 1000).toFixed(1) + 's total');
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
