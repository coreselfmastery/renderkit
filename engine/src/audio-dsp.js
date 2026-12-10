'use strict';

/**
 * audio-dsp.js — RenderKit v4 deterministic audio-reactive DSP bridge.
 *
 * BEFORE Chromium launches, the engine decodes the job's mixed audio track
 * (VO + BGM + SFX with volumes/starts/fades/loops — the same mix compose will
 * build, minus ducking) to mono f32 PCM with FFmpeg, then computes per-frame:
 *
 *   energy(t)  RMS loudness   0..~1
 *   bass(t)    sub-bass band  20–160 Hz envelope
 *   mid(t)     mids band       160–2000 Hz envelope
 *   high(t)    highs band      2k–8k Hz envelope
 *   beat(t)    1 on beat frames (onset flux detection + refractory window)
 *
 * The arrays are injected into the page as window.renderkit.audio so custom
 * Canvas/WebGL shaders and typography pulse in lockstep with the music —
 * 100% deterministic (same numbers every run), zero AI, zero guesswork.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { downloadAsset } = require('./assets');
const { clamp } = require('./util');

const SR = 16000; // analysis sample rate — plenty for RMS bands

/* one-pole low-pass envelopes for band separation */
function onePoleLP(cutoff) {
  const a = Math.exp(-2 * Math.PI * cutoff / SR);
  return { a, prev: 0, run(x) { this.prev = x * (1 - this.a) + this.prev * this.a; return this.prev; } };
}

/**
 * Build the preview mix command exactly like compose's (no ducking — ducking
 * is a final-mix polish; reactive visuals key off the raw mix energy).
 */
function buildMixInputs(job, dur, tmpDir, jobDir) {
  const a = job.audio || {};
  const tracks = [];
  for (const t of a.vo || []) {
    tracks.push({ src: t.src, start: clamp(t.start, 0, dur, 0), volume: clamp(t.volume, 0, 10, 1), fadeIn: clamp(t.fadeIn, 0, 10, 0), fadeOut: clamp(t.fadeOut, 0, 10, 0), kind: 'vo' });
  }
  for (const t of a.bgm || []) {
    tracks.push({ src: t.src, start: clamp(t.start, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.25), fadeIn: clamp(t.fadeIn, 0, 10, 0.3), fadeOut: clamp(t.fadeOut, 0, 10, 1.5), loop: t.loop !== false, kind: 'bgm' });
  }
  for (const t of a.sfx || []) {
    tracks.push({ src: t.src, start: clamp(t.at, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.8), kind: 'sfx' });
  }
  return tracks;
}

function mixGraph(tracks, dur) {
  const graph = [];
  const labels = [];
  // NOTE: unlike compose there is no video input 0 here — tracks start at
  // input index 0 directly.
  tracks.forEach((t, i) => {
    const parts = [];
    if (t.volume !== 1) parts.push('volume=' + t.volume.toFixed(3));
    if (t.fadeIn > 0) parts.push('afade=t=in:st=' + t.start.toFixed(3) + ':d=' + Math.min(t.fadeIn, dur));
    if (t.fadeOut > 0) {
      const st = t.start + Math.max(0.05, dur - t.start - t.fadeOut);
      if (st < dur) parts.push('afade=t=out:st=' + st.toFixed(3) + ':d=' + Math.min(t.fadeOut, dur));
    }
    if (t.start > 0) parts.push('adelay=' + Math.round(t.start * 1000) + ':all=1');
    parts.push('aformat=sample_fmts=fltp:sample_rates=' + SR + ':channel_layouts=stereo');
    graph.push('[' + i + ':a]' + parts.join(',') + '[a' + i + ']');
    labels.push('[a' + i + ']');
  });
  if (labels.length === 1) {
    graph.push(labels[0] + 'apad,atrim=0:' + dur.toFixed(3) + '[amixout]');
  } else {
    graph.push(labels.join('') + 'amix=inputs=' + labels.length + ':normalize=0:dropout_transition=0,apad,atrim=0:' + dur.toFixed(3) + '[amixout]');
  }
  return graph;
}

function decodePcm(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.on('data', (c) => { err += String(c); });
    p.on('error', (e) => reject(new Error('ffmpeg spawn failed: ' + e.message)));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg pcm decode failed: ' + err.slice(-300)));
      resolve(Buffer.concat(chunks));
    });
    p.on('exit', () => { p.stdout.destroy(); });
  });
}

/**
 * computeAudioDSP — returns { fps, frames, energy, bass, mid, high, beat } or
 * null when the job has no audio at all.
 */
