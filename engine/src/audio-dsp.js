'use strict';

/**
 * audio-dsp.js — RenderKit v5 deterministic audio-reactive DSP bridge.
 *
 * BEFORE Chromium launches, the engine decodes the job's mixed audio track
 * (VO + BGM + SFX with volumes/starts/fades/loops — the same mix compose will
 * build, minus ducking) to mono f32 PCM with FFmpeg, then computes per-frame:
 *
 *   energy(t)     RMS loudness          0..~1.2
 *   bass(t)       sub-bass band         20–160 Hz envelope
 *   mid(t)        mids band             160–2000 Hz envelope
 *   high(t)       highs band            2k–8k Hz envelope
 *   beat(t)       1 on beat frames      (onset flux + refractory window)
 *   beatPulse(t)  transient envelope    snaps to 1.0 on a hit, eases back
 *   spectrum(t)   16 frequency bands    per-frame band energies (v5)
 *
 * And whole-track metadata (v5):
 *   beats[]       times (seconds) of every detected beat
 *   downbeats[]   times of the 4/4 grid downbeats
 *   bpm           estimated tempo (median inter-beat interval)
 *   silences[]    [{start, end}] natural pauses (>= 0.35 s)
 *
 * The arrays are injected into the page as window.renderkit.audio (data lives
 * under .data, functions never overwrite arrays — the v4 key-collision bug is
 * fixed in runtime.js) so custom Canvas/WebGL shaders and typography pulse in
 * lockstep with the music — 100% deterministic, zero AI, zero guesswork.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { downloadAsset } = require('./assets');
const { clamp } = require('./util');

const SR = 16000; // analysis sample rate — plenty for RMS bands
const SPECTRUM_MAX_FRAMES = 9000; // spectrum data cap (keeps the injected blob sane)

/* one-pole low-pass envelopes for band separation */
function onePoleLP(cutoff) {
  const a = Math.exp(-2 * Math.PI * cutoff / SR);
  return { a, prev: 0, run(x) { this.prev = x * (1 - this.a) + this.prev * this.a; return this.prev; } };
}

/**
 * Build the preview mix inputs exactly like compose v5 (end/crossfade aware —
 * fades are applied in GLOBAL time AFTER adelay, matching the fixed compose
 * graph so the reactive preview equals the audible result).
 */
function buildMixInputs(job, dur) {
  const a = job.audio || {};
  const tracks = [];
  for (const t of a.vo || []) {
    tracks.push({ src: t.src, start: clamp(t.start, 0, dur, 0), end: t.end != null ? clamp(t.end, 0, dur, dur) : dur, volume: clamp(t.volume, 0, 10, 1), fadeIn: clamp(t.fadeIn, 0, 10, 0), fadeOut: clamp(t.fadeOut, 0, 10, 0), kind: 'vo' });
  }
  const bgm = (a.bgm || []).slice().sort((x, y) => (x.start || 0) - (y.start || 0));
  for (let i = 0; i < bgm.length; i++) {
    const t = bgm[i];
    const start = clamp(t.start, 0, dur, 0);
    let end = t.end != null ? clamp(t.end, start + 0.05, dur, dur) : dur;
    let fadeIn = clamp(t.fadeIn, 0, 10, 0.3);
    let fadeOut = clamp(t.fadeOut, 0, 10, 1.5);
    // v11 (M43): EXACT copy of compose's crossfade semantics (default 0.8s, outgoing
    // fadeOut only) — the v10 preview mix crossfaded with a full-overlap default AND
    // adjusted the incoming fadeIn, so beat-reactive visuals drifted from the
    // audio the viewer actually hears on chained BGM.
    const next = bgm[i + 1];
    if (next && (t.crossfade == null ? 0.8 : t.crossfade) > 0) {
      const ns = clamp(next.start, 0, dur, dur);
      if (ns < end - 0.05) {
        const overlap = end - ns;
        const cf = clamp(t.crossfade == null ? 0.8 : t.crossfade, 0.1, 8);
        fadeOut = Math.max(fadeOut, Math.min(overlap, cf));
        end = ns + fadeOut;
      }
    }
    tracks.push({ src: t.src, start, end, volume: clamp(t.volume, 0, 10, 0.25), fadeIn, fadeOut, loop: t.loop !== false, kind: 'bgm' });
  }
  for (const t of a.sfx || []) {
    tracks.push({ src: t.src, start: clamp(t.at, 0, dur, 0), end: dur, volume: clamp(t.volume, 0, 10, 0.8), fadeIn: 0, fadeOut: 0, kind: 'sfx' });
  }
  return tracks;
}

