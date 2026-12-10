'use strict';

/**
 * qa.js — RenderKit v5 automated visual/audio quality gate.
 *
 * Runs BEFORE a job is marked done:
 *   - frozen/duplicate frame % (low-res frame hashes)
 *   - black-frame % (mean luma)
 *   - audio clipping peak + loudness sanity
 *   - duration match (output vs expected)
 *   - contact-sheet.jpg — a 4x3 grid of frames so one glance verifies an
 *     entire 60 s video
 *
 * Everything is best-effort: failures WARN (or FAIL when hard limits are
 * crossed) but never crash the render — results land in the manifest, the
 * Release body and the done/<id>.json payload.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function ffjson(args) {
  const r = spawnSync('ffprobe', args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch (e) { return null; }
}

/** 160x90-ish luma rows -> per-frame mean + coarse 8x4 signature hash. */
function frameSignatures(video, maxFrames) {
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', video,
    '-vf', 'scale=64:36,format=gray',
    '-f', 'rawvideo', '-'
  ], { maxBuffer: 256 * 1024 * 1024, timeout: 120000 });
  if (r.error || r.status !== 0 || !r.stdout) return null;
  const buf = r.stdout;
  const FW = 64, FH = 36, FSZ = FW * FH;
  const n = Math.floor(buf.length / FSZ);
  if (!n) return null;
  const sampled = Math.min(n, maxFrames || 4000);
  const step = n / sampled;
  const frames = [];
  for (let k = 0; k < sampled; k++) {
    const i = Math.floor(k * step);
    let mean = 0;
    const mini = new Array(144).fill(0); // 16x9 mini-grid (4x4 px blocks)
    for (let y = 0; y < FH; y++) {
      for (let x = 0; x < FW; x++) {
        const v = buf[i * FSZ + y * FW + x];
        mean += v;
        mini[((y / 4) | 0) * 16 + ((x / 4) | 0)] += v;
      }
    }
    mean /= FSZ;
    for (let c = 0; c < 144; c++) mini[c] /= 16;
    frames.push({ mean, mini, t: i });
  }
  return frames;
}

function audioStats(video) {
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', video, '-vn', '-ac', '2', '-ar', '44100',
    '-filter:a', 'astats=metadata=0:reset=0', '-f', 'null', '-'
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  const err = String(r.stderr || '');
  const peak = /Peak level dB:\s*(-?[\d.]+)/i.exec(err);
  const rms = /RMS level dB:\s*(-?[\d.]+)/i.exec(err);
  const clip = /Clipped samples:\s*(\d+)/i.exec(err);
  return {
    peakDb: peak ? Number(peak[1]) : null,
    rmsDb: rms ? Number(rms[1]) : null,
    clipped: clip ? Number(clip[1]) : null
  };
}

function makeContactSheet(video, outPath, cols, rows) {
  const total = cols * rows;
  const info = ffjson(['-v', 'error', '-print_format', 'json', '-show_format', video]);
  const dur = Number(info && info.format && info.format.duration) || 0;
  const every = dur > 0 ? Math.max(0.05, dur / total) : 0.5;
  try {
    spawnSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', video,
      '-vf', 'select=not(mod(n\\,1)),scale=480:-1,tile=' + cols + 'x' + rows,
      '-frames:v', '1', '-q:v', '4', outPath
    ], { timeout: 120000 });
    if (!fs.existsSync(outPath)) {
      // fallback: sample every Nth frame explicitly
      spawnSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', video,
        '-vf', 'fps=' + (total / Math.max(0.1, dur)).toFixed(4) + ',scale=480:-1,tile=' + cols + 'x' + rows,
        '-frames:v', '1', '-q:v', '4', outPath
      ], { timeout: 120000 });
    }
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 3000;
  } catch (e) { return false; }
}

/**
 * runQa({ video, dur, fps, outDir, log, hard }) -> { ok, checks, contactSheet }
 * hard limits (defaults): frozen>75% | black>50% | missing duration match
 * (v6: 60->75 — slow cinematic kinetic-type content legitimately reads
 * "static" on the 12x12 signature grid over 0.1s windows; a genuinely broken
 * frozen render reads ~100%, which this still catches with margin.)
 */