async function computeAudioDSP({ job, dur, fps, jobDir, log }) {
  const tracks = buildMixInputs(job, dur, null, jobDir);
  if (!tracks.length) return null;

  const tmpDir = path.join(path.dirname(path.resolve(job.__file || '.')), '.dsp-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  // resolve + probe every track (skip broken ones loudly but keep going)
  const resolved = [];
  for (const t of tracks) {
    try {
      t.file = await downloadAsset(t.src, tmpDir, jobDir, job);
      resolved.push(t);
    } catch (e) {
      log('audioDSP: WARNING track failed to resolve (' + String(t.src).slice(0, 80) + '): ' + e.message);
    }
  }
  if (!resolved.length) { fs.rmSync(tmpDir, { recursive: true, force: true }); return null; }

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  resolved.forEach((t) => {
    if (t.loop) args.push('-stream_loop', '-1', '-t', String(dur + 1));
    args.push('-i', t.file);
  });
  const graph = mixGraph(resolved, dur);
  args.push('-filter_complex', graph.join(';'), '-map', '[amixout]',
    '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1');

  let pcmBuf;
  try {
    pcmBuf = await decodePcm(args);
  } catch (e) {
    log('audioDSP: WARNING mix decode failed — audio bridge off (' + e.message.slice(0, 160) + ')');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return null;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const samples = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, Math.floor(pcmBuf.byteLength / 4));
  if (!samples.length) return null;

  const totalFrames = Math.max(1, Math.round(dur * fps));
  const spf = samples.length / dur; // samples per second (actual)

  // envelopes over the whole signal (streaming filters), then per-frame RMS
  const lpLow = onePoleLP(160);   // sub-bass + bass region
  const lpMid = onePoleLP(2000);  // up to mids
  const n = samples.length;
  const acc = new Array(totalFrames).fill(0);
  const accBass = new Array(totalFrames).fill(0);
  const accMid = new Array(totalFrames).fill(0);
  const accHigh = new Array(totalFrames).fill(0);
  const counts = new Array(totalFrames).fill(0);

  for (let i = 0; i < n; i++) {
    const x = samples[i];
    const low = lpLow.run(x);
    const midF = lpMid.run(x) - low;      // 160..2000 Hz-ish
    const high = x - low - midF;          // > 2 kHz-ish
    const f = Math.min(totalFrames - 1, Math.floor((i / spf) * fps));
    if (f >= 0 && f < totalFrames) {
      const s = x * x;
      acc[f] += s;
      accBass[f] += low * low;
      accMid[f] += midF * midF;
      accHigh[f] += high * high;
      counts[f]++;
    }
  }

  const energy = [], bass = [], mid = [], high = [];
  for (let f = 0; f < totalFrames; f++) {
    const c = Math.max(1, counts[f]);
    energy.push(Math.sqrt(acc[f] / c) * 2.5);   // gentle normalization to ~0..1+
    bass.push(Math.sqrt(accBass[f] / c) * 3.0);
    mid.push(Math.sqrt(accMid[f] / c) * 3.5);
    high.push(Math.sqrt(accHigh[f] / c) * 4.0);
  }
  // clamp to 0..1.2 for stable shader usage
  const cl = (v) => Math.min(1.2, Math.max(0, v));
  for (let f = 0; f < totalFrames; f++) {
    energy[f] = cl(energy[f]); bass[f] = cl(bass[f]);
    mid[f] = cl(mid[f]); high[f] = cl(high[f]);
  }

  // ---- beat detection: onset flux vs local mean + refractory ----
  const beat = new Array(totalFrames).fill(0);
  const win = Math.max(1, Math.round(0.35 * fps));   // ±0.35 s local window
  const refr = Math.max(1, Math.round(0.12 * fps));  // 120 ms refractory
  const flux = new Array(totalFrames).fill(0);
  for (let f = 1; f < totalFrames; f++) {
    flux[f] = Math.max(0, (energy[f] + bass[f]) - (energy[f - 1] + bass[f - 1]));
  }
  let lastBeat = -1e9;
  for (let f = 0; f < totalFrames; f++) {
    let sum = 0, cnt = 0;
    for (let k = f - win; k <= f + win; k++) {
      if (k >= 0 && k < totalFrames) { sum += flux[k]; cnt++; }
    }
    const mean = cnt ? sum / cnt : 0;
    const loud = energy[f] > 0.02;
    const isBeat = loud && flux[f] > Math.max(0.012, 1.5 * mean) && (f - lastBeat) >= refr;
    if (isBeat) { beat[f] = 1; lastBeat = f; }
  }

  const beats = beat.reduce((a, b) => a + b, 0);
  log('audioDSP: bridge armed — ' + totalFrames + ' frames · ' + beats + ' beat(s) detected (' +
    (beats / Math.max(0.001, dur)).toFixed(1) + ' bpm-ish)');

  return { fps, frames: totalFrames, energy, bass, mid, high, beat };
}

module.exports = { computeAudioDSP };