function mixGraph(tracks, dur) {
  const graph = [];
  const labels = [];
  // v5 fade model: adelay FIRST, then afade with GLOBAL st values, then trim.
  tracks.forEach((t, i) => {
    const parts = [];
    if (t.volume !== 1) parts.push('volume=' + t.volume.toFixed(3));
    if (t.start > 0) parts.push('adelay=' + Math.round(t.start * 1000) + ':all=1');
    if (t.fadeIn > 0 && t.fadeIn <= (t.end - t.start)) {
      parts.push('afade=t=in:st=' + t.start.toFixed(3) + ':d=' + t.fadeIn.toFixed(3));
    }
    if (t.fadeOut > 0) {
      const st = Math.max(0, t.end - t.fadeOut);
      if (st < t.end) parts.push('afade=t=out:st=' + st.toFixed(3) + ':d=' + Math.min(t.fadeOut, t.end - st).toFixed(3));
    }
    if (t.end < dur) parts.push('atrim=0:' + t.end.toFixed(3) + ',apad');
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
 * computeAudioDSP — returns { fps, frames, energy, bass, mid, high, beat,
 * beatPulse, spectrum, beats, downbeats, bpm, silences } or null when the job
 * has no audio at all.
 */
async function computeAudioDSP({ job, dur, fps, jobDir, log }) {
  const tracks = buildMixInputs(job, dur);
  if (!tracks.length) return null;

  // v11 (M12): unique per-process temp dir — the checkout-keyed .dsp-tmp was
  // shared by every runner in the same checkout, so parallel renders rm -rf'd
  // each other's in-flight DSP files.
  const tmpDir = path.join(path.dirname(path.resolve(job.__file || '.')), '.dsp-tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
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

  // ---- envelope machinery -------------------------------------------------
  const lpLow = onePoleLP(160);   // sub-bass + bass region
  const lpMid = onePoleLP(2000);  // up to mids

  // v5: 16-band spectrum — shared one-pole ladder at geometric cutoffs
  const SPEC_LO = 60, SPEC_HI = 7000;
  const specCutoffs = [];
  for (let k = 0; k <= 16; k++) {
    specCutoffs.push(SPEC_LO * Math.pow(SPEC_HI / SPEC_LO, k / 16));
  }
  const specLPs = specCutoffs.map((f) => onePoleLP(f));
  const accSpec = [];
  // v11 (M28): long jobs decimate the spectrum instead of dropping it entirely
  // (v10: >5 min at 30fps -> spectrum = null -> audio-reactive visuals silently died).
  const specStride = Math.max(1, Math.ceil(totalFrames / SPECTRUM_MAX_FRAMES));
  const specFrames = Math.ceil(totalFrames / specStride);
  for (let b = 0; b < 16; b++) accSpec.push(new Array(specFrames).fill(0));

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
      // spectrum rows cover `specStride` video frames each
      const sf = Math.min(specFrames - 1, Math.floor(f / specStride));
      if (sf >= 0) {
        // band b energy = (LP_{b+1}(x) - LP_b(x))^2 — a cheap band-pass ladder
        for (let b = 0; b < 16; b++) {
          const v = specLPs[b + 1].run(x) - specLPs[b].prev;
          accSpec[b][sf] += v * v;
        }
      }
    } else {
      for (let b = 0; b < 16; b++) specLPs[b + 1].run(x); // keep the ladder warm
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

  // spectrum (16 bands per frame, normalized 0..1.2, then smoothed)
  let spectrum = null;
  {
    spectrum = [];
    const bandGain = 8.0;
    for (let f = 0; f < specFrames; f++) {
      const c = Math.max(1, counts[Math.min(totalFrames - 1, (f + 1) * specStride - 1)]);
      const row = new Array(16);
      for (let b = 0; b < 16; b++) {
        row[b] = cl(Math.sqrt(accSpec[b][f] / c) * bandGain);
      }
      spectrum.push(row);
    }
  }

  // ---- v13 (C11): spectral centroid per frame — the timbre axis agents never
  // saw. Weighted mean of the 16 log-spaced band centers (Hz), normalized to
  // 0..1 (250 Hz..8 kHz band). Falls back to a bass/mid/high proxy when the
  // decimated spectrum is off (long jobs).
  const centroid = new Array(totalFrames).fill(0);
  {
    const bandHz = [];
    for (let b = 0; b < 16; b++) bandHz.push(250 * Math.pow(8000 / 250, b / 15)); // log-spaced 250 Hz .. 8 kHz
    for (let f = 0; f < totalFrames; f++) {
      if (spectrum && specStride === 1) {
        const row = spectrum[f] || [];
        let num = 0, den = 0;
        for (let b = 0; b < 16; b++) { num += bandHz[b] * row[b]; den += row[b]; }
        centroid[f] = den > 0.001 ? Math.min(1.2, Math.max(0, Math.log(num / den / 250) / Math.log(8000 / 250))) : 0;
      } else {
        centroid[f] = Math.min(1.2, (mid[f] * 0.45 + high[f] * 0.75 + 0.2) / 1.2);
      }
    }
  }
  let centroidMean = 0;
  for (let f = 0; f < totalFrames; f++) centroidMean += centroid[f];
  centroidMean = totalFrames ? Number((centroidMean / totalFrames).toFixed(3)) : 0;

  // ---- beat detection: onset flux vs local mean + refractory --------------
  // v11 (M42): flux is computed on the BASS band only (kick-drum energy).
  // v10 used energy+bass, so VO plosives counted as beats and beat-synced
  // visuals pulsed on WORDS instead of music.
  const beat = new Array(totalFrames).fill(0);
  const flux = new Array(totalFrames).fill(0);
  const win = Math.max(1, Math.round(0.35 * fps));   // ±0.35 s local window
  const refr = Math.max(1, Math.round(0.12 * fps));  // 120 ms refractory
  for (let f = 1; f < totalFrames; f++) {
    flux[f] = Math.max(0, bass[f] - bass[f - 1]);
  }
  let lastBeat = -1e9;
  const beats = []; // times in seconds
  for (let f = 0; f < totalFrames; f++) {
    let sum = 0, cnt = 0;
    for (let k = f - win; k <= f + win; k++) {
      if (k >= 0 && k < totalFrames) { sum += flux[k]; cnt++; }
    }
    const mean = cnt ? sum / cnt : 0;
    const loud = bass[f] > 0.045;
    const isBeat = loud && flux[f] > Math.max(0.02, 1.6 * mean) && (f - lastBeat) >= refr;
    if (isBeat) { beat[f] = 1; lastBeat = f; beats.push(Number((f / fps).toFixed(3))); }
  }

  // ---- v5 beatPulse: snap to 1.0 on the beat, exponential ease-back -------
  const beatPulse = new Array(totalFrames).fill(0);
  const decay = Math.exp(-1 / Math.max(1, 0.18 * fps)); // 180 ms time constant
  for (let f = 0; f < totalFrames; f++) {
    beatPulse[f] = Math.max(beat[f], (f > 0 ? beatPulse[f - 1] : 0) * decay);
  }

  // ---- v5 bpm + downbeat grid ---------------------------------------------
  let bpm = 0, downbeats = [];
  if (beats.length >= 4) {
    const dts = [];
    for (let i = 1; i < beats.length; i++) dts.push(beats[i] - beats[i - 1]);
    const sorted = dts.slice().sort((a, b) => a - b);
    let median = sorted[Math.floor(sorted.length / 2)];
    // v11 (M11): 60/interval IS the bpm — v10's octave-fold while-loops compared the
    // BPM value against interval thresholds and doubled the interval until
    // 'bpm' landed near 1.8 (120 bpm song -> reported ~1.8 bpm, garbage grid).
    let bpmF = median > 0 ? 60 / median : 0;
    while (bpmF > 190) bpmF /= 2;   // too fast -> halve tempo
    while (bpmF < 55 && bpmF > 0) bpmF *= 2; // too slow -> double
    bpm = Math.round(bpmF * 10) / 10;
    // 4/4 grid: anchor on the beat with the strongest flux, then every 4th
    if (beats.length >= 5) {
      let anchor = 0, best = -1;
      for (let i = 0; i < beats.length; i++) {
        const f = Math.round(beats[i] * fps);
        if (f >= 0 && f < totalFrames && flux[f] > best) { best = flux[f]; anchor = i; }
      }
      for (let i = anchor; i < beats.length; i += 4) downbeats.push(beats[i]);
      for (let i = anchor - 4; i >= 0; i -= 4) downbeats.push(beats[i]);
      downbeats.sort((a, b) => a - b);
    }
  }

  // ---- v5 silences: natural pauses >= 0.35 s -------------------------------
  const silences = [];
  let sStart = -1;
  for (let f = 0; f <= totalFrames; f++) {
    const quiet = f < totalFrames && energy[f] < 0.02;
    if (quiet && sStart < 0) sStart = f;
    if (!quiet && sStart >= 0) {
      const d = (f - sStart) / fps;
      if (d >= 0.35) silences.push({ start: Number((sStart / fps).toFixed(2)), end: Number((f / fps).toFixed(2)) });
      sStart = -1;
    }
  }

  const beatsCount = beat.reduce((a, b) => a + b, 0);
  // ---- v13 (C11): agent-facing audio analysis summary -------------------
  // loudness: mean RMS energy -> an integrated-LUFS estimate (no K-weighting:
  // calibrated within ~1 LU of ffmpeg's loudnorm read on the synth beds — the
  // authoritative number stays qa.checks.audioLufsI, this is the zero-cost one).
  let energySum = 0, energySq = 0, peakE = 0;
  for (let f = 0; f < totalFrames; f++) {
    energySum += energy[f];
    energySq += energy[f] * energy[f];
    if (energy[f] > peakE) peakE = energy[f];
  }
  const meanRms = totalFrames ? energySum / totalFrames : 0;
  const rmsDb = meanRms > 0 ? 20 * Math.log10(meanRms) : -90; // dBFS-ish (pre-master)
  // ITU-R BS.1770 without K-weighting: L = -0.691 + 20*log10(meanRMS). The
  // authoritative measurement remains qa.checks.audioLufsI (ffmpeg loudnorm).
  const loudnessLufs = meanRms > 0 ? Number((rmsDb - 0.691).toFixed(1)) : -99;
  let silenceSec = 0;
  for (const s of silences) silenceSec += Math.max(0, (s.end || 0) - (s.start || 0));
  const summary = {
    onsets: beatsCount,
    bpm,
    silences: silences.length,
    silenceSec: Number(silenceSec.toFixed(2)),
    loudnessLufs: loudnessLufs > -90 ? loudnessLufs : null,
    peakDbfs: peakE > 0 ? Number((20 * Math.log10(peakE)).toFixed(1)) : null,
    centroidMean,
    voicedSec: Number(Math.max(0, (totalFrames / fps) - silenceSec).toFixed(2))
  };
  log('audioDSP: bridge armed — ' + totalFrames + ' frames · ' + beatsCount + ' beat(s) · ' +
    (bpm ? bpm + ' bpm · ' + downbeats.length + ' downbeat(s) · ' : '') +
    silences.length + ' silence(s) · ~' + (loudnessLufs > -90 ? loudnessLufs + ' LUFS (est) · ' : '') +
    'centroid ' + centroidMean + (spectrum ? ' · 16-band spectrum' : ''));

  const sp = job && job.__speech;
  const speechSegments = (sp && Array.isArray(sp.speechSegments) && sp.speechSegments.length)
    ? sp.speechSegments
    : [];
  const finalSilences = (sp && Array.isArray(sp.silences) && sp.silences.length)
    ? sp.silences
    : silences;
  return {
    fps, frames: totalFrames,
    energy, bass, mid, high, beat, beatPulse,
    centroid, // v13 (C11): spectral centroid 0..1 per frame (250 Hz..8 kHz log scale)
    summary, // v13 (C11): loudness/silence/onsets/centroid — agent-facing
    spectrum: spectrum || null,
    spectrumStride: specStride, // v11 (M28): video frames per spectrum row (1 = per-frame)
    beats, downbeats, bpm,
    silences: finalSilences,
    speechSegments,
    speechEngine: sp ? sp.engine : null
  };
}

module.exports = { computeAudioDSP };
