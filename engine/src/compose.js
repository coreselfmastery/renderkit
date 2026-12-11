'use strict';

/**
 * Composition (v5): downloads audio/layer assets, then drives FFmpeg:
 *   video input (piped segment concat | legacy frame glob) + audio
 *   (VO/BGM/SFX/autoSfx/page-audio/layer audio) + overlay layers
 *   (+ watermark, alpha from removeBg) -> MP4 / WebM / GIF / MOV / HEVC / ProRes.
 *
 * v5 additions:
 *   - audio.bgm[].end / .crossfade + FIXED fadeIn (adelay first, fades in
 *     global time — the v4 double-delay bug is gone): multi-mood BGM chapters
 *   - lookahead ducking (Node-side PCM envelope, dips BGM before speech)
 *   - vo.fx / vo.chain vocal presets (studio, podcast, phone, radio,
 *     trailer, stadium) + sfx reverb/lowpass filters
 *   - Layer FX: blendMode (screen/add/multiply/overlay), chromaKey,
 *     kenBurns, cornerRadius/circle mask, speed ramps, keyframed
 *     x/y/rotate/opacity, xfade transitions between B-roll cuts
 *   - finishing: film grain, chromatic aberration, vignette, LUT
 *   - alimiter brickwall (-1.0 dBTP) when loudnorm is off
 *   - output.codec: hevc (10-bit) | prores | h264; multi-aspect export
 */

const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { probe, downloadAsset } = require('./assets');
const { clamp, autoSfxTriggers, fmtDuration, safeFetch } = require('./util');
const { buildWatermarkLayer } = require('./media');

/* named film looks (curated filter chains — honest approximations, applied
 * in milliseconds; a real .cube URL via output.lut uses full lut3d) */
const LUT_LOOKS = {
  'kodak-2383': 'eq=contrast=1.06:saturation=1.14:gamma=0.985,colorbalance=rs=0.04:gs=0.015:bs=-0.05',
  'teal-orange': 'eq=saturation=1.18:contrast=1.05,colorbalance=rs=0.05:rm=0.02:bs=-0.07',
  'noir': 'eq=saturation=0:contrast=1.28:gamma=1.02,curves=all=0/0.04 0.5/0.5 1/0.97',
  'bleach-bypass': 'eq=saturation=0.42:contrast=1.32',
  'warm-vintage': 'eq=saturation=0.9:gamma=1.05,colorbalance=rs=0.06:gs=0.02:bs=-0.03',
  'cyberpunk': 'eq=saturation=1.35:contrast=1.1,colorbalance=rm=0.05:bm=0.06:bs=-0.02'
};

/* v5 voice FX presets — instant FFmpeg vocal chains */
const VO_FX = {
  studio: 'highpass=f=80,equalizer=frequency=3000:width_type=o:width=1:gain=2.5,acompressor=threshold=-18dB:ratio=3:attack=10:release=180:makeup=2',
  podcast: 'highpass=f=60,acompressor=threshold=-22dB:ratio=4:attack=5:release=250:makeup=3,equalizer=frequency=2500:width_type=o:width=1.4:gain=2',
  phone: 'highpass=f=300,lowpass=f=3000,acompressor=threshold=-20dB:ratio=6:attack=3:release=120:makeup=3',
  radio: 'highpass=f=150,lowpass=f=5000,acompressor=threshold=-20dB:ratio=8:attack=2:release=120:makeup=4',
  trailer: 'asetrate=44100*0.96,aresample=44100,highpass=f=55,equalizer=frequency=120:width_type=h:width=90:gain=4,acompressor=threshold=-20dB:ratio=3:attack=8:release=200:makeup=3',
  stadium: 'aecho=0.8:0.9:250|370:0.25|0.18,acompressor=threshold=-20dB:ratio=2:makeup=2'
};

const BLENDS = ['screen', 'add', 'multiply', 'overlay', 'softlight', 'hardlight', 'colordodge', 'lighten', 'darken', 'difference', 'exclusion', 'normal'];
const XFADES = ['fade', 'dissolve', 'wipeleft', 'wiperight', 'wipeup', 'wipedown', 'slideleft', 'slideright', 'slideup', 'slidedown', 'circlecrop', 'rectcrop', 'distance', 'fadeblack', 'fadewhite', 'radial', 'smoothleft', 'smoothright', 'smoothup', 'smoothdown', 'circleopen', 'circleclose', 'vertclose', 'vertopen', 'horzclose', 'horzopen', 'dissolve', 'pixelize', 'diagtl', 'diagtr', 'diagbl', 'diagbr', 'hlslice', 'hrslice', 'vuslice', 'vdslice', 'hblur', 'fadegrays', 'hlwind', 'hrwind', 'vwipe', 'wipetl', 'wipetr', 'wipebl', 'wipebr', 'squeezeh', 'squeezev', 'zoomin'];

function srtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ',' +
    ss.toFixed(3).padStart(6, '0');
}
function vttTime(sec) { return srtTime(sec).replace(',', '.'); }

function writeStems({ job, outDir, id, dur }) {
  const caps = Array.isArray(job.captions) ? job.captions : [];
  const files = [];
  if (caps.length) {
    const srt = caps.map((c, i) =>
      (i + 1) + '\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\n' + String(c.text || '').trim() + '\n'
    ).join('\n');
    const srtFile = path.join(outDir, id + '.srt');
    fs.writeFileSync(srtFile, srt);
    files.push(srtFile);
    const vtt = 'WEBVTT\n\n' + caps.map((c, i) =>
      (i + 1) + '\n' + vttTime(c.start) + ' --> ' + vttTime(c.end) + '\n' + String(c.text || '').trim() + '\n'
    ).join('\n');
    const vttFile = path.join(outDir, id + '.vtt');
    fs.writeFileSync(vttFile, vtt);
    files.push(vttFile);
  }
  return files;
}

/** constant-power stereo pan factor pair for p in [-1, 1]. */
function panFactors(p) {
  const th = ((clamp(p, -1, 1, 0) + 1) * Math.PI) / 4;
  return { l: Math.cos(th), r: Math.sin(th) };
}

/**
 * v5 audio chain — CORRECT ORDER: adelay FIRST, then fades with GLOBAL st
 * values (v4 applied fadeIn at st=start BEFORE the delay existed, double-
 * delaying every fade when start > 0), then trim to the track's own end.
 */
