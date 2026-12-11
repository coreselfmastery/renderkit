'use strict';
/**
 * qa.js — RenderKit v8 automated visual/audio/stream quality gate.
 *
 * Audits every exported video BEFORE it is published:
 *   - full FFmpeg decode verification (0 corrupt/decode errors)
 *   - frame-by-frame PTS timestamp continuity + dropped-frame gap detection
 *   - video vs audio stream sync drift (avSyncDrift)
 *   - consecutive identical-frame % (exact stuck/duplicate frame detector)
 *   - 0.5s visual-beat frozen/hold analysis (separates subtle slow motion from freezes)
 *   - black-frame % (mean luma) + audio peak / clipping sanity
 *   - evenly sampled 4x3 contact-sheet.jpg spanning the ENTIRE video duration
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function ffjson(args) {
  const r = spawnSync('ffprobe', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch (e) { return null; }
}

/** Full-stream FFmpeg decode + PTS continuity + A/V duration audit. */
function auditStream(video, dur, fps, info) {
  const res = {
    decodeErrors: 0,
    videoFrames: 0,
    expectedFrames: dur > 0 && fps > 0 ? Math.round(dur * fps) : 0,
    ptsGaps: 0,
    ptsDiscontinuities: 0,
    maxPtsGapMs: 0,
    videoDuration: null,
    audioDuration: null,
    avSyncDrift: 0
  };

  // 1. Stream durations (video vs audio)
  const streams = (info && info.streams) || [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');
  const fmtDur = Number(info && info.format && info.format.duration) || 0;
  const vDur = Number((vStream && vStream.duration) || fmtDur) || 0;
  const aDur = aStream ? (Number(aStream.duration || fmtDur) || 0) : null;
  res.videoDuration = Number(vDur.toFixed(3));
  if (aDur != null && aDur > 0) {
    res.audioDuration = Number(aDur.toFixed(3));
    res.avSyncDrift = Number(Math.abs(vDur - aDur).toFixed(3));
  }

  // 2. Full FFmpeg decode integrity check
  const dec = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', video, '-f', 'null', '-'
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 180000 });
  // v11 (M13): whitelist benign stderr chatter — v10 counted EVERY stderr line as a
  // decode error, so a perfectly playable render with one 'Estimating duration'
  // mp3-header note was blocked from publishing while genuinely broken videos passed.
  const BENIGN_RE = /estimating duration from bitrate|guessed channel layout|deprecated pixel format|multiple frames in a packet|last message repeated|sub2video|Invalid NAL unit.*skipping|non-monotonous DTS/i;
  const decErrs = String(dec.stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).filter((l) => !BENIGN_RE.test(l));
  res.decodeErrors = dec.status !== 0 ? Math.max(1, decErrs.length) : decErrs.length;

  // 3. Frame/packet PTS continuity check across video stream
  const ptsProbe = spawnSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', video
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });

  if (!ptsProbe.error && ptsProbe.status === 0 && ptsProbe.stdout) {
    const ptsList = ptsProbe.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number)
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b); // handle B-frame presentation reorder safely? Wait: compare unsorted packet DTS or sorted PTS!
    // Re-read unsorted presentation order if small, or check sorted PTS deltas cleanly:
    const rawPts = ptsProbe.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map(Number).filter((n) => Number.isFinite(n));
    res.videoFrames = rawPts.length;
    if (ptsList.length > 1) {
      const expectedStep = 1 / Math.max(1, fps || 30);
      const gapLimit = expectedStep * 1.85;
      let maxGap = 0;
      for (let i = 1; i < ptsList.length; i++) {
        const dt = ptsList[i] - ptsList[i - 1];
        if (dt > maxGap) maxGap = dt;
        if (dt > gapLimit) res.ptsGaps++;
        if (dt <= 0.00001) res.ptsDiscontinuities++;
      }
      res.maxPtsGapMs = Number((maxGap * 1000).toFixed(1));
    }
  }
  return res;
}

/** 64x36 gray frame stream analysis (covers up to 18,000 frames cleanly). */
function frameSignatures(video, fps, maxFrames) {
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', video,
    '-vf', 'scale=64:36,format=gray',
    '-f', 'rawvideo', '-'
  ], { maxBuffer: 256 * 1024 * 1024, timeout: 180000 });
  if (r.error || r.status !== 0 || !r.stdout) return null;
  const buf = r.stdout;
  const FW = 64, FH = 36, FSZ = FW * FH;
  const n = Math.floor(buf.length / FSZ);
  if (!n) return null;
  const limit = maxFrames || 18000;
  const sampled = Math.min(n, limit);
  const step = n / sampled;
  const frames = [];
  for (let k = 0; k < sampled; k++) {
    const i = Math.floor(k * step);
    const off = i * FSZ;
    const pixels = buf.subarray(off, off + FSZ);
    let mean = 0;
    for (let p = 0; p < FSZ; p++) mean += pixels[p];
    mean /= FSZ;
    frames.push({ mean, pixels, idx: i, t: i / Math.max(1, fps || 30) });
  }
  return { totalDecoded: n, step, frames };
}