function runQa({ video, dur, fps, outDir, log, hard }) {
  hard = Object.assign({ frozenPct: 75, blackPct: 50, maxDurDrift: 0.6 }, hard || {});
  const checks = {};
  let ok = true;
  try {
    const info = ffjson(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', video]);
    const fmt = (info && info.format) || {};
    const stream = ((info && info.streams) || []).find((s) => s.codec_type === 'video') || {};
    const outDur = Number(fmt.duration) || 0;
    checks.durationSeconds = Number(outDur.toFixed(2));
    checks.expectedSeconds = Number(Number(dur).toFixed(2));
    checks.durationDrift = Number(Math.abs(outDur - dur).toFixed(2));
    checks.sizeBytes = fs.statSync(video).size;
    checks.codec = stream.codec_name || null;
    checks.width = stream.width || null;
    checks.height = stream.height || null;
    if (outDur > 0 && checks.durationDrift > hard.maxDurDrift) {
      ok = false;
      log('qa: FAIL duration drift ' + checks.durationDrift + 's (expected ' + dur.toFixed(2) + 's, got ' + outDur.toFixed(2) + 's)');
    } else if (outDur > 0) {
      log('qa: duration match ' + outDur.toFixed(2) + 's vs expected ' + dur.toFixed(2) + 's (drift ' + checks.durationDrift + 's)');
    }

    // frame analysis
    const frames = frameSignatures(video, 4000);
    if (frames && frames.length > 4) {
      let frozen = 0, black = 0, compared = 0;
      // v5.1: 16x9 mini-grid MAD between frames 3 samples apart (~0.1 s) —
      // consecutive-frame band means flagged slow cinematic scenes as frozen.
      const stride = 3;
      for (let i = 0; i + stride < frames.length; i++) {
        const a = frames[i].mini, b = frames[i + stride].mini;
        let dsum = 0;
        for (let c = 0; c < 144; c++) dsum += Math.abs(a[c] - b[c]);
        if (dsum / 144 < 0.35) frozen++;
        compared++;
      }
      for (const f of frames) if (f.mean < 6) black++;
      checks.frozenPct = Number((frozen / Math.max(1, compared) * 100).toFixed(1));
      checks.blackPct = Number((black / frames.length * 100).toFixed(1));
      if (checks.frozenPct > hard.frozenPct) {
        ok = false;
        log('qa: FAIL frozen-frame ' + checks.frozenPct + '% > ' + hard.frozenPct + '%');
      }
      if (checks.blackPct > hard.blackPct) {
        ok = false;
        log('qa: FAIL black-frame ' + checks.blackPct + '% > ' + hard.blackPct + '%');
      }
      log('qa: frames frozen=' + checks.frozenPct + '% black=' + checks.blackPct + '% over ' + frames.length + ' sampled');
    }

    const audio = audioStats(video);
    if (audio.peakDb != null) {
      checks.audioPeakDb = audio.peakDb;
      checks.audioClipped = audio.clipped || 0;
      if (audio.peakDb > 0.1 || (audio.clipped || 0) > 0) {
        log('qa: WARN audio peak ' + audio.peakDb.toFixed(2) + ' dBFS, clipped samples ' + (audio.clipped || 0) + ' — consider loudnorm');
      } else {
        log('qa: audio peak ' + audio.peakDb.toFixed(2) + ' dBFS — clean');
      }
    }

    // contact sheet (4x3)
    const sheet = path.join(outDir, 'contact-sheet.jpg');
    if (makeContactSheet(video, sheet, 4, 3)) {
      checks.contactSheet = 'contact-sheet.jpg';
      log('qa: contact sheet -> ' + path.basename(sheet));
    }
  } catch (e) {
    log('qa: WARNING quality gate error (non-fatal): ' + e.message.slice(0, 160));
  }
  return { ok, checks };
}

module.exports = { runQa };