function audioChain(idx, p, dur) {
  const parts = [];
  const vol = clamp(p.volume, 0, 10, 1);
  if (vol !== 1) parts.push('volume=' + vol.toFixed(3));
  if (p.pitch && p.pitch > 0 && p.pitch !== 1) {
    parts.push('asetrate=44100*' + clamp(p.pitch, 0.25, 4, 1).toFixed(4) + ',aresample=44100');
  }
  if (p.chain) parts.push(p.chain); // v5: vo.fx / vo.chain vocal chain
  if (p.pan != null && p.pan !== 0) {
    const { l, r } = panFactors(p.pan);
    const L = (0.5 * l).toFixed(4), R = (0.5 * r).toFixed(4);
    parts.push('pan=stereo|c0=' + L + '*c0+' + L + '*c1|c1=' + R + '*c0+' + R + '*c1');
  }
  if (p.reverb) { // v5 sfx filter: "muffled flashback" / space
    const c = clamp(p.reverb, 0, 1, 0.4);
    parts.push('aecho=0.8:0.9:' + Math.round(120 + 300 * c) + '|' + Math.round(180 + 420 * c) + ':' + c.toFixed(2) + '|' + (c * 0.7).toFixed(2));
  }
  if (p.lowpass) parts.push('lowpass=f=' + clamp(p.lowpass, 200, 12000, 3000)); // v5
  const start = clamp(p.start, 0, dur, 0);
  const end = clamp(p.end != null ? p.end : dur, start + 0.01, dur + 1e9, dur);
  if (start > 0) parts.push('adelay=' + Math.round(start * 1000) + ':all=1');
  const fi = clamp(p.fadeIn, 0, 10, p.kind === 'bgm' ? 0.3 : 0);
  if (fi > 0 && fi <= (end - start)) {
    parts.push('afade=t=in:st=' + start.toFixed(3) + ':d=' + fi.toFixed(3)); // global time — fixed
  }
  const fo = clamp(p.fadeOut, 0, 10, 0);
  if (fo > 0) {
    const st = Math.max(0, end - fo);
    if (st < end) parts.push('afade=t=out:st=' + st.toFixed(3) + ':d=' + Math.min(fo, end - st).toFixed(3));
  }
  if (end < dur) parts.push('apad=whole_dur=' + end.toFixed(3) + ',atrim=0:' + end.toFixed(3));
  parts.push('aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo');
  return '[' + idx + ':a]' + parts.join(',') + '[a' + idx + ']';
}

/** Expand audio.autoSfx into concrete sfx entries (word/caption triggers). */
function expandAutoSfx(job, dur) {
  const a = job.audio || {};
  const as = a.autoSfx;
  if (!as || !as.src || !Array.isArray(job.captions) || !job.captions.length) return null;
  const triggers = autoSfxTriggers(job.captions, as);
  const tracks = triggers
    .filter((t) => t <= dur + 0.05)
    .map((t) => ({
      src: as.src, at: Math.max(0, Math.min(t, dur - 0.05)),
      volume: clamp(as.volume, 0, 10, 0.5),
      pan: clamp(as.pan, -1, 1, 0),
      pitch: as.pitch
    }));
  return { tracks, triggers: triggers.length, per: as.per || 'word' };
}

function ffmpeg(args, log, timeoutMin) {
  const t0 = Date.now();
  if (process.env.RK_DEBUG_FF) { // debug: dump the argv for offline diagnosis
    try { fs.writeFileSync('/tmp/ff-args.json', JSON.stringify(args)); } catch (e) {}
  }
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, timeout: (timeoutMin || 10) * 60000 });
  if (r.error || r.status !== 0) {
    throw new Error('ffmpeg failed (' + (r.error ? r.error.code + ' — is ffmpeg installed and on PATH?' : r.status) + '): ' +
      String(r.stderr || r.stdout || '').slice(-2000));
  }
  return ((Date.now() - t0) / 1000).toFixed(1);
}

async function fetchLut(lut, tmpDir, log) {
  const name = String(lut || '').trim();
  if (!name) return null;
  if (LUT_LOOKS[name.toLowerCase()]) {
    log('color: film look "' + name + '" (' + LUT_LOOKS[name.toLowerCase()] + ')');
    return LUT_LOOKS[name.toLowerCase()];
  }
  if (/^https?:\/\//i.test(name)) {
    // v12.4: output.lut URLs are user data — SSRF-guarded like every other
    // job-sourced fetch (public hostnames only, size-capped, redirects
    // re-validated per hop)
    const res = await safeFetch(name, { timeoutMs: 60000, maxBytes: 16 * 1024 * 1024 });
    if (!res.ok) throw new Error('lut download failed: HTTP ' + res.status);
    const cube = path.join(tmpDir, 'lut.cube');
    fs.writeFileSync(cube, Buffer.from(await res.arrayBuffer()));
    log('color: lut3d from ' + name.slice(0, 100));
    return 'lut3d=file="' + cube + '"';
  }
  if (fs.existsSync(name)) return 'lut3d=file="' + path.resolve(name) + '"';
  log('WARNING unknown lut "' + name + '" — known looks: ' + Object.keys(LUT_LOOKS).join(', ') + ', or a .cube URL/path');
  return null;
}

/* ---------------------------------------------------------------------------
 * v5 lookahead ducking — Node-side PCM envelope so BGM dips BEFORE speech.
 * FFmpeg sidechaincompress can't see the future; we can: decode the VO mix,
 * build a min-filtered envelope with lookahead, multiply it into each BGM
 * track's PCM, write ducked WAVs, and feed those to the graph instead.
 * ------------------------------------------------------------------------- */
async function decodeMonoPcm(file, seconds) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-t', String(seconds), '-i', file, '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    p.stdout.on('data', (c) => chunks.push(c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('pcm decode failed: ' + file));
      resolve(Buffer.concat(chunks));
    });
  });
}

async function decodeStereoWavData(file, seconds, loop) {
  return new Promise((resolve, reject) => {
    // v11 (H17): `loop` pre-loops the source so short BGM beds decode to the FULL
    // duration (v10 decoded one pass — the ducked wav ended at bed length and the
    // music disappeared for the rest of the video under default ducking).
    const pre = loop ? ['-stream_loop', '-1'] : [];
    const p = spawn('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...pre, '-t', String(seconds), '-i', file, '-ac', '2', '-ar', '44100', '-f', 'f32le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    p.stdout.on('data', (c) => chunks.push(c));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('wav decode failed: ' + file));
      resolve(Buffer.concat(chunks));
    });
  });
}

function writeWavF32(pcm, channels, sampleRate) {
  const dataLen = pcm.length;
  const buf = Buffer.alloc(44 + dataLen * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataLen * 4, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * channels * 4, 28);
  buf.writeUInt16LE(channels * 4, 32); buf.writeUInt16LE(32, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataLen * 4, 40);
  for (let i = 0; i < dataLen; i++) buf.writeFloatLE(pcm[i], 44 + i * 4);
  return buf;
}