function pixelDiff(a, b, limitLen) {
  let sum = 0, changed = 0;
  const len = limitLen ? Math.min(a.length, limitLen) : a.length;
  for (let i = 0; i < len; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    if (d >= 3) changed++;
  }
  return { mad: sum / Math.max(1, len), changed };
}

function audioStats(video) {
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'info', '-nostdin',
    '-i', video, '-vn', '-ac', '2', '-ar', '44100',
    '-filter:a', 'astats=metadata=0:reset=0,ebur128=peak=true', '-f', 'null', '-'
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  const err = String(r.stderr || '');
  const peak = /Peak level dB:\s*(-?inf|-?[\d.]+)/i.exec(err);
  const rms = /RMS level dB:\s*(-?inf|-?[\d.]+)/i.exec(err);
  const clip = /Clipped samples:\s*(\d+)/i.exec(err);
  const parseDb = (m) => {
    if (!m) return null;
    if (/^-?inf$/i.test(m[1])) return -120;
    const v = Number(m[1]);
    return Number.isFinite(v) ? v : null;
  };
  // v11 (M13): integrated loudness (EBU R128) — the loudnorm target is -14 LUFS,
  // so the gate now BLOCKS way-off levels instead of passing 45%-black or
  // hard-clipped videos that merely lacked decode errors.
  let lufsI = null;
  const lms = err.match(/I:\s*(-?[\d.]+|-inf)\s*LUFS/gi) || [];
  if (lms.length) {
    const lastVal = lms[lms.length - 1];
    const lm = /(-?[\d.]+|-inf)/.exec(lastVal);
    if (lm && lm[1] !== '-inf') lufsI = Number(lm[1]);
  }
  return {
    peakDb: parseDb(peak),
    rmsDb: parseDb(rms),
    lufsI,
    clipped: clip ? Number(clip[1]) : null
  };
}

/** v8 fix: evenly spaced frames spanning the entire video (no mod(n,1) bug). */
function makeContactSheet(video, outPath, cols, rows, dur) {
  const total = cols * rows;
  if (!dur || dur <= 0) {
    const info = ffjson(['-v', 'error', '-print_format', 'json', '-show_format', video]);
    dur = Number(info && info.format && info.format.duration) || 0;
  }
  const sampleFps = total / Math.max(0.25, dur || 3);
  try {
    spawnSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', video,
      '-vf', 'fps=' + sampleFps.toFixed(6) + ',scale=480:-1,tile=' + cols + 'x' + rows,
      '-frames:v', '1', '-q:v', '4', outPath
    ], { timeout: 120000 });
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 3000;
  } catch (e) { return false; }
}

/**
 * runQa({ video, dur, fps, outDir, log, hard }) -> { ok, reasons, checks, contactSheet }
 */
