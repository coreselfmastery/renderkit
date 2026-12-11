#!/usr/bin/env node
'use strict';

/**
 * stitch.js — RenderKit v5 chunked long-form stitcher.
 *
 *   node engine/stitch.js --job queue/<id>.json --chunks out/<id> --out out/<id>
 *
 * Downloads/collects the per-runner slice segments (seg-N.mp4 + chunk.json +
 * optional page-audio.wav), concats them losslessly, then runs the FULL v5
 * compose pipeline (audio mix + lookahead ducking + layer FX + loudnorm +
 * finishing + encode), the QA gate, thumbnails and the Release publish —
 * so a 30-minute video finishes in the time of one chunk instead of
 * timing out at 60 minutes.
 */

const fs = require('fs');
const path = require('path');
const { compose } = require('./src/compose');
const { outputSpec } = require('./src/render');
const { parseDuration, fmtDuration } = require('./src/util');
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

async function main() {
  const args = parseArgs(process.argv);
  const jobFile = path.resolve(args.job);
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  job.__file = jobFile;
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

  const t0 = Date.now();
  const dur = parseDuration(job.duration);
  const spec = outputSpec(job);
  const chunksDir = path.resolve(args.chunks || path.join(outDir, '..', job.id));
  log('RenderKit v10 STITCH — job ' + job.id + ' (' + fmtDuration(dur) + ')');

  // ---- collect chunk segments in order --------------------------------
  const chunks = [];
  const chunkDirs = fs.existsSync(chunksDir)
    ? fs.readdirSync(chunksDir)
      .filter((d) => /^chunk-?/i.test(d) || /^renderkit-.+chunk/i.test(d))
      .map((d) => path.join(chunksDir, d))
    : [];
  const scanDir = (dir) => {
    if (!fs.existsSync(dir)) return null;
    const meta = path.join(dir, 'chunk.json');
    if (!fs.existsSync(meta)) return null;
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
    const seg = path.join(dir, m.seg || 'seg-0.mp4');
    if (!fs.existsSync(seg)) return null;
    const pageAudio = path.join(dir, 'page-audio.wav');
    return { meta: m, seg, pageAudio: fs.existsSync(pageAudio) ? pageAudio : null };
  };
  // chunks land in out/<id>/chunk-<i> (workflow moves them there)
  for (const d of chunkDirs) {
    const c = scanDir(d);
    if (c) chunks.push(c);
  }
  // explicit --segs order (workflow fallback)
  if (!chunks.length && args.segs) {
    for (const s of args.segs) {
      if (fs.existsSync(s)) chunks.push({ meta: { chunk: chunks.length }, seg: path.resolve(s), pageAudio: null });
    }
  }
  chunks.sort((a, b) => (a.meta.chunk || 0) - (b.meta.chunk || 0));
  if (chunks.length < 2) throw new Error('stitch needs >= 2 chunk segments (found ' + chunks.length + ')');
  log('chunks: ' + chunks.length + ' segments: ' + chunks.map((c) => path.basename(c.seg)).join(' '));

  const meta0 = chunks[0].meta;
  const fps = meta0.fps || spec.fps;
  const W = meta0.width || spec.width;
  const H = meta0.height || spec.height;
  if (chunks.some((c) => c.pageAudio)) {
    job.__pageAudio = chunks.find((c) => c.pageAudio).pageAudio;
    log('page audio from chunk worker armed');
  }

  // ---- stitch: concat + full compose + QA + publish --------------------
  const outPath = path.join(outDir, job.id + '.' + (spec.format || 'mp4'));
  const res = await compose({
    job, framesDir: outDir, outPath,
    W, H, dur, fps, log,
    workers: chunks.length,
    capture: { segments: chunks.map((c) => c.seg), spec: Object.assign({}, spec, { captureWidth: W, captureHeight: H }) }
  });
  log('stitched -> ' + outPath + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');

  // ---- QA gate --------------------------------------------------------
  let qa = null;
  if ((job.output || {}).qa !== false) {
    qa = runQa({ video: outPath, dur, fps, outDir, log });
    log('qa gate: ' + (qa.ok ? 'PASS' : 'FAIL'));
  }

  // ---- poster + thumbnails ---------------------------------------------
  const { spawnSync } = require('child_process');
  const poster = path.join(outDir, job.id + '-poster.jpg');
  try { spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', outPath, '-frames:v', '1', '-q:v', '3', poster], { timeout: 60000 }); } catch (e) {}
  const thumbs = (job.output && job.output.thumbnails)
    ? generateThumbnails({ video: outPath, duration: dur, outDir, spec, cfg: Object.assign({ title: job.notes || job.id }, job.output.thumbnails === true ? {} : job.output.thumbnails), log })
    : [];

  // ---- publish ---------------------------------------------------------
  let release = null;
  if (process.env.RK_PUBLISH_REPO && process.env.GITHUB_TOKEN && job.publish !== false) {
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
    engine: 'RenderKit v10 (chunked stitch)',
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
}

main().catch((e) => {
  console.error('[rk-stitch] fatal: ' + ((e && e.message) || e));
  process.exit(1);
});