/** Build the VO envelope (10 ms hops) with `lookahead` ms of pre-knowledge. */
function buildDuckGain(voBuf, dur, { lookahead, threshold, amount, attack, release, hop }) {
  const SR = 16000;
  const nHops = Math.max(1, Math.round(dur / hop));
  const level = new Float32Array(nHops);
  const samples = new Float32Array(voBuf.buffer, voBuf.byteOffset, Math.floor(voBuf.byteLength / 4));
  const perHop = Math.max(1, Math.round(SR * hop));
  for (let h = 0; h < nHops; h++) {
    let acc = 0, cnt = 0;
    const s0 = h * perHop;
    for (let i = s0; i < Math.min(samples.length, s0 + perHop); i++) { acc += samples[i] * samples[i]; cnt++; }
    level[h] = Math.sqrt(cnt ? acc / cnt : 0);
  }
  // gain target: 1 -> amount when speech present; lookahead = min over future window
  const lookHops = Math.max(0, Math.round(lookahead / hop));
  const target = new Float32Array(nHops);
  for (let h = 0; h < nHops; h++) {
    let speaking = false;
    for (let k = h; k < Math.min(nHops, h + lookHops + 1); k++) {
      if (level[k] > threshold) { speaking = true; break; }
    }
    target[h] = speaking ? amount : 1;
  }
  // asymmetric smoothing: fast attack, slow release
  const aCoef = Math.exp(-hop / attack);
  const rCoef = Math.exp(-hop / release);
  const gain = new Float32Array(nHops);
  let g = 1;
  for (let h = 0; h < nHops; h++) {
    g = target[h] < g ? (target[h] + (g - target[h]) * aCoef) : (target[h] + (g - target[h]) * rCoef);
    gain[h] = g;
  }
  return gain;
}

function applyGainToStereo(pcmBuf, gain, hop, log) {
  const samples = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, Math.floor(pcmBuf.byteLength / 4));
  const SR = 44100;
  for (let i = 0; i < samples.length; i++) {
    const t = (i / 2) / SR; // stereo: 2 f32 per frame
    const h = Math.min(gain.length - 1, Math.max(0, Math.floor(t / hop)));
    samples[i] *= gain[h];
  }
  return samples;
}

/** Generate a rounded-rect / circle alpha mask PNG with ImageMagick. */
function makeMaskPng(w, h, radius, tmpDir, key) {
  const isCircle = radius === 'circle';
  const r = isCircle ? Math.floor(Math.min(w, h) / 2) : Math.round(clamp(radius, 0, Math.min(w, h) / 2, 24));
  const file = path.join(tmpDir, 'mask-' + key + '.png');
  const draw = isCircle
    ? 'circle ' + (w / 2) + ',' + (h / 2) + ',' + (w / 2) + ',' + (h / 2 + r)
    : 'roundrectangle 0,0,' + (w - 1) + ',' + (h - 1) + ',' + r + ',' + r;
  const args = ['-size', w + 'x' + h, 'xc:black', '-fill', 'white', '-draw', draw, file];
  for (const tool of ['magick', 'convert']) {
    const rr = spawnSync(tool, args, { timeout: 20000 });
    if (!rr.error && rr.status === 0 && fs.existsSync(file)) return file;
  }
  return null;
}

/** Build piecewise-linear FFmpeg expression from keyframes for a property. */
function keyframeExpr(kfs, fallback) {
  const fb = Number.isFinite(Number(fallback)) ? Number(fallback) : 0;
  const stops = (kfs || [])
    .filter((k) => k && Number.isFinite(Number(k.t)))
    .map((k) => ({ t: Number(k.t), v: Number.isFinite(Number(k.v)) ? Number(k.v) : fb }))
    .sort((a, b) => a.t - b.t);
  if (!stops.length) return String(fb);
  let tail = String(stops[stops.length - 1].v);
  for (let i = stops.length - 2; i >= 0; i--) {
    const s0 = stops[i], s1 = stops[i + 1];
    const dt = s1.t - s0.t;
    const t0 = s0.t.toFixed(3), t1 = s1.t.toFixed(3);
    const dv = s1.v - s0.v;
    const seg = dt > 0.0005 && Math.abs(dv) > 1e-9
      ? s0.v + '+(' + dv + ')*(t-' + t0 + ')/' + dt.toFixed(3)
      : String(s0.v);
    tail = 'if(lt(t,' + t1 + '),' + seg + ',' + tail + ')';
  }
  const firstT = stops[0].t.toFixed(3);
  const expr = 'if(lt(t,' + firstT + '),' + fb + ',' + tail + ')';
  return expr.replace(/,/g, '\\,');
}