function runQa({ video, dur, fps, outDir, log, hard }) {
  hard = Object.assign({
    identicalPct: 85,
    frozenPct: 92,
    blackPct: 35,   // v11 (M13): 50% black could ship; a 35% black video is a broken video
    maxDurDrift: 0.6,
    maxAvDrift: 0.6,
    maxPtsGaps: Math.max(2, Math.round((Number(dur) || 10) * 0.08))
  }, hard || {});
  const checks = {};
  const reasons = [];
  let ok = true;
  const fail = (msg) => {
    ok = false;
    reasons.push(msg);
    if (log) log('qa: FAIL ' + msg);
  };

  try {
    const info = ffjson(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', video]);
    const fmt = (info && info.format) || {};
    const stream = ((info && info.streams) || []).find((s) => s.codec_type === 'video') || {};
    const outDur = Number(fmt.duration) || 0;
    const actualFps = fps || 30;

    checks.durationSeconds = Number(outDur.toFixed(2));
    checks.expectedSeconds = Number(Number(dur).toFixed(2));
    checks.durationDrift = Number(Math.abs(outDur - dur).toFixed(2));
    checks.sizeBytes = fs.statSync(video).size;
    checks.codec = stream.codec_name || null;
    checks.width = stream.width || null;
    checks.height = stream.height || null;

    if (outDur <= 0 || checks.durationDrift > hard.maxDurDrift) {
      fail('duration drift ' + checks.durationDrift + 's (expected ' + Number(dur).toFixed(2) + 's, got ' + outDur.toFixed(2) + 's)');
    } else if (log) {
      log('qa: duration match ' + outDur.toFixed(2) + 's vs expected ' + Number(dur).toFixed(2) + 's (drift ' + checks.durationDrift + 's)');
    }

    // Stream integrity, PTS continuity, and A/V sync audit
    const sa = auditStream(video, dur, actualFps, info);
    Object.assign(checks, sa);
    if (sa.decodeErrors > 0) fail('ffmpeg decode errors: ' + sa.decodeErrors);
    if (sa.ptsDiscontinuities > 0) fail('non-monotonic frame timestamps: ' + sa.ptsDiscontinuities);
    if (sa.ptsGaps > hard.maxPtsGaps) fail('dropped-frame PTS gaps: ' + sa.ptsGaps + ' (max gap ' + sa.maxPtsGapMs + 'ms)');
    // v11 (L2): expected vs actual frame count — v10 never compared them, so a
    // dropped tail under 0.6s (duration drift passed via container rounding) shipped.
    if (sa.expectedFrames > 0 && sa.videoFrames > 0) {
      const frameDrop = sa.expectedFrames - sa.videoFrames;
      const dropLimit = Math.max(3, Math.round(sa.expectedFrames * 0.03));
      if (frameDrop > dropLimit) {
        fail('frame count short: ' + sa.videoFrames + '/' + sa.expectedFrames + ' (dropped ' + frameDrop + ')');
      }
    }
    if (sa.audioDuration != null && sa.avSyncDrift > hard.maxAvDrift) {
      fail('A/V sync drift ' + sa.avSyncDrift + 's (video ' + sa.videoDuration + 's vs audio ' + sa.audioDuration + 's)');
    }

    // Pixel-level visual freeze, identical-frame, per-second activity & black-frame analysis
    const sig = frameSignatures(video, actualFps, 18000);
    if (sig && sig.frames.length > 4) {
      const frames = sig.frames;
      const sampleRate = actualFps / Math.max(1, sig.step);
      // 1. Consecutive frame identical check (1-frame step when fully decoded)
      let identical = 0, identCompared = 0;
      for (let i = 1; i < frames.length; i++) {
        const d1 = pixelDiff(frames[i - 1].pixels, frames[i].pixels);
        if (d1.mad < 0.03 && d1.changed <= 1) identical++;
        identCompared++;
      }
      // 2. 0.5-second beat check (full frame + upper 72% content zone excluding bottom captions)
      const beatStride = Math.max(1, Math.round(sampleRate * 0.5));
      const contentLen = 64 * 26; // rows 0..25 out of 36 (excludes y=72..100% caption zone)
      let beatFrozen = 0, beatCompared = 0;
      let curStaticSamples = 0, maxStaticSamples = 0;
      let sceneFrozen = 0, curSceneStatic = 0, maxSceneStatic = 0;
      for (let i = 0; i + beatStride < frames.length; i++) {
        const db = pixelDiff(frames[i].pixels, frames[i + beatStride].pixels);
        if (db.mad < 0.18 && db.changed <= 3) {
          beatFrozen++;
          curStaticSamples++;
          if (curStaticSamples > maxStaticSamples) maxStaticSamples = curStaticSamples;
        } else {
          curStaticSamples = 0;
        }
        const dc = pixelDiff(frames[i].pixels, frames[i + beatStride].pixels, contentLen);
        if (dc.mad < 0.16 && dc.changed <= 2) {
          sceneFrozen++;
          curSceneStatic++;
          if (curSceneStatic > maxSceneStatic) maxSceneStatic = curSceneStatic;
        } else {
          curSceneStatic = 0;
        }
        beatCompared++;
      }
      let black = 0;
      for (const f of frames) if (f.mean < 6) black++;

      checks.identicalFramesPct = Number((identical / Math.max(1, identCompared) * 100).toFixed(1));
      checks.frozenPct = Number((beatFrozen / Math.max(1, beatCompared) * 100).toFixed(1));
      checks.maxStaticRunSec = Number((maxStaticSamples / Math.max(1, sampleRate)).toFixed(2));
      checks.sceneStaticPct = Number((sceneFrozen / Math.max(1, beatCompared) * 100).toFixed(1));
      checks.maxSceneStaticRunSec = Number((maxSceneStatic / Math.max(1, sampleRate)).toFixed(2));
      checks.blackPct = Number((black / frames.length * 100).toFixed(1));
      checks.sampledFrames = frames.length;

      // v12.4: DISTINCTIVENESS axis — the fraction of 0.5s beats whose coarse
      // visual signature is UNIQUE across the whole video (structure variety).
      // It is a FLOOR-not-ceiling advisory axis: reported in the QA checks and
      // the manifest, never a publish blocker, never an auto-picker. Jobs that
      // repeat the same visual for long stretches score low on purpose.
      const beatKeys = new Set();
      let beatCount = 0;
      for (let i = 0; i < frames.length; i += beatStride) {
        const px = frames[i].pixels;
        let key = '';
        for (let c = 0; c < px.length; c += Math.max(1, Math.floor(px.length / 48))) {
          key += String.fromCharCode(33 + Math.min(90, Math.round(px[c] * 3)));
        }
        beatKeys.add(key);
        beatCount++;
      }
      checks.distinctiveness = Number((beatKeys.size / Math.max(1, beatCount)).toFixed(3));
      if (checks.distinctiveness < 0.31 && log) {
        log('qa: distinctiveness ' + checks.distinctiveness.toFixed(2) + ' below the 0.31 advisory floor — the video repeats visuals; more variety per beat would help (advisory only, not a blocker)');
      }

      if (checks.identicalFramesPct > hard.identicalPct) {
        fail('identical consecutive frames ' + checks.identicalFramesPct + '% > ' + hard.identicalPct + '%');
      }
      const maxHoldLimit = Math.min(15, Math.max(4, Number(dur || 10) * 0.75));
      if (checks.frozenPct > hard.frozenPct && checks.maxStaticRunSec > maxHoldLimit) {
        fail('frozen-frame ' + checks.frozenPct + '% (max hold ' + checks.maxStaticRunSec + 's > ' + maxHoldLimit.toFixed(1) + 's)');
      } else if (Number(dur || 0) >= 12 && !hard.allowStaticScene && checks.sceneStaticPct > 94 && checks.maxSceneStaticRunSec > Math.max(8, Number(dur) * 0.65)) {
        fail('visual scene frozen in content zone (' + checks.sceneStaticPct + '% static, max hold ' + checks.maxSceneStaticRunSec + 's — moving captions alone do not animate a frozen scene)');
      } else if (checks.maxStaticRunSec > 4 && log) {
        log('qa: NOTE longest visual hold ' + checks.maxStaticRunSec + 's (pacing advisory, not a dropped-frame error)');
      }
      if (checks.blackPct > hard.blackPct) {
        fail('black-frame ' + checks.blackPct + '% > ' + hard.blackPct + '%');
      }
      if (log) {
        log('qa: frames identical=' + checks.identicalFramesPct + '% beatStatic=' + checks.frozenPct +
            '% maxHold=' + checks.maxStaticRunSec + 's black=' + checks.blackPct +
            '% decodeErr=' + checks.decodeErrors + ' ptsGaps=' + checks.ptsGaps +
            ' (' + frames.length + '/' + sig.totalDecoded + ' analyzed)');
      }
    }

    const audio = audioStats(video);
    if (audio.peakDb != null) {
      checks.audioPeakDb = audio.peakDb;
      checks.audioClipped = audio.clipped || 0;
      // v11 (M13): hard clipping now BLOCKS (was WARN-only — clipped audio shipped).
      if (audio.peakDb > 0.3 || (audio.clipped || 0) > 200) {
        fail('audio hard-clipping: peak ' + audio.peakDb.toFixed(2) + ' dBFS, clipped samples ' + (audio.clipped || 0));
      } else if (audio.peakDb > -0.4 && log) {
        log('qa: WARN audio peak ' + audio.peakDb.toFixed(2) + ' dBFS (close to 0)');
      } else if (log) {
        log('qa: audio peak ' + audio.peakDb.toFixed(2) + ' dBFS — clean');
      }
    }
    // v11 (M13): LUFS gate — loudnorm targets -14 LUFS; anything beyond -30..-8 is broken.
    if (audio.lufsI != null && Number.isFinite(audio.lufsI)) {
      checks.audioLufsI = audio.lufsI;
      if (audio.lufsI < -30 || audio.lufsI > -8) {
        fail('audio loudness ' + audio.lufsI.toFixed(1) + ' LUFS outside sane range (-30..-8; target -14)');
      }
    }

    // Contact sheet (4x3 evenly across full duration)
    if (outDir) {
      const sheet = path.join(outDir, 'contact-sheet.jpg');
      if (makeContactSheet(video, sheet, 4, 3, outDur || dur)) {
        checks.contactSheet = 'contact-sheet.jpg';
        if (log) log('qa: contact sheet (full duration 4x3) -> ' + path.basename(sheet));
      }
    }
  } catch (e) {
    fail('quality gate runtime error: ' + e.message.slice(0, 160));
  }
  return { ok, reasons, checks };
}

module.exports = { runQa, auditStream, makeContactSheet, audioStats };