async function compose({ job, framesDir, outPath, W, H, dur, fps, log, workers, capture }) {
  const tmpDir = path.join(path.dirname(outPath), '.assets');
  fs.mkdirSync(tmpDir, { recursive: true });
  const jobDir = path.dirname(job.__file || '.');
  const out = job.output || {};
  const transparent = capture && capture.spec && capture.spec.transparent;

  // ---- watermark -> extra layer --------------------------------------
  if (job.watermark && !transparent) {
    try {
      const wmLayer = await buildWatermarkLayer(job.watermark, W, H, dur, tmpDir, jobDir, job, log);
      job = Object.assign({}, job, {
        layers: (job.layers || []).concat([wmLayer])
      });
      log('watermark layer appended');
    } catch (e) {
      log('WARNING watermark skipped: ' + e.message);
    }
  }

  // ---- collect audio tracks ------------------------------------------
  const audioTracks = [];
  const audioInputs = [];
  const a = (job.audio || {});
  const voChainGlobal = a.voChain || null;
  const voFxGlobal = a.voFx || null;
  for (const t of a.vo || []) {
    const chain = t.chain || VO_FX[String(t.fx || '').toLowerCase()] || VO_FX[String(voFxGlobal || '').toLowerCase()] || voChainGlobal || null;
    audioTracks.push({
      src: t.src, start: clamp(t.start, 0, dur, 0), end: t.end != null ? clamp(t.end, 0, dur, dur) : dur,
      volume: clamp(t.volume, 0, 10, 1), fadeIn: clamp(t.fadeIn, 0, 10, 0), fadeOut: clamp(t.fadeOut, 0, 10, 0),
      chain, kind: 'vo'
    });
  }
  // v5 BGM: sorted by start; per-track end + crossfade-complemented fades
  const bgmIn = (a.bgm || []).slice().sort((x, y) => (x.start || 0) - (y.start || 0));
  for (let i = 0; i < bgmIn.length; i++) {
    const t = bgmIn[i];
    const start = clamp(t.start, 0, dur, 0);
    let end = t.end != null ? clamp(t.end, start + 0.05, dur, dur) : dur;
    let fadeIn = clamp(t.fadeIn, 0, 10, 0.3);
    let fadeOut = clamp(t.fadeOut, 0, 10, 1.5);
    const next = bgmIn[i + 1];
    if (next && (t.crossfade == null ? 0.8 : t.crossfade) > 0) {
      const ns = clamp(next.start, 0, dur, dur);
      if (ns < end - 0.05) {
        const overlap = end - ns;
        const cf = clamp(t.crossfade == null ? 0.8 : t.crossfade, 0.1, 8);
        fadeOut = Math.max(fadeOut, Math.min(overlap, cf));
        end = ns + fadeOut; // tail crosses into the next track's fade-in
        log('bgm crossfade: track ' + i + ' <-> ' + (i + 1) + ' over ' + fadeOut.toFixed(2) + 's @ ' + ns.toFixed(2) + 's');
      }
    }
    const tr = {
      src: t.src, start, end,
      volume: clamp(t.volume, 0, 10, 0.25), fadeIn, fadeOut,
      loop: t.loop !== false, kind: 'bgm'
    };
    tr.inputArgs = tr.loop ? ['-stream_loop', '-1', '-t', String(dur + 1)] : [];
    audioTracks.push(tr);
  }
  const auto = expandAutoSfx(job, dur);
  if (auto && auto.tracks.length) {
    log('autoSfx: ' + auto.tracks.length + ' trigger(s) (' + auto.per + '-paced) from captions');
    for (const t of auto.tracks) audioTracks.push({ src: t.src, start: t.at, end: dur, volume: t.volume, fadeIn: 0, fadeOut: 0, pan: t.pan, pitch: t.pitch, reverb: t.reverb, lowpass: t.lowpass, kind: 'sfx' });
  }
  for (const t of a.sfx || []) {
    audioTracks.push({ src: t.src, start: clamp(t.at, 0, dur, 0), end: dur, volume: clamp(t.volume, 0, 10, 0.8), fadeIn: 0, fadeOut: 0, pan: t.pan, pitch: t.pitch, reverb: t.reverb, lowpass: t.lowpass, kind: 'sfx' });
  }
  if (job.__pageAudio && fs.existsSync(job.__pageAudio)) {
    audioTracks.push({ src: job.__pageAudio, start: 0, end: dur, volume: clamp((job.audio && job.audio.pageVolume) || 1, 0, 10, 1), fadeIn: 0, fadeOut: 0, kind: 'page' });
    log('audio: page WebAudio track mixed in (' + (fs.statSync(job.__pageAudio).size / 1048576).toFixed(1) + ' MB)');
  }

  // ---- v5 lookahead ducking setup (applied after asset resolve below) ----
  const duckCfg = (job.audio && job.audio.duck) || {};
  const haveVo = audioTracks.some((t) => t.kind === 'vo');
  const haveBgm = audioTracks.some((t) => t.kind === 'bgm');
  const duckOn = duckCfg.enabled === false ? false : (duckCfg.enabled === true || (haveVo && haveBgm));
  const lookahead = duckOn ? clamp(duckCfg.lookahead, 0, 1, 0.12) : 0;
  let nodeDucked = false;

  // ---- resolve + probe everything ------------------------------------
  const layersIn = [];
  for (const L of job.layers || []) {
    const file = L.__file || await downloadAsset(L.src, tmpDir, jobDir, job);
    const info = probe(file);
    if (!info.w || !info.h) throw new Error('layer has no video stream: ' + String(L.src).slice(0, 120));
    layersIn.push({ L, file, info });
  }
  for (const t of audioTracks) {
    if (t.file) continue;
    if (t.src && fs.existsSync(t.src) && path.isAbsolute(t.src)) { t.file = t.src; continue; }
    const file = await downloadAsset(t.src, tmpDir, jobDir, job);
    const info = probe(file);
    if (!info.hasAudio) throw new Error('audio track has no audio stream: ' + String(t.src).slice(0, 120));
    t.file = file;
  }
  log('assets ready: ' + layersIn.length + ' layer(s), ' + audioTracks.length + ' audio track(s)' +
      (auto ? ' (incl. ' + auto.tracks.length + ' autoSfx)' : ''));

  // layer audio (video layers that carry sound)
  const layerAudio = layersIn.filter((x) => x.L.type === 'video' && x.info.hasAudio && x.L.muted !== true);

  // ---- v5 lookahead ducking: Node-side PCM envelope (files now resolved) ----
  if (duckOn && lookahead > 0 && haveVo && haveBgm) {
    try {
      const hop = 0.01;
      const amount = clamp(duckCfg.amount, 0.05, 1, 0.32);
      const threshold = clamp(duckCfg.threshold, 0.0005, 1, 0.015);
      const attack = clamp(duckCfg.attack, 0.005, 1, 0.03);
      const release = clamp(duckCfg.release, 0.05, 5, 0.6);
      // 1. mixed VO envelope
      const voPcm = new Float32Array(Math.ceil(dur * 16000));
      for (const t of audioTracks.filter((x) => x.kind === 'vo')) {
        const buf = await decodeMonoPcm(t.file, dur);
        const s = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
        const off = Math.round(t.start * 16000);
        for (let i = 0; i < s.length && off + i < voPcm.length; i++) voPcm[off + i] += s[i] * clamp(t.volume, 0, 10, 1);
      }
      const gain = buildDuckGain(Buffer.from(voPcm.buffer), dur, { lookahead, threshold, amount, attack, release, hop });
      // 2. apply to each BGM track's PCM (loop-decoded to full duration first)
      for (const t of audioTracks.filter((x) => x.kind === 'bgm')) {
        const stereo = await decodeStereoWavData(t.file, dur, t.loop !== false);
        const samples = applyGainToStereo(stereo, gain, hop, log);
        const wav = path.join(tmpDir, 'bgm-ducked-' + path.basename(t.file).replace(/\W+/g, '') + '.wav');
        fs.writeFileSync(wav, writeWavF32(samples, 2, 44100));
        t.file = wav;
        t.inputArgs = []; // ducked wav already spans [0, dur] with the loop baked in
        t.loop = false;
      }
      nodeDucked = true;
      log('audio: lookahead ducking ON (Node PCM envelope — ' + (lookahead * 1000).toFixed(0) + ' ms pre-dip, ' +
        Math.round((1 - amount) * 100) + '% depth)');
    } catch (e) {
      log('audio: WARNING lookahead ducking failed (' + e.message.slice(0, 140) + ') — sidechain fallback');
    }
  }

  // ---- input 0: piped segment concat (v4) or legacy frame glob ----------
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  const isConcat = !!(capture && Array.isArray(capture.segments) && capture.segments.length);
  let listFile = null;
  if (isConcat) {
    listFile = path.join(tmpDir, 'concat.txt');
    fs.writeFileSync(listFile, capture.segments.map((f) => "file '" + path.resolve(f).replace(/'/g, "'\\''") + "'").join('\n') + '\n');
    args.push('-f', 'concat', '-safe', '0', '-i', listFile);
  } else {
    const ext = transparent ? '.png' : '.jpg';
    args.push('-framerate', String(fps), '-i', path.join(framesDir, 'f%06d' + ext));
  }
  let nextInput = 1;
  const audioIdx = [];
  for (const t of audioTracks) {
    args.push(...(t.inputArgs || []), '-i', t.file);
    audioIdx.push({ idx: nextInput, track: t });
    nextInput++;
  }
  const layerIdx = [];
  const extraInputs = []; // {file, args, label}
  for (const x of layersIn) {
    const L = x.L;
    const end = Math.min(clamp(L.end, 0, dur, dur), dur);
    const speed = clamp(L.speed, 0.25, 4, 1);
    if (L.type === 'image') {
      // kenBurns stills are re-timed per output frame; otherwise loop the still
      // v11 (H5): -framerate must match job fps — the 25fps default starved zoompan
      // (a 10s still at 30fps panned for 8.33s then FROZE for the rest of the window).
      args.push('-framerate', String(fps), '-loop', '1', '-t', String(dur), '-i', x.file);
    } else {
      const seek = clamp(L.ss, 0, 1e9, 0);
      const span = (L.to != null ? clamp(L.to, seek, 1e9, seek + dur) : clamp(L.te, seek, 1e9, 1e9)) - seek;
      const dd = end - clamp(L.start, 0, dur, 0);
      args.push('-ss', String(seek));
      if (speed !== 1 || Number.isFinite(span)) args.push('-t', String(span / speed));
      args.push('-i', x.file);
    }
    layerIdx.push({ idx: nextInput, x, end, speed });
    nextInput++;
  }
  const maskIdx = [];
  function addInput(file, inputArgs) {
    const idx = nextInput++;
    args.push(...(inputArgs || []), '-i', file);
    return idx;
  }

  // ---- filter graph ----------------------------------------------------
  const graph = [];
  let vLabel = '[vout]';
  const pixOut = transparent ? 'rgba' : 'yuv420p';

  const capW = (capture && capture.spec && capture.spec.captureWidth) || W;
  const capH = (capture && capture.spec && capture.spec.captureHeight) || H;
  const isSs = capW !== W || capH !== H;

  /* ---- v12.4 chunk-stitch fast path: -c:v copy ---------------------------
   * A 20-chunk stitch used to decode+filter+re-encode the WHOLE concatenated
   * video (x264 over 100 minutes = another ~20 min for a transform-free job).
   * When the job applies NO video transforms — no layers, no LUT, no
   * motionBlur/grain/chroma/vignette, capture dims === output dims, mp4/h264
   * — the segments are already final-codec CRF-10 streams from identical
   * encoders, so the video stream is stream-copied and only the audio mix
   * (ducking + loudnorm) is encoded. 20-chunk stitch goes from ~20 min of
   * video encoding to ~seconds + audio time.
   * Opt out with output.stitchCopy: false. */
  const fastCopy = isConcat
    && !transparent
    && (out.format === 'mp4' || out.format == null)
    && !['hevc', 'prores'].includes(String(out.codec || '').toLowerCase())
    && layersIn.length === 0
    && !isSs
    && Math.round(clamp(out.motionBlur, 1, 16, 0)) < 2
    && !out.lut
    && !(Math.round(clamp(out.chroma, 0, 12, 0)) > 0)
    && !(Math.round(clamp(out.grain, 0, 32, 0)) > 0)
    && !out.vignette
    && out.stitchCopy !== false;

  const baseParts = [];
  if (isSs) baseParts.push('scale=' + W + ':' + H + ':flags=lanczos');
  if (!transparent) baseParts.push('scale=out_range=tv');
  baseParts.push(transparent ? 'format=rgba' : 'format=yuv420p');
  const baseChain = (label) => '[0:v]' + (baseParts.length ? baseParts.join(',') + label : label);

  // ---- v5 layer FX pass -------------------------------------------------
  // Layers with blendMode use the blend path (full-frame; static opacity —
  // see the v6 note below); everything else uses the classic overlay path
  // with FX pre-applied (x/y/opacity keyframing with t-expressions).
  const blendLayers = layersIn.filter((x) => x.L.blendMode);

  if (fastCopy) {
    log('stitch: video stream-copied (-c:v copy — no transforms requested); only the audio mix is encoded');
  } else if (layerIdx.length) {
    graph.push(baseChain('[b0]'));
    let cur = '[b0]';
    let n = 0;
    for (const li of layerIdx) {
      const L = li.x.L;
      const start = clamp(L.start, 0, dur, 0);
      const isBlend = blendLayers.includes(li.x);
      // ---- per-layer source chain (fit + fx) ----
      let tw = Math.max(2, Math.round(clamp(L.w, 0.01, 1, 1) * W));
      let th;
      const fit = L.fit === 'cover' ? 'cover' : 'contain';
      const srcParts = [];
      // speed (video)
      if (L.type !== 'image' && li.speed !== 1) {
        srcParts.push('setpts=PTS/' + li.speed.toFixed(4));
      }
      if (isBlend) {
        tw = W; th = H;
        srcParts.push('scale=' + W + ':' + H + ':force_original_aspect_ratio=increase,crop=' + W + ':' + H);
      } else if (fit === 'cover') {
        th = Math.max(2, Math.round(clamp(L.h, 0.01, 1, 1) * H));
        srcParts.push('scale=' + tw + ':' + th + ':force_original_aspect_ratio=increase,crop=' + tw + ':' + th);
      } else {
        const ar = li.x.info.w / li.x.info.h;
        th = Math.round(tw / ar);
        if (th > H) { th = H; tw = Math.max(2, Math.round(H * ar)); }
        srcParts.push('scale=' + tw + ':' + th);
      }
      // kenBurns (image layers): deterministic push/pan
      if (L.type === 'image' && L.kenBurns) {
        const kb = typeof L.kenBurns === 'string' ? { preset: L.kenBurns } : (L.kenBurns || {});
        const preset = kb.preset || 'push-in';
        const maxZ = clamp(kb.scale, 1.02, 2.5, 1.18);
        const startF = Math.round(start * fps); // v11 (H5): zoompan's `on` counts from INPUT start,
        const frames = Math.max(2, Math.round((li.end - start) * fps)); // not from the overlay window —
        const onExpr = 'max(on-' + startF + '\,0)';   // so late layers no longer open pre-advanced.
        const rate = (maxZ - 1) / frames;
        let zExpr = 'min(1+' + rate.toFixed(6) + '*on,' + maxZ.toFixed(4) + ')';
        let xExpr = '(iw-iw/zoom)/2', yExpr = '(ih-ih/zoom)/2';
        if (preset === 'pull-out') zExpr = 'max(' + maxZ.toFixed(4) + '-' + rate.toFixed(6) + '*on,1.0)';
        if (preset === 'pan-left') { xExpr = '(iw-iw/zoom)*(1-on/' + frames + ')'; }
        if (preset === 'pan-right') { xExpr = '(iw-iw/zoom)*(on/' + frames + ')'; }
        if (preset === 'pan-up') { yExpr = '(ih-ih/zoom)*(1-on/' + frames + ')'; }
        if (preset === 'pan-down') { yExpr = '(ih-ih/zoom)*(on/' + frames + ')'; }
        zExpr = zExpr.replace(/\bon\b/g, '(' + onExpr + ')');
        xExpr = xExpr.replace(/\bon\b/g, '(' + onExpr + ')');
        yExpr = yExpr.replace(/\bon\b/g, '(' + onExpr + ')');
        srcParts.push("zoompan=z='" + zExpr + "':x='" + xExpr + "':y='" + yExpr + "':d=1:s=" + tw + 'x' + th + ':fps=' + fps);
        log('layer FX: kenBurns ' + preset + ' (max zoom ' + maxZ.toFixed(2) + ', window ' + start.toFixed(2) + '-' + li.end.toFixed(2) + 's)');
      }
      // chromaKey (video layers): strip green/blue screens
      if (L.chromaKey && L.type === 'video') {
        const ck = typeof L.chromaKey === 'string' ? { color: L.chromaKey } : (L.chromaKey || {});
        const colorMap = { green: '0x00FF00', blue: '0x0000FF', magenta: '0xFF00FF' };
        const col = /^#/.test(String(ck.color || '')) ? '0x' + String(ck.color).replace('#', '').toUpperCase() : (colorMap[String(ck.color || 'green').toLowerCase()] || '0x00FF00');
        const sim = clamp(ck.similarity, 0.01, 1, 0.3);
        const blendk = clamp(ck.blend, 0, 1, 0.1);
        srcParts.push('format=rgba,colorkey=color=' + col + ':similarity=' + sim.toFixed(3) + ':blend=' + blendk.toFixed(3));
        log('layer FX: chromaKey ' + col + ' (similarity ' + sim.toFixed(2) + ')');
      }
      // static rotate (both paths)
      if (L.rotate && !isBlend) {
        srcParts.push('rotate=' + clamp(L.rotate, -360, 360, 0) + '*PI/180:c=none:ow=iw:oh=ih');
      }
      let lbl = '[' + li.idx + ':v]' + (srcParts.length ? srcParts.join(',') : 'null') + '[s' + n + ']';
      graph.push(lbl);
      let curLayer = '[s' + n + ']';

      // cornerRadius / circle mask via alphamerge with an IM-generated PNG
      if (L.cornerRadius || L.circle === true) {
        const radius = L.circle === true ? 'circle' : L.cornerRadius;
        const mask = makeMaskPng(tw, th, radius, tmpDir, 'l' + n);
        if (mask) {
          const mIdx = addInput(mask, ['-loop', '1', '-t', String(dur)]);
          graph.push(curLayer + 'format=rgba[m' + n + ']');
          graph.push('[' + mIdx + ':v]format=gray,format=rgba[mk' + n + ']');
          graph.push('[m' + n + '][mk' + n + ']alphamerge[am' + n + ']');
          curLayer = '[am' + n + ']';
          log('layer FX: mask ' + (radius === 'circle' ? 'circle' : 'radius ' + radius + 'px'));
        }
      }
      const next = '[b' + (n + 1) + ']';
      if (isBlend) {
        const mode = BLENDS.includes(String(L.blendMode).toLowerCase()) ? String(L.blendMode).toLowerCase() : 'normal';
        // v6 fix: blend's all_opacity cannot host if(lt(t..),..,..) expressions in
        // current ffmpeg builds (eval context registers no t/n at option-set time)
        // — use the static opacity; the enable= window still gates the layer.
        // Moving compositing belongs on the classic overlay path (t-expressions OK).
        const opStatic = clamp(L.opacity, 0, 1, 1);
        graph.push(curLayer + 'format=rgba[bl' + n + ']');
        graph.push(cur + 'format=rgba[bb' + n + ']');
        graph.push('[bb' + n + '][bl' + n + ']blend=all_mode=' + mode + ':all_opacity=' + opStatic.toFixed(4) +
          ':enable=between(t\\,' + start.toFixed(3) + '\\,' + li.end.toFixed(3) + ')' + next);
        log('layer FX: blend ' + mode + ' opacity=' + opStatic.toFixed(2) + ' (static — keyframed opacity not supported by blend; enable window ' + start.toFixed(1) + '-' + li.end.toFixed(1) + 's)');
      } else {
        // classic overlay path with keyframed x/y (piecewise expressions)
        const kx = (L.keyframes || []).filter((k) => Number.isFinite(Number(k.x)));
        const ky = (L.keyframes || []).filter((k) => Number.isFinite(Number(k.y)));
        const xBase = clamp(L.x, -0.5, 1.5, 0.5) * W - tw / 2;
        const yBase = clamp(L.y, -0.5, 1.5, 0.5) * H - th / 2;
        const xExpr = kx.length
          ? keyframeExpr(kx.map((k) => ({ t: k.t, v: Number(k.x) * W - tw / 2 })), xBase)
          : Math.max(0, Math.min(xBase, Math.max(0, W - tw)));
        const yExpr = ky.length
          ? keyframeExpr(ky.map((k) => ({ t: k.t, v: Number(k.y) * H - th / 2 })), yBase)
          : Math.max(0, Math.min(yBase, Math.max(0, H - th)));
        const opacity = clamp(L.opacity, 0, 1, 1);
        if (opacity < 1) {
          graph.push(curLayer + 'format=rgba,colorchannelmixer=aa=' + opacity.toFixed(3) + '[o' + n + ']');
          curLayer = '[o' + n + ']';
        }
        graph.push(cur + curLayer + 'overlay=x=' + xExpr + ':y=' + yExpr + ':eval=frame' +
          ':enable=between(t\\,' + start.toFixed(3) + '\\,' + li.end.toFixed(3) + ')' + next);
      }
      cur = next;
      n++;
    }
    graph.push(cur + 'format=' + pixOut + '[vpre]');
    vLabel = '[vpre]';
  } else {
    graph.push(baseChain('[vpre]'));
    vLabel = '[vpre]';
  }

  if (fastCopy) vLabel = null; // no video filter chain — stream is copied at encode

  // ---- v4 finishing: motion blur + LUT --------------------------------
  const motionBlur = Math.round(clamp(out.motionBlur, 1, 16, 0));
  if (motionBlur >= 2 && !fastCopy) {
    // v8: weighted trailing curve favoring current frame so shutter blur never ghosts/smears
    const weights = [];
    for (let wi = 0; wi < motionBlur; wi++) weights.push(Math.max(1, Math.round(Math.pow(2, wi))));
    graph.push(vLabel + 'tmix=frames=' + motionBlur + ':weights=\'' + weights.join(' ') + '\':normalize=1[vblur]');
    vLabel = '[vblur]';
    log('motion blur: weighted tmix x' + motionBlur + ' (weights ' + weights.join('/') + ')');
  }
  if (!transparent && !fastCopy) {
    // v5 finishing stack: LUT -> chromatic aberration -> film grain -> vignette
    const lutChain = await fetchLut(out.lut, tmpDir, log);
    if (lutChain) {
      graph.push(vLabel + lutChain + '[vlut]');
      vLabel = '[vlut]';
    }
    const chroma = Math.round(clamp(out.chroma, 0, 12, 0));
    if (chroma > 0) {
      graph.push(vLabel + 'rgbashift=rh=-' + chroma + ':bh=' + chroma + '[vca]');
      vLabel = '[vca]';
      log('finishing: chromatic aberration ' + chroma + 'px');
    }
    const grain = Math.round(clamp(out.grain, 0, 32, 0));
    if (grain > 0) {
      graph.push(vLabel + 'noise=alls=' + grain + ':allf=t+u[vg]');
      vLabel = '[vg]';
      log('finishing: organic film grain (alls=' + grain + ')');
    }
    if (out.vignette) {
      const ang = out.vignette === true ? 'PI/5' : String(out.vignette);
      graph.push(vLabel + 'vignette=angle=' + ang + '[vv]');
      vLabel = '[vv]';
      log('finishing: vignette');
    }
  }

  // ---- audio graph with VO ducking + loudnorm ------------------------
  const format = out.format || 'mp4';
  const hasAudioOut = format !== 'gif' && (audioIdx.length + layerAudio.length) > 0;
  const wantLoudnorm = hasAudioOut && out.loudnorm !== false;

  let aLabel = null;
  if (hasAudioOut) {
    const voLabels = [], bgmLabels = [], otherLabels = [];
    for (const { idx, track } of audioIdx) {
      graph.push(audioChain(idx, track, dur));
      const lbl = '[a' + idx + ']';
      if (track.kind === 'vo') voLabels.push(lbl);
      else if (track.kind === 'bgm') bgmLabels.push(lbl);
      else otherLabels.push(lbl);
    }
    for (const li of layerAudio) {
      const L = li.x.L;
      const vol = clamp(L.volume, 0, 10, 1);
      const parts = [];
      if (vol !== 1) parts.push('volume=' + vol.toFixed(3));
      if (li.speed !== 1) {
        const s = clamp(li.speed, 0.25, 4, 1);
        const chain = [];
        let r = s;
        while (r > 2) { chain.push('atempo=2.0'); r /= 2; }
        while (r < 0.5) { chain.push('atempo=0.5'); r *= 2; }
        chain.push('atempo=' + r.toFixed(4));
        parts.push(chain.join(','));
      }
      const st = clamp(L.start, 0, dur, 0);
      if (st > 0) parts.push('adelay=' + Math.round(st * 1000) + ':all=1');
      parts.push('aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo');
      graph.push('[' + li.idx + ':a]' + parts.join(',') + '[la' + li.idx + ']');
      otherLabels.push('[la' + li.idx + ']');
    }

    // VO ducking: Node-side lookahead (already applied) OR sidechain fallback
    let finalParts;
    if (!nodeDucked && duckOn && voLabels.length && bgmLabels.length) {
      const th = clamp(duckCfg.threshold, 0.001, 1, 0.02);
      const ratio = clamp(duckCfg.ratio, 1, 30, 8);
      const attack = clamp(duckCfg.attack, 0.1, 2000, 8);    // ms
      const release = clamp(duckCfg.release, 1, 5000, 350);  // ms
      const mixLabel = (labels, name) => {
        if (labels.length === 1) return labels[0];
        graph.push(labels.join('') + 'amix=inputs=' + labels.length + ':normalize=0:dropout_transition=0[' + name + ']');
        return '[' + name + ']';
      };
      const bgmMix = mixLabel(bgmLabels, 'bgmmix');
      let voMix, voSc;
      if (voLabels.length === 1) {
        graph.push(voLabels[0] + 'asplit=2[vosc][vomix]');
        voSc = '[vosc]'; voMix = '[vomix]';
      } else {
        graph.push(voLabels.join('') + 'amix=inputs=' + voLabels.length + ':normalize=0:dropout_transition=0,asplit=2[vosc][vomix]');
        voSc = '[vosc]'; voMix = '[vomix]';
      }
      graph.push(bgmMix + voSc + 'sidechaincompress=threshold=' + th + ':ratio=' + ratio +
        ':attack=' + attack + ':release=' + release + '[bgmduck]');
      log('audio: VO ducking ON (sidechaincompress threshold ' + th + ' ratio ' + ratio + ')');
      finalParts = ['[bgmduck]', voMix].concat(otherLabels);
    } else {
      finalParts = voLabels.concat(bgmLabels, otherLabels);
    }

    const limiter = wantLoudnorm ? '' : ',alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50';
    const master = wantLoudnorm ? ',loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100' : limiter;
    log('audio: ' + (wantLoudnorm ? 'EBU R128 loudnorm to -14 LUFS / -1.5 dBTP' : 'alimiter brickwall at -1.0 dBTP'));
    if (finalParts.length === 1) {
      graph.push(finalParts[0] + 'apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB' + master + '[aout]');
      aLabel = '[aout]';
    } else if (finalParts.length > 1) {
      graph.push(finalParts.join('') + 'amix=inputs=' + finalParts.length + ':normalize=0:dropout_transition=0,apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB' + master + '[aout]');
      aLabel = '[aout]';
    }
  } else if (format === 'gif' && (job.audio || {}).vo) {
    log('note: GIF has no audio — audio mix skipped');
  }

  // ---- encode -----------------------------------------------------------
  const outFmt = format;
  if (outFmt === 'gif' && !fastCopy) {
    graph.push(vLabel + 'split[g0][g1];[g0]palettegen=stats_mode=diff[pg];[g1][pg]paletteuse=dither=bayer:bayer_scale=5[vgif]');
    vLabel = '[vgif]';
  }
  if (fastCopy) {
    // v12.4 stitch fast path: concat input 0's video stream copies straight
    // through; the audio graph (ducking/loudnorm chains live in `graph`) is
    // still built and encoded below
    if (graph.length) args.push('-filter_complex', graph.join(';'));
    args.push('-map', '0:v', '-c:v', 'copy');
    if (aLabel) args.push('-map', aLabel, '-c:a', 'aac', '-b:a', '192k');
    else args.push('-an');
    args.push('-movflags', '+faststart');
    log('encode: video stream-copied from the ' + capture.segments.length + ' concatenated segment(s), audio ' + (aLabel ? 'mixed + mastered' : 'silent'));
  } else {
    if (graph.length) args.push('-filter_complex', graph.join(';'));
    args.push('-map', vLabel);
    if (aLabel) args.push('-map', aLabel);
  }

  const codec = String(out.codec || '').toLowerCase();
  const pxPerSec = W * H * fps;
  if (!fastCopy) {
  if (outFmt === 'webm' || (transparent && outFmt !== 'mov')) {
    const crf = Math.round(clamp(out.crf, 4, 63, 32));
    args.push(
      '-c:v', 'libvpx-vp9', '-crf', String(crf), '-b:v', '0', '-row-mt', '1',
      '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', transparent ? 'yuva420p' : 'yuv420p',
      '-threads', '0', '-r', String(fps)
    );
    log('encode: VP9' + (transparent ? ' with ALPHA (yuva420p' : ' (crf ' + crf) + ', row-mt)');
    if (aLabel) args.push('-c:a', 'libopus', '-b:a', '160k');
  } else if (outFmt === 'mov' && (transparent || codec === 'prores')) {
    args.push(
      '-c:v', 'prores_ks', '-profile:v', transparent ? '4444' : '3', '-pix_fmt', transparent ? 'yuva444p10le' : 'yuv422p10le',
      '-vendor', 'ap10', '-r', String(fps)
    );
    if (aLabel) args.push('-c:a', 'pcm_s16le');
    log('encode: ProRes ' + (transparent ? '4444 ALPHA' : '422 HQ 10-bit'));
  } else if (codec === 'hevc') {
    const crf = Math.round(clamp(out.crf, 8, 40, 22));
    args.push(
      '-c:v', 'libx265', '-preset', pxPerSec > 130e6 ? 'ultrafast' : 'fast', '-crf', String(crf),
      '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-r', String(fps)
    );
    if (aLabel) args.push('-c:a', 'aac', '-b:a', '192k');
    log('encode: HEVC 10-bit (crf ' + crf + ', hvc1 tag)');
  } else if (outFmt === 'gif') {
    args.push('-f', 'gif', '-loop', '0', '-r', String(fps), '-threads', '0');
    log('encode: GIF (animated palette, loop forever, no audio)');
  } else {
    const preset = pxPerSec > 130e6 ? 'veryfast' : 'medium';
    const crf = Math.round(clamp(out.crf, 0, 51, 18));
    args.push(
      '-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p',
      '-profile:v', 'high', '-r', String(fps),
      '-threads', '0', '-filter_complex_threads', '0'
    );
    if (aLabel) args.push('-c:a', 'aac', '-b:a', '192k');
    args.push('-movflags', '+faststart');
    log('encode: H.264 (crf ' + crf + ', preset ' + preset + ', all cores)');
  }
  } // !fastCopy
  args.push(outPath);

  log('ffmpeg graph: ' + graph.join(';\n').slice(0, 1800) + '\n(-> ' + path.basename(outPath) + ')');
  const encSecs = ffmpeg(args, log, 15);
  log('encode done in ' + encSecs + 's -> ' + outPath);

  // ---- v4: seamless loop crossfade (tail into HEAD — v11 H3) ------------
  // v10 crossfaded the tail INTO THE TAIL (B-input was trim of the tail): the
  // output lost its last x seconds, kept the original ending, and on ffmpeg 7.1
  // the graph hard-failed ('inputs needs to be a constant frame rate') and was
  // silently skipped. v11: B is the HEAD (trim=0:x) and both legs are forced to
  // constant frame rate, so the ending literally becomes the beginning — a loop
  // with no visible seam.
  const loopX = clamp(out.seamlessLoop, 0, Math.min(3, dur / 3), 0);
  if (loopX >= 0.1 && (outFmt === 'mp4' || outFmt === 'webm')) {
    const D = dur;
    const x = loopX;
    if (D >= 2 * x + 0.2) {
      const la = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', outPath];
      const fg = [
        '[0:v]split=2[v1][v2]',
        '[v1]trim=0:' + (D - x).toFixed(3) + ',setpts=PTS-STARTPTS,fps=' + fps + '[VA]',
        '[v2]trim=0:' + x.toFixed(3) + ',setpts=PTS-STARTPTS,fps=' + fps + '[VB]',
        '[VA][VB]xfade=transition=fade:duration=' + x.toFixed(3) + ':offset=' + (D - 2 * x).toFixed(3) + '[VL]'
      ];
      const laArgs = ['-map', '[VL]'];
      if (aLabel) {
        fg.push('[0:a]asplit=2[a1][a2]',
          '[a1]atrim=0:' + (D - x).toFixed(3) + ',asetpts=PTS-STARTPTS,aresample=44100[AA]',
          '[a2]atrim=0:' + x.toFixed(3) + ',asetpts=PTS-STARTPTS,aresample=44100[AB]',
          '[AA][AB]acrossfade=d=' + x.toFixed(3) + '[AL]');
        laArgs.push('-map', '[AL]');
      }
      la.push('-filter_complex', fg.join(';'), ...laArgs);
      if (outFmt === 'webm') {
        la.push('-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', transparent ? 'yuva420p' : 'yuv420p');
        if (aLabel) la.push('-c:a', 'libopus', '-b:a', '160k');
      } else {
        la.push('-c:v', 'libx264', '-preset', 'medium', '-crf', String(Math.round(clamp(out.crf, 0, 51, 18))), '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
        if (aLabel) la.push('-c:a', 'aac', '-b:a', '192k');
      }
      const looped = outPath.replace(/(\.\w+)$/, '-loop$1');
      la.push(looped);
      try {
        const secs = ffmpeg(la, log, 10);
        log('seamless loop: tail crossfaded into HEAD x' + x.toFixed(2) + 's -> ' + path.basename(looped) + ' (' + secs + 's)');
      } catch (e) {
        log('WARNING seamless loop failed: ' + e.message.slice(0, 200));
      }
    } else {
      log('seamlessLoop skipped: duration too short for crossfade');
    }
  }

  // ---- v4: stems (srt / vtt / audio-mix.wav) ---------------------------
  const stemFiles = [];
  if (out.stems === true) {
    const outDir = path.dirname(outPath);
    const id = path.basename(outPath).replace(/\.\w+$/, '');
    stemFiles.push(...writeStems({ job, outDir, id, dur }));
    if (aLabel) {
      const wav = path.join(path.dirname(outPath), id + '-audio-mix.wav');
      try {
        ffmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', outPath, '-vn', '-c:a', 'pcm_s16le', wav], log, 5);
        stemFiles.push(wav);
        log('stems: exported ' + path.basename(wav));
      } catch (e) { log('WARNING wav stem failed: ' + e.message.slice(0, 120)); }
    }
    if (stemFiles.length) log('stems: ' + stemFiles.map((f) => path.basename(f)).join(', '));
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { outPath, stems: stemFiles };
}

module.exports = { compose, probe, downloadAsset, LUT_LOOKS, VO_FX, keyframeExpr, makeMaskPng };
